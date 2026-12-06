import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { ScheduledItemError } from './jobs/item-error.js';
import { logHeartbeatError } from '../tasks/heartbeat-log.js';

export class ScheduledEffectTimeoutError extends Error {
  constructor(readonly job: string, readonly timeoutMs: number) { super(`Efeito agendado excedeu ${timeoutMs} ms em ${job}`); this.name = 'ScheduledEffectTimeoutError'; }
}

export class ScheduledLeaseLostError extends Error {
  constructor() { super('Scheduled job lease lost'); this.name = 'ScheduledLeaseLostError'; }
}

export class ScheduledLeaseStore {
  constructor(private readonly pool: pg.Pool, private readonly effectTimeoutMs = 20_000) {}

  async claim(name: string, leaseMs: number): Promise<string | null> {
    const owner = randomUUID();
    // Avoid waiting behind the in-flight effect while its lease is still live.
    const active = await this.pool.query('SELECT 1 FROM scheduled_job_leases WHERE name = $1 AND lease_until > clock_timestamp()', [name]);
    if (active.rowCount) return null;
    const result = await this.pool.query(`INSERT INTO scheduled_job_leases (name, owner, lease_until)
      VALUES ($1, $2, clock_timestamp() + ($3::double precision * interval '1 millisecond'))
      ON CONFLICT (name) DO UPDATE SET owner = EXCLUDED.owner, lease_until = EXCLUDED.lease_until
      WHERE scheduled_job_leases.lease_until < clock_timestamp() RETURNING owner`, [name, owner, leaseMs]);
    return result.rowCount === 1 ? owner : null;
  }

  async renew(name: string, owner: string, leaseMs: number): Promise<boolean> {
    const result = await this.pool.query(`UPDATE scheduled_job_leases SET lease_until = clock_timestamp() + ($3::double precision * interval '1 millisecond')
      WHERE name = $1 AND owner = $2 AND lease_until > clock_timestamp()`, [name, owner, leaseMs]);
    return result.rowCount === 1;
  }

  async release(name: string, owner: string): Promise<void> {
    await this.pool.query('UPDATE scheduled_job_leases SET lease_until = clock_timestamp() WHERE name = $1 AND owner = $2', [name, owner]);
  }

  /**
   * Efeito sob o fence do lease. No timeout, a conexão é destruída (o Postgres desfaz a transação aberta)
   * e o client entregue ao efeito é invalidado: qualquer query posterior dele falha, nada é commitado fora do fence.
   */
  async withFence<T>(name: string, owner: string, effect: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let expired = false;
    const guarded = new Proxy(client, {
      get(target, key, receiver) {
        if (key === 'query') return (...args: unknown[]) => {
          if (expired) return Promise.reject(new ScheduledEffectTimeoutError(name, -1));
          return (target.query as (...a: unknown[]) => unknown).apply(target, args);
        };
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as pg.PoolClient;
    let timer: NodeJS.Timeout | undefined;
    try {
      await client.query('BEGIN');
      const lock = await client.query('SELECT name FROM scheduled_job_leases WHERE name = $1 AND owner = $2 AND lease_until > clock_timestamp() FOR UPDATE', [name, owner]);
      if (lock.rowCount !== 1) throw new ScheduledLeaseLostError();
      // O FOR UPDATE bloqueia o renew do lease: limita o efeito a bem menos que lease/2 (padrão 20 s com lease de 60 s).
      const running = effect(guarded);
      running.catch(() => undefined);
      const result = await Promise.race([
        running,
        new Promise<never>((_, reject) => { timer = setTimeout(() => { expired = true; reject(new ScheduledItemError(new ScheduledEffectTimeoutError(name, this.effectTimeoutMs))); }, this.effectTimeoutMs); }),
      ]);
      clearTimeout(timer);
      if (expired) throw new ScheduledItemError(new ScheduledEffectTimeoutError(name, this.effectTimeoutMs));
      await client.query('COMMIT');
      client.release();
      return result;
    } catch (error) {
      clearTimeout(timer);
      if (expired) {
        client.release(new Error('scheduled effect timeout: connection destroyed')); // descarta a conexão; sem COMMIT
      } else {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
      throw error;
    }
  }
}

export async function runScheduledLease<T>(store: ScheduledLeaseStore, name: string, run: (signal: AbortSignal, owner: string) => Promise<T>, options: { leaseMs?: number; heartbeatMs?: number } = {}): Promise<{ skipped: true } | { skipped: false; result: T }> {
  const leaseMs = options.leaseMs ?? 60000;
  const heartbeatMs = options.heartbeatMs ?? Math.floor(leaseMs / 5);
  const owner = await store.claim(name, leaseMs);
  if (!owner) return { skipped: true };
  const controller = new AbortController();
  let lastRenewal = Date.now();
  let renewing = false;
  const timer = setInterval(() => {
    if (Date.now() - lastRenewal >= leaseMs / 2) controller.abort(new ScheduledLeaseLostError());
    if (renewing || controller.signal.aborted) return;
    renewing = true;
    const started = Date.now();
    void store.renew(name, owner, leaseMs).then((ok) => {
      if (!ok) controller.abort(new ScheduledLeaseLostError());
      else lastRenewal = started;
    }).catch((error) => logHeartbeatError('scheduled.lease_renew_failed', { job: name, owner }, error)).finally(() => { renewing = false; });
  }, heartbeatMs);
  try {
    const result = await run(controller.signal, owner);
    controller.signal.throwIfAborted();
    if (!(await store.renew(name, owner, leaseMs))) throw new ScheduledLeaseLostError();
    return { skipped: false, result };
  } finally {
    clearInterval(timer);
    await store.release(name, owner);
  }
}
