/**
 * Integração ponta a ponta em Postgres real (Cloud Run, Speech e embeddings falsos):
 * tarefa → disparo sob fence → job (HLS falso) → transcrição → indexação → RAG por matrícula.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const unit = Array.from({ length: 2048 }, (_, i) => (i === 0 ? 1 : 0));

test('vídeo → transcrição → indexação restrita: aluno matriculado recupera, não matriculado não; reentrega não duplica', { skip: !url }, async () => {
  const { prisma } = await import('../../../../lib/prisma.js');
  const { createVideoProcessingHandler } = await import('../video-dispatch.js');
  const { runVideoJob } = await import('../video-job.js');
  const { processVideoTranscription } = await import('../../transcription/process-video-transcription.js');
  const { resolveVideoKnowledgeScope } = await import('../../resolve-video-knowledge-scope.js');
  const { searchReadyKnowledgeChunks } = await import('../../../../repositories/knowledge-retrieval.repository.js');
  const q = (sql: string, ...v: unknown[]) => prisma.$executeRawUnsafe(sql, ...v);
  const id = () => randomUUID();
  const t = { teacher: id(), monitor: id(), subject: id(), course: id(), module: id(), lesson: id(), video: id(), enrolled: id(), outsider: id() };
  await q(`INSERT INTO teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, gen_random_uuid(), 'T', $2, $2, 'a', $2, now(), now())`, t.teacher, `t-${t.teacher}`);
  await q(`INSERT INTO monitors (id, teacher_id, name, updated_at) VALUES ($1::uuid, $2::uuid, 'M', now())`, t.monitor, t.teacher);
  await q(`INSERT INTO monitor_subjects (id, monitor_id, name, position, updated_at) VALUES ($1::uuid, $2::uuid, 'S', 0, now())`, t.subject, t.monitor);
  await q(`INSERT INTO video_courses (id, teacher_id, monitor_id, subject_id, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, now())`, t.course, t.teacher, t.monitor, t.subject);
  await q(`INSERT INTO video_course_modules (id, course_id, title, updated_at) VALUES ($1::uuid, $2::uuid, 'M', now())`, t.module, t.course);
  await q(`INSERT INTO video_course_lessons (id, module_id, title, updated_at) VALUES ($1::uuid, $2::uuid, 'Aula 1', now())`, t.lesson, t.module);
  await q(`INSERT INTO video_course_videos (id, lesson_id, version, storage_key, content_type, file_name, upload_expires_at, upload_status, processing_status, updated_at) VALUES ($1::uuid, $2::uuid, 1, $3, 'video/mp4', 'a.mp4', now(), 'UPLOADED', 'QUEUED', now())`, t.video, t.lesson, `src/${t.video}`);
  for (const s of [t.enrolled, t.outsider]) await q(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, gen_random_uuid(), 'A', $2, now())`, s, `${s}@x.test`);
  await q(`INSERT INTO video_course_enrollments (id, student_id, course_id, status, updated_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'ACTIVE', now())`, t.enrolled, t.course);

  const runs: Array<Record<string, string>> = [];
  const handler = createVideoProcessingHandler({ db: prisma as never, runner: { async run(r) { runs.push(r.env); return { executionName: `exec-${runs.length}` }; } } });
  await handler({ videoId: t.video, version: 1, dispatchKey: 'k1' }, { attempt: 1, fenceToken: 'T1' });
  await handler({ videoId: t.video, version: 1, dispatchKey: 'k1' }, { attempt: 2, fenceToken: 'T1' });
  assert.equal(runs.length, 1);

  let speechCalls = 0;
  const speechJson = JSON.stringify({ results: [{ alternatives: [{ transcript: 'Hoje vamos estudar ligação iônica entre sódio e cloro.', words: [{ word: 'Hoje', startOffset: '0s', endOffset: '0.5s' }, { word: 'cloro.', startOffset: '4s', endOffset: '5s' }] }], resultEndOffset: '5s', languageCode: 'pt-br' }] });
  const transcribe = async (input: any) => processVideoTranscription({ ...input, outputGcsPrefix: 'gs://b/out/' }, {
    db: prisma as never,
    transcribe: {
      speech: { async start() { speechCalls++; return { name: 'op-1', done: false }; }, async poll() { return { name: 'op-1', done: true, results: { 'gs://b/audio.flac': { uri: 'gs://b/out/result.json' } } }; } } as never,
      storage: { async readText() { return speechJson; } }, pollIntervalMs: 1, sleep: async () => undefined,
    },
    index: { embeddings: { model: 'mock-embedding', version: 'v-test', async createEmbeddings(texts: string[]) { return texts.map(() => unit); } }, scope: resolveVideoKnowledgeScope as never, vectorType: 'extensions.vector' },
  });
  const deps = { db: prisma as never, audioUri: (k: string) => `gs://b/${k}`, heartbeatMs: 50, transcribe,
    processHls: async ({ audioKey }: { audioKey: string }) => ({ outputKey: `video-courses/${t.video}/hls/index.m3u8`, durationSeconds: 5, audioKey }) };
  const env = runs[0]!;
  const outcome = await runVideoJob({ videoId: env.VIDEO_ID!, version: Number(env.VIDEO_VERSION), dispatchKey: env.VIDEO_DISPATCH_KEY!, fenceToken: env.FENCE_TOKEN! }, deps);
  assert.deepEqual(outcome, { status: 'READY', transcription: 'DONE' });
  // Execução duplicada do mesmo disparo: STALE, sem nova transcrição.
  assert.deepEqual(await runVideoJob({ videoId: t.video, version: 1, dispatchKey: 'k1', fenceToken: 'T1' }, deps), { status: 'STALE' });
  assert.equal(speechCalls, 1);

  const transcripts = await prisma.$queryRawUnsafe<Array<{ status: string; index_status: string }>>(`SELECT status, index_status FROM video_course_transcripts WHERE video_id = $1::uuid`, t.video);
  assert.deepEqual(transcripts, [{ status: 'READY', index_status: 'INDEXED' }]);
  const search = async (viewer: any) => (await searchReadyKnowledgeChunks({ viewer, teacherId: t.teacher, monitorId: t.monitor, subjectId: t.subject, queryText: 'ligação iônica', queryEmbedding: unit, limit: 10 }));
  const enrolled = await search({ kind: 'student', studentId: t.enrolled });
  assert.equal(enrolled.length, 1);
  assert.equal(enrolled[0]!.sourceCourseId, t.course);
  assert.match(enrolled[0]!.content, /ligação iônica/);
  assert.equal((await search({ kind: 'student', studentId: t.outsider })).length, 0);
  assert.equal((await search(undefined)).length, 0);
  // Apagar o curso remove documento e chunks (cascade).
  await q(`DELETE FROM video_courses WHERE id = $1::uuid`, t.course);
  assert.equal((await search({ kind: 'owner' })).length, 0);
});

test('indexação atrasada da v1 (embeddings lentos) não apaga nem sobrescreve o índice da v2', { skip: !url }, async () => {
  const { prisma } = await import('../../../../lib/prisma.js');
  const { saveVideoTranscript } = await import('../../transcription/transcript-repository.js');
  const { indexVideoTranscript } = await import('../../transcription/index-video-transcript.js');
  const { resolveVideoKnowledgeScope } = await import('../../resolve-video-knowledge-scope.js');
  const q = (sql: string, ...v: unknown[]) => prisma.$executeRawUnsafe(sql, ...v);
  const id = () => randomUUID();
  const t = { teacher: id(), monitor: id(), subject: id(), course: id(), module: id(), lesson: id(), v1: id(), v2: id() };
  await q(`INSERT INTO teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, gen_random_uuid(), 'T', $2, $2, 'a', $2, now(), now())`, t.teacher, `t-${t.teacher}`);
  await q(`INSERT INTO monitors (id, teacher_id, name, updated_at) VALUES ($1::uuid, $2::uuid, 'M', now())`, t.monitor, t.teacher);
  await q(`INSERT INTO monitor_subjects (id, monitor_id, name, position, updated_at) VALUES ($1::uuid, $2::uuid, 'S', 0, now())`, t.subject, t.monitor);
  await q(`INSERT INTO video_courses (id, teacher_id, monitor_id, subject_id, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, now())`, t.course, t.teacher, t.monitor, t.subject);
  await q(`INSERT INTO video_course_modules (id, course_id, title, updated_at) VALUES ($1::uuid, $2::uuid, 'M', now())`, t.module, t.course);
  await q(`INSERT INTO video_course_lessons (id, module_id, title, updated_at) VALUES ($1::uuid, $2::uuid, 'Aula', now())`, t.lesson, t.module);
  await q(`INSERT INTO video_course_videos (id, lesson_id, version, storage_key, content_type, file_name, upload_expires_at, upload_status, processing_status, updated_at) VALUES ($1::uuid, $2::uuid, 1, $3, 'video/mp4', 'a.mp4', now(), 'UPLOADED', 'READY', now())`, t.v1, t.lesson, `src/${t.v1}`);
  const transcript = (text: string) => ({ fullText: text, segments: [{ startSec: 0, endSec: 5, text }], durationSec: 5, provider: 'google-stt-v2' as const, model: 'long', costEstimate: null });
  await saveVideoTranscript(prisma as never, { videoId: t.v1, version: 1, result: transcript('texto da versão um') });
  const embeddings = (onCall?: () => Promise<void>) => ({ model: 'mock', version: 'v', async createEmbeddings(texts: string[]) { await onCall?.(); return texts.map(() => unit); } });
  const deps = { scope: resolveVideoKnowledgeScope as never, vectorType: 'extensions.vector' };
  // Durante os embeddings da v1, a v2 é enviada, transcrita e indexada.
  const late = await indexVideoTranscript(prisma as never, { videoId: t.v1, version: 1 }, { ...deps, embeddings: embeddings(async () => {
    await q(`INSERT INTO video_course_videos (id, lesson_id, version, storage_key, content_type, file_name, upload_expires_at, upload_status, processing_status, updated_at) VALUES ($1::uuid, $2::uuid, 2, $3, 'video/mp4', 'b.mp4', now(), 'UPLOADED', 'READY', now())`, t.v2, t.lesson, `src/${t.v2}`);
    await saveVideoTranscript(prisma as never, { videoId: t.v2, version: 2, result: transcript('texto da versão dois') });
    await indexVideoTranscript(prisma as never, { videoId: t.v2, version: 2 }, { ...deps, embeddings: embeddings() });
  }) });
  assert.equal(late.superseded, true);
  const docs = await prisma.$queryRawUnsafe<Array<{ source_video_id: string; content: string }>>(`SELECT d.source_video_id::text, c.content FROM monitor_documents d JOIN document_chunks c ON c.document_id = d.id WHERE d.source_course_id = $1::uuid`, t.course);
  assert.deepEqual(docs, [{ source_video_id: t.v2, content: 'texto da versão dois' }]);
});
