import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { computeQuestionContentHash } from '../../modules/question-bank/services/question-bank-content.service.js';
import {
  applyPortuguesePlan,
  lockBankRowsUnchanged,
  portuguesePlanDigest,
  previewPortuguesePlan,
  rollbackPortugueseSnapshot,
  type PortuguesePlan,
  type PortuguesePlanChange,
  type PortugueseSnapshot,
} from '../reclassify-iff-portuguese.js';

// Só roda no banco descartável local de teste (nunca em hmg/prod).
const databaseUrl = process.env.DATABASE_URL ?? '';
const canRun = databaseUrl.includes('mm_asaas_flow_test');
after(async () => {
  await prisma.$disconnect();
});

const OLD_TOPIC = 'Relação entre recursos expressivos e efeitos de sentido.';
const alternatives = [
  { label: 'A', text: 'concessão', html: '<p>concessão</p>', isCorrect: false, providerId: null },
  { label: 'B', text: 'hipótese', html: '<p>hipótese</p>', isCorrect: true, providerId: null },
];

async function createFixture() {
  const suffix = randomUUID().slice(0, 8);
  const monitorName = `Pré-IFF — Teste Português ${suffix}`;
  const teacher = await prisma.teacher.create({
    data: {
      userId: randomUUID(),
      fullName: `Prof IFF ${suffix}`,
      email: `iff-pt-${suffix}@example.test`,
      username: `iff_pt_${suffix}`,
      area: 'Língua Portuguesa',
      pageSlug: `iff-pt-${suffix}`,
      termsAcceptedAt: new Date(),
    },
  });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: monitorName } });
  const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: 'Língua Portuguesa', position: 0 } });
  const legacyTopic = await prisma.monitorTopic.create({ data: { subjectId: subject.id, name: OLD_TOPIC, position: 0 } });
  const legacySub = await prisma.monitorSubtopic.create({ data: { monitorTopicId: legacyTopic.id, name: 'Geral', position: 0 } });
  // Já existe uma área do catálogo no monitor: o script deve reaproveitá-la (não duplicar).
  const existingArea = await prisma.monitorTopic.create({ data: { subjectId: subject.id, name: 'Estudos do texto', position: 1 } });

  async function seedQuestion(statement: string, withLegacyPrimaryLink = false) {
    const providerQuestionId = `iff-pt-test-${randomUUID()}`;
    const contentHash = computeQuestionContentHash({
      provider: 'MANUAL',
      providerQuestionId,
      subject: 'Língua Portuguesa',
      topic: OLD_TOPIC,
      statementText: statement,
      alternatives: alternatives.map(({ label, text }) => ({ label, text })),
      correctAnswer: 'B',
    });
    const bankItem = await prisma.questionBankItem.create({
      data: {
        provider: 'MANUAL', providerQuestionId, examType: 'PROCESSO_SELETIVO',
        examName: 'IFF - Processo Seletivo 2010 - Cursos Técnicos', institution: 'Instituto Federal Fluminense',
        examYear: 2010, subject: 'Língua Portuguesa', topic: OLD_TOPIC, taxonomyPath: ['Língua Portuguesa', OLD_TOPIC],
        statementHtml: `<p>${statement}</p>`, statementText: statement, alternatives, correctAnswer: 'B',
        imageUrls: [], rawPayload: { numero: 3 }, contentHash, sourceFetchedAt: new Date(),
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

function change(row: { id: string; contentHash: string }, area: string, item: string): PortuguesePlanChange {
  return {
    id: row.id,
    expected: { subject: 'Língua Portuguesa', topic: OLD_TOPIC, subtopic: null, subsubtopic: null, contentHash: row.contentHash },
    proposed: { subject: 'Língua Portuguesa', topic: area, subtopic: item, subsubtopic: null, taxonomyPath: ['Língua Portuguesa', area, item] },
  };
}

function plan(changes: PortuguesePlanChange[]): PortuguesePlan {
  return { source: 'teste-portugues', sha256: portuguesePlanDigest(changes), changes };
}

test(
  'prévia é só leitura; aplicação cria só nós do catálogo, reaproveita área existente, alinha cópias/question_topics, recalcula hash e é idempotente; rollback restaura tudo',
  { skip: !canRun },
  async () => {
    const fx = await createFixture();
    const a = await fx.seedQuestion('O verbo destacado concorda com o sujeito. Assinale a alternativa correta.', true);
    const b = await fx.seedQuestion('O efeito de humor da tirinha decorre da ambiguidade.', false);
    const dir = await mkdtemp(join(tmpdir(), 'iff-portugues-'));
    try {
      const p = plan([
        change(a.bankItem, 'Concordância verbal e nominal', 'Concordância verbal e nominal'),
        change(b.bankItem, 'Estudos do texto', 'Efeitos de sentido'),
      ]);
      const opts = { monitorName: fx.monitorName };

      const preview = await previewPortuguesePlan(prisma, p, opts);
      assert.deepEqual(preview.items.map((i) => i.action), ['apply', 'apply']);
      assert.equal(preview.monitor.copiesToAlign, 2);
      // Concordância (área) + Concordância (item com o mesmo nome, nível 1) + Efeitos de sentido (item sob a área já existente).
      // "Revisão gêneros e tipos textuais" não tem questão e não é criado.
      assert.deepEqual(
        preview.monitor.nodesToCreate.map((n) => [n.level, n.name]),
        [[0, 'Concordância verbal e nominal'], [1, 'Concordância verbal e nominal'], [1, 'Efeitos de sentido']],
      );
      assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).topic, OLD_TOPIC);
      assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id } }), 2);

      const first = await applyPortuguesePlan(prisma, p, dir, opts);
      assert.deepEqual([first.applied, first.copiesAligned, first.nodesCreated], [2, 2, 3]);
      assert.ok(first.snapshotPath);

      const appliedA = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
      assert.deepEqual(
        [appliedA.subject, appliedA.topic, appliedA.subtopic, appliedA.subsubtopic, appliedA.taxonomyPath],
        ['Língua Portuguesa', 'Concordância verbal e nominal', 'Concordância verbal e nominal', null, ['Língua Portuguesa', 'Concordância verbal e nominal', 'Concordância verbal e nominal']],
      );
      assert.equal(
        appliedA.contentHash,
        computeQuestionContentHash({
          provider: 'MANUAL', providerQuestionId: a.bankItem.providerQuestionId, subject: 'Língua Portuguesa',
          topic: 'Concordância verbal e nominal', statementText: a.bankItem.statementText,
          alternatives: alternatives.map(({ label, text }) => ({ label, text })), correctAnswer: 'B',
        }),
      );

      const algebra = await prisma.monitorTopic.findFirstOrThrow({ where: { subjectId: fx.subject.id, name: 'Concordância verbal e nominal' } });
      const copyA = await prisma.question.findUniqueOrThrow({ where: { id: a.copy.id } });
      assert.equal(copyA.topicId, algebra.id);
      assert.ok(copyA.subtopicId);
      assert.equal(copyA.subsubtopicId, null);
      const copyB = await prisma.question.findUniqueOrThrow({ where: { id: b.copy.id } });
      assert.equal(copyB.topicId, fx.existingArea.id);
      const primaryA = (await prisma.questionTopic.findMany({ where: { questionId: a.copy.id } })).filter((l) => l.isPrimary);
      assert.deepEqual(primaryA.map((l) => l.topicId), [algebra.id]);
      assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id, name: 'Estudos do texto' } }), 1);
      assert.equal(await prisma.monitorSubtopic.count({ where: { name: 'Revisão gêneros e tipos textuais', monitorTopic: { subjectId: fx.subject.id } } }), 0);

      const second = await applyPortuguesePlan(prisma, p, dir, opts);
      assert.deepEqual(
        [second.applied, second.alreadyApplied, second.copiesAligned, second.nodesCreated, second.snapshotPath],
        [0, 2, 0, 0, null],
      );
      assert.equal((await readdir(dir)).filter((name) => name.startsWith('snapshot-')).length, 1);

      const snapshot = JSON.parse(await readFile(first.snapshotPath!, 'utf8')) as PortugueseSnapshot;
      assert.deepEqual(await rollbackPortugueseSnapshot(prisma, snapshot), { restored: 2, alreadyRestored: 0, copiesRestored: 2, nodesRemoved: 3 });
      const restoredA = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
      assert.deepEqual([restoredA.topic, restoredA.subtopic, restoredA.contentHash], [OLD_TOPIC, null, a.bankItem.contentHash]);
      const restoredCopyA = await prisma.question.findUniqueOrThrow({ where: { id: a.copy.id } });
      assert.deepEqual([restoredCopyA.topicId, restoredCopyA.subtopicId], [fx.legacyTopic.id, fx.legacySub.id]);
      const linksA = await prisma.questionTopic.findMany({ where: { questionId: a.copy.id } });
      assert.deepEqual(linksA.map((l) => [l.topicId, l.isPrimary]), [[fx.legacyTopic.id, true]]);
      assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id, name: 'Concordância verbal e nominal' } }), 0);
      assert.equal(await prisma.monitorTopic.count({ where: { id: fx.existingArea.id } }), 1); // área preexistente fica

      assert.deepEqual(await rollbackPortugueseSnapshot(prisma, snapshot), { restored: 0, alreadyRestored: 2, copiesRestored: 0, nodesRemoved: 0 });
    } finally {
      await fx.cleanup([a.bankItem.id, b.bankItem.id]);
    }
  },
);

test('item fora dos 15 da lista ou questão divergente bloqueia o lote inteiro sem escrever nada', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão A de Português.');
  const b = await fx.seedQuestion('Questão B de Português.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-portugues-'));
  try {
    const opts = { monitorName: fx.monitorName };
    const outside = plan([change(a.bankItem, 'Estudos do texto', 'Efeitos de sentido'), change(b.bankItem, 'Estudos do texto', 'Pontuação')]);
    await assert.rejects(applyPortuguesePlan(prisma, outside, dir, opts), /item fora da lista/);

    await prisma.questionBankItem.update({ where: { id: b.bankItem.id }, data: { topic: 'Variação linguística.' } });
    const divergent = plan([change(a.bankItem, 'Estudos do texto', 'Efeitos de sentido'), change(b.bankItem, 'Estudos do texto', 'Variações linguísticas')]);
    await assert.rejects(applyPortuguesePlan(prisma, divergent, dir, opts), /difere da exportada/);

    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).topic, OLD_TOPIC);
    assert.equal(await prisma.monitorTopic.count({ where: { subjectId: fx.subject.id } }), 2);
    assert.equal((await readdir(dir)).length, 0);
  } finally {
    await fx.cleanup([a.bankItem.id, b.bankItem.id]);
  }
});

test('rollback recusa nó criado com nova referência ou questão alterada e não restaura nada', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão C de Português.');
  const b = await fx.seedQuestion('Questão D de Português.');
  const extra = await fx.seedQuestion('Questão extra criada depois.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-portugues-'));
  try {
    const opts = { monitorName: fx.monitorName };
    const p = plan([
      change(a.bankItem, 'Sintaxe e relações semânticas das conjunções', 'Classes de palavras'),
      change(b.bankItem, 'Sintaxe e relações semânticas das conjunções', 'Relações semânticas das conjunções'),
    ]);
    const { snapshotPath } = await applyPortuguesePlan(prisma, p, dir, opts);
    const snapshot = JSON.parse(await readFile(snapshotPath!, 'utf8')) as PortugueseSnapshot;

    const area = await prisma.monitorTopic.findFirstOrThrow({
      where: { subjectId: fx.subject.id, name: 'Sintaxe e relações semânticas das conjunções' },
    });
    await prisma.question.update({ where: { id: extra.copy.id }, data: { topicId: area.id } });
    await assert.rejects(rollbackPortugueseSnapshot(prisma, snapshot), /ganhou referências/);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).subtopic, 'Classes de palavras');

    await prisma.question.update({ where: { id: extra.copy.id }, data: { topicId: null } });
    await prisma.questionBankItem.update({ where: { id: b.bankItem.id }, data: { subtopic: 'Classes de palavras' } });
    await assert.rejects(rollbackPortugueseSnapshot(prisma, snapshot), /mudou depois da aplicação/);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).subtopic, 'Classes de palavras');
  } finally {
    await fx.cleanup([a.bankItem.id, b.bankItem.id, extra.bankItem.id]);
  }
});

test('plano adulterado é recusado na prévia', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão E de Português.');
  try {
    const p = plan([change(a.bankItem, 'Estudos do texto', 'Efeitos de sentido')]);
    p.changes[0]!.proposed.subtopic = 'Figuras de linguagem';
    await assert.rejects(previewPortuguesePlan(prisma, p, { monitorName: fx.monitorName }), /sha256/);
  } finally {
    await fx.cleanup([a.bankItem.id]);
  }
});

test('updated_at com microssegundos (gravado pelo banco) não bloqueia; mudança real depois da prévia bloqueia', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão F de Português.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-portugues-'));
  try {
    await prisma.$executeRaw`UPDATE question_bank_items SET updated_at = '2026-11-13 13:46:58.482228+00' WHERE id = ${a.bankItem.id}::uuid`;
    const row = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
    assert.equal(row.updatedAt.toISOString(), '2026-11-13T13:46:58.482Z');

    await assert.rejects(
      prisma.$transaction((tx) => lockBankRowsUnchanged(tx, [{ id: a.bankItem.id, updatedAt: new Date('2026-11-13T13:46:58.481Z') }])),
      /mudou depois da prévia/,
    );

    const p = plan([change(a.bankItem, 'Estudos do texto', 'Efeitos de sentido')]);
    const applied = await applyPortuguesePlan(prisma, p, dir, { monitorName: fx.monitorName });
    assert.equal(applied.applied, 1);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } })).subtopic, 'Efeitos de sentido');
  } finally {
    await fx.cleanup([a.bankItem.id]);
  }
});

test('aplicação só muda a classificação: enunciado, alternativas, imagens, gabarito e status (inclusive anulada) ficam iguais', { skip: !canRun }, async () => {
  const fx = await createFixture();
  const a = await fx.seedQuestion('Questão G de Português, anulada.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-portugues-'));
  try {
    await prisma.questionBankItem.update({
      where: { id: a.bankItem.id },
      data: { status: 'REJECTED', correctAnswer: 'ANULADA', imageUrls: ['https://example.test/img.png'] },
    });
    const before = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
    const changeA = change(before, 'Estudos do texto', 'Efeitos de sentido');
    // O hash do fixture foi calculado com gabarito B; recalcula como o banco faria para o estado atual.
    changeA.expected.contentHash = computeQuestionContentHash({
      provider: 'MANUAL', providerQuestionId: before.providerQuestionId, subject: 'Língua Portuguesa', topic: OLD_TOPIC,
      statementText: before.statementText, alternatives: alternatives.map(({ label, text }) => ({ label, text })), correctAnswer: 'ANULADA',
    });
    await prisma.questionBankItem.update({ where: { id: a.bankItem.id }, data: { contentHash: changeA.expected.contentHash } });
    const frozen = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });

    const applied = await applyPortuguesePlan(prisma, plan([changeA]), dir, { monitorName: fx.monitorName });
    assert.equal(applied.applied, 1);
    const after = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.bankItem.id } });
    assert.deepEqual(
      [after.status, after.statementText, after.statementHtml, after.alternatives, after.correctAnswer, after.imageUrls, after.rawPayload],
      [frozen.status, frozen.statementText, frozen.statementHtml, frozen.alternatives, frozen.correctAnswer, frozen.imageUrls, frozen.rawPayload],
    );
    assert.deepEqual([after.topic, after.subtopic], ['Estudos do texto', 'Efeitos de sentido']);
  } finally {
    await fx.cleanup([a.bankItem.id]);
  }
});
