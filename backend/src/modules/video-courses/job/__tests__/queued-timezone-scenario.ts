import assert from 'node:assert/strict';
import { findStuckQueuedVideos } from '../video-reconciler.js';

/** Executa SQL na MESMA sessão (a sessão é quem carrega o fuso). */
export type SessionQuery = (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

/**
 * Sessão do banco em America/Sao_Paulo (UTC-3), updated_at = timestamp SEM fuso gravado em UTC:
 * um vídeo QUEUED há 61 min continua detectado e um de 59 min não.
 */
export async function assertQueuedAgeIgnoresSessionTimeZone(query: SessionQuery) {
  await query(`SET TIME ZONE 'America/Sao_Paulo'`);
  await query(`CREATE TEMP TABLE video_course_videos (id uuid, lesson_id uuid, processing_status text, upload_status text, updated_at timestamp without time zone)`);
  const old = '00000000-0000-4000-8000-000000000061';
  const recent = '00000000-0000-4000-8000-000000000059';
  const lesson = '00000000-0000-4000-8000-0000000000aa';
  await query(`INSERT INTO video_course_videos VALUES ($1, $3, 'QUEUED', 'UPLOADED', (now() AT TIME ZONE 'UTC') - interval '61 minutes'), ($2, $3, 'QUEUED', 'UPLOADED', (now() AT TIME ZONE 'UTC') - interval '59 minutes')`, [old, recent, lesson]);
  const db = { $queryRawUnsafe: async <T>(sql: string, ...values: unknown[]) => (await query(sql, values)) as T };
  const stuck = await findStuckQueuedVideos(db as never, { minutes: 60 });
  assert.deepEqual(stuck.map((item) => item.videoId), [old], 'só o de 61 min é detectado, mesmo com a sessão em UTC-3');
  assert.ok(stuck[0]!.queuedMinutes >= 61 && stuck[0]!.queuedMinutes <= 62, `idade ${stuck[0]!.queuedMinutes} min (não 241 nem -119)`);
  // a mesma consulta com a sessão em UTC dá o mesmo resultado
  await query(`SET TIME ZONE 'UTC'`);
  assert.deepEqual((await findStuckQueuedVideos(db as never, { minutes: 60 })).map((item) => item.videoId), [old]);
  // e em fuso positivo (Tóquio, UTC+9) também
  await query(`SET TIME ZONE 'Asia/Tokyo'`);
  assert.deepEqual((await findStuckQueuedVideos(db as never, { minutes: 60 })).map((item) => item.videoId), [old]);
}

/**
 * reconcileStaleVideos com a sessão em America/Sao_Paulo (UTC-3):
 * - PROCESSING com processing_token_at (gravado pelo fence com o relógio da sessão): 31 min → FAILED, 29 min → fica;
 * - PROCESSING sem token (cai em updated_at, gravado em UTC): 31 min → FAILED, 29 min → fica;
 * - QUEUED: 61 min → VIDEO_DISPATCH_LOST, 59 min → fica.
 */
export async function assertReconcilerIgnoresSessionTimeZone(query: SessionQuery) {
  const { reconcileStaleVideos } = await import('../video-reconciler.js');
  await query(`SET TIME ZONE 'America/Sao_Paulo'`);
  await query(`CREATE TEMP TABLE video_course_videos (id uuid, lesson_id uuid, processing_status text, upload_status text, updated_at timestamp, processing_dispatch_key text, processing_token text, processing_token_at timestamp, error_code text)`);
  await query(`CREATE TEMP TABLE video_course_processing_jobs (video_id uuid, status text, error_code text, locked_at timestamp, updated_at timestamp)`);
  const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
  const lesson = id(99);
  const utc = `(now() AT TIME ZONE 'UTC')`;
  const rows: Array<[number, string, string, string, string]> = [
    // id, status, updated_at, token_at, dispatch_key
    [1, 'PROCESSING', `${utc} - interval '31 minutes'`, `now() - interval '31 minutes'`, `'dk'`],
    [2, 'PROCESSING', `${utc} - interval '29 minutes'`, `now() - interval '29 minutes'`, `'dk'`],
    [3, 'PROCESSING', `${utc} - interval '31 minutes'`, 'NULL', `'dk'`],
    [4, 'PROCESSING', `${utc} - interval '29 minutes'`, 'NULL', `'dk'`],
    [5, 'QUEUED', `${utc} - interval '61 minutes'`, 'NULL', 'NULL'],
    [6, 'QUEUED', `${utc} - interval '59 minutes'`, 'NULL', 'NULL'],
  ];
  for (const [n, status, updated, tokenAt, key] of rows) {
    await query(`INSERT INTO video_course_videos VALUES ('${id(n)}', '${lesson}', '${status}', 'UPLOADED', ${updated}, ${key}, NULL, ${tokenAt}, NULL)`);
    await query(`INSERT INTO video_course_processing_jobs VALUES ('${id(n)}', 'RUNNING', NULL, NULL, ${utc})`);
  }
  const db = { $queryRawUnsafe: async <T>(sql: string, ...values: unknown[]) => (await query(sql, values)) as T };
  const result = await reconcileStaleVideos(db as never, { includeQueued: true });
  assert.deepEqual([...result.videos].sort(), [id(1), id(3), id(5)], 'só os de 31 min (com e sem token) e o QUEUED de 61 min');
  const status = await query(`SELECT right(id::text, 2) AS n, processing_status AS s, error_code AS e FROM video_course_videos ORDER BY id`);
  assert.deepEqual(status.map((row) => `${row.n}:${row.s}:${row.e ?? ''}`), [
    '01:FAILED:VIDEO_PROCESSING_STALE', '02:PROCESSING:', '03:FAILED:VIDEO_PROCESSING_STALE', '04:PROCESSING:', '05:FAILED:VIDEO_DISPATCH_LOST', '06:QUEUED:',
  ]);
  // a gravação do UPDATE também é em UTC: updated_at do reconciliado ≈ agora em UTC (e não 3 h antes)
  const drift = await query(`SELECT abs(extract(epoch FROM (updated_at - ${utc}))) AS s FROM video_course_videos WHERE id = '${id(1)}'`);
  assert.ok(Number(drift[0]!.s) < 60, `updated_at gravado em UTC (diferença ${drift[0]!.s}s)`);
}
