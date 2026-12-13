import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertStuckQueuedVideos, findStuckQueuedVideos, VIDEO_QUEUED_ALERT_MINUTES } from '../video-reconciler.js';

function fakeDb(rows: unknown[]) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  return { calls, db: { async $queryRawUnsafe(sql: string, ...values: unknown[]) { calls.push({ sql, values }); return rows as never; } } };
}

test('consulta de QUEUED parado: só lê, usa 1 h por padrão e filtra por QUEUED+UPLOADED', async () => {
  const { db, calls } = fakeDb([{ video_id: 'v1', lesson_id: 'l1', queued_minutes: '95' }]);
  const stuck = await findStuckQueuedVideos(db as never);
  assert.deepEqual(stuck, [{ videoId: 'v1', lessonId: 'l1', queuedMinutes: 95 }]);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.sql, /^\s*SELECT/);
  assert.doesNotMatch(calls[0]!.sql, /\b(UPDATE|DELETE|INSERT)\b/i);
  assert.match(calls[0]!.sql, /processing_status = 'QUEUED' AND upload_status = 'UPLOADED'/);
  assert.match(calls[0]!.sql, /now\(\) AT TIME ZONE 'UTC'\) - updated_at/, 'idade calculada em UTC (updated_at é timestamp sem fuso)');
  assert.doesNotMatch(calls[0]!.sql.replace(/\(now\(\) AT TIME ZONE 'UTC'\)/g, ''), /now\(\)/, 'nenhum now() cru comparado a updated_at');
  assert.equal(calls[0]!.values[0], VIDEO_QUEUED_ALERT_MINUTES);
  assert.equal(VIDEO_QUEUED_ALERT_MINUTES, 60);
});

test('alerta emite uma linha video_job.queued_stuck por vídeo, sem dados pessoais, e nada quando não há', async () => {
  const lines: string[] = [];
  const { db } = fakeDb([{ video_id: 'v1', lesson_id: 'l1', queued_minutes: 61 }, { video_id: 'v2', lesson_id: 'l2', queued_minutes: 300 }]);
  const stuck = await alertStuckQueuedVideos(db as never, { log: (line) => lines.push(line) });
  assert.equal(stuck.length, 2);
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [
    { level: 'warn', event: 'video_job.queued_stuck', videoId: 'v1', lessonId: 'l1', queuedMinutes: 61 },
    { level: 'warn', event: 'video_job.queued_stuck', videoId: 'v2', lessonId: 'l2', queuedMinutes: 300 },
  ]);
  const quiet: string[] = [];
  await alertStuckQueuedVideos(fakeDb([]).db as never, { minutes: 30, log: (line) => quiet.push(line) });
  assert.deepEqual(quiet, []);
});
