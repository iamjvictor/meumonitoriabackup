import type { QueueName } from './task-queue.js';

export type ClaimResult = 'claimed' | 'done' | 'busy';

export interface ProcessedTaskStore {
  /** Atômico: cria PROCESSING, ou reassume FAILED/PROCESSING com lease vencido. */
  claim(queue: QueueName, key: string, leaseMs: number): Promise<ClaimResult>;
  complete(queue: QueueName, key: string, status: 'DONE' | 'DISCARDED'): Promise<void>;
  fail(queue: QueueName, key: string): Promise<void>;
}

export class TaskInProgressError extends Error {
  constructor() { super('Tarefa em processamento por outra entrega'); this.name = 'TaskInProgressError'; }
}

export class PrismaProcessedTaskStore implements ProcessedTaskStore {
  constructor(private readonly db: { $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number>; $queryRaw: <T>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T> }) {}

  async claim(queue: QueueName, key: string, leaseMs: number): Promise<ClaimResult> {
    const lease = new Date(Date.now() + leaseMs);
    const rows = await this.db.$queryRaw<{ status: string }[]>`
      INSERT INTO processed_tasks (queue, idempotency_key, status, lease_until)
      VALUES (${queue}, ${key}, 'PROCESSING', ${lease})
      ON CONFLICT (queue, idempotency_key) DO UPDATE
        SET status = 'PROCESSING', lease_until = ${lease}, attempts = processed_tasks.attempts + 1, updated_at = now()
        WHERE processed_tasks.status = 'FAILED'
           OR (processed_tasks.status = 'PROCESSING' AND processed_tasks.lease_until < now())
      RETURNING status`;
    if (rows.length === 1) return 'claimed';
    const current = await this.db.$queryRaw<{ status: string }[]>`
      SELECT status FROM processed_tasks WHERE queue = ${queue} AND idempotency_key = ${key}`;
    return current[0]?.status === 'PROCESSING' ? 'busy' : 'done';
  }

  async complete(queue: QueueName, key: string, status: 'DONE' | 'DISCARDED') {
    await this.db.$executeRaw`UPDATE processed_tasks SET status = ${status}, processed_at = now(), lease_until = NULL, updated_at = now() WHERE queue = ${queue} AND idempotency_key = ${key}`;
  }

  async fail(queue: QueueName, key: string) {
    await this.db.$executeRaw`UPDATE processed_tasks SET status = 'FAILED', lease_until = NULL, updated_at = now() WHERE queue = ${queue} AND idempotency_key = ${key}`;
  }
}

export class InMemoryProcessedTaskStore implements ProcessedTaskStore {
  readonly rows = new Map<string, { status: string; leaseUntil: number }>();
  async claim(queue: QueueName, key: string, leaseMs: number): Promise<ClaimResult> {
    const id = `${queue}\0${key}`;
    const row = this.rows.get(id);
    if (!row || row.status === 'FAILED' || (row.status === 'PROCESSING' && row.leaseUntil < Date.now())) {
      this.rows.set(id, { status: 'PROCESSING', leaseUntil: Date.now() + leaseMs });
      return 'claimed';
    }
    return row.status === 'PROCESSING' ? 'busy' : 'done';
  }
  async complete(queue: QueueName, key: string, status: 'DONE' | 'DISCARDED') { this.rows.set(`${queue}\0${key}`, { status, leaseUntil: 0 }); }
  async fail(queue: QueueName, key: string) { this.rows.set(`${queue}\0${key}`, { status: 'FAILED', leaseUntil: 0 }); }
}

/**
 * R6 — executa fn no máximo uma vez com sucesso por (queue, key).
 * Já concluída → { skipped: true }. Em andamento → TaskInProgressError (transitório, 5xx/retentativa).
 * Erro em fn → FAILED (permite retentativa) e propaga.
 */
export async function runIdempotent<T>(store: ProcessedTaskStore, queue: QueueName, key: string, fn: () => Promise<T>, options: { leaseMs?: number; isPermanent?: (error: unknown) => boolean } = {}): Promise<{ skipped: true } | { skipped: false; result: T }> {
  const claim = await store.claim(queue, key, options.leaseMs ?? 15 * 60_000);
  if (claim === 'done') return { skipped: true };
  if (claim === 'busy') throw new TaskInProgressError();
  try {
    const result = await fn();
    await store.complete(queue, key, 'DONE');
    return { skipped: false, result };
  } catch (error) {
    if (options.isPermanent?.(error)) await store.complete(queue, key, 'DISCARDED');
    else await store.fail(queue, key);
    throw error;
  }
}
