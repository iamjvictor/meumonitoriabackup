import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export class ScheduledLeaseLostError extends Error {
  constructor() { super('Scheduled job lease lost'); this.name = 'ScheduledLeaseLostError'; }
}

export class ScheduledLeaseStore {
  constructor(private readonly pool: pg.Pool) {}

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

  async withFence<T>(name: string, owner: string, effect: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const lock = await client.query('SELECT name FROM scheduled_job_leases WHERE name = $1 AND owner = $2 AND lease_until > clock_timestamp() FOR UPDATE', [name, owner]);
      if (lock.rowCount !== 1) throw new ScheduledLeaseLostError();
      const result = await effect(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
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
    }).catch(() => {}).finally(() => { renewing = false; });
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
