import { test } from 'node:test';
import pg from 'pg';
import { assertQueuedAgeIgnoresSessionTimeZone, assertReconcilerIgnoresSessionTimeZone } from './queued-timezone-scenario.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;

test('QUEUED > 1 h: a idade não depende do fuso da sessão do banco (America/Sao_Paulo)', { skip: url ? false : 'VIDEO_TEST_DATABASE_URL ausente' }, async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { await assertQueuedAgeIgnoresSessionTimeZone(async (sql, params) => (await client.query(sql, params as never[])).rows); }
  finally { await client.end(); }
});

test('reconcileStaleVideos: PROCESSING e QUEUED não dependem do fuso da sessão (America/Sao_Paulo)', { skip: url ? false : 'VIDEO_TEST_DATABASE_URL ausente' }, async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { await assertReconcilerIgnoresSessionTimeZone(async (sql, params) => (await client.query(sql, params as never[])).rows); }
  finally { await client.end(); }
});
