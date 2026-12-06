import pg from 'pg';
import type { ScheduledName } from './scheduled-routes.js';

/** Session lock stays held while the callback runs; no transaction or pool connection is reused. */
export async function withScheduledLock<T>(connectionString: string, name: ScheduledName, run: () => Promise<T>): Promise<{ skipped: true } | { skipped: false; result: T }> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS locked', ['meumonitor-scheduled', name]);
    if (!rows[0]?.locked) return { skipped: true };
    try { return { skipped: false, result: await run() }; }
    finally { await client.query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', ['meumonitor-scheduled', name]); }
  } finally { await client.end(); }
}
