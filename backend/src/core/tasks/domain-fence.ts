/**
 * Fencing de domínio (mini-spec: R1/R2). Contrato para documento, simulado e banco de questões.
 *
 * - Cada entidade tem as colunas `processing_token TEXT NULL` e `processing_token_at TIMESTAMP(3) NULL`.
 * - O token é o owner do processed_tasks (Cloud Tasks) ou um UUID por job (BullMQ). processed_tasks continua
 *   decidindo quem pode executar; o token da entidade só impede gravações de um dono antigo.
 * - acquireEntityFence: UPDATE ... SET processing_token = $token WHERE id = $id AND <status elegível> RETURNING id.
 *   Sobrescreve o token anterior (o novo dono venceu no processed_tasks).
 * - Toda gravação de efeito roda em transação que começa com assertEntityFence (SELECT ... FOR UPDATE com o token).
 *   O lock da linha faz um novo acquire esperar o commit; depois dele, o dono antigo recebe FenceLostError e não grava.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';

export const FENCED_TABLES = ['monitor_documents', 'weekly_simulations', 'question_bank_materialization_runs', 'video_course_videos'] as const;
export type FencedTable = (typeof FENCED_TABLES)[number];

export class FenceLostError extends Error {
  constructor(readonly table: FencedTable, readonly entityId: string) {
    super(`Token de processamento substituído em ${table}`);
    this.name = 'FenceLostError';
  }
}

type RawDb = {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

function assertTable(table: string): asserts table is FencedTable {
  if (!(FENCED_TABLES as readonly string[]).includes(table)) throw new Error(`Tabela sem fencing: ${table}`);
}

export function newFenceToken() { return randomUUID(); }

/**
 * R1 — adquire o token. eligibleStatuses vazio = qualquer status.
 * Retorna false se a entidade não existe ou não está em status elegível.
 */
export async function acquireEntityFence(db: RawDb, table: FencedTable, id: string, token: string, eligibleStatuses: readonly string[] = []): Promise<boolean> {
  assertTable(table);
  const statusFilter = eligibleStatuses.length ? ` AND status::text = ANY($3::text[])` : '';
  const params: unknown[] = [token, id];
  if (eligibleStatuses.length) params.push([...eligibleStatuses]);
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(
    `UPDATE ${table} SET processing_token = $1, processing_token_at = now() WHERE id::text = $2${statusFilter} RETURNING id::text AS id`,
    ...params,
  );
  return rows.length === 1;
}

/** R2 — chamar como PRIMEIRA instrução da transação de efeito (tx do prisma.$transaction). */
export async function assertEntityFence(tx: RawDb, table: FencedTable, id: string, token: string): Promise<void> {
  assertTable(table);
  const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id::text AS id FROM ${table} WHERE id::text = $1 AND processing_token = $2 FOR UPDATE`, id, token,
  );
  if (rows.length !== 1) throw new FenceLostError(table, id);
}

/** Renova processing_token_at (prova de vida do dono; o reconciliador não toca entidades com renovação recente). */
export async function renewEntityFence(db: RawDb, table: FencedTable, id: string, token: string): Promise<boolean> {
  assertTable(table);
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(
    `UPDATE ${table} SET processing_token_at = now() WHERE id::text = $1 AND processing_token = $2 RETURNING id::text AS id`, id, token,
  );
  return rows.length === 1;
}

/** Libera o token ao terminar (só se ainda for o dono). */
export async function releaseEntityFence(db: RawDb, table: FencedTable, id: string, token: string): Promise<boolean> {
  assertTable(table);
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(
    `UPDATE ${table} SET processing_token = NULL, processing_token_at = NULL WHERE id::text = $1 AND processing_token = $2 RETURNING id::text AS id`, id, token,
  );
  return rows.length === 1;
}

/** Executa fn em transação com o fence verificado e a linha travada. */
export async function withEntityFence<T, Tx extends RawDb>(
  db: { $transaction<R>(fn: (tx: Tx) => Promise<R>): Promise<R> },
  table: FencedTable, id: string, token: string, fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await assertEntityFence(tx, table, id, token);
    return fn(tx);
  });
}

// ---------------------------------------------------------------------------
// Contexto assíncrono: permite que repositórios existentes (funções sem parâmetro de token) gravem sob o fence
// da execução corrente sem mudar as assinaturas públicas. Sem contexto ativo, o comportamento legado é mantido.

type ActiveFence = { table: FencedTable; id: string; token: string };
const fenceContext = new AsyncLocalStorage<ActiveFence[]>();

export function runWithEntityFence<T>(table: FencedTable, id: string, token: string, fn: () => Promise<T>): Promise<T> {
  const current = fenceContext.getStore() ?? [];
  return fenceContext.run([...current, { table, id, token }], fn);
}

export function activeEntityFence(table: FencedTable, id: string): ActiveFence | undefined {
  return fenceContext.getStore()?.find((fence) => fence.table === table && fence.id === id);
}

/** Primeira instrução de uma transação existente: confere o fence ativo (no-op sem contexto). */
export async function assertActiveEntityFence(tx: RawDb, table: FencedTable, id: string): Promise<void> {
  const fence = activeEntityFence(table, id);
  if (fence) await assertEntityFence(tx, table, id, fence.token);
}

/** Executa uma gravação isolada sob o fence ativo (transação com SELECT ... FOR UPDATE); sem contexto, executa direto. */
export async function fencedWrite<T>(db: PrismaClient, table: FencedTable, id: string, write: (db: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const fence = activeEntityFence(table, id);
  if (!fence) return write(db);
  return db.$transaction(async (tx) => {
    await assertEntityFence(tx, table, id, fence.token);
    return write(tx);
  });
}
