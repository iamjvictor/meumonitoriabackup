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
