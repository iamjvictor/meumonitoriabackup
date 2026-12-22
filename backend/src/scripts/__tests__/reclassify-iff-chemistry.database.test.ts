import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { computeQuestionContentHash } from '../../modules/question-bank/services/question-bank-content.service.js';
import {
  applyChemistryPlan,
  lockBankRowsUnchanged,
  previewChemistryPlan,
  rollbackChemistrySnapshot,
  type ChemistrySnapshot,
} from '../reclassify-iff-chemistry.js';
import { planDigest, type Plan, type PlanChange } from '../reclassify-iff-physics.js';

// Só roda no banco descartável local de teste (nunca em hmg/prod).
const databaseUrl = process.env.DATABASE_URL ?? '';
const canRun = databaseUrl.includes('mm_asaas_flow_test');
after(async () => {
  await prisma.$disconnect();
});

const OLD_TOPIC = 'Ciência e tecnologia: a matéria e suas transformações.';
const alternatives = [
  { label: 'A', text: 'Mistura homogênea', html: '<p>Mistura homogênea</p>', isCorrect: false, providerId: null },
  { label: 'B', text: 'Substância composta', html: '<p>Substância composta</p>', isCorrect: true, providerId: null },
];

async function createFixture() {
  const suffix = randomUUID().slice(0, 8);
  const monitorName = `Pré-IFF — Teste Química ${suffix}`;
  const teacher = await prisma.teacher.create({
    data: {
      userId: randomUUID(),
      fullName: `Prof IFF ${suffix}`,
      email: `iff-${suffix}@example.test`,
      username: `iff_${suffix}`,
      area: 'Química',
      pageSlug: `iff-${suffix}`,
      termsAcceptedAt: new Date(),
    },
  });
  const monitor = await prisma.monitor.create({
    data: {
      teacherId: teacher.id,
      name: monitorName,
    },
  });
  const subject = await prisma.monitorSubject.create({
    data: {
      monitorId: monitor.id,
      name: 'Ciências Naturais',
      position: 0,
    },
  });
  const legacyTopic = await prisma.monitorTopic.create({
    data: {
      subjectId: subject.id,
      name: OLD_TOPIC,
      position: 0,
    },
  });

  async function seedQuestion(statement: string, withLegacyPrimaryLink = false, bankTopic = OLD_TOPIC) {
    const providerQuestionId = `iff-chem-test-${randomUUID()}`;
    const contentHash = computeQuestionContentHash({
      provider: 'MANUAL',
      providerQuestionId,
      subject: 'Ciências Naturais',
      topic: bankTopic,
      statementText: statement,
      alternatives: alternatives.map(({ label, text }) => ({ label, text })),
      correctAnswer: 'B',
    });
    const bankItem = await prisma.questionBankItem.create({
      data: {
        provider: 'MANUAL',
        providerQuestionId,
        examType: 'PROCESSO_SELETIVO',
        examName: 'IFF - Processo Seletivo 2020 - Cursos Técnicos',
        institution: 'Instituto Federal Fluminense',
        examYear: 2020,
        subject: 'Ciências Naturais',
        topic: bankTopic,
        taxonomyPath: ['Ciências Naturais', bankTopic],
        statementHtml: `<p>${statement}</p>`,
        statementText: statement,
        alternatives,
        correctAnswer: 'B',
        imageUrls: [],
        rawPayload: { numero: 24 },
        contentHash,
        sourceFetchedAt: new Date(),
      },
    });
    const copy = await prisma.question.create({
      data: {
        questionBankItemId: bankItem.id,
        teacherId: teacher.id,
        monitorId: monitor.id,
        subjectId: subject.id,
        topicId: withLegacyPrimaryLink ? legacyTopic.id : null,
        text: statement,
        alternatives,
        correctAnswer: 'B',
        textHash: `th-${randomUUID()}`,
        sourceKey: `sk-${randomUUID()}`,
      },
    });
    if (withLegacyPrimaryLink) {
      await prisma.questionTopic.create({
        data: {
          questionId: copy.id,
          topicId: legacyTopic.id,
          isPrimary: true,
        },
      });
    }
    return { bankItem, copy };
  }

  async function cleanup(bankIds: string[]) {
    await prisma.monitor.delete({ where: { id: monitor.id } }).catch(() => undefined);
    await prisma.questionBankItem.deleteMany({ where: { id: { in: bankIds } } }).catch(() => undefined);
    await prisma.teacher.delete({ where: { id: teacher.id } }).catch(() => undefined);
  }

  return { teacher, monitor, monitorName, subject, legacyTopic, seedQuestion, cleanup };
}

function planFor(
  rows: Array<{ id: string; contentHash: string }>,
  area = 'Substâncias e Misturas',
  item = 'Elementos, símbolos, tipos de substância',
): Plan {
  const changes: PlanChange[] = rows.map((row) => ({
    id: row.id,
    expected: {
      subject: 'Ciências Naturais',
      topic: OLD_TOPIC,
      subtopic: null,
      subsubtopic: null,
      contentHash: row.contentHash,
    },
    proposed: {
      subject: 'Ciências Naturais',
      topic: 'Química',
      subtopic: area,
      subsubtopic: item,
      taxonomyPath: ['Ciências Naturais', 'Química', area, item],
    },
  }));
  return { source: 'teste-quimica', sha256: planDigest(changes), changes };
}

test(
  'prévia é só leitura; aplicação cria tópico Química, alinha cópias/question_topics, recalcula hash e é idempotente; rollback restaura tudo',
  { skip: !canRun },
  async () => {
    const fx = await createFixture();
    const a = await fx.seedQuestion('O ácido sulfúrico (H2SO4) é classificado como substância composta.', true);
    const b = await fx.seedQuestion('Gasolina, gelo e grafite são exemplos de mistura e substâncias.', false);
    const dir = await mkdtemp(join(tmpdir(), 'iff-quimica-'));
    try {
      const plan = planFor([a.bankItem, b.bankItem]);
      const opts = { monitorName: fx.monitorName };

      // 1. Prévia somente leitura
      const preview = await previewChemistryPlan(prisma, plan, opts);
      assert.deepEqual(
        preview.items.map((i) => i.action),
        ['apply', 'apply'],
      );
      assert.equal(preview.monitor.copiesTotal, 2);
      assert.equal(preview.monitor.copiesToAlign, 2);
      assert.equal(preview.monitor.nodesToCreate.length, 3); // Química + área + item
      assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).topic, OLD_TOPIC);
      assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id, name: 'Química' } }), 0);

      // 2. Aplicação em transação única
      const first = await applyChemistryPlan(prisma, plan, dir, opts);
      assert.equal(first.applied, 2);
      assert.equal(first.copiesAligned, 2);
      assert.equal(first.nodesCreated, 3);
      assert.ok(first.snapshotPath);

      const appliedBank = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
      assert.deepEqual(
        [appliedBank.subject, appliedBank.topic, appliedBank.subtopic, appliedBank.subsubtopic],
        ['Ciências Naturais', 'Química', 'Substâncias e Misturas', 'Elementos, símbolos, tipos de substância'],
      );
      assert.equal(
        appliedBank.contentHash,
        computeQuestionContentHash({
          provider: 'MANUAL',
          providerQuestionId: a.bankItem.providerQuestionId,
          subject: 'Ciências Naturais',
          topic: 'Química',
          statementText: a.bankItem.statementText,
          alternatives: alternatives.map(({ label, text }) => ({ label, text })),
          correctAnswer: 'B',
        }),
      );

      const chemTopic = await prisma.monitorTopic.findFirstOrThrow({
        where: { subjectId: fx.subject.id, name: 'Química' },
      });
      const copyA = await prisma.question.findUniqueOrThrow({ where: { id: a.copy.id } });
      assert.equal(copyA.topicId, chemTopic.id);
      assert.ok(copyA.subtopicId);
      assert.ok(copyA.subsubtopicId);

      // Apenas 1 vínculo principal para a cópia A (o antigo foi rebaixado para isPrimary=false)
      const linksA = await prisma.questionTopic.findMany({ where: { questionId: a.copy.id } });
      const primaryA = linksA.filter((l) => l.isPrimary);
      assert.equal(primaryA.length, 1);
      assert.equal(primaryA[0]!.topicId, chemTopic.id);

      // 3. Repetição idempotente
      const second = await applyChemistryPlan(prisma, plan, dir, opts);
      assert.deepEqual(
        [second.applied, second.alreadyApplied, second.copiesAligned, second.nodesCreated, second.snapshotPath],
        [0, 2, 0, 0, null],
      );
      assert.equal((await readdir(dir)).filter((name) => name.startsWith('snapshot-')).length, 1);

      // 4. Reversão completa e repetição idempotente da reversão
      const snapshot = JSON.parse(await readFile(first.snapshotPath!, 'utf8')) as ChemistrySnapshot;
      const rolled = await rollbackChemistrySnapshot(prisma, snapshot);
      assert.deepEqual(rolled, { restored: 2, alreadyRestored: 0, copiesRestored: 2, nodesRemoved: 3 });

      const restoredBank = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
      assert.deepEqual(
        [restoredBank.topic, restoredBank.subtopic, restoredBank.contentHash],
        [OLD_TOPIC, null, a.bankItem.contentHash],
      );
      const restoredCopyA = await prisma.question.findUniqueOrThrow({ where: { id: a.copy.id } });
      assert.equal(restoredCopyA.topicId, fx.legacyTopic.id);
      assert.equal(restoredCopyA.subtopicId, null);
      const restoredLinksA = await prisma.questionTopic.findMany({ where: { questionId: a.copy.id } });
      assert.equal(restoredLinksA.length, 1);
      assert.equal(restoredLinksA[0]!.topicId, fx.legacyTopic.id);
      assert.equal(restoredLinksA[0]!.isPrimary, true);
      assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id, name: 'Química' } }), 0);

      const secondRollback = await rollbackChemistrySnapshot(prisma, snapshot);
      assert.deepEqual(secondRollback, { restored: 0, alreadyRestored: 2, copiesRestored: 0, nodesRemoved: 0 });
    } finally {
      await fx.cleanup([a.bankItem.id, b.bankItem.id]);
    }
  },
);

test(
  'questão divergente ou protegida de Física bloqueia o lote inteiro sem escrever nada',
  { skip: !canRun },
  async () => {
    const fx = await createFixture();
    const a = await fx.seedQuestion('Questão A de Química.');
    const phys = await fx.seedQuestion('Questão protegida de Física.', false, 'Física');
    const dir = await mkdtemp(join(tmpdir(), 'iff-quimica-'));
    try {
      const opts = { monitorName: fx.monitorName };
      const planWithPhys: Plan = {
        source: 'teste',
        changes: [
          ...planFor([a.bankItem]).changes,
          {
            id: phys.bankItem.id,
            expected: {
              subject: 'Ciências Naturais',
              topic: 'Física',
              subtopic: null,
              subsubtopic: null,
              contentHash: phys.bankItem.contentHash,
            },
            proposed: {
              subject: 'Ciências Naturais',
              topic: 'Química',
              subtopic: 'Atomística',
              subsubtopic: 'Semelhanças Atômicas',
              taxonomyPath: ['Ciências Naturais', 'Química', 'Atomística', 'Semelhanças Atômicas'],
            },
          },
        ],
        sha256: '',
      };
      planWithPhys.sha256 = planDigest(planWithPhys.changes);
      await assert.rejects(applyChemistryPlan(prisma, planWithPhys, dir, opts), /protegida de Física/);
      assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).topic, OLD_TOPIC);
      assert.equal((await readdir(dir)).length, 0);
    } finally {
      await fx.cleanup([a.bankItem.id, phys.bankItem.id]);
    }
  },
);

test(
  'rollback recusa questão alterada ou nó criado com nova referência e não restaura nada',
  { skip: !canRun },
  async () => {
    const fx = await createFixture();
    const a = await fx.seedQuestion('Questão C de Química.');
    const b = await fx.seedQuestion('Questão D de Química.');
    const extra = await fx.seedQuestion('Questão extra criada depois.');
    const dir = await mkdtemp(join(tmpdir(), 'iff-quimica-'));
    try {
      const opts = { monitorName: fx.monitorName };
      const { snapshotPath } = await applyChemistryPlan(prisma, planFor([a.bankItem, b.bankItem]), dir, opts);
      const snapshot = JSON.parse(await readFile(snapshotPath!, 'utf8')) as ChemistrySnapshot;

      // Caso 1: nó criado ("Química") ganhou referência externa no monitor
      const chemTopic = await prisma.monitorTopic.findFirstOrThrow({
        where: { subjectId: fx.subject.id, name: 'Química' },
      });
      await prisma.question.update({ where: { id: extra.copy.id }, data: { topicId: chemTopic.id } });
      await assert.rejects(rollbackChemistrySnapshot(prisma, snapshot), /ganhou referências/);
      assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).topic, 'Química');

      // Remove referência externa, mas altera uma questão aplicada no banco -> também recusa
      await prisma.question.update({ where: { id: extra.copy.id }, data: { topicId: null } });
      await prisma.questionBankItem.update({
        where: { id: b.bankItem.id },
        data: { subsubtopic: 'Propriedades Periódicas' },
      });
      await assert.rejects(rollbackChemistrySnapshot(prisma, snapshot), /mudou depois da aplicação/);
      assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).topic, 'Química');
    } finally {
      await fx.cleanup([a.bankItem.id, b.bankItem.id, extra.bankItem.id]);
    }
  },
);

test('plano adulterado é recusado na prévia', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão E de Química.');
  try {
    const plan = planFor([a.bankItem]);
    plan.changes[0]!.proposed.subsubtopic = 'Métodos de Separação de Mistura';
    await assert.rejects(previewChemistryPlan(prisma, plan, { monitorName: fx.monitorName }), /sha256/);
  } finally {
    await fx.cleanup([a.bankItem.id]);
  }
});

test('updated_at com microssegundos (gravado pelo banco) não bloqueia; mudança real depois da prévia bloqueia', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão F de Química.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-quimica-'));
  try {
    await prisma.$executeRaw`UPDATE question_bank_items SET updated_at = '2026-11-13 13:46:58.482228+00' WHERE id = ${a.bankItem.id}::uuid`;
    const row = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
    assert.equal(row.updatedAt.toISOString(), '2026-11-13T13:46:58.482Z');

    await assert.rejects(
      prisma.$transaction((tx) => lockBankRowsUnchanged(tx, [{ id: a.bankItem.id, updatedAt: new Date('2026-11-13T13:46:58.481Z') }])),
      /mudou depois da prévia/,
    );

    const applied = await applyChemistryPlan(prisma, planFor([a.bankItem]), dir, { monitorName: fx.monitorName });
    assert.equal(applied.applied, 1);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).topic, 'Química');
  } finally {
    await fx.cleanup([a.bankItem.id]);
  }
});
