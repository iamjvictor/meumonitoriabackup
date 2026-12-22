import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { computeQuestionContentHash } from '../../modules/question-bank/services/question-bank-content.service.js';
import {
  applyMathPlan,
  lockBankRowsUnchanged,
  mathPlanDigest,
  previewMathPlan,
  rollbackMathSnapshot,
  type MathPlan,
  type MathPlanChange,
  type MathSnapshot,
} from '../reclassify-iff-math.js';

// Só roda no banco descartável local de teste (nunca em hmg/prod).
const databaseUrl = process.env.DATABASE_URL ?? '';
const canRun = databaseUrl.includes('mm_asaas_flow_test');
after(async () => {
  await prisma.$disconnect();
});

const OLD_TOPIC = 'Números e operações/álgebra e funções.';
const alternatives = [
  { label: 'A', text: '0', html: '<p>0</p>', isCorrect: false, providerId: null },
  { label: 'B', text: '3/4', html: '<p>3/4</p>', isCorrect: true, providerId: null },
];

async function createFixture() {
  const suffix = randomUUID().slice(0, 8);
  const monitorName = `Pré-IFF — Teste Matemática ${suffix}`;
  const teacher = await prisma.teacher.create({
    data: {
      userId: randomUUID(),
      fullName: `Prof IFF ${suffix}`,
      email: `iff-mat-${suffix}@example.test`,
      username: `iff_mat_${suffix}`,
      area: 'Matemática',
      pageSlug: `iff-mat-${suffix}`,
      termsAcceptedAt: new Date(),
    },
  });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: monitorName } });
  const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: 'Matemática', position: 0 } });
  const legacyTopic = await prisma.monitorTopic.create({ data: { subjectId: subject.id, name: OLD_TOPIC, position: 0 } });
  const legacySub = await prisma.monitorSubtopic.create({ data: { monitorTopicId: legacyTopic.id, name: 'Geral', position: 0 } });
  // Já existe uma área do catálogo no monitor: o script deve reaproveitá-la (não duplicar).
  const existingArea = await prisma.monitorTopic.create({ data: { subjectId: subject.id, name: 'Geometria', position: 1 } });

  async function seedQuestion(statement: string, withLegacyPrimaryLink = false) {
    const providerQuestionId = `iff-math-test-${randomUUID()}`;
    const contentHash = computeQuestionContentHash({
      provider: 'MANUAL',
      providerQuestionId,
      subject: 'Matemática',
      topic: OLD_TOPIC,
      statementText: statement,
      alternatives: alternatives.map(({ label, text }) => ({ label, text })),
      correctAnswer: 'B',
    });
    const bankItem = await prisma.questionBankItem.create({
      data: {
        provider: 'MANUAL', providerQuestionId, examType: 'PROCESSO_SELETIVO',
        examName: 'IFF - Processo Seletivo 2010 - Cursos Técnicos', institution: 'Instituto Federal Fluminense',
        examYear: 2010, subject: 'Matemática', topic: OLD_TOPIC, taxonomyPath: ['Matemática', OLD_TOPIC],
        statementHtml: `<p>${statement}</p>`, statementText: statement, alternatives, correctAnswer: 'B',
        imageUrls: [], rawPayload: { numero: 11 }, contentHash, sourceFetchedAt: new Date(),
      },
    });
    const copy = await prisma.question.create({
      data: {
        questionBankItemId: bankItem.id, teacherId: teacher.id, monitorId: monitor.id, subjectId: subject.id,
        topicId: withLegacyPrimaryLink ? legacyTopic.id : null, subtopicId: withLegacyPrimaryLink ? legacySub.id : null,
        text: statement, alternatives, correctAnswer: 'B', textHash: `th-${randomUUID()}`, sourceKey: `sk-${randomUUID()}`,
      },
    });
    if (withLegacyPrimaryLink) {
      await prisma.questionTopic.create({ data: { questionId: copy.id, topicId: legacyTopic.id, isPrimary: true } });
    }
    return { bankItem, copy };
  }

  async function cleanup(bankIds: string[]) {
    await prisma.monitor.delete({ where: { id: monitor.id } }).catch(() => undefined);
    await prisma.questionBankItem.deleteMany({ where: { id: { in: bankIds } } }).catch(() => undefined);
    await prisma.teacher.delete({ where: { id: teacher.id } }).catch(() => undefined);
  }

  return { teacher, monitor, monitorName, subject, legacyTopic, legacySub, existingArea, seedQuestion, cleanup };
}

function change(row: { id: string; contentHash: string }, area: string, item: string): MathPlanChange {
  return {
    id: row.id,
    expected: { subject: 'Matemática', topic: OLD_TOPIC, subtopic: null, subsubtopic: null, contentHash: row.contentHash },
    proposed: { subject: 'Matemática', topic: area, subtopic: item, subsubtopic: null, taxonomyPath: ['Matemática', area, item] },
  };
}

function plan(changes: MathPlanChange[]): MathPlan {
  return { source: 'teste-matematica', sha256: mathPlanDigest(changes), changes };
}

test(
  'prévia é só leitura; aplicação cria só nós do catálogo, reaproveita área existente, alinha cópias/question_topics, recalcula hash e é idempotente; rollback restaura tudo',
  { skip: !canRun },
  async () => {
    const fx = await createFixture();
    const a = await fx.seedQuestion('Sendo P(x,y) a solução do sistema {4x + 2y = 2; 2x − y = 0}, o valor de x + y é:', true);
    const b = await fx.seedQuestion('O polígono ABCD é um quadrado de lado 8 cm.', false);
    const dir = await mkdtemp(join(tmpdir(), 'iff-matematica-'));
    try {
      const p = plan([
        change(a.bankItem, 'Álgebra e equações', 'Sistemas de equações de 1º grau'),
        change(b.bankItem, 'Geometria', 'Geometria plana'),
      ]);
      const opts = { monitorName: fx.monitorName };

      const preview = await previewMathPlan(prisma, p, opts);
      assert.deepEqual(preview.items.map((i) => i.action), ['apply', 'apply']);
      assert.equal(preview.monitor.copiesToAlign, 2);
      // Álgebra e equações (área) + Sistemas… (item) + Geometria plana (item sob a área já existente)
      assert.deepEqual(
        preview.monitor.nodesToCreate.map((n) => [n.level, n.name]),
        [[0, 'Álgebra e equações'], [1, 'Sistemas de equações de 1º grau'], [1, 'Geometria plana']],
      );
      assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).topic, OLD_TOPIC);
      assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id } }), 2);

      const first = await applyMathPlan(prisma, p, dir, opts);
      assert.deepEqual([first.applied, first.copiesAligned, first.nodesCreated], [2, 2, 3]);
      assert.ok(first.snapshotPath);

      const appliedA = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
      assert.deepEqual(
        [appliedA.subject, appliedA.topic, appliedA.subtopic, appliedA.subsubtopic, appliedA.taxonomyPath],
        ['Matemática', 'Álgebra e equações', 'Sistemas de equações de 1º grau', null, ['Matemática', 'Álgebra e equações', 'Sistemas de equações de 1º grau']],
      );
      assert.equal(
        appliedA.contentHash,
        computeQuestionContentHash({
          provider: 'MANUAL', providerQuestionId: a.bankItem.providerQuestionId, subject: 'Matemática',
          topic: 'Álgebra e equações', statementText: a.bankItem.statementText,
          alternatives: alternatives.map(({ label, text }) => ({ label, text })), correctAnswer: 'B',
        }),
      );

      const algebra = await prisma.monitorTopic.findFirstOrThrow({ where: { subjectId: fx.subject.id, name: 'Álgebra e equações' } });
      const copyA = await prisma.question.findUniqueOrThrow({ where: { id: a.copy.id } });
      assert.equal(copyA.topicId, algebra.id);
      assert.ok(copyA.subtopicId);
      assert.equal(copyA.subsubtopicId, null);
      const copyB = await prisma.question.findUniqueOrThrow({ where: { id: b.copy.id } });
      assert.equal(copyB.topicId, fx.existingArea.id);
      const primaryA = (await prisma.questionTopic.findMany({ where: { questionId: a.copy.id } })).filter((l) => l.isPrimary);
      assert.deepEqual(primaryA.map((l) => l.topicId), [algebra.id]);
      assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id, name: 'Geometria' } }), 1);

      const second = await applyMathPlan(prisma, p, dir, opts);
      assert.deepEqual(
        [second.applied, second.alreadyApplied, second.copiesAligned, second.nodesCreated, second.snapshotPath],
        [0, 2, 0, 0, null],
      );
      assert.equal((await readdir(dir)).filter((name) => name.startsWith('snapshot-')).length, 1);

      const snapshot = JSON.parse(await readFile(first.snapshotPath!, 'utf8')) as MathSnapshot;
      assert.deepEqual(await rollbackMathSnapshot(prisma, snapshot), { restored: 2, alreadyRestored: 0, copiesRestored: 2, nodesRemoved: 3 });
      const restoredA = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
      assert.deepEqual([restoredA.topic, restoredA.subtopic, restoredA.contentHash], [OLD_TOPIC, null, a.bankItem.contentHash]);
      const restoredCopyA = await prisma.question.findUniqueOrThrow({ where: { id: a.copy.id } });
      assert.deepEqual([restoredCopyA.topicId, restoredCopyA.subtopicId], [fx.legacyTopic.id, fx.legacySub.id]);
      const linksA = await prisma.questionTopic.findMany({ where: { questionId: a.copy.id } });
      assert.deepEqual(linksA.map((l) => [l.topicId, l.isPrimary]), [[fx.legacyTopic.id, true]]);
      assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id, name: 'Álgebra e equações' } }), 0);
      assert.equal(await prisma.monitorTopic.count({ where: { id: fx.existingArea.id } }), 1); // área preexistente fica

      assert.deepEqual(await rollbackMathSnapshot(prisma, snapshot), { restored: 0, alreadyRestored: 2, copiesRestored: 0, nodesRemoved: 0 });
    } finally {
      await fx.cleanup([a.bankItem.id, b.bankItem.id]);
    }
  },
);

test('item fora dos 17 do programa ou questão divergente bloqueia o lote inteiro sem escrever nada', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão A de Matemática.');
  const b = await fx.seedQuestion('Questão B de Matemática.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-matematica-'));
  try {
    const opts = { monitorName: fx.monitorName };
    const outside = plan([change(a.bankItem, 'Álgebra e equações', 'Porcentagem'), change(b.bankItem, 'Funções', 'Função de 2º grau')]);
    await assert.rejects(applyMathPlan(prisma, outside, dir, opts), /item fora do programa/);

    await prisma.questionBankItem.update({ where: { id: b.bankItem.id }, data: { topic: 'Grandezas e medidas.' } });
    const divergent = plan([change(a.bankItem, 'Álgebra e equações', 'Porcentagem'), change(b.bankItem, 'Geometria', 'Geometria espacial')]);
    await assert.rejects(applyMathPlan(prisma, divergent, dir, opts), /difere da exportada/);

    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).topic, OLD_TOPIC);
    assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id } }), 2);
    assert.equal((await readdir(dir)).length, 0);
  } finally {
    await fx.cleanup([a.bankItem.id, b.bankItem.id]);
  }
});

test('rollback recusa nó criado com nova referência ou questão alterada e não restaura nada', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão C de Matemática.');
  const b = await fx.seedQuestion('Questão D de Matemática.');
  const extra = await fx.seedQuestion('Questão extra criada depois.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-matematica-'));
  try {
    const opts = { monitorName: fx.monitorName };
    const p = plan([
      change(a.bankItem, 'Estatística, probabilidade e análise de dados', 'Probabilidade'),
      change(b.bankItem, 'Estatística, probabilidade e análise de dados', 'Análise combinatória'),
    ]);
    const { snapshotPath } = await applyMathPlan(prisma, p, dir, opts);
    const snapshot = JSON.parse(await readFile(snapshotPath!, 'utf8')) as MathSnapshot;

    const area = await prisma.monitorTopic.findFirstOrThrow({
      where: { subjectId: fx.subject.id, name: 'Estatística, probabilidade e análise de dados' },
    });
    await prisma.question.update({ where: { id: extra.copy.id }, data: { topicId: area.id } });
    await assert.rejects(rollbackMathSnapshot(prisma, snapshot), /ganhou referências/);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).subtopic, 'Probabilidade');

    await prisma.question.update({ where: { id: extra.copy.id }, data: { topicId: null } });
    await prisma.questionBankItem.update({ where: { id: b.bankItem.id }, data: { subtopic: 'Probabilidade' } });
    await assert.rejects(rollbackMathSnapshot(prisma, snapshot), /mudou depois da aplicação/);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).subtopic, 'Probabilidade');
  } finally {
    await fx.cleanup([a.bankItem.id, b.bankItem.id, extra.bankItem.id]);
  }
});

test('plano adulterado é recusado na prévia', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão E de Matemática.');
  try {
    const p = plan([change(a.bankItem, 'Geometria', 'Geometria plana')]);
    p.changes[0]!.proposed.subtopic = 'Geometria espacial';
    await assert.rejects(previewMathPlan(prisma, p, { monitorName: fx.monitorName }), /sha256/);
  } finally {
    await fx.cleanup([a.bankItem.id]);
  }
});

test('updated_at com microssegundos (gravado pelo banco) não bloqueia; mudança real depois da prévia bloqueia', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão F de Matemática.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-matematica-'));
  try {
    await prisma.$executeRaw`UPDATE question_bank_items SET updated_at = '2026-11-13 13:46:58.482228+00' WHERE id = ${a.bankItem.id}::uuid`;
    const row = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
    assert.equal(row.updatedAt.toISOString(), '2026-11-13T13:46:58.482Z');

    await assert.rejects(
      prisma.$transaction((tx) => lockBankRowsUnchanged(tx, [{ id: a.bankItem.id, updatedAt: new Date('2026-11-13T13:46:58.481Z') }])),
      /mudou depois da prévia/,
    );

    const p = plan([change(a.bankItem, 'Geometria', 'Geometria plana')]);
    const applied = await applyMathPlan(prisma, p, dir, { monitorName: fx.monitorName });
    assert.equal(applied.applied, 1);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).subtopic, 'Geometria plana');
  } finally {
    await fx.cleanup([a.bankItem.id]);
  }
});
