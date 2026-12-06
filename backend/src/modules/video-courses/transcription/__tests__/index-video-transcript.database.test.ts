import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import type { VideoTranscriptResult } from '../types.js';
import type { ResolveVideoKnowledgeScope, TranscriptEmbeddings } from '../index-video-transcript.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const seg = (startSec: number, endSec: number, text: string) => ({ startSec, endSec, text });
const SEGMENTS = [seg(0, 20, 'Introdução às equações.'), seg(20, 45, 'Forma geral ax2 + bx + c.'), seg(45, 70, 'Discriminante delta.'), seg(130, 150, 'Exemplo resolvido.')];
const result = (segments = SEGMENTS): VideoTranscriptResult => ({ fullText: segments.map((s) => s.text).join(' '), segments, durationSec: 150, provider: 'google-stt-v2', model: 'long', costEstimate: null });
const vectorFor = (text: string) => { const hash = createHash('sha256').update(text).digest(); return Array.from({ length: 2048 }, (_, i) => (hash[i % 32]! - 128) / 128); };
function embeddings(overrides: Partial<TranscriptEmbeddings> = {}): TranscriptEmbeddings & { calls: string[][] } {
  const calls: string[][] = [];
  return { calls, model: 'mock-embedding', version: 'v-test', async createEmbeddings(texts: string[]) { calls.push(texts); return texts.map(vectorFor); }, ...overrides } as never;
}

test('buildTimeWindows groups by time/size without splitting segments', async () => {
  const { buildTimeWindows } = await import('../index-video-transcript.js');
  assert.deepEqual(buildTimeWindows(SEGMENTS, 60, 1800).map((w) => [w.startSec, w.endSec]), [[0, 45], [45, 70], [130, 150]]);
  assert.equal(buildTimeWindows([seg(0, 10, 'a'), seg(10, 20, 'b')], 60, 2).length, 2);
  assert.deepEqual(buildTimeWindows([seg(0, 500, 'segmento longo')], 60, 1800), [{ text: 'segmento longo', startSec: 0, endSec: 500 }]);
  assert.deepEqual(buildTimeWindows([seg(0, 1, '  ')], 60, 1800), []);
});

test('indexVideoTranscript: provenance, idempotent reindex, version replacement, failures, missing scope and cascades', { skip: !url }, async () => {
  process.env.DATABASE_URL = url;
  const pool = new pg.Pool({ connectionString: url });
  const { prisma } = await import('../../../../lib/prisma.js');
  const { saveVideoTranscript, loadVideoTranscript } = await import('../transcript-repository.js');
  const { indexVideoTranscript, TranscriptIndexError } = await import('../index-video-transcript.js');
  const q = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await pool.query<T>(sql, params)).rows;

  async function fixture() {
    const id = randomUUID();
    const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date() } });
    const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'M', status: 'PUBLISHED' } });
    const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: `S${id}`, position: 1 } });
    const course = await prisma.videoCourse.create({ data: { teacherId: teacher.id, monitorId: monitor.id } });
    const module = await prisma.videoCourseModule.create({ data: { courseId: course.id, title: 'M', position: 1 } });
    const lesson = await prisma.videoCourseLesson.create({ data: { moduleId: module.id, title: 'Aula de equações', position: 1 } });
    const video = (version: number) => prisma.videoCourseVideo.create({ data: { lessonId: lesson.id, version, storageKey: `k-${randomUUID()}`, contentType: 'video/mp4', fileName: 'a.mp4', uploadExpiresAt: new Date(Date.now() + 1e6) } });
    const v1 = await video(1);
    const scopeFor = (videoId: string): Awaited<ReturnType<ResolveVideoKnowledgeScope>> => ({ ok: true, teacherId: teacher.id, monitorId: monitor.id, subjectId: subject.id, courseId: course.id, lessonId: lesson.id });
    const scope: ResolveVideoKnowledgeScope = async (_db, videoId) => scopeFor(videoId);
    return { teacher, monitor, subject, course, module, lesson, v1, video, scope };
  }
  const docs = (videoId: string) => q<{ id: string; tag: string; status: string; source_course_id: string; monitor_id: string; subject_id: string }>('SELECT id::text, tag::text, status::text, source_course_id::text, monitor_id::text, subject_id::text FROM monitor_documents WHERE source_video_id = $1', [videoId]);
  const chunks = (documentId: string) => q<{ chunk_index: number; content: string; status: string; provenance: Record<string, unknown>; has_embedding: boolean; embedding_model: string; generation_id: string | null }>('SELECT chunk_index, content, status::text, provenance, embedding IS NOT NULL AS has_embedding, embedding_model, generation_id::text FROM document_chunks WHERE document_id = $1::uuid ORDER BY chunk_index', [documentId]);
  const indexStatus = async (videoId: string, version: number) => (await loadVideoTranscript(prisma, { videoId, version }))?.indexStatus;

  // --- CA4: provenance + READY chunks searchable by the existing retrieval predicates
  const f = await fixture();
  await saveVideoTranscript(prisma, { videoId: f.v1.id, version: 1, result: result() });
  const emb = embeddings();
  const first = await indexVideoTranscript(prisma, { videoId: f.v1.id, version: 1 }, { embeddings: emb, scope: f.scope });
  assert.deepEqual(first, { indexStatus: 'INDEXED', chunkCount: 3 }); assert.equal(await indexStatus(f.v1.id, 1), 'INDEXED');
  const [doc] = await docs(f.v1.id); assert.equal((await docs(f.v1.id)).length, 1);
  assert.deepEqual({ tag: doc!.tag, status: doc!.status, course: doc!.source_course_id, monitor: doc!.monitor_id, subject: doc!.subject_id }, { tag: 'VIDEO_TRANSCRIPT', status: 'READY', course: f.course.id, monitor: f.monitor.id, subject: f.subject.id });
  const rows = await chunks(doc!.id);
  assert.deepEqual(rows.map((r) => r.provenance), [
    { source: 'video_course', courseId: f.course.id, lessonId: f.lesson.id, videoId: f.v1.id, version: 1, startSec: 0, endSec: 45 },
    { source: 'video_course', courseId: f.course.id, lessonId: f.lesson.id, videoId: f.v1.id, version: 1, startSec: 45, endSec: 70 },
    { source: 'video_course', courseId: f.course.id, lessonId: f.lesson.id, videoId: f.v1.id, version: 1, startSec: 130, endSec: 150 },
  ]);
  assert.ok(rows.every((r) => r.status === 'READY' && r.has_embedding && r.embedding_model === 'mock-embedding' && r.generation_id === null));
  assert.equal(rows[0]!.content, 'Introdução às equações. Forma geral ax2 + bx + c.');

  // --- reindex same version: no duplicates, same document
  const again = await indexVideoTranscript(prisma, { videoId: f.v1.id, version: 1 }, { embeddings: embeddings(), scope: f.scope });
  assert.equal(again.chunkCount, 3); const afterDocs = await docs(f.v1.id); assert.equal(afterDocs.length, 1); assert.equal(afterDocs[0]!.id, doc!.id); assert.equal((await chunks(doc!.id)).length, 3);

  // --- changed text replaces chunks
  await saveVideoTranscript(prisma, { videoId: f.v1.id, version: 1, result: result([seg(0, 30, 'Texto corrigido.')]) });
  assert.equal(await indexStatus(f.v1.id, 1), 'PENDING');
  await indexVideoTranscript(prisma, { videoId: f.v1.id, version: 1 }, { embeddings: embeddings(), scope: f.scope });
  assert.deepEqual((await chunks(doc!.id)).map((r) => r.content), ['Texto corrigido.']);

  // --- embedding failure keeps previous index, marks FAILED; transcript changed mid-flight is rejected
  await saveVideoTranscript(prisma, { videoId: f.v1.id, version: 1, result: result([seg(0, 30, 'Terceira versão.')]) });
  await assert.rejects(indexVideoTranscript(prisma, { videoId: f.v1.id, version: 1 }, { embeddings: embeddings({ async createEmbeddings() { throw new Error('provider down'); } }), scope: f.scope }), /provider down/);
  assert.equal(await indexStatus(f.v1.id, 1), 'FAILED'); assert.deepEqual((await chunks(doc!.id)).map((r) => r.content), ['Texto corrigido.']);
  await assert.rejects(indexVideoTranscript(prisma, { videoId: f.v1.id, version: 1 }, { embeddings: embeddings({ async createEmbeddings(texts) { await saveVideoTranscript(prisma, { videoId: f.v1.id, version: 1, result: result([seg(0, 30, 'Quarta versão.')]) }); return texts.map(vectorFor); } }), scope: f.scope }), (e: unknown) => e instanceof TranscriptIndexError && e.code === 'TRANSCRIPT_CHANGED');
  assert.deepEqual((await chunks(doc!.id)).map((r) => r.content), ['Texto corrigido.']);
  await indexVideoTranscript(prisma, { videoId: f.v1.id, version: 1 }, { embeddings: embeddings(), scope: f.scope });
  assert.deepEqual((await chunks(doc!.id)).map((r) => r.content), ['Quarta versão.']); assert.equal(await indexStatus(f.v1.id, 1), 'INDEXED');

  // --- not READY is a caller error
  const pending = await fixture();
  await assert.rejects(indexVideoTranscript(prisma, { videoId: pending.v1.id, version: 1 }, { embeddings: embeddings(), scope: pending.scope }), (e: unknown) => e instanceof TranscriptIndexError && e.code === 'TRANSCRIPT_NOT_READY');

  // --- new version of the lesson replaces the previous one; a late index of the old one is superseded
  const v2 = await f.video(2);
  await saveVideoTranscript(prisma, { videoId: v2.id, version: 2, result: result([seg(0, 20, 'Versão dois do vídeo.')]) });
  const late = await indexVideoTranscript(prisma, { videoId: f.v1.id, version: 1 }, { embeddings: embeddings(), scope: f.scope });
  assert.equal(late.superseded, true); assert.equal((await docs(f.v1.id)).length, 1); // still untouched until v2 is indexed
  await indexVideoTranscript(prisma, { videoId: v2.id, version: 2 }, { embeddings: embeddings(), scope: f.scope });
  assert.equal((await docs(f.v1.id)).length, 0); assert.equal((await chunks(doc!.id)).length, 0);
  const [doc2] = await docs(v2.id); const v2chunks = await chunks(doc2!.id);
  assert.deepEqual(v2chunks.map((r) => [r.content, r.provenance.version, r.provenance.videoId]), [['Versão dois do vídeo.', 2, v2.id]]);
  assert.equal(Number((await q('SELECT count(*) FROM monitor_documents WHERE tag = \'VIDEO_TRANSCRIPT\' AND source_course_id = $1', [f.course.id]))[0]!.count), 1);

  // --- missing scope: no failure, transcript kept, nothing searchable (and a previously indexed doc is removed)
  for (const reason of ['MISSING_MONITOR', 'MISSING_SUBJECT'] as const) {
    const m = await fixture();
    await saveVideoTranscript(prisma, { videoId: m.v1.id, version: 1, result: result() });
    const missing = await indexVideoTranscript(prisma, { videoId: m.v1.id, version: 1 }, { embeddings: emb, scope: async () => ({ ok: false, reason }) });
    assert.deepEqual(missing, { indexStatus: 'NOT_INDEXED_MISSING_SCOPE', chunkCount: 0 });
    assert.equal((await docs(m.v1.id)).length, 0); const t = await loadVideoTranscript(prisma, { videoId: m.v1.id, version: 1 });
    assert.equal(t?.status, 'READY'); assert.equal(t?.indexStatus, 'NOT_INDEXED_MISSING_SCOPE'); assert.equal(t?.errorCode, null);
    await indexVideoTranscript(prisma, { videoId: m.v1.id, version: 1 }, { embeddings: emb, scope: m.scope }); assert.equal((await docs(m.v1.id)).length, 1);
    await indexVideoTranscript(prisma, { videoId: m.v1.id, version: 1 }, { embeddings: emb, scope: async () => ({ ok: false, reason }) });
    assert.equal((await docs(m.v1.id)).length, 0); assert.equal(await indexStatus(m.v1.id, 1), 'NOT_INDEXED_MISSING_SCOPE');
    await prisma.videoCourse.delete({ where: { id: m.course.id } });
  }

  // --- deletion of video / lesson / course removes documents and chunks
  const chunkCountFor = async (courseId: string) => Number((await q('SELECT count(*) FROM document_chunks c JOIN monitor_documents d ON d.id = c.document_id WHERE d.source_course_id = $1', [courseId]))[0]!.count);
  for (const target of ['video', 'lesson', 'course'] as const) {
    const d = await fixture();
    await saveVideoTranscript(prisma, { videoId: d.v1.id, version: 1, result: result() });
    await indexVideoTranscript(prisma, { videoId: d.v1.id, version: 1 }, { embeddings: emb, scope: d.scope });
    assert.equal(await chunkCountFor(d.course.id), 3, target);
    if (target === 'video') await prisma.videoCourseVideo.delete({ where: { id: d.v1.id } });
    if (target === 'lesson') await prisma.videoCourseLesson.delete({ where: { id: d.lesson.id } });
    if (target === 'course') await prisma.videoCourse.delete({ where: { id: d.course.id } });
    assert.equal(await chunkCountFor(d.course.id), 0, target); assert.equal((await docs(d.v1.id)).length, 0, target);
  }
  await pool.end(); await prisma.$disconnect();
});

test('silent transcript: READY with 0 segments creates no document/chunks and is INDEXED with 0 chunks', { skip: !url }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../../../lib/prisma.js');
  const { saveVideoTranscript, loadVideoTranscript } = await import('../transcript-repository.js');
  const { indexVideoTranscript } = await import('../index-video-transcript.js');
  const id = randomUUID();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date() } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'M', status: 'PUBLISHED' } });
  const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: `S${id}`, position: 1 } });
  const course = await prisma.videoCourse.create({ data: { teacherId: teacher.id, monitorId: monitor.id } });
  const module = await prisma.videoCourseModule.create({ data: { courseId: course.id, title: 'M', position: 1 } });
  const lesson = await prisma.videoCourseLesson.create({ data: { moduleId: module.id, title: 'L', position: 1 } });
  const video = await prisma.videoCourseVideo.create({ data: { lessonId: lesson.id, version: 1, storageKey: `k-${id}`, contentType: 'video/mp4', fileName: 'a.mp4', uploadExpiresAt: new Date(Date.now() + 1e6) } });
  const scope = async () => ({ ok: true as const, teacherId: teacher.id, monitorId: monitor.id, subjectId: subject.id, courseId: course.id, lessonId: lesson.id });
  const count = async () => (await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM monitor_documents WHERE source_course_id = ${course.id}::uuid`)[0]!.n;
  const emb = embeddings();
  await saveVideoTranscript(prisma, { videoId: video.id, version: 1, result: result([seg(0, 10, 'Texto inicial.')]) });
  await indexVideoTranscript(prisma, { videoId: video.id, version: 1 }, { embeddings: emb, scope }); assert.equal(await count(), 1n);
  await saveVideoTranscript(prisma, { videoId: video.id, version: 1, result: result([]) });
  const outcome = await indexVideoTranscript(prisma, { videoId: video.id, version: 1 }, { embeddings: emb, scope });
  assert.deepEqual(outcome, { indexStatus: 'INDEXED', chunkCount: 0 }); assert.equal(await count(), 0n);
  assert.equal((await loadVideoTranscript(prisma, { videoId: video.id, version: 1 }))?.indexStatus, 'INDEXED'); assert.equal(emb.calls.length, 1);
  await prisma.videoCourse.delete({ where: { id: course.id } }); await prisma.$disconnect();
});

test('processVideoTranscription: NO_AUDIO_TRACK and provider failures are stored as FAILED without failing the video; all writes go through the guard', { skip: !url }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../../../lib/prisma.js');
  const { processVideoTranscription } = await import('../process-video-transcription.js');
  const { loadVideoTranscript } = await import('../transcript-repository.js');
  const id = randomUUID();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date() } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'M', status: 'PUBLISHED' } });
  const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: `S${id}`, position: 1 } });
  const course = await prisma.videoCourse.create({ data: { teacherId: teacher.id, monitorId: monitor.id } });
  const module = await prisma.videoCourseModule.create({ data: { courseId: course.id, title: 'M', position: 1 } });
  const lesson = await prisma.videoCourseLesson.create({ data: { moduleId: module.id, title: 'L', position: 1 } });
  const mk = (version: number) => prisma.videoCourseVideo.create({ data: { lessonId: lesson.id, version, storageKey: `k-${randomUUID()}`, contentType: 'video/mp4', fileName: 'a.mp4', uploadExpiresAt: new Date(Date.now() + 1e6) } });
  const scope = async () => ({ ok: true as const, teacherId: teacher.id, monitorId: monitor.id, subjectId: subject.id, courseId: course.id, lessonId: lesson.id });
  let guarded = 0; const guard = <T>(effect: (tx: never) => Promise<T>) => { guarded++; return prisma.$transaction((tx) => effect(tx as never)); };
  const operation = { name: 'op', done: true, results: { 'gs://b/a.flac': { uri: 'gs://b/out.json' } } };
  const speech = { async start() { return operation; }, async poll() { return operation; } };
  const json = JSON.stringify({ results: [{ alternatives: [{ transcript: 'Olá turma.', words: [{ startOffset: '0s', endOffset: '2s', word: 'Olá' }] }], resultEndOffset: '2s' }], metadata: { totalBilledDuration: '2s' } });
  const deps = { db: prisma, transcribe: { speech, storage: { async readText() { return json; } } }, index: { embeddings: embeddings(), scope } };
  const base = { outputGcsPrefix: 'gs://b/out/', guard: guard as never };

  const silent = await mk(1);
  assert.deepEqual(await processVideoTranscription({ ...base, videoId: silent.id, version: 1, audioUri: null }, deps), { status: 'FAILED', errorCode: 'NO_AUDIO_TRACK', retryable: false });
  assert.deepEqual([(await loadVideoTranscript(prisma, { videoId: silent.id, version: 1 }))?.status, (await loadVideoTranscript(prisma, { videoId: silent.id, version: 1 }))?.errorCode], ['FAILED', 'NO_AUDIO_TRACK']); assert.equal(guarded, 1);

  const failing = await mk(2); guarded = 0;
  const denied = { ...deps, transcribe: { speech: { async start() { return { name: 'o', done: true, error: { code: 8, message: 'quota' } }; }, async poll() { return operation; } }, storage: deps.transcribe.storage } };
  assert.deepEqual(await processVideoTranscription({ ...base, videoId: failing.id, version: 2, audioUri: 'gs://b/a.flac' }, denied), { status: 'FAILED', errorCode: 'STT_QUOTA_EXCEEDED', retryable: true });
  assert.equal((await loadVideoTranscript(prisma, { videoId: failing.id, version: 2 }))?.errorCode, 'STT_QUOTA_EXCEEDED'); assert.equal(guarded, 2); // processing marker + failure

  const ok = await mk(3); guarded = 0;
  const done = await processVideoTranscription({ ...base, videoId: ok.id, version: 3, audioUri: 'gs://b/a.flac' }, deps);
  assert.deepEqual(done, { status: 'READY', indexStatus: 'INDEXED', chunkCount: 1 }); assert.equal(guarded, 3); // processing marker, save, index swap
  const t = await loadVideoTranscript(prisma, { videoId: ok.id, version: 3 }); assert.deepEqual([t?.status, t?.fullText, t?.segments], ['READY', 'Olá turma.', [{ startSec: 0, endSec: 2, text: 'Olá turma.' }]]);

  const controller = new AbortController(); controller.abort(new DOMException('stop', 'AbortError'));
  await assert.rejects(processVideoTranscription({ ...base, videoId: ok.id, version: 3, audioUri: 'gs://b/a.flac', signal: controller.signal }, deps), (e: Error) => e.name === 'AbortError');
  assert.equal((await loadVideoTranscript(prisma, { videoId: ok.id, version: 3 }))?.status, 'READY'); // abort never rewrites a good transcript
  await prisma.videoCourse.delete({ where: { id: course.id } }); await prisma.$disconnect();
});

test('with the real resolveVideoKnowledgeScope: module subject wins, missing subject/monitor ends NOT_INDEXED_MISSING_SCOPE', { skip: !url }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../../../lib/prisma.js');
  const { saveVideoTranscript, loadVideoTranscript } = await import('../transcript-repository.js');
  const { indexVideoTranscript } = await import('../index-video-transcript.js');
  const { resolveVideoKnowledgeScope } = await import('../../resolve-video-knowledge-scope.js');
  const id = randomUUID();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date() } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'M', status: 'PUBLISHED' } });
  const courseSubject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: `C${id}`, position: 1 } });
  const moduleSubject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: `M${id}`, position: 2 } });
  const course = await prisma.videoCourse.create({ data: { teacherId: teacher.id } }); // no monitor yet
  const module = await prisma.videoCourseModule.create({ data: { courseId: course.id, title: 'M', position: 1 } });
  const lesson = await prisma.videoCourseLesson.create({ data: { moduleId: module.id, title: 'L', position: 1 } });
  const video = await prisma.videoCourseVideo.create({ data: { lessonId: lesson.id, version: 1, storageKey: `k-${id}`, contentType: 'video/mp4', fileName: 'a.mp4', uploadExpiresAt: new Date(Date.now() + 1e6) } });
  await saveVideoTranscript(prisma, { videoId: video.id, version: 1, result: result() });
  const deps = { embeddings: embeddings(), scope: resolveVideoKnowledgeScope as never };
  const statusOf = async () => (await loadVideoTranscript(prisma, { videoId: video.id, version: 1 }))?.indexStatus;
  const docSubject = async () => (await prisma.$queryRaw<Array<{ subject_id: string }>>`SELECT subject_id::text FROM monitor_documents WHERE source_video_id = ${video.id}::uuid`)[0]?.subject_id;

  assert.equal((await indexVideoTranscript(prisma, { videoId: video.id, version: 1 }, deps)).indexStatus, 'NOT_INDEXED_MISSING_SCOPE'); // missing monitor
  await prisma.$executeRaw`UPDATE video_courses SET monitor_id = ${monitor.id}::uuid WHERE id = ${course.id}::uuid`;
  assert.equal((await indexVideoTranscript(prisma, { videoId: video.id, version: 1 }, deps)).indexStatus, 'NOT_INDEXED_MISSING_SCOPE'); // missing subject
  await prisma.$executeRaw`UPDATE video_courses SET subject_id = ${courseSubject.id}::uuid WHERE id = ${course.id}::uuid`;
  assert.equal((await indexVideoTranscript(prisma, { videoId: video.id, version: 1 }, deps)).indexStatus, 'INDEXED'); assert.equal(await docSubject(), courseSubject.id);
  await prisma.$executeRaw`UPDATE video_course_modules SET subject_id = ${moduleSubject.id}::uuid WHERE id = ${module.id}::uuid`;
  await indexVideoTranscript(prisma, { videoId: video.id, version: 1 }, deps); assert.equal(await docSubject(), moduleSubject.id); assert.equal(await statusOf(), 'INDEXED');
  const chunkSubjects = await prisma.$queryRaw<Array<{ s: string }>>`SELECT DISTINCT c.subject_id::text AS s FROM document_chunks c JOIN monitor_documents d ON d.id = c.document_id WHERE d.source_video_id = ${video.id}::uuid`;
  assert.deepEqual(chunkSubjects.map((r) => r.s), [moduleSubject.id]);
  await prisma.videoCourse.delete({ where: { id: course.id } }); await prisma.$disconnect();
});
