import 'dotenv/config';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Prisma, PrismaClient } from '@prisma/client';
import { computeQuestionContentHash } from '../modules/question-bank/services/question-bank-content.service.js';

// Aplica a reclassificação da Física do IFF gerada por scripts/iff-reclassificacao (plano-aplicacao.json).
// Modo padrão: prévia somente leitura. --apply grava um snapshot e só então altera, com trava otimista
// (estado esperado + updated_at + content_hash). Reexecutar é idempotente. --rollback <snapshot> restaura.
//
//   npx tsx src/scripts/reclassify-iff-physics.ts --plan <plano-aplicacao.json> [--out <pasta>] [--apply]
//   npx tsx src/scripts/reclassify-iff-physics.ts --rollback <snapshot.json>

export const INSTITUTION = 'Instituto Federal Fluminense';

export type Classification = { subject: string; topic: string | null; subtopic: string | null; subsubtopic: string | null; taxonomyPath: unknown };
export type PlanChange = {
  id: string;
  expected: { subject: string; topic: string | null; subtopic: string | null; subsubtopic: string | null; contentHash?: string | null };
  proposed: { subject: string; topic: string; subtopic: string; subsubtopic: string; taxonomyPath: string[] };
};
export type Plan = { source: string; sha256: string; changes: PlanChange[] };
type Row = Classification & {
  id: string; provider: string; providerQuestionId: string; institution: string | null; statementText: string;
  alternatives: unknown; correctAnswer: string; contentHash: string; updatedAt: Date;
};
export type SnapshotRow = Classification & { id: string; contentHash: string; updatedAtBefore: string; appliedContentHash: string; applied: Classification };
export type Snapshot = { planSha256: string; source: string; createdAt: string; rows: SnapshotRow[] };
type Client = PrismaClient | Prisma.TransactionClient;

const select = {
  id: true, provider: true, providerQuestionId: true, institution: true, subject: true, topic: true, subtopic: true,
  subsubtopic: true, taxonomyPath: true, statementText: true, alternatives: true, correctAnswer: true, contentHash: true, updatedAt: true,
} as const;

export function planDigest(changes: PlanChange[]) {
  return createHash('sha256').update(JSON.stringify(sortKeys(changes))).digest('hex');
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]));
  }
  return value;
}

export function hashFor(row: Row, classification: { subject: string; topic: string | null }) {
  const alternatives = (Array.isArray(row.alternatives) ? row.alternatives : []) as Array<{ label?: string; text?: string }>;
  return computeQuestionContentHash({
    provider: row.provider,
    providerQuestionId: row.providerQuestionId,
    subject: classification.subject,
    topic: classification.topic,
    statementText: row.statementText,
    alternatives: alternatives.map((alternative) => ({ label: String(alternative.label ?? ''), text: String(alternative.text ?? '') })),
    correctAnswer: row.correctAnswer,
  });
}

export function sameClassification(left: Classification, right: Classification) {
  return left.subject === right.subject && left.topic === right.topic && left.subtopic === right.subtopic
    && left.subsubtopic === right.subsubtopic && JSON.stringify(left.taxonomyPath) === JSON.stringify(right.taxonomyPath);
}

export type PreviewItem = { id: string; action: 'apply' | 'already-applied' | 'blocked'; reason?: string; row?: Row; change: PlanChange };

/** Prévia somente leitura: classifica cada mudança em aplicar, já aplicada ou bloqueada (com motivo). */
export async function previewPlan(client: Client, plan: Plan): Promise<PreviewItem[]> {
  if (planDigest(plan.changes) !== plan.sha256) throw new Error('Plano alterado: o sha256 não confere.');
  const ids = plan.changes.map((change) => change.id);
  if (new Set(ids).size !== ids.length) throw new Error('Plano com questão repetida.');
  const rows = await client.questionBankItem.findMany({ where: { id: { in: ids } }, select }) as Row[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  return plan.changes.map((change): PreviewItem => {
    const row = byId.get(change.id);
    if (!row) return { id: change.id, action: 'blocked', reason: 'questão não encontrada', change };
    if (row.institution !== INSTITUTION) return { id: change.id, action: 'blocked', reason: 'questão não é do IFF', row, change };
    if (sameClassification(row, change.proposed)) {
      return row.contentHash === hashFor(row, change.proposed)
        ? { id: change.id, action: 'already-applied', row, change }
        : { id: change.id, action: 'blocked', reason: 'classificação aplicada com hash divergente', row, change };
    }
    const expected = change.expected;
    if (row.subject !== expected.subject || row.topic !== expected.topic || row.subtopic !== expected.subtopic || row.subsubtopic !== expected.subsubtopic) {
      return { id: change.id, action: 'blocked', reason: 'classificação atual difere da exportada', row, change };
    }
    if (expected.contentHash && row.contentHash !== expected.contentHash) {
      return { id: change.id, action: 'blocked', reason: 'conteúdo mudou desde a exportação', row, change };
    }
    if (row.contentHash !== hashFor(row, row)) {
      return { id: change.id, action: 'blocked', reason: 'content_hash atual não segue a fórmula; não recalculo', row, change };
    }
    return { id: change.id, action: 'apply', row, change };
  });
}

/** Grava o snapshot das questões a alterar e aplica numa transação. Qualquer bloqueio aborta antes de escrever. */
export async function applyPlan(client: PrismaClient, plan: Plan, outDir: string) {
  const preview = await previewPlan(client, plan);
  const blocked = preview.filter((item) => item.action === 'blocked');
  if (blocked.length) throw new Error(`${blocked.length} questões bloqueadas: ${blocked.map((item) => `${item.id} (${item.reason})`).join('; ')}`);
  const pending = preview.filter((item) => item.action === 'apply');
  const already = preview.length - pending.length;
  if (!pending.length) return { applied: 0, alreadyApplied: already, snapshotPath: null as string | null };

  const snapshot: Snapshot = {
    planSha256: plan.sha256,
    source: plan.source,
    createdAt: new Date().toISOString(),
    rows: pending.map(({ row, change }) => ({
      id: row!.id, subject: row!.subject, topic: row!.topic, subtopic: row!.subtopic, subsubtopic: row!.subsubtopic,
      taxonomyPath: row!.taxonomyPath, contentHash: row!.contentHash, updatedAtBefore: row!.updatedAt.toISOString(),
      appliedContentHash: hashFor(row!, change.proposed), applied: change.proposed,
    })),
  };
  const snapshotPath = resolve(outDir, `snapshot-antes-iff-fisica-${snapshot.createdAt.replaceAll(':', '-')}.json`);
  await atomicWrite(snapshotPath, JSON.stringify(snapshot, null, 2));

  await client.$transaction(async (tx) => {
    for (const { row, change } of pending) {
      const result = await tx.questionBankItem.updateMany({
        where: {
          id: row!.id, institution: INSTITUTION, subject: row!.subject, topic: row!.topic, subtopic: row!.subtopic,
          subsubtopic: row!.subsubtopic, contentHash: row!.contentHash, updatedAt: row!.updatedAt,
        },
        data: {
          subject: change.proposed.subject, topic: change.proposed.topic, subtopic: change.proposed.subtopic,
          subsubtopic: change.proposed.subsubtopic, taxonomyPath: change.proposed.taxonomyPath,
          contentHash: hashFor(row!, change.proposed), updatedAt: new Date(),
        },
      });
      if (result.count !== 1) throw new Error(`Questão ${row!.id} mudou depois da prévia; nada foi aplicado.`);
    }
  }, { timeout: 120_000 });

  const verify = await previewPlan(client, plan);
  const notApplied = verify.filter((item) => item.action !== 'already-applied');
  if (notApplied.length) throw new Error(`${notApplied.length} questões não ficaram com a classificação aplicada.`);
  return { applied: pending.length, alreadyApplied: already, snapshotPath };
}

/** Restaura o snapshot. Só toca questões que ainda estão exatamente como a aplicação deixou. */
export async function rollbackSnapshot(client: PrismaClient, snapshot: Snapshot) {
  const ids = snapshot.rows.map((row) => row.id);
  const current = await client.questionBankItem.findMany({ where: { id: { in: ids } }, select }) as Row[];
  const byId = new Map(current.map((row) => [row.id, row]));
  const restore: SnapshotRow[] = [];
  let alreadyRestored = 0;
  for (const saved of snapshot.rows) {
    const row = byId.get(saved.id);
    if (!row) throw new Error(`Questão ${saved.id} não existe mais.`);
    if (sameClassification(row, saved) && row.contentHash === saved.contentHash) { alreadyRestored += 1; continue; }
    if (!sameClassification(row, saved.applied) || row.contentHash !== saved.appliedContentHash) {
      throw new Error(`Questão ${saved.id} mudou depois da aplicação; rollback cancelado sem alterar nada.`);
    }
    restore.push(saved);
  }
  await client.$transaction(async (tx) => {
    for (const saved of restore) {
      const result = await tx.questionBankItem.updateMany({
        where: { id: saved.id, subject: saved.applied.subject, topic: saved.applied.topic, subtopic: saved.applied.subtopic,
          subsubtopic: saved.applied.subsubtopic, contentHash: saved.appliedContentHash },
        data: { subject: saved.subject, topic: saved.topic, subtopic: saved.subtopic, subsubtopic: saved.subsubtopic,
          taxonomyPath: saved.taxonomyPath as Prisma.InputJsonValue, contentHash: saved.contentHash, updatedAt: new Date() },
      });
      if (result.count !== 1) throw new Error(`Questão ${saved.id} mudou durante o rollback; nada foi restaurado.`);
    }
  }, { timeout: 120_000 });
  return { restored: restore.length, alreadyRestored };
}

async function atomicWrite(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' });
  await rename(temporary, path);
}

function argValue(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const { prisma } = await import('../lib/prisma.js');
  try {
    const rollbackPath = argValue('--rollback');
    if (rollbackPath) {
      const snapshot = JSON.parse(await readFile(rollbackPath, 'utf8')) as Snapshot;
      console.log(JSON.stringify({ event: 'iff_physics_rollback', ...(await rollbackSnapshot(prisma, snapshot)) }));
      return;
    }
    const planPath = argValue('--plan');
    if (!planPath) throw new Error('Informe --plan <plano-aplicacao.json> ou --rollback <snapshot.json>.');
    const plan = JSON.parse(await readFile(planPath, 'utf8')) as Plan;
    if (!process.argv.includes('--apply')) {
      const preview = await previewPlan(prisma, plan);
      const summary = preview.reduce<Record<string, number>>((acc, item) => ({ ...acc, [item.action]: (acc[item.action] ?? 0) + 1 }), {});
      console.log(JSON.stringify({ event: 'iff_physics_preview', mode: 'read-only', total: preview.length, ...summary,
        blocked: preview.filter((item) => item.action === 'blocked').map((item) => ({ id: item.id, reason: item.reason })) }));
      return;
    }
    const outDir = argValue('--out') ?? dirname(resolve(planPath));
    console.log(JSON.stringify({ event: 'iff_physics_apply', ...(await applyPlan(prisma, plan, outDir)) }));
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
