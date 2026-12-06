/**
 * CA1 (Postgres real, Cloud Run mockado): tarefa → disparo do job com fence; reentrega não dispara de novo;
 * execução duplicada/antiga não grava; fence da versão; reconciliador de vídeos presos.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;

async function db() { return (await import('../../../../lib/prisma.js')).prisma; }

async function seedVideo(version = 1) {
  const prisma = await db();
  const ids = { teacher: randomUUID(), course: randomUUID(), module: randomUUID(), lesson: randomUUID(), video: randomUUID() };
  await prisma.$executeRawUnsafe(`INSERT INTO teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, gen_random_uuid(), 'T', $2, $2, 'a', $2, now(), now())`, ids.teacher, `t-${ids.teacher}`);
  await prisma.$executeRawUnsafe(`INSERT INTO video_courses (id, teacher_id, updated_at) VALUES ($1::uuid, $2::uuid, now())`, ids.course, ids.teacher);
  await prisma.$executeRawUnsafe(`INSERT INTO video_course_modules (id, course_id, title, updated_at) VALUES ($1::uuid, $2::uuid, 'M', now())`, ids.module, ids.course);
  await prisma.$executeRawUnsafe(`INSERT INTO video_course_lessons (id, module_id, title, updated_at) VALUES ($1::uuid, $2::uuid, 'L', now())`, ids.lesson, ids.module);
  await prisma.$executeRawUnsafe(`INSERT INTO video_course_videos (id, lesson_id, version, storage_key, content_type, file_name, upload_expires_at, upload_status, processing_status, updated_at)
    VALUES ($1::uuid, $2::uuid, $3, $4, 'video/mp4', 'a.mp4', now(), 'UPLOADED', 'QUEUED', now())`, ids.video, ids.lesson, version, `src/${ids.video}`);
  await prisma.$executeRawUnsafe(`INSERT INTO video_course_processing_jobs (id, video_id, idempotency_key, status, updated_at) VALUES (gen_random_uuid(), $1::uuid, gen_random_uuid()::text, 'PENDING', now())`, ids.video);
  return { prisma, ...ids };
}
const row = async (prisma: any, id: string) => (await prisma.$queryRawUnsafe(`SELECT processing_status, processing_token, processing_dispatch_key, processing_execution, output_key, error_code FROM video_course_videos WHERE id = $1::uuid`, id))[0];

function fakeRunner() {
  const runs: Array<Record<string, string>> = [];
  return { runs, runner: { async run(request: { env: Record<string, string> }) { runs.push(request.env); return { executionName: `exec-${runs.length}` }; } } };
}

test('CA1: rota interna → disparo único do job sob fence; reentrega da mesma tarefa não dispara de novo', { skip }, async () => {
  const { internalTaskRoutes } = await import('../../../../core/tasks/internal-task-routes.js');
  const { PrismaProcessedTaskStore } = await import('../../../../core/tasks/processed-tasks.js');
  const { createVideoProcessingHandler } = await import('../video-dispatch.js');
  const { videoDispatchKey } = await import('../../../../core/tasks/producer.js');
  const { signFakeOidcToken, verifyFakeOidcToken } = await import('../../../../core/tasks/__tests__/helpers/fake-oidc.js');
  const s = await seedVideo(2);
  const { runs, runner } = fakeRunner();
  const app = Fastify();
  const SA = 'invoker@test.iam.gserviceaccount.com'; const BASE = 'https://api.test';
  await app.register(internalTaskRoutes, { handlers: { 'video-processing': createVideoProcessingHandler({ db: s.prisma as never, runner }) }, invokerServiceAccount: SA, baseUrl: BASE, store: new PrismaProcessedTaskStore(s.prisma), verify: verifyFakeOidcToken as never });
  const dispatchKey = videoDispatchKey(s.video, 2, 'req-a');
  const run = randomUUID().slice(0, 8);
  const post = (taskName: string, retry = '0') => app.inject({ method: 'POST', url: '/internal/tasks/video-processing', payload: { videoId: s.video, version: 2, dispatchKey },
    headers: { authorization: `Bearer ${signFakeOidcToken({ email: SA, aud: `${BASE}/internal/tasks/video-processing` })}`, 'x-cloudtasks-taskname': `${taskName}-${run}`, 'x-cloudtasks-taskretrycount': retry } });
  const first = await post('video-task-a');
  assert.ok(first.statusCode < 300, first.body);
  const again = await post('video-task-a', '1');
  assert.ok(again.statusCode < 300, again.body);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.VIDEO_ID, s.video); assert.equal(runs[0]!.VIDEO_VERSION, '2'); assert.equal(runs[0]!.VIDEO_DISPATCH_KEY, dispatchKey);
  const r = await row(s.prisma, s.video);
  assert.equal(r.processing_status, 'PROCESSING'); assert.equal(r.processing_dispatch_key, dispatchKey); assert.equal(r.processing_execution, 'exec-1');
  assert.equal(r.processing_token, runs[0]!.FENCE_TOKEN);
  // Outra tarefa com a mesma chave (ex.: duplicada no Cloud Tasks com outro nome): também não dispara.
  assert.ok((await post('video-task-b')).statusCode < 300);
  assert.equal(runs.length, 1);
  // Versão superada: descarte permanente (2xx) sem disparo.
  const stale = await app.inject({ method: 'POST', url: '/internal/tasks/video-processing', payload: { videoId: s.video, version: 1, dispatchKey: videoDispatchKey(s.video, 1, 'old') },
    headers: { authorization: `Bearer ${signFakeOidcToken({ email: SA, aud: `${BASE}/internal/tasks/video-processing` })}`, 'x-cloudtasks-taskname': `video-task-old-${run}`, 'x-cloudtasks-taskretrycount': '0' } });
  assert.ok(stale.statusCode < 300, stale.body);
  assert.equal(runs.length, 1);
  await app.close();
});

test('job: handover do fence; execução antiga/duplicada sai sem gravar; a vencedora grava READY e libera o token', { skip }, async () => {
  const { createVideoProcessingHandler } = await import('../video-dispatch.js');
  const { runVideoJob } = await import('../video-job.js');
  const s = await seedVideo(1);
  const { runs, runner } = fakeRunner();
  const handler = createVideoProcessingHandler({ db: s.prisma as never, runner });
  // Disparo 1 (dono T1) e, simulando crash antes do ack, uma nova entrega com dono T2 e nova chave (retry do professor).
  await handler({ videoId: s.video, version: 1, dispatchKey: 'k1' }, { attempt: 1, fenceToken: 'T1' });
  await handler({ videoId: s.video, version: 1, dispatchKey: 'k2' }, { attempt: 1, fenceToken: 'T2' });
  assert.equal(runs.length, 2);
  let processed = 0;
  const deps = { db: s.prisma as never, audioUri: (k: string) => `gs://b/${k}`, heartbeatMs: 20,
    processHls: async ({ audioKey }: { audioKey: string }) => { processed++; return { outputKey: `video-courses/${s.video}/hls/index.m3u8`, durationSeconds: 42, audioKey }; } };
  const old = await runVideoJob({ videoId: s.video, version: 1, dispatchKey: 'k1', fenceToken: 'T1' }, deps);
  assert.deepEqual(old, { status: 'STALE' });
  assert.equal(processed, 0);
  const transcribed: string[] = [];
  const win = await runVideoJob({ videoId: s.video, version: 1, dispatchKey: 'k2', fenceToken: 'T2', executionName: 'exec-2' }, { ...deps, transcribe: async ({ audioUri, guard }) => { await guard(async () => transcribed.push(audioUri!)); } });
  assert.deepEqual(win, { status: 'READY', transcription: 'DONE' });
  assert.deepEqual(transcribed, [`gs://b/transcripts-audio/${s.video}/v1.flac`]);
  const r = await row(s.prisma, s.video);
  assert.equal(r.processing_status, 'READY'); assert.equal(r.output_key, `video-courses/${s.video}/hls/index.m3u8`); assert.equal(r.processing_token, null);
  const lesson = await s.prisma.$queryRawUnsafe<Array<{ duration_seconds: number }>>(`SELECT duration_seconds FROM video_course_lessons WHERE id = $1::uuid`, s.lesson);
  assert.equal(lesson[0]!.duration_seconds, 42);
  // Reexecução da mesma execução depois de concluída: token já liberado → STALE, nada regravado.
  assert.deepEqual(await runVideoJob({ videoId: s.video, version: 1, dispatchKey: 'k2', fenceToken: 'T2' }, deps), { status: 'STALE' });
});

test('job: se outro dono assume no meio (nova entrega), a gravação do job antigo é barrada', { skip }, async () => {
  const { createVideoProcessingHandler } = await import('../video-dispatch.js');
  const { runVideoJob } = await import('../video-job.js');
  const { FenceLostError } = await import('../../../../core/tasks/domain-fence.js');
  const s = await seedVideo(1);
  const { runner } = fakeRunner();
  const handler = createVideoProcessingHandler({ db: s.prisma as never, runner });
  await handler({ videoId: s.video, version: 1, dispatchKey: 'k1' }, { attempt: 1, fenceToken: 'T1' });
  await assert.rejects(runVideoJob({ videoId: s.video, version: 1, dispatchKey: 'k1', fenceToken: 'T1' }, {
    db: s.prisma as never, audioUri: (k) => k, heartbeatMs: 20,
    processHls: async () => { await handler({ videoId: s.video, version: 1, dispatchKey: 'k2' }, { attempt: 1, fenceToken: 'T2' }); return { outputKey: 'old', durationSeconds: 1, audioKey: null }; },
  }), FenceLostError);
  const r = await row(s.prisma, s.video);
  assert.equal(r.output_key, null); assert.equal(r.processing_token, 'T2'); assert.equal(r.processing_dispatch_key, 'k2');
});

test('job: erro do FFmpeg marca FAILED sob o fence com código limpo', { skip }, async () => {
  const { createVideoProcessingHandler } = await import('../video-dispatch.js');
  const { runVideoJob } = await import('../video-job.js');
  const s = await seedVideo(1);
  await createVideoProcessingHandler({ db: s.prisma as never, runner: fakeRunner().runner })({ videoId: s.video, version: 1, dispatchKey: 'k1' }, { attempt: 1, fenceToken: 'T1' });
  const out = await runVideoJob({ videoId: s.video, version: 1, dispatchKey: 'k1', fenceToken: 'T1' }, { db: s.prisma as never, audioUri: (k) => k, processHls: async () => { throw new Error('LOCAL_VIDEO_DURATION_INVALID: detalhe'); } });
  assert.deepEqual(out, { status: 'FAILED', errorCode: 'LOCAL_VIDEO_DURATION_INVALID' });
  const r = await row(s.prisma, s.video);
  assert.equal(r.processing_status, 'FAILED'); assert.equal(r.error_code, 'LOCAL_VIDEO_DURATION_INVALID'); assert.equal(r.processing_token, null);
});

test('reconciliador: vídeo PROCESSING sem prova de vida vira FAILED; com renovação recente não é tocado', { skip }, async () => {
  const { reconcileStaleVideos } = await import('../video-reconciler.js');
  const stale = await seedVideo(1); const alive = await seedVideo(1);
  await stale.prisma.$executeRawUnsafe(`UPDATE video_course_videos SET processing_status = 'PROCESSING', processing_dispatch_key = 'k', processing_token = 'T', processing_token_at = now() - interval '2 hours' WHERE id = $1::uuid`, stale.video);
  await alive.prisma.$executeRawUnsafe(`UPDATE video_course_videos SET processing_status = 'PROCESSING', processing_dispatch_key = 'k', processing_token = 'T', processing_token_at = now() - interval '1 minute', updated_at = now() - interval '5 hours' WHERE id = $1::uuid`, alive.video);
  const result = await reconcileStaleVideos(stale.prisma as never, { videoIds: [stale.video, alive.video] });
  assert.deepEqual(result.videos, [stale.video]);
  assert.equal((await row(stale.prisma, stale.video)).processing_status, 'FAILED');
  assert.equal((await row(alive.prisma, alive.video)).processing_status, 'PROCESSING');
});

test('reconciliador: vídeo QUEUED sem disparo há mais de 1 h vira FAILED VIDEO_DISPATCH_LOST só no modo cloudtasks; recente fica', { skip }, async () => {
  const { reconcileStaleVideos } = await import('../video-reconciler.js');
  const lost = await seedVideo(1); const recent = await seedVideo(1);
  await lost.prisma.$executeRawUnsafe(`UPDATE video_course_videos SET updated_at = now() - interval '2 hours' WHERE id = $1::uuid`, lost.video);
  await recent.prisma.$executeRawUnsafe(`UPDATE video_course_videos SET updated_at = now() - interval '20 minutes' WHERE id = $1::uuid`, recent.video);
  const ids = [lost.video, recent.video];
  assert.deepEqual((await reconcileStaleVideos(lost.prisma as never, { videoIds: ids })).videos, []);
  assert.deepEqual((await reconcileStaleVideos(lost.prisma as never, { videoIds: ids, includeQueued: true })).videos, [lost.video]);
  const r = await row(lost.prisma, lost.video);
  assert.equal(r.processing_status, 'FAILED'); assert.equal(r.error_code, 'VIDEO_DISPATCH_LOST');
  const job = await lost.prisma.$queryRawUnsafe<Array<{ status: string; error_code: string }>>(`SELECT status, error_code FROM video_course_processing_jobs WHERE video_id = $1::uuid`, lost.video);
  assert.deepEqual({ ...job[0] }, { status: 'FAILED', error_code: 'VIDEO_DISPATCH_LOST' });
  assert.equal((await row(recent.prisma, recent.video)).processing_status, 'QUEUED');
});

test('job de versão antiga não sobrescreve a duração da aula definida pela versão nova', { skip }, async () => {
  const { createVideoProcessingHandler } = await import('../video-dispatch.js');
  const { runVideoJob } = await import('../video-job.js');
  const s = await seedVideo(1);
  await createVideoProcessingHandler({ db: s.prisma as never, runner: fakeRunner().runner })({ videoId: s.video, version: 1, dispatchKey: 'k1' }, { attempt: 1, fenceToken: 'T1' });
  await s.prisma.$executeRawUnsafe(`INSERT INTO video_course_videos (id, lesson_id, version, storage_key, content_type, file_name, upload_expires_at, upload_status, processing_status, updated_at)
    VALUES (gen_random_uuid(), $1::uuid, 2, $2, 'video/mp4', 'b.mp4', now(), 'UPLOADED', 'READY', now())`, s.lesson, `src/v2-${s.lesson}`);
  await s.prisma.$executeRawUnsafe(`UPDATE video_course_lessons SET duration_seconds = 222 WHERE id = $1::uuid`, s.lesson);
  const out = await runVideoJob({ videoId: s.video, version: 1, dispatchKey: 'k1', fenceToken: 'T1' }, { db: s.prisma as never, audioUri: (k) => k, processHls: async () => ({ outputKey: `video-courses/${s.video}/hls/index.m3u8`, durationSeconds: 111, audioKey: null }) });
  assert.equal(out.status, 'READY');
  const lesson = await s.prisma.$queryRawUnsafe<Array<{ duration_seconds: number }>>(`SELECT duration_seconds FROM video_course_lessons WHERE id = $1::uuid`, s.lesson);
  assert.equal(lesson[0]!.duration_seconds, 222);
});
