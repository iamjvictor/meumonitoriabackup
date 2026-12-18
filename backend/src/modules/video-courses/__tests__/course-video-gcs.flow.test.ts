import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import Fastify from 'fastify';
import test from 'node:test';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { studentVideoCoursesRoutes } from '../student-video-courses.routes.js';
import { InMemoryLessonProgressStore } from '../progress/lesson-progress.store.js';
import { videoCoursesRoutes } from '../video-courses.routes.js';
import { VideoCourseProcessingWorker } from '../services/video-course-processing-worker.js';
import { createCourseVideoGcsStorage } from '../storage/course-video-gcs.storage.js';

const ready = Boolean(
  process.env.STORAGE_EMULATOR_HOST && process.env.COURSE_VIDEOS_GCS_BUCKET &&
  process.env.VIDEO_COURSE_TEST_FIXTURE && process.env.FFMPEG_PATH && process.env.FFPROBE_PATH,
);
const courseId = randomUUID();
const lessonId = randomUUID();
const teacherId = '11111111-1111-4111-8111-111111111111';
const studentId = '22222222-2222-4222-8222-222222222222';

test('GCS video E2E: teacher upload, verified completion, FFmpeg HLS, authenticated playback and denial', { skip: !ready }, async () => {
  const env = { ...process.env, VIDEO_COURSES_PROCESSOR_MODE: 'LOCAL_FFMPEG' };
  const storage = createCourseVideoGcsStorage(env);
  let video: any = null;
  let durationSeconds: number | null = null;
  let enrolled = true;
  let courseStatus = 'DRAFT';
  const course = () => ({
    id: courseId, teacherId: 'teacher-db-id', title: 'Curso de teste GCS', description: '', priceCents: 100000,
    status: courseStatus, coverKey: null, monitorId: 'monitor-id', updatedAt: new Date(),
    teacher: { status: 'active', paymentAccounts: [{ status: 'APPROVED', generalStatus: 'APPROVED', walletId: 'wallet' }] },
    monitor: { id: 'monitor-id', name: 'Monitor', status: 'PUBLISHED', teacherId: 'teacher-db-id', priceCents: 5000, teacher: { teacherPercentage: 50 } },
    modules: [{ id: randomUUID(), title: 'Módulo', position: 0, lessons: [{ id: lessonId, title: 'Aula', position: 0, durationSeconds, videos: video ? [video] : [] }] }],
  });
  const teacherDb = {
    videoCourse: { async findFirst() { return course(); } },
    videoCourseLesson: { async findFirst() { return { id: lessonId, videos: video ? [video] : [] }; } },
    async $transaction(callback: (tx: any) => Promise<unknown>) {
      return callback({
        async $queryRaw() {},
        videoCourseVideo: {
          async findFirst() { return video ? { version: video.version } : null; },
          async create({ data }: any) { video = { ...data, outputKey: null, etag: null, errorCode: null }; return video; },
          async update({ data }: any) { video = { ...video, ...data }; return video; },
        },
        videoCourseProcessingJob: { async upsert() { return {}; } },
      });
    },
    videoCourseVideo: { async findFirst() { return video; } },
  };
  const teacherApp = Fastify();
  teacherApp.setErrorHandler(createErrorHandler(() => undefined));
  await teacherApp.register(videoCoursesRoutes, {
    prefix: '/api/v1/teachers/me/courses', db: teacherDb as never, storageEnv: env,
    auth: async (request: any) => { request.user = { id: teacherId, role: 'teacher' }; },
  } as any);

  let enrolledVideoKey: string | null = null;
  const studentDb = {
    student: { async findUnique() { return { id: studentId }; } },
    sponsoredSeat: { async findMany() { return []; } },
    videoCourseEnrollment: { async findFirst(args: any) {
      if (!enrolled) return null;
      enrolledVideoKey = args.where.courseId;
      const currentCourse = course();
      return { course: { ...currentCourse, modules: currentCourse.modules } };
    } },
    videoCourseLesson: { async findFirst(args: any) {
      if (args.where.id !== lessonId || !video) return null;
      return { id: lessonId, title: 'Aula', position: 0, durationSeconds, videos: [video] };
    } },
  };
  const studentApp = Fastify();
  studentApp.setErrorHandler(createErrorHandler(() => undefined));
  await studentApp.register(studentVideoCoursesRoutes, {
    progressStore: new InMemoryLessonProgressStore(),
    prefix: '/api/v1/student/courses', db: studentDb as never, storageEnv: env,
    auth: async (request: any) => { request.user = { id: studentId, role: 'student' }; },
  } as any);

  const storageKeys: string[] = [];
  try {
    const fixture = await readFile(process.env.VIDEO_COURSE_TEST_FIXTURE!);
    const uploadSession = await teacherApp.inject({
      method: 'POST', url: `/api/v1/teachers/me/courses/${courseId}/lessons/${lessonId}/video-uploads`,
      payload: { fileName: 'video-sintetico.mp4', sizeBytes: (await stat(process.env.VIDEO_COURSE_TEST_FIXTURE!)).size, contentType: 'video/mp4' },
    });
    assert.equal(uploadSession.statusCode, 201, uploadSession.body);
    const session = uploadSession.json().data;
    const uploaded = await fetch(session.uploadUrl, { method: 'PUT', headers: session.headers, body: fixture });
    assert.equal(uploaded.status, 200);
    video = { ...video, id: session.uploadId };
    storageKeys.push(video.storageKey);

    const completed = await teacherApp.inject({ method: 'POST', url: `/api/v1/teachers/me/courses/${courseId}/lessons/${lessonId}/video-uploads/${session.uploadId}/complete` });
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(completed.json().data.modules[0].lessons[0].video.status, 'PROCESSING');

    const workerDb: any = {
      async $queryRaw() { return [{ id: 'job-id', videoId: video.id, storageKey: video.storageKey, providerJobId: null, idempotencyKey: randomUUID(), attempts: 1, lessonId }]; },
      async $transaction(callback: (tx: any) => Promise<unknown>) {
        return callback({
          videoCourseProcessingJob: { async update() { return {}; } },
          videoCourseVideo: { async update({ data }: any) { video = { ...video, ...data }; return video; } },
          videoCourseLesson: { async update({ data }: any) { durationSeconds = data.durationSeconds; return {}; } },
        });
      },
      videoCourseProcessingJob: { async findMany() { return []; } },
    };
    const worker = new VideoCourseProcessingWorker(workerDb, env, fetch, () => new Date(), storage);
    assert.equal(await worker.runOnce(), true);
    assert.equal(video.processingStatus, 'READY');
    assert.match(video.outputKey, /^video-courses\/.+\/hls\/index\.m3u8$/);
    courseStatus = 'PUBLISHED';
    storageKeys.push(video.outputKey, `${video.outputKey.slice(0, video.outputKey.lastIndexOf('/') + 1)}segment-0000.ts`);

    const studentPlayback = await studentApp.inject({ method: 'GET', url: `/api/v1/student/courses/${courseId}/lessons/${lessonId}/playback` });
    assert.equal(studentPlayback.statusCode, 200, studentPlayback.body);
    const playbackUrl = new URL(studentPlayback.json().data.playbackUrl);
    const manifest = await studentApp.inject({ method: 'GET', url: playbackUrl.pathname });
    assert.equal(manifest.statusCode, 200, manifest.body);
    assert.match(manifest.body, /#EXTM3U/);
    assert.match(manifest.body, /\/api\/v1\/student\/courses\//);
    const segmentName = manifest.body.split(/\r?\n/).find((line) => line.endsWith('.ts'));
    assert.ok(segmentName);
    const segment = await studentApp.inject({ method: 'GET', url: new URL(segmentName!, `http://127.0.0.1${playbackUrl.pathname}`).pathname });
    assert.equal(segment.statusCode, 200, segment.body);
    assert.ok(segment.rawPayload.length > 0);

    enrolled = false;
    const denied = await studentApp.inject({ method: 'GET', url: playbackUrl.pathname });
    assert.equal(denied.statusCode, 404);
    const deniedSegment = await studentApp.inject({ method: 'GET', url: new URL(segmentName!, `http://127.0.0.1${playbackUrl.pathname}`).pathname });
    assert.equal(deniedSegment.statusCode, 404);
    assert.equal(enrolledVideoKey, courseId);
  } finally {
    await Promise.all([...new Set(storageKeys)].map((key) => storage.delete(key).catch(() => undefined)));
    await teacherApp.close();
    await studentApp.close();
  }
});
