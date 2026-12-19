import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { computeQuestionContentHash } from '../../modules/question-bank/services/question-bank-content.service.js';
import { applyPlan, planDigest, previewPlan, rollbackSnapshot, type Plan, type PlanChange, type Snapshot } from '../reclassify-iff-physics.js';

// Só roda no banco descartável de teste (nunca em hmg/prod).
const databaseUrl = process.env.DATABASE_URL ?? '';
const canRun = databaseUrl.includes('mm_asaas_flow_test');
after(async () => { await prisma.$disconnect(); });

const OLD_TOPIC = 'Ciência e tecnologia: a ciência nas máquinas e veículos automotivos.';
const alternatives = [{ label: 'A', text: '10 m/s', html: '<p>10 m/s</p>', isCorrect: false, providerId: null }, { label: 'B', text: '20 m/s', html: '<p>20 m/s</p>', isCorrect: true, providerId: null }];

async function seed(statement: string) {
  const providerQuestionId = `iff-test-${randomUUID()}`;
  const contentHash = computeQuestionContentHash({
    provider: 'MANUAL', providerQuestionId, subject: 'Ciências Naturais', topic: OLD_TOPIC, statementText: statement,
    alternatives: alternatives.map(({ label, text }) => ({ label, text })), correctAnswer: 'B',
  });
  return prisma.questionBankItem.create({ data: {
    provider: 'MANUAL', providerQuestionId, examType: 'PROCESSO_SELETIVO', examName: 'IFF - Processo Seletivo 2020 - Cursos Técnicos',
    institution: 'Instituto Federal Fluminense', examYear: 2020, subject: 'Ciências Naturais', topic: OLD_TOPIC,
    taxonomyPath: ['Ciências Naturais', OLD_TOPIC], statementHtml: `<p>${statement}</p>`, statementText: statement, alternatives,
    correctAnswer: 'B', imageUrls: [], rawPayload: { numero: 22 }, contentHash, sourceFetchedAt: new Date(),
  } });
}

function planFor(rows: Array<{ id: string; contentHash: string }>, area = 'Mecânica', topico = 'Cinemática'): Plan {
  const changes: PlanChange[] = rows.map((row) => ({
    id: row.id,
    expected: { subject: 'Ciências Naturais', topic: OLD_TOPIC, subtopic: null, subsubtopic: null, contentHash: row.contentHash },
    proposed: { subject: 'Ciências Naturais', topic: 'Física', subtopic: area, subsubtopic: topico, taxonomyPath: ['Ciências Naturais', 'Física', area, topico] },
  }));
  return { source: 'teste', sha256: planDigest(changes), changes };
}

async function cleanup(ids: string[]) {
  await prisma.questionBankItem.deleteMany({ where: { id: { in: ids } } });
}

test('prévia é só leitura; aplicação grava snapshot, recalcula hash e é idempotente; rollback restaura', { skip: !canRun }, async () => {
  const a = await seed('Determine a velocidade média do percurso total.');
  const b = await seed('Calcule a distância percorrida a partir do repouso.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-fisica-'));
  try {
    const plan = planFor([a, b]);
    const preview = await previewPlan(prisma, plan);
    assert.deepEqual(preview.map((item) => item.action), ['apply', 'apply']);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.id } })).topic, OLD_TOPIC);

    const first = await applyPlan(prisma, plan, dir);
    assert.equal(first.applied, 2);
    assert.ok(first.snapshotPath);
    const applied = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.id } });
    assert.deepEqual([applied.subject, applied.topic, applied.subtopic, applied.subsubtopic], ['Ciências Naturais', 'Física', 'Mecânica', 'Cinemática']);
    assert.deepEqual(applied.taxonomyPath, ['Ciências Naturais', 'Física', 'Mecânica', 'Cinemática']);
    assert.equal(applied.contentHash, computeQuestionContentHash({
      provider: 'MANUAL', providerQuestionId: a.providerQuestionId, subject: 'Ciências Naturais', topic: 'Física', statementText: a.statementText,
      alternatives: alternatives.map(({ label, text }) => ({ label, text })), correctAnswer: 'B',
    }));
    assert.notEqual(applied.contentHash, a.contentHash);

    const second = await applyPlan(prisma, plan, dir);
    assert.deepEqual([second.applied, second.alreadyApplied, second.snapshotPath], [0, 2, null]);
    assert.equal((await readdir(dir)).filter((name) => name.startsWith('snapshot-')).length, 1);

    const snapshot = JSON.parse(await readFile(first.snapshotPath!, 'utf8')) as Snapshot;
    assert.equal(snapshot.rows.length, 2);
    assert.equal(snapshot.rows.find((row) => row.id === a.id)?.topic, OLD_TOPIC);
    assert.deepEqual(await rollbackSnapshot(prisma, snapshot), { restored: 2, alreadyRestored: 0 });
    const restored = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.id } });
    assert.deepEqual([restored.topic, restored.subtopic, restored.contentHash], [OLD_TOPIC, null, a.contentHash]);
    assert.deepEqual(restored.taxonomyPath, ['Ciências Naturais', OLD_TOPIC]);
    assert.deepEqual(await rollbackSnapshot(prisma, snapshot), { restored: 0, alreadyRestored: 2 });
  } finally {
    await cleanup([a.id, b.id]);
  }
});

test('uma questão fora do estado exportado bloqueia o lote inteiro sem alterar nada', { skip: !canRun }, async () => {
  const a = await seed('Questão A de Física.');
  const b = await seed('Questão B de Física.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-fisica-'));
  try {
    await prisma.questionBankItem.update({ where: { id: b.id }, data: { topic: 'Editado por outra pessoa' } });
    await assert.rejects(applyPlan(prisma, planFor([a, b]), dir), /bloqueadas.*classificação atual difere/);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.id } })).topic, OLD_TOPIC);
    assert.equal((await readdir(dir)).length, 0);
  } finally {
    await cleanup([a.id, b.id]);
  }
});

test('rollback recusa questão alterada depois da aplicação e não restaura nenhuma', { skip: !canRun }, async () => {
  const a = await seed('Questão C de Física.');
  const b = await seed('Questão D de Física.');
  const dir = await mkdtemp(join(tmpdir(), 'iff-fisica-'));
  try {
    const { snapshotPath } = await applyPlan(prisma, planFor([a, b]), dir);
    const snapshot = JSON.parse(await readFile(snapshotPath!, 'utf8')) as Snapshot;
    await prisma.questionBankItem.update({ where: { id: b.id }, data: { subsubtopic: 'Dinâmica' } });
    await assert.rejects(rollbackSnapshot(prisma, snapshot), /mudou depois da aplicação/);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.id } })).topic, 'Física');
  } finally {
    await cleanup([a.id, b.id]);
  }
});

test('plano adulterado é recusado', { skip: !canRun }, async () => {
  const a = await seed('Questão E de Física.');
  try {
    const plan = planFor([a]);
    plan.changes[0]!.proposed.subsubtopic = 'Dinâmica';
    await assert.rejects(previewPlan(prisma, plan), /sha256/);
  } finally {
    await cleanup([a.id]);
  }
});
