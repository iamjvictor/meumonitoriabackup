import { readFileSync } from 'node:fs';
import pg from 'pg';

/** Cria scheduled_job_leases a partir da migração real, para cada arquivo de teste rodar isolado. */
export async function ensureLeaseTable(url: string | undefined) {
  if (!url) return;
  const pool = new pg.Pool({ connectionString: url });
  try {
    const exists = await pool.query(`SELECT to_regclass('scheduled_job_leases') AS t`);
    if (!exists.rows[0].t) await pool.query(readFileSync(new URL('../../../../prisma/migrations/20261206000300_scheduled_job_leases/migration.sql', import.meta.url), 'utf8'));
  } finally { await pool.end(); }
}
