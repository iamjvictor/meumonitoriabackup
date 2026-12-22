import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { computeQuestionContentHash } from '../../modules/question-bank/services/question-bank-content.service.js';
import {
  applyFigurePlan, figurePlanDigest, fingerprint, previewFigurePlan, rollbackFigureSnapshot,
  type Alternative, type Fields, type FigurePlan, type FigurePlanChange, type FigureSnapshot, type FigureStorage,
} from '../fix-iff-figures.js';

// Só roda no banco descartável de teste (nunca em hmg/prod).
const databaseUrl = process.env.DATABASE_URL ?? '';
const canRun = databaseUrl.includes('mm_asaas_flow_test');
const BASE = 'https://exemplo.supabase.co/storage/v1/object/public';
const BUCKET = 'question_images';
const SUBJECT = 'Matemática';
const TOPIC = 'Geometria';
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

const ctx = { teacherId: '', monitorId: '', subjectId: '', topicId: '' };

before(async () => {
  if (!canRun) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS public.question_bank_item_images (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    question_bank_item_id uuid NOT NULL REFERENCES public.question_bank_items(id) ON DELETE CASCADE,
    public_url text NOT NULL CHECK (public_url ~ '^https?://'),
    position integer NOT NULL CHECK (position > 0),
    source_page integer CHECK (source_page > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (question_bank_item_id, position))`);
  ctx.teacherId = randomUUID(); ctx.monitorId = randomUUID(); ctx.subjectId = randomUUID(); ctx.topicId = randomUUID();
  const tag = ctx.teacherId.slice(0, 8);
  await prisma.$executeRaw`insert into teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at)
    values (${ctx.teacherId}::uuid, ${randomUUID()}::uuid, 'Professor Teste', ${`teste-${tag}@exemplo.test`}, ${`teste-${tag}`}, 'Matemática', ${`teste-${tag}`}, now(), now())`;
  await prisma.$executeRaw`insert into monitors (id, teacher_id, name, updated_at) values (${ctx.monitorId}::uuid, ${ctx.teacherId}::uuid, 'Monitor teste', now())`;
  await prisma.$executeRaw`insert into monitor_subjects (id, monitor_id, name, position, updated_at) values (${ctx.subjectId}::uuid, ${ctx.monitorId}::uuid, 'Matemática', 1, now())`;
  await prisma.$executeRaw`insert into monitor_topics (id, subject_id, name, position, updated_at) values (${ctx.topicId}::uuid, ${ctx.subjectId}::uuid, 'Geometria', 1, now())`;
});

after(async () => {
  if (canRun && ctx.teacherId) await prisma.$executeRaw`delete from teachers where id = ${ctx.teacherId}::uuid`;
  await prisma.$disconnect();
});

const alt = (label: string, text: string, correct: string, html?: string): Alternative =>
  ({ providerId: null, label, text, isCorrect: label === correct, html: html ?? `<p>${text}</p>` });

function hashOf(pid: string, f: Fields) {
  return computeQuestionContentHash({
    provider: 'MANUAL', providerQuestionId: pid, subject: SUBJECT, topic: TOPIC, statementText: f.statement_text.trim(),
    alternatives: f.alternatives.map(({ label, text }) => ({ label: label.trim(), text: text.trim() })), correctAnswer: f.correct_answer,
  });
}

/** Questão "como em produção": texto com rótulo vazado, sem figura; uma cópia num monitor. */
async function seed(n: number) {
  const pid = `iff-teste-${randomUUID()}`;
  const beforeFields: Fields = {
    statement_html: `<p>Observe a figura. Qual é a área do triângulo ${n}? polígonos escala</p>`,
    statement_text: `Observe a figura. Qual é a área do triângulo ${n}? polígonos escala`,
    alternatives: ['A', 'B', 'C', 'D', 'E'].map((l, i) => alt(l, `${(i + 1) * 10} cm²`, 'C')),
    image_urls: [], correct_answer: 'C',
  };
  const item = await prisma.questionBankItem.create({ data: {
    provider: 'MANUAL', providerQuestionId: pid, examType: 'PROCESSO_SELETIVO', examName: 'IFF - Processo Seletivo 2014 - Cursos Técnicos',
    institution: 'Instituto Federal Fluminense', examYear: 2014, subject: SUBJECT, topic: TOPIC, taxonomyPath: [SUBJECT, TOPIC],
    statementHtml: beforeFields.statement_html, statementText: beforeFields.statement_text, alternatives: beforeFields.alternatives,
    correctAnswer: 'C', imageUrls: [], rawPayload: { numero: n }, contentHash: hashOf(pid, beforeFields), sourceFetchedAt: new Date(),
  } });
  const copy = await prisma.question.create({ data: {
    questionBankItemId: item.id, teacherId: ctx.teacherId, monitorId: ctx.monitorId, subjectId: ctx.subjectId, topicId: ctx.topicId,
    text: beforeFields.statement_text, alternatives: beforeFields.alternatives.map(({ label, text }) => ({ label, text })), correctAnswer: 'C',
    textHash: hashOf(pid, beforeFields), sourceKey: `teste:${pid}`, metadata: { origem: 'banco', imageUrls: [], statementHtml: beforeFields.statement_html },
    status: 'APPROVED',
  } });
  return { item, copy, pid, beforeFields };
}

async function fixture(rows: Array<Awaited<ReturnType<typeof seed>>>) {
  const dir = await mkdtemp(join(tmpdir(), 'iff-figuras-'));
  await mkdir(join(dir, 'figuras'));
  const changes: FigurePlanChange[] = [];
  for (const r of rows) {
    const png = Buffer.from(`png-falso-${r.pid}`);
    const digest = sha(png);
    const key = `iff/2014/q01/${digest}.png`;
    const url = `${BASE}/${BUCKET}/${key}`;
    await writeFile(join(dir, 'figuras', `${r.pid}-1.png`), png);
    const st = `Observe a figura.\n\nQual é a área do triângulo ${(r.item.rawPayload as { numero: number }).numero}?`;
    const afterFields: Fields = {
      statement_html: `<p>Observe a figura.</p><p><img src="${url}"></p><p>Qual é a área do triângulo ${(r.item.rawPayload as { numero: number }).numero}?</p>`,
      statement_text: st, alternatives: r.beforeFields.alternatives, image_urls: [url], correct_answer: 'C',
    };
    changes.push({
      id: r.item.id, pid: r.pid, situacao: 'corrigida', lock: { updatedAt: r.item.updatedAt.toISOString(), fingerprint: fingerprint(r.beforeFields) },
      subject: SUBJECT, topic: TOPIC, before: r.beforeFields, after: afterFields,
      uploads: [{ key, sha256: digest, arquivo: `figuras/${r.pid}-1.png` }], imagesBefore: [], imagesAfter: [{ public_url: url, position: 1, source_page: 120 }],
    });
  }
  const plan: FigurePlan = { digest: figurePlanDigest(changes), bucket: BUCKET, baseUrl: BASE, changes };
  return { dir, plan };
}

function memoryStorage() {
  const objects = new Map<string, Buffer>();
  const storage: FigureStorage & { uploads: string[] } = {
    uploads: [],
    async sha256(key) { const b = objects.get(key); return b ? sha(b) : null; },
    async upload(key, bytes) { if (objects.has(key)) throw new Error('já existe'); objects.set(key, bytes); storage.uploads.push(key); },
  };
  return { storage, objects };
}

const images = (id: string) => prisma.$queryRaw<Array<{ public_url: string; position: number }>>`select public_url, position from question_bank_item_images where question_bank_item_id = ${id}::uuid order by position`;
async function cleanup(ids: string[]) {
  await prisma.question.deleteMany({ where: { questionBankItemId: { in: ids } } });
  await prisma.questionBankItem.deleteMany({ where: { id: { in: ids } } });
}

test('prévia não grava; aplicação envia, atualiza item, imagens e cópia; segunda execução não muda nada; rollback restaura', { skip: !canRun }, async () => {
  const a = await seed(1); const b = await seed(2);
  const { dir, plan } = await fixture([a, b]);
  const out = join(dir, 'saida');
  const { storage, objects } = memoryStorage();
  try {
    const preview = await previewFigurePlan(prisma, plan, dir, storage);
    assert.deepEqual(preview.items.map((i) => i.action), ['apply', 'apply']);
    assert.deepEqual(preview.items.map((i) => i.copies.map((c) => c.action)), [['align'], ['align']]);
    assert.deepEqual(preview.uploads.map((u) => u.action), ['upload', 'upload']);
    assert.equal(preview.blocked, 0);
    assert.equal(objects.size, 0);
    const untouched = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.item.id } });
    assert.equal(untouched.statementText, a.beforeFields.statement_text);
    assert.equal(untouched.updatedAt.getTime(), a.item.updatedAt.getTime());

    const first = await applyFigurePlan(prisma, plan, dir, out, storage);
    assert.equal(first.applied, 2); assert.equal(first.uploaded, 2); assert.equal(first.copiesAligned, 2); assert.equal(first.imagesRowsWritten, 2);
    assert.ok(first.snapshot);
    const item = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.item.id } });
    const target = plan.changes[0]!.after;
    assert.equal(item.statementText, target.statement_text);
    assert.deepEqual(item.imageUrls, target.image_urls);
    assert.equal(item.correctAnswer, 'C');
    assert.equal(item.topic, TOPIC);
    assert.equal(item.contentHash, hashOf(a.pid, target));
    assert.deepEqual((await images(a.item.id)).map((r) => r.public_url), target.image_urls);
    const copy = await prisma.question.findUniqueOrThrow({ where: { id: a.copy.id } });
    assert.equal(copy.text, target.statement_text);
    assert.equal(copy.textHash, hashOf(a.pid, target));
    assert.deepEqual((copy.metadata as Record<string, unknown>).imageUrls, target.image_urls);
    assert.equal((copy.metadata as Record<string, unknown>).origem, 'banco');

    const second = await applyFigurePlan(prisma, plan, dir, out, storage);
    assert.deepEqual([second.applied, second.uploaded, second.copiesAligned, second.snapshot], [0, 0, 0, null]);
    assert.equal((await readdir(out)).length, 1);
    assert.equal(storage.uploads.length, 2);

    const snapshot = JSON.parse(await readFile(first.snapshot!, 'utf8')) as FigureSnapshot;
    assert.deepEqual(await rollbackFigureSnapshot(prisma, snapshot), { restored: 2, alreadyRestored: 0, copiesRestored: 2 });
    const restored = await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.item.id } });
    assert.deepEqual([restored.statementText, restored.contentHash, restored.imageUrls], [a.beforeFields.statement_text, a.item.contentHash, []]);
    assert.deepEqual(restored.rawPayload, { numero: 1 });
    assert.equal((await images(a.item.id)).length, 0);
    const copyBack = await prisma.question.findUniqueOrThrow({ where: { id: a.copy.id } });
    assert.deepEqual([copyBack.text, copyBack.textHash], [a.copy.text, a.copy.textHash]);
    assert.deepEqual(await rollbackFigureSnapshot(prisma, snapshot), { restored: 0, alreadyRestored: 2, copiesRestored: 0 });
    assert.equal(objects.size, 2, 'imagens no bucket não são apagadas');
  } finally {
    await cleanup([a.item.id, b.item.id]);
  }
});

test('registro alterado depois da leitura bloqueia o lote inteiro, sem snapshot e sem envio', { skip: !canRun }, async () => {
  const a = await seed(3); const b = await seed(4);
  const { dir, plan } = await fixture([a, b]);
  const { storage, objects } = memoryStorage();
  try {
    await prisma.questionBankItem.update({ where: { id: b.item.id }, data: { statementText: 'Editado por outra pessoa' } });
    await assert.rejects(applyFigurePlan(prisma, plan, dir, join(dir, 'saida'), storage), /recusada.*mudou desde a leitura/);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.item.id } })).statementText, a.beforeFields.statement_text);
    assert.equal(objects.size, 0);
    await assert.rejects(readdir(join(dir, 'saida')));
  } finally {
    await cleanup([a.item.id, b.item.id]);
  }
});

test('cópia editada no monitor bloqueia em vez de sobrescrever', { skip: !canRun }, async () => {
  const a = await seed(5);
  const { dir, plan } = await fixture([a]);
  const { storage } = memoryStorage();
  try {
    await prisma.question.update({ where: { id: a.copy.id }, data: { text: 'Texto ajustado pelo professor' } });
    const preview = await previewFigurePlan(prisma, plan, dir, storage);
    assert.equal(preview.items[0]!.copies[0]!.action, 'blocked');
    await assert.rejects(applyFigurePlan(prisma, plan, dir, join(dir, 'saida'), storage), /cópia no monitor foi editada/);
  } finally {
    await cleanup([a.item.id]);
  }
});

test('rollback recusa questão alterada depois da aplicação e não restaura nenhuma', { skip: !canRun }, async () => {
  const a = await seed(6); const b = await seed(7);
  const { dir, plan } = await fixture([a, b]);
  const { storage } = memoryStorage();
  try {
    const { snapshot } = await applyFigurePlan(prisma, plan, dir, join(dir, 'saida'), storage);
    const snap = JSON.parse(await readFile(snapshot!, 'utf8')) as FigureSnapshot;
    await prisma.questionBankItem.update({ where: { id: b.item.id }, data: { statementText: 'Outra edição' } });
    await assert.rejects(rollbackFigureSnapshot(prisma, snap), /mudou depois da aplicação/);
    assert.equal((await prisma.questionBankItem.findUniqueOrThrow({ where: { id: a.item.id } })).statementText, plan.changes[0]!.after.statement_text);
  } finally {
    await cleanup([a.item.id, b.item.id]);
  }
});

test('plano adulterado, arquivo local trocado ou objeto divergente no bucket são recusados', { skip: !canRun }, async () => {
  const a = await seed(8);
  const { dir, plan } = await fixture([a]);
  try {
    const tampered = structuredClone(plan);
    tampered.changes[0]!.after.statement_text = 'Outro texto';
    await assert.rejects(previewFigurePlan(prisma, tampered, dir), /Digest/);
    const answer = structuredClone(plan);
    answer.changes[0]!.after.correct_answer = 'A';
    answer.digest = figurePlanDigest(answer.changes);
    await assert.rejects(previewFigurePlan(prisma, answer, dir), /gabarito/);

    const { storage, objects } = memoryStorage();
    objects.set(plan.changes[0]!.uploads[0]!.key, Buffer.from('objeto diferente já publicado'));
    const remote = await previewFigurePlan(prisma, plan, dir, storage);
    assert.equal(remote.uploads[0]!.action, 'blocked');
    await assert.rejects(applyFigurePlan(prisma, plan, dir, join(dir, 'saida'), storage), /objeto no bucket difere/);

    await writeFile(join(dir, plan.changes[0]!.uploads[0]!.arquivo), 'outro conteúdo');
    const p = await previewFigurePlan(prisma, plan, dir);
    assert.equal(p.uploads[0]!.action, 'blocked');
    assert.equal(p.blocked, 1);
  } finally {
    await cleanup([a.item.id]);
  }
});
