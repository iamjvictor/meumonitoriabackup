import { logHeartbeatError } from './heartbeat-log.js';
import { randomUUID } from 'node:crypto';
import type { QueueName } from './task-queue.js';

export type ClaimResult = { status: 'claimed'; owner: string } | { status: 'done' } | { status: 'busy' };

/** Todas as escritas após o claim exigem o owner (fencing): execução antiga com lease vencido não altera o estado da nova. */
export interface ProcessedTaskStore {
  claim(queue: QueueName, key: string, leaseMs: number): Promise<ClaimResult>;
  renew(queue: QueueName, key: string, owner: string, leaseMs: number): Promise<boolean>;
  complete(queue: QueueName, key: string, owner: string, status: 'DONE' | 'DISCARDED'): Promise<boolean>;
  fail(queue: QueueName, key: string, owner: string): Promise<boolean>;
}

export class TaskInProgressError extends Error {
  constructor() { super('Tarefa em processamento por outra entrega'); this.name = 'TaskInProgressError'; }
}
export class TaskLeaseLostError extends Error {
  constructor() { super('Lease da tarefa perdido para outra entrega'); this.name = 'TaskLeaseLostError'; }
}

type Db = { $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number>; $queryRaw: <T>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T> };

export class PrismaProcessedTaskStore implements ProcessedTaskStore {
  constructor(private readonly db: Db) {}

  async claim(queue: QueueName, key: string, leaseMs: number): Promise<ClaimResult> {
    const owner = randomUUID();
    const lease = Math.round(leaseMs) / 1000; // segundos; vencimento calculado pelo relógio do banco
    const rows = await this.db.$queryRaw<{ status: string }[]>`
      INSERT INTO processed_tasks (queue, idempotency_key, status, lease_until, owner)
      VALUES (${queue}, ${key}, 'PROCESSING', now() + make_interval(secs => ${lease}::double precision), ${owner})
      ON CONFLICT (queue, idempotency_key) DO UPDATE
        SET status = 'PROCESSING', lease_until = now() + make_interval(secs => ${lease}::double precision), owner = ${owner}, attempts = processed_tasks.attempts + 1, updated_at = now()
        WHERE processed_tasks.status = 'FAILED'
           OR (processed_tasks.status = 'PROCESSING' AND processed_tasks.lease_until < now())
      RETURNING status`;
    if (rows.length === 1) return { status: 'claimed', owner };
    const current = await this.db.$queryRaw<{ status: string }[]>`
      SELECT status FROM processed_tasks WHERE queue = ${queue} AND idempotency_key = ${key}`;
    return current[0]?.status === 'PROCESSING' ? { status: 'busy' } : { status: 'done' };
  }

  async renew(queue: QueueName, key: string, owner: string, leaseMs: number) {
    const lease = Math.round(leaseMs) / 1000;
    return (await this.db.$executeRaw`UPDATE processed_tasks SET lease_until = now() + make_interval(secs => ${lease}::double precision), updated_at = now() WHERE queue = ${queue} AND idempotency_key = ${key} AND owner = ${owner} AND status = 'PROCESSING'`) === 1;
  }

  async complete(queue: QueueName, key: string, owner: string, status: 'DONE' | 'DISCARDED') {
    return (await this.db.$executeRaw`UPDATE processed_tasks SET status = ${status}, processed_at = now(), lease_until = NULL, updated_at = now() WHERE queue = ${queue} AND idempotency_key = ${key} AND owner = ${owner} AND status = 'PROCESSING'`) === 1;
  }

  async fail(queue: QueueName, key: string, owner: string) {
    return (await this.db.$executeRaw`UPDATE processed_tasks SET status = 'FAILED', lease_until = NULL, updated_at = now() WHERE queue = ${queue} AND idempotency_key = ${key} AND owner = ${owner} AND status = 'PROCESSING'`) === 1;
  }
}

export class InMemoryProcessedTaskStore implements ProcessedTaskStore {
  constructor(private readonly now: () => number = Date.now) {}
  readonly rows = new Map<string, { status: string; leaseUntil: number; owner?: string }>();
  async claim(queue: QueueName, key: string, leaseMs: number): Promise<ClaimResult> {
    const id = `${queue}\0${key}`;
    const row = this.rows.get(id);
    if (!row || row.status === 'FAILED' || (row.status === 'PROCESSING' && row.leaseUntil < this.now())) {
      const owner = randomUUID();
      this.rows.set(id, { status: 'PROCESSING', leaseUntil: this.now() + leaseMs, owner });
      return { status: 'claimed', owner };
    }
    return row.status === 'PROCESSING' ? { status: 'busy' } : { status: 'done' };
  }
  private owned(queue: QueueName, key: string, owner: string) {
    const row = this.rows.get(`${queue}\0${key}`);
    return row && row.owner === owner && row.status === 'PROCESSING' ? row : undefined;
  }
  async renew(queue: QueueName, key: string, owner: string, leaseMs: number) {
    const row = this.owned(queue, key, owner); if (!row) return false; row.leaseUntil = this.now() + leaseMs; return true;
  }
  async complete(queue: QueueName, key: string, owner: string, status: 'DONE' | 'DISCARDED') {
    const row = this.owned(queue, key, owner); if (!row) return false; Object.assign(row, { status, leaseUntil: 0 }); return true;
  }
  async fail(queue: QueueName, key: string, owner: string) {
    const row = this.owned(queue, key, owner); if (!row) return false; Object.assign(row, { status: 'FAILED', leaseUntil: 0 }); return true;
  }
}

/** Lease padrão maior que o prazo máximo de despacho do Cloud Tasks (30 min); renovado enquanto fn executa. */
export const DEFAULT_TASK_LEASE_MS = 40 * 60_000;

/**
 * R6 — executa fn no máximo uma vez com sucesso por (queue, key).
 * Já concluída → { skipped: true }. Em andamento → TaskInProgressError (5xx/retentativa).
 * Lease renovado a cada leaseMs/5. Se a renovação for recusada (outro dono) ou ficar sem sucesso por
 * leaseMs * safetyRatio (padrão 0,5), o AbortSignal entregue a fn é abortado ANTES de o lease vencer no banco,
 * de modo que uma segunda entrega só readquire a tarefa depois que a primeira já parou de aplicar efeitos.
 * Execução abortada nunca grava DONE e lança TaskLeaseLostError (5xx → nova tentativa).
 */
type TaskClock = { now?: () => number; setInterval?: typeof setInterval; clearInterval?: typeof clearInterval; setTimeout?: typeof setTimeout; clearTimeout?: typeof clearTimeout };

export async function runIdempotent<T>(store: ProcessedTaskStore, queue: QueueName, key: string, fn: (signal: AbortSignal, owner: string) => Promise<T>, options: { leaseMs?: number; safetyRatio?: number; isPermanent?: (error: unknown) => boolean; clock?: TaskClock } = {}): Promise<{ skipped: true } | { skipped: false; result: T }> {
  const leaseMs = options.leaseMs ?? DEFAULT_TASK_LEASE_MS;
  const safeWindowMs = Math.max(1, Math.floor(leaseMs * (options.safetyRatio ?? 0.5)));
  const claim = await store.claim(queue, key, leaseMs);
  if (claim.status === 'done') return { skipped: true };
  if (claim.status === 'busy') throw new TaskInProgressError();
  const { owner } = claim;
  const controller = new AbortController();
  const clock = options.clock ?? {};
  const now = clock.now ?? Date.now;
  const scheduleInterval = clock.setInterval ?? setInterval;
  const cancelInterval = clock.clearInterval ?? clearInterval;
  const scheduleTimeout = clock.setTimeout ?? setTimeout;
  const cancelTimeout = clock.clearTimeout ?? clearTimeout;
  let lastRenewedAt = now();
  const abort = (reason: string) => { if (!controller.signal.aborted) controller.abort(new TaskLeaseLostError()); void reason; };
  const heartbeat = scheduleInterval(() => {
    const startedAt = now();
    store.renew(queue, key, owner, leaseMs)
      .then((ok) => { if (ok) lastRenewedAt = startedAt; else abort('lease_lost'); })
      .catch((error) => logHeartbeatError('tasks.processed_task_renew_failed', { queue, key, owner }, error));
  }, Math.max(1, Math.floor(leaseMs / 5)));
  const watchdog = scheduleInterval(() => { if (now() - lastRenewedAt >= safeWindowMs) abort('renew_stale'); }, Math.max(1, Math.floor(safeWindowMs / 4)));
  const deadline = scheduleTimeout(() => { if (now() - lastRenewedAt >= safeWindowMs) abort('renew_stale'); }, safeWindowMs);
  const stop = () => { cancelInterval(heartbeat); cancelInterval(watchdog); cancelTimeout(deadline); };
  try {
    const result = await fn(controller.signal, owner);
    stop();
    if (controller.signal.aborted || !(await store.complete(queue, key, owner, 'DONE'))) throw new TaskLeaseLostError();
    return { skipped: false, result };
  } catch (error) {
    stop();
    if (error instanceof TaskLeaseLostError || controller.signal.aborted) {
      await store.fail(queue, key, owner).catch(() => false);
      throw error instanceof TaskLeaseLostError ? error : new TaskLeaseLostError();
    }
    if (options.isPermanent?.(error)) await store.complete(queue, key, owner, 'DISCARDED');
    else await store.fail(queue, key, owner);
    throw error;
  }
}
