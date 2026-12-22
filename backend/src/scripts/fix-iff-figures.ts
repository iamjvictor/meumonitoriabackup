import 'dotenv/config';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Prisma, PrismaClient } from '@prisma/client';
import { computeQuestionContentHash } from '../modules/question-bank/services/question-bank-content.service.js';

// Correção de figuras, enunciados e alternativas das questões do IFF (plano.json gerado por
// scripts/iff-reextracao-figuras/montar.py a partir da conferência contra o PDF original).
// - Padrão: prévia em transação READ ONLY; não grava nada nem envia imagens.
// - --apply: confere os arquivos locais, grava snapshot antes de qualquer escrita, envia ao bucket só as imagens
//   que faltam (sem upsert, sem apagar as antigas), e numa transação atualiza question_bank_items,
//   question_bank_item_images e as cópias em monitores, com trava otimista por impressão digital dos campos.
//   content_hash e text_hash são recalculados com o assunto e o tópico atuais. Reexecução não muda nada.
// - --rollback <snapshot.json>: restaura os campos, as referências de imagem e as cópias; recusa tudo se algum
//   registro mudou depois da aplicação. Imagens no bucket não são apagadas.
//
//   npx tsx src/scripts/fix-iff-figures.ts --plan <plano.json> [--check-bucket]
//   npx tsx src/scripts/fix-iff-figures.ts --plan <plano.json> --apply [--out <pasta>]
//   npx tsx src/scripts/fix-iff-figures.ts --rollback <snapshot.json>

export type Alternative = { providerId: string | null; label: string; text: string; isCorrect: boolean; html: string };
export type Fields = {
  statement_html: string;
  statement_text: string;
  alternatives: Alternative[];
  image_urls: string[];
  correct_answer: string;
};
export type ImageRow = { public_url: string; position: number; source_page: number | null };
export type FigurePlanChange = {
  id: string;
  pid: string;
  situacao: 'corrigida';
  lock: { updatedAt: string; fingerprint: string };
  subject: string;
  topic: string | null;
  before: Fields;
  after: Fields;
  uploads: Array<{ key: string; sha256: string; arquivo: string }>;
  imagesBefore: ImageRow[];
  imagesAfter: ImageRow[];
};
export type FigurePlan = { digest: string; bucket: string; baseUrl: string; changes: FigurePlanChange[] };

/** Acesso ao bucket. `sha256` devolve o hash do objeto publicado ou null se não existe. */
export interface FigureStorage {
  sha256(key: string): Promise<string | null>;
  upload(key: string, bytes: Buffer, contentType: string): Promise<void>;
}

type ItemRow = {
  id: string;
  providerQuestionId: string;
  subject: string;
  topic: string | null;
  statementHtml: string;
  statementText: string;
  alternatives: unknown;
  imageUrls: unknown;
  correctAnswer: string;
  contentHash: string;
  rawPayload: unknown;
};
type CopyRow = {
  id: string;
  topicId: string | null;
  text: string;
  alternatives: unknown;
  correctAnswer: string | null;
  textHash: string;
  metadata: unknown;
};

export type ItemPreview = {
  id: string;
  pid: string;
  action: 'apply' | 'already-applied' | 'blocked';
  reason?: string;
  copies: Array<{ id: string; action: 'align' | 'already-aligned' | 'blocked'; reason?: string }>;
  imagesRowsAligned: boolean | null;
};
export type UploadPreview = { key: string; arquivo: string; action: 'upload' | 'present' | 'not-checked' | 'blocked'; reason?: string };
export type FigurePreview = { items: ItemPreview[]; uploads: UploadPreview[]; imagesTable: boolean; blocked: number };

export type SnapshotItem = {
  id: string;
  pid: string;
  fields: Fields;
  contentHash: string;
  rawPayload: unknown;
  images: ImageRow[] | null;
  copies: Array<{ id: string; text: string; alternatives: unknown; textHash: string; metadata: unknown }>;
  afterFingerprint: string;
};
export type FigureSnapshot = { kind: 'iff-figuras'; createdAt: string; planDigest: string; items: SnapshotItem[] };

// Leituras são em lote; as escritas seguem uma por registro, por isso o limite é largo (banco remoto).
const TX = { timeout: 900_000, maxWait: 30_000 } as const;
const ITEM_SELECT = {
  id: true, providerQuestionId: true, subject: true, topic: true, statementHtml: true, statementText: true,
  alternatives: true, imageUrls: true, correctAnswer: true, contentHash: true, rawPayload: true,
} as const;
const COPY_SELECT = { id: true, topicId: true, text: true, alternatives: true, correctAnswer: true, textHash: true, metadata: true } as const;

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]));
  }
  return value;
}
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

/** Igual a fingerprint() de montar.py. */
export function fingerprint(f: Fields) {
  return sha(JSON.stringify(sortKeys({
    statementHtml: f.statement_html, statementText: f.statement_text, alternatives: f.alternatives,
    imageUrls: f.image_urls, correctAnswer: f.correct_answer,
  })));
}
/** Igual a plan_digest() de montar.py. */
export function figurePlanDigest(changes: FigurePlanChange[]) {
  return sha(JSON.stringify(sortKeys(changes)));
}

function fieldsOf(row: ItemRow): Fields {
  return {
    statement_html: row.statementHtml, statement_text: row.statementText, alternatives: row.alternatives as Alternative[],
    image_urls: row.imageUrls as string[], correct_answer: row.correctAnswer,
  };
}
function itemHash(row: { subject: string; topic: string | null; providerQuestionId: string }, f: Fields) {
  return computeQuestionContentHash({
    provider: 'MANUAL', providerQuestionId: row.providerQuestionId, subject: row.subject, topic: row.topic,
    statementText: f.statement_text, alternatives: f.alternatives.map(({ label, text }) => ({ label, text })), correctAnswer: f.correct_answer,
  });
}
function copyTarget(row: ItemRow, f: Fields) {
  const alternatives = f.alternatives.map(({ label, text }) => ({ label: label.trim(), text: text.trim() }));
  const text = f.statement_text.trim();
  const textHash = computeQuestionContentHash({
    provider: 'MANUAL', providerQuestionId: row.providerQuestionId, subject: row.subject, topic: row.topic,
    statementText: text, alternatives, correctAnswer: f.correct_answer.trim().toUpperCase(),
  });
  return { text, alternatives, textHash };
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
const asRecord = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
function copyMatches(copy: CopyRow, row: ItemRow, f: Fields) {
  const t = copyTarget(row, f);
  const m = asRecord(copy.metadata);
  return copy.text === t.text && sameJson(copy.alternatives, t.alternatives)
    && sameJson(m.imageUrls ?? null, f.image_urls) && (m.statementHtml ?? null) === f.statement_html;
}
function copyMatchesContent(copy: CopyRow, f: Fields) {
  const alternatives = f.alternatives.map(({ label, text }) => ({ label: label.trim(), text: text.trim() }));
  return copy.text === f.statement_text.trim() && sameJson(copy.alternatives, alternatives);
}

async function imagesTableExists(tx: Prisma.TransactionClient) {
  const r = await tx.$queryRaw<Array<{ t: string | null }>>`select to_regclass('public.question_bank_item_images')::text as t`;
  return Boolean(r[0]?.t);
}
async function writeImages(tx: Prisma.TransactionClient, id: string, rows: ImageRow[]) {
  await tx.$executeRaw`delete from public.question_bank_item_images where question_bank_item_id = ${id}::uuid`;
  for (const r of rows) {
    await tx.$executeRaw`insert into public.question_bank_item_images (question_bank_item_id, public_url, position, source_page) values (${id}::uuid, ${r.public_url}, ${r.position}, ${r.source_page})`;
  }
}
/** Leitura em lote (uma consulta por tabela), para caber na transação mesmo com o banco remoto. */
type State = { rows: Map<string, ItemRow>; copies: Map<string, CopyRow[]>; images: Map<string, ImageRow[]> | null };
async function loadState(tx: Prisma.TransactionClient, ids: string[], hasImages: boolean, lock = false): Promise<State> {
  if (lock && ids.length) await tx.$queryRaw`select id from public.question_bank_items where id = any(${ids}::uuid[]) order by id for update`;
  const rows = new Map(((await tx.questionBankItem.findMany({ where: { id: { in: ids } }, select: ITEM_SELECT })) as ItemRow[]).map((r) => [r.id, r]));
  const copies = new Map<string, CopyRow[]>(ids.map((id) => [id, []]));
  const copyRows = (await tx.question.findMany({
    where: { questionBankItemId: { in: ids } }, select: { ...COPY_SELECT, questionBankItemId: true }, orderBy: { id: 'asc' },
  })) as Array<CopyRow & { questionBankItemId: string | null }>;
  for (const { questionBankItemId, ...c } of copyRows) copies.get(questionBankItemId!)?.push(c);
  let images: Map<string, ImageRow[]> | null = null;
  if (hasImages) {
    images = new Map(ids.map((id) => [id, [] as ImageRow[]]));
    const imgRows = ids.length ? await tx.$queryRaw<Array<ImageRow & { item_id: string }>>`
      select question_bank_item_id::text as item_id, public_url, position, source_page
      from public.question_bank_item_images where question_bank_item_id = any(${ids}::uuid[])
      order by question_bank_item_id, position` : [];
    for (const { item_id, ...r } of imgRows) images.get(item_id)?.push(r);
  }
  return { rows, copies, images };
}
const sameImages = (a: ImageRow[], b: ImageRow[]) =>
  a.length === b.length && a.every((r, i) => r.public_url === b[i]!.public_url && r.position === b[i]!.position && (r.source_page ?? null) === (b[i]!.source_page ?? null));

export function validatePlan(plan: FigurePlan) {
  if (!plan || !Array.isArray(plan.changes)) throw new Error('Plano inválido.');
  if (figurePlanDigest(plan.changes) !== plan.digest) throw new Error('Digest do plano não confere; o arquivo foi alterado depois de gerado.');
  const ids = new Set<string>();
  for (const c of plan.changes) {
    if (ids.has(c.id)) throw new Error(`Questão repetida no plano: ${c.pid}`);
    ids.add(c.id);
    if (c.situacao !== 'corrigida') throw new Error(`Mudança não aplicável: ${c.pid}`);
    if (c.after.correct_answer !== c.before.correct_answer) throw new Error(`O plano não pode mudar gabarito: ${c.pid}`);
    if (fingerprint(c.before) !== c.lock.fingerprint) throw new Error(`Trava inconsistente com o estado anterior: ${c.pid}`);
    if (c.after.image_urls.length !== c.imagesAfter.length) throw new Error(`Imagens inconsistentes: ${c.pid}`);
    const imgs = (c.after.statement_html.match(/<img\b/gi) ?? []).length;
    if (imgs !== c.after.image_urls.length) throw new Error(`HTML e image_urls divergem: ${c.pid}`);
    for (const a of c.after.alternatives) if (!a.text.trim()) throw new Error(`Alternativa vazia: ${c.pid}`);
    for (const u of c.uploads) if (!c.after.image_urls.includes(`${plan.baseUrl}/${plan.bucket}/${u.key}`)) throw new Error(`Upload sem uso: ${c.pid} ${u.key}`);
  }
}

async function previewInTx(tx: Prisma.TransactionClient, plan: FigurePlan): Promise<Omit<FigurePreview, 'uploads'>> {
  const hasImages = await imagesTableExists(tx);
  const items: ItemPreview[] = [];
  const state = await loadState(tx, plan.changes.map((c) => c.id), hasImages);
  // Colisões de text_hash: uma consulta para todos os tópicos e hashes-alvo.
  const targets = new Map<string, string>();
  for (const c of plan.changes) { const row = state.rows.get(c.id); if (row) targets.set(c.id, copyTarget(row, c.after).textHash); }
  const topicIds = [...new Set([...state.copies.values()].flat().map((q) => q.topicId).filter((t): t is string => Boolean(t)))];
  const others = topicIds.length ? ((await tx.question.findMany({
    where: { topicId: { in: topicIds }, textHash: { in: [...new Set(targets.values())] } }, select: { id: true, topicId: true, textHash: true },
  })) as Array<{ id: string; topicId: string | null; textHash: string }>) : [];
  for (const c of plan.changes) {
    const row = state.rows.get(c.id) ?? null;
    if (!row) { items.push({ id: c.id, pid: c.pid, action: 'blocked', reason: 'questão não encontrada', copies: [], imagesRowsAligned: null }); continue; }
    if (row.providerQuestionId !== c.pid) { items.push({ id: c.id, pid: c.pid, action: 'blocked', reason: 'identificador não confere', copies: [], imagesRowsAligned: null }); continue; }
    const fp = fingerprint(fieldsOf(row));
    let action: ItemPreview['action'];
    let reason: string | undefined;
    if (fp === fingerprint(c.after)) action = 'already-applied';
    else if (fp === c.lock.fingerprint) action = 'apply';
    else { action = 'blocked'; reason = 'registro mudou desde a leitura'; }
    const imagesRowsAligned = state.images ? sameImages(state.images.get(c.id) ?? [], c.imagesAfter) : null;
    const copies: ItemPreview['copies'] = [];
    if (action !== 'blocked') {
      const target = copyTarget(row, c.after);
      for (const copy of state.copies.get(c.id) ?? []) {
        if (copyMatches(copy, row, c.after)) { copies.push({ id: copy.id, action: 'already-aligned' }); continue; }
        if (!copyMatchesContent(copy, c.before) && !copyMatchesContent(copy, c.after)) {
          copies.push({ id: copy.id, action: 'blocked', reason: 'cópia no monitor foi editada; não sobrescrevo' }); continue;
        }
        if (copy.topicId) {
          const clash = others.find((o) => o.topicId === copy.topicId && o.textHash === target.textHash && o.id !== copy.id);
          if (clash) { copies.push({ id: copy.id, action: 'blocked', reason: 'colisão de text_hash no tópico' }); continue; }
        }
        copies.push({ id: copy.id, action: 'align' });
      }
    }
    items.push({ id: c.id, pid: c.pid, action, reason, copies, imagesRowsAligned });
  }
  const blocked = items.filter((i) => i.action === 'blocked').length + items.reduce((n, i) => n + i.copies.filter((c) => c.action === 'blocked').length, 0);
  return { items, imagesTable: hasImages, blocked };
}

async function checkUploads(plan: FigurePlan, planDir: string, storage: FigureStorage | null): Promise<UploadPreview[]> {
  const out: UploadPreview[] = [];
  for (const c of plan.changes) {
    for (const u of c.uploads) {
      let bytes: Buffer;
      try { bytes = await readFile(join(planDir, u.arquivo)); } catch { out.push({ key: u.key, arquivo: u.arquivo, action: 'blocked', reason: 'arquivo local ausente' }); continue; }
      if (sha(bytes) !== u.sha256) { out.push({ key: u.key, arquivo: u.arquivo, action: 'blocked', reason: 'arquivo local difere do plano' }); continue; }
      if (!storage) { out.push({ key: u.key, arquivo: u.arquivo, action: 'not-checked' }); continue; }
      const remote = await storage.sha256(u.key);
      if (remote === null) out.push({ key: u.key, arquivo: u.arquivo, action: 'upload' });
      else if (remote === u.sha256) out.push({ key: u.key, arquivo: u.arquivo, action: 'present' });
      else out.push({ key: u.key, arquivo: u.arquivo, action: 'blocked', reason: 'objeto no bucket difere do recorte' });
    }
  }
  return out;
}

export async function previewFigurePlan(client: PrismaClient, plan: FigurePlan, planDir: string, storage: FigureStorage | null = null): Promise<FigurePreview> {
  validatePlan(plan);
  const db = await client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    return previewInTx(tx, plan);
  }, TX);
  const uploads = await checkUploads(plan, planDir, storage);
  return { ...db, uploads, blocked: db.blocked + uploads.filter((u) => u.action === 'blocked').length };
}

async function atomicWrite(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, content);
  await rename(tmp, path);
}

export async function applyFigurePlan(client: PrismaClient, plan: FigurePlan, planDir: string, outDir: string, storage: FigureStorage) {
  const preview = await previewFigurePlan(client, plan, planDir, storage);
  if (preview.blocked) {
    throw new Error(`Aplicação recusada: ${preview.blocked} bloqueio(s). ${JSON.stringify([
      ...preview.items.filter((i) => i.action === 'blocked').map((i) => ({ pid: i.pid, reason: i.reason })),
      ...preview.items.flatMap((i) => i.copies.filter((c) => c.action === 'blocked').map((c) => ({ pid: i.pid, copy: c.id, reason: c.reason }))),
      ...preview.uploads.filter((u) => u.action === 'blocked'),
    ])}`);
  }
  const pending = preview.items.filter((i) => i.action === 'apply' || i.imagesRowsAligned === false || i.copies.some((c) => c.action === 'align'));
  if (!pending.length && !preview.uploads.some((u) => u.action === 'upload')) {
    return { snapshot: null, applied: 0, alreadyApplied: preview.items.length, copiesAligned: 0, uploaded: 0, imagesRowsWritten: 0 };
  }
  // Snapshot antes de qualquer escrita (banco ou bucket).
  const byId = new Map(plan.changes.map((c) => [c.id, c]));
  const snapshot: FigureSnapshot = await client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const items: SnapshotItem[] = [];
    const state = await loadState(tx, pending.map((p) => p.id), preview.imagesTable);
    for (const p of pending) {
      const row = state.rows.get(p.id);
      if (!row) throw new Error(`Questão sumiu antes do snapshot: ${p.pid}`);
      const copies = state.copies.get(p.id) ?? [];
      items.push({
        id: row.id, pid: row.providerQuestionId, fields: fieldsOf(row), contentHash: row.contentHash, rawPayload: row.rawPayload,
        images: state.images ? state.images.get(row.id) ?? [] : null,
        copies: copies.map((c) => ({ id: c.id, text: c.text, alternatives: c.alternatives, textHash: c.textHash, metadata: c.metadata })),
        afterFingerprint: fingerprint(byId.get(p.id)!.after),
      });
    }
    return { kind: 'iff-figuras', createdAt: new Date().toISOString(), planDigest: plan.digest, items } as FigureSnapshot;
  }, TX);
  const snapshotPath = join(outDir, `snapshot-antes-iff-figuras-${snapshot.createdAt.replace(/[:.]/g, '-')}.json`);
  await atomicWrite(snapshotPath, JSON.stringify(snapshot, null, 1));

  let uploaded = 0;
  for (const c of plan.changes) {
    for (const u of c.uploads) {
      if ((await storage.sha256(u.key)) === u.sha256) continue;
      await storage.upload(u.key, await readFile(join(planDir, u.arquivo)), 'image/png');
      if ((await storage.sha256(u.key)) !== u.sha256) throw new Error(`Falha ao conferir imagem enviada ${u.key}; banco não alterado.`);
      uploaded++;
    }
  }

  const result = await client.$transaction(async (tx) => {
    let applied = 0, copiesAligned = 0, imagesRowsWritten = 0;
    const state = await loadState(tx, pending.map((p) => p.id), preview.imagesTable, true);
    for (const p of pending) {
      const c = byId.get(p.id)!;
      const row = state.rows.get(c.id);
      if (!row) throw new Error(`Questão sumiu durante a aplicação: ${c.pid}`);
      const fp = fingerprint(fieldsOf(row));
      if (fp !== c.lock.fingerprint && fp !== fingerprint(c.after)) throw new Error(`Registro mudou durante a aplicação: ${c.pid}`);
      if (fp === c.lock.fingerprint) {
        await tx.questionBankItem.update({
          where: { id: c.id },
          data: {
            statementHtml: c.after.statement_html, statementText: c.after.statement_text,
            alternatives: c.after.alternatives as unknown as Prisma.InputJsonValue, imageUrls: c.after.image_urls,
            contentHash: itemHash(row, c.after),
            rawPayload: { ...asRecord(row.rawPayload), posicao_imagens_necessita_revisao: false, reextracao_figuras: '2026-12-22' },
          },
        });
        applied++;
      }
      if (state.images && !sameImages(state.images.get(c.id) ?? [], c.imagesAfter)) {
        await writeImages(tx, c.id, c.imagesAfter);
        imagesRowsWritten++;
      }
      const target = copyTarget(row, c.after);
      for (const copy of state.copies.get(c.id) ?? []) {
        if (copyMatches(copy, row, c.after)) continue;
        if (!copyMatchesContent(copy, c.before) && !copyMatchesContent(copy, c.after)) throw new Error(`Cópia editada durante a aplicação: ${copy.id}`);
        await tx.question.update({
          where: { id: copy.id },
          data: {
            text: target.text, alternatives: target.alternatives, textHash: target.textHash,
            metadata: { ...asRecord(copy.metadata), statementHtml: c.after.statement_html, imageUrls: c.after.image_urls } as Prisma.InputJsonValue,
          },
        });
        copiesAligned++;
      }
    }
    return { applied, copiesAligned, imagesRowsWritten };
  }, TX);
  return { snapshot: snapshotPath, alreadyApplied: preview.items.length - result.applied, uploaded, ...result };
}

export async function rollbackFigureSnapshot(client: PrismaClient, snapshot: FigureSnapshot) {
  if (snapshot?.kind !== 'iff-figuras' || !Array.isArray(snapshot.items)) throw new Error('Snapshot inválido.');
  return client.$transaction(async (tx) => {
    const hasImages = await imagesTableExists(tx);
    let restored = 0, alreadyRestored = 0, copiesRestored = 0;
    const state = await loadState(tx, snapshot.items.map((s) => s.id), hasImages, true);
    const rows = new Map<string, ItemRow>();
    for (const s of snapshot.items) {
      const row = state.rows.get(s.id);
      if (!row) throw new Error(`Reversão recusada: questão ${s.pid} não existe mais.`);
      const fp = fingerprint(fieldsOf(row));
      if (fp !== s.afterFingerprint && fp !== fingerprint(s.fields)) throw new Error(`Reversão recusada: ${s.pid} mudou depois da aplicação.`);
      rows.set(s.id, row);
    }
    const currentCopies = new Map([...state.copies.values()].flat().map((c) => [c.id, c]));
    for (const s of snapshot.items) {
      const row = rows.get(s.id)!;
      if (fingerprint(fieldsOf(row)) === fingerprint(s.fields) && row.contentHash === s.contentHash) alreadyRestored++;
      else {
        await tx.questionBankItem.update({
          where: { id: s.id },
          data: {
            statementHtml: s.fields.statement_html, statementText: s.fields.statement_text,
            alternatives: s.fields.alternatives as unknown as Prisma.InputJsonValue, imageUrls: s.fields.image_urls,
            contentHash: s.contentHash, rawPayload: s.rawPayload as Prisma.InputJsonValue,
          },
        });
        restored++;
      }
      if (state.images && s.images && !sameImages(state.images.get(s.id) ?? [], s.images)) await writeImages(tx, s.id, s.images);
      for (const c of s.copies) {
        const cur = currentCopies.get(c.id) ?? ((await tx.question.findUnique({ where: { id: c.id }, select: COPY_SELECT })) as CopyRow | null);
        if (!cur) continue;
        if (cur.text === c.text && sameJson(cur.alternatives, c.alternatives) && cur.textHash === c.textHash && sameJson(cur.metadata, c.metadata)) continue;
        await tx.question.update({
          where: { id: c.id },
          data: { text: c.text, alternatives: c.alternatives as Prisma.InputJsonValue, textHash: c.textHash, metadata: c.metadata as Prisma.InputJsonValue },
        });
        copiesRestored++;
      }
    }
    return { restored, alreadyRestored, copiesRestored };
  }, TX);
}

/** Bucket público do Supabase. Leitura pela URL pública; envio só com --apply e sem upsert. */
export async function supabaseStorage(plan: FigurePlan, allowWrite: boolean): Promise<FigureStorage> {
  const { createClient } = await import('@supabase/supabase-js');
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const client = allowWrite ? (url && key ? createClient(url, key, { auth: { persistSession: false } }) : null) : null;
  if (allowWrite && !client) throw new Error('Credenciais do bucket ausentes.');
  return {
    async sha256(k) {
      const res = await fetch(`${plan.baseUrl}/${plan.bucket}/${k}`);
      if (res.status === 404 || res.status === 400) return null;
      if (!res.ok) throw new Error(`Bucket respondeu ${res.status} para ${k}`);
      return sha(Buffer.from(await res.arrayBuffer()));
    },
    async upload(k, bytes, contentType) {
      if (!client) throw new Error('Envio ao bucket não permitido na prévia.');
      const up = await client.storage.from(plan.bucket).upload(k, bytes, { contentType, upsert: false });
      if (up.error && !/already exists|duplicate/i.test(up.error.message)) throw new Error(`Falha no upload ${k}: ${up.error.message}`);
    },
  };
}

function argValue(name: string) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const { prisma } = await import('../lib/prisma.js');
  try {
    const rollbackPath = argValue('--rollback');
    if (rollbackPath) {
      const snapshot = JSON.parse(await readFile(rollbackPath, 'utf8')) as FigureSnapshot;
      console.log(JSON.stringify({ event: 'iff_figures_rollback', ...(await rollbackFigureSnapshot(prisma, snapshot)) }));
      return;
    }
    const planPath = argValue('--plan');
    if (!planPath) throw new Error('Informe --plan <plano.json> ou --rollback <snapshot.json>.');
    const plan = JSON.parse(await readFile(planPath, 'utf8')) as FigurePlan;
    const planDir = dirname(resolve(planPath));
    if (!process.argv.includes('--apply')) {
      const storage = process.argv.includes('--check-bucket') ? await supabaseStorage(plan, false) : null;
      const p = await previewFigurePlan(prisma, plan, planDir, storage);
      const count = <T extends { action: string }>(xs: T[]) => xs.reduce<Record<string, number>>((a, x) => ({ ...a, [x.action]: (a[x.action] ?? 0) + 1 }), {});
      console.log(JSON.stringify({
        event: 'iff_figures_preview', mode: 'read-only', total: p.items.length, items: count(p.items),
        copies: count(p.items.flatMap((i) => i.copies)), uploads: count(p.uploads), imagesTable: p.imagesTable,
        imagesRowsToWrite: p.items.filter((i) => i.imagesRowsAligned === false).length, blocked: p.blocked,
        blockedItems: [
          ...p.items.filter((i) => i.action === 'blocked').map((i) => ({ pid: i.pid, reason: i.reason })),
          ...p.items.flatMap((i) => i.copies.filter((c) => c.action === 'blocked').map((c) => ({ pid: i.pid, copy: c.id, reason: c.reason }))),
          ...p.uploads.filter((u) => u.action === 'blocked'),
        ],
      }));
      return;
    }
    const outDir = argValue('--out') ?? planDir;
    const storage = await supabaseStorage(plan, true);
    console.log(JSON.stringify({ event: 'iff_figures_apply', ...(await applyFigurePlan(prisma, plan, planDir, outDir, storage)) }));
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
