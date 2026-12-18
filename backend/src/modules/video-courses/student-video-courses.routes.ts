import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { sponsoredEnvironment } from '../payments/application/commands/create-sponsored-seat-batch.use-case.js';
import { AppError } from '../../core/errors/app-error.js';
import { prisma } from '../../lib/prisma.js';
import { authMiddleware, getRequestAccessToken } from '../../middleware/auth.middleware.js';
import { readSessionClaims, SESSION_REPLACED_CODE, SESSION_REPLACED_MESSAGE, studentSessionGuard } from '../../core/session/student-active-session.js';
import { resolveCourseCoverUrl } from './storage/course-cover-url.js';
import { createGoogleCourseMaterialStorage, type CourseMaterialStorage } from './storage/course-material-storage.js';
import { createCourseVideoGcsStorage, type CourseVideoStorage } from './storage/course-video-gcs.storage.js';
import { courseMaterialContentDisposition } from './services/course-material-validation.js';
import { countHlsSegments, countingStream, playbackAssetPath, playbackDeliveryFromEnv, readHlsManifest, rewriteHlsManifest } from './services/hls-playback.js';
import type { VideoDelivery } from './storage/r2-video-delivery.js';
import { consoleVideoTelemetry, type VideoTelemetry } from './services/video-telemetry.js';
import { absoluteApiUrl } from './services/public-api-url.js';
import { HEARTBEAT_MIN_INTERVAL_MS, HEARTBEAT_CLOCK_SLACK_SECONDS, HEARTBEAT_FIRST_PULSE_MAX_SECONDS, buildCourseProgress, lessonProgressView, resumePositionFor, type OrderedLesson, type ProgressRow } from './progress/lesson-progress.js';
import { PrismaLessonProgressStore, type LessonProgressStore } from './progress/lesson-progress.store.js';
import { PLAYBACK_TOKEN_PARAM, PlaybackTokenError, playbackTokenConfigFromEnv, signPlaybackToken, verifyPlaybackToken } from './services/playback-token.js';

type Db = PrismaClient;
type Dependencies = { progressStore?: LessonProgressStore; db?: Db; storageEnv?: Record<string, string | undefined>; now?: () => Date; fetcher?: typeof fetch; auth?: typeof authMiddleware; courseMaterialStorage?: CourseMaterialStorage; courseVideoStorage?: CourseVideoStorage; videoDelivery?: VideoDelivery | null; telemetry?: VideoTelemetry; publicApiUrl?: string | null };

const uuid = z.string().uuid();
const heartbeatSchema = z.object({
  positionSeconds: z.number().finite().min(0).max(86_400),
  watchedSeconds: z.number().finite().min(0).max(3_600),
  level: z.enum(['720p', '360p']).optional(),
  bufferingMs: z.number().int().min(0).max(3_600_000).optional(),
  /** true no evento 'ended' do player: conclui a aula se a posição ≥ 90% (ou sem duração conhecida). */
  ended: z.boolean().optional(),
}).strict();

/** Heartbeat: no máximo 1 pulso a cada 20 s por aluno e aula (medido pelo banco); o delta creditado não passa do relógio desde o último pulso. Regras em progress/lesson-progress.ts. */
export { HEARTBEAT_MIN_INTERVAL_MS, HEARTBEAT_CLOCK_SLACK_SECONDS, HEARTBEAT_FIRST_PULSE_MAX_SECONDS };

function fail(code: string, statusCode: number, publicMessage: string): never {
  throw new AppError({ code, statusCode, publicMessage });
}

function storageError(error: unknown): never {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('VIDEO_STORAGE_NOT_CONFIGURED:') || message.startsWith('VIDEO_STORAGE_ENDPOINT_')) fail('VIDEO_STORAGE_NOT_CONFIGURED', 503, 'A reprodução de vídeo ainda não está configurada.');
  if (message.startsWith('VIDEO_PLAYBACK_OBJECT_UNAVAILABLE')) fail('VIDEO_PLAYBACK_UNAVAILABLE', 502, 'O vídeo não está disponível no armazenamento.');
  throw error;
}

function courseMaterialStorageError(error: unknown): never {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('COURSE_MATERIALS_STORAGE_NOT_CONFIGURED')) fail('COURSE_MATERIALS_STORAGE_NOT_CONFIGURED', 503, 'O armazenamento privado de materiais ainda não está configurado.');
  fail('COURSE_MATERIALS_STORAGE_FAILED', 502, 'Não foi possível acessar o armazenamento dos materiais.');
}
function courseVideoStorageError(error: unknown): never {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('COURSE_VIDEO_STORAGE_NOT_CONFIGURED:')) fail('VIDEO_STORAGE_NOT_CONFIGURED', 503, 'O armazenamento privado de vídeos ainda não está configurado.');
  fail('VIDEO_PLAYBACK_UNAVAILABLE', 502, 'O vídeo processado não está disponível no armazenamento.');
}

export async function studentVideoCoursesRoutes(app: FastifyInstance, dependencies: Dependencies = {}) {
  const db = dependencies.db ?? prisma;
  const storageEnv = dependencies.storageEnv ?? process.env;
  const now = dependencies.now ?? (() => new Date());
  const courseMaterialStorage = dependencies.courseMaterialStorage ?? createGoogleCourseMaterialStorage(storageEnv);
  const courseVideoStorage = dependencies.courseVideoStorage ?? createCourseVideoGcsStorage(storageEnv);
  const videoDelivery = dependencies.videoDelivery !== undefined ? dependencies.videoDelivery : playbackDeliveryFromEnv(storageEnv);
  const telemetry = dependencies.telemetry ?? consoleVideoTelemetry;

  const progressStore = dependencies.progressStore ?? new PrismaLessonProgressStore(db);

  const publicApiUrl = dependencies.publicApiUrl !== undefined ? dependencies.publicApiUrl : storageEnv.PUBLIC_API_URL;
  const tokenConfig = playbackTokenConfigFromEnv(storageEnv);
  const baseAuth = dependencies.auth ?? authMiddleware;
  const tokenAuthenticated = new WeakSet<object>();
  const tokenSession = new WeakMap<object, string>(); // session_id do link ?pt= (renovação do link mantém a mesma sessão)

  /**
   * HLS nativo (iOS) não envia Authorization: GET de playlist/segmento aceita `?pt=` (token curto, de uma aula e um aluno).
   * Qualquer outra rota, método ou ausência do parâmetro segue a autenticação normal.
   */
  app.addHook('onRequest', async (request) => {
    const queryToken = (request.query as Record<string, unknown> | undefined)?.[PLAYBACK_TOKEN_PARAM];
    const isPlaybackAsset = request.method === 'GET' && request.routeOptions.url?.endsWith('/lessons/:lessonId/playback/*');
    if (!tokenConfig || !isPlaybackAsset || typeof queryToken !== 'string') return baseAuth(request);
    const { courseId, lessonId } = request.params as { courseId: string; lessonId: string };
    let claims;
    try { claims = verifyPlaybackToken(tokenConfig.secret, queryToken, now()); }
    catch (error) {
      if (error instanceof PlaybackTokenError) fail('VIDEO_PLAYBACK_TOKEN_INVALID', 401, 'O link de reprodução expirou ou é inválido.');
      throw error;
    }
    if (claims.courseId !== courseId || claims.lessonId !== lessonId) fail('FORBIDDEN', 403, 'Este link de reprodução não vale para esta aula.');
    // Sessão única (R4): link emitido para uma sessão que outro login derrubou não toca mais o vídeo. Links antigos (sem sessão) valem até o TTL.
    const guard = studentSessionGuard();
    if (claims.sessionId && guard && !(await guard.isActiveSession(claims.userId, claims.sessionId))) fail(SESSION_REPLACED_CODE, 401, SESSION_REPLACED_MESSAGE);
    request.user = { id: claims.userId, role: 'student', emailVerified: true };
    tokenAuthenticated.add(request);
    if (claims.sessionId) tokenSession.set(request, claims.sessionId);
  });
  const nativeToken = (userId: string, courseId: string, lessonId: string, sessionId?: string) => tokenConfig ? signPlaybackToken(tokenConfig, { userId, courseId, lessonId, ...(sessionId ? { sessionId } : {}) }, now()) : null;

  async function studentIdFor(user: { id: string; role?: string } | null) {
    if (!user) fail('UNAUTHENTICATED', 401, 'Sessão de aluno obrigatória.');
    if (user.role?.toLowerCase() !== 'student') fail('FORBIDDEN', 403, 'Somente alunos podem acessar os cursos adquiridos.');
    const student = await db.student.findUnique({ where: { userId: user.id }, select: { id: true } });
    if (!student) fail('FORBIDDEN', 403, 'Somente alunos podem acessar os cursos adquiridos.');
    return student.id;
  }

  function activeEnrollmentWhere(studentId: string): Prisma.VideoCourseEnrollmentWhereInput {
    const moment = now();
    return {
      studentId,
      status: 'ACTIVE',
      revokedAt: null,
      startsAt: { lte: moment },
      OR: [{ endsAt: null }, { endsAt: { gt: moment } }],
    };
  }

  function courseInclude(includeModules: boolean) {
    return {
      teacher: { select: { fullName: true } },
      monitor: { select: { id: true, name: true } },
      ...(includeModules ? {
        modules: {
          orderBy: { position: 'asc' },
          include: { lessons: {
            orderBy: { position: 'asc' },
            include: { videos: { orderBy: { version: 'desc' }, take: 1 } },
          } },
        },
      } : {}),
    } satisfies Prisma.VideoCourseInclude;
  }

  async function sponsoredCourseAccess(studentId: string, includeModules: boolean, courseId?: string) {
    const moment = now();
    const seats = await db.sponsoredSeat.findMany({
      where: {
        studentId, status: 'ACTIVE', accessRevokedAt: null,
        startsAt: { lte: moment }, endsAt: { gt: moment },
        batch: { environment: sponsoredEnvironment(), course: { status: 'PUBLISHED', ...(courseId ? { id: courseId } : {}) } },
      },
      orderBy: { endsAt: 'desc' },
      ...(courseId ? { take: 1 } : {}),
      select: { startsAt: true, endsAt: true, batch: { select: { course: { include: courseInclude(includeModules) } } } },
    });
    return seats.flatMap(({ startsAt, endsAt, batch }) =>
      startsAt && batch.course ? [{ startsAt, endsAt, course: batch.course }] : [],
    );
  }

  function mergeCourseAccess<T extends { course: { id: string }; endsAt: Date | null }>(rows: T[]) {
    const byCourse = new Map<string, T>();
    for (const row of rows) {
      const current = byCourse.get(row.course.id);
      if (!current || (current.endsAt && (!row.endsAt || row.endsAt > current.endsAt))) {
        byCourse.set(row.course.id, row);
      }
    }
    return [...byCourse.values()];
  }

  async function accessibleCourse(studentId: string, courseId: string, includeModules = false) {
    if (!uuid.safeParse(courseId).success) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
    const enrollment = await db.videoCourseEnrollment.findFirst({
      where: { ...activeEnrollmentWhere(studentId), courseId, course: { status: 'PUBLISHED' } },
      include: { course: { include: courseInclude(includeModules) } },
    });
    if (enrollment && !enrollment.endsAt) return enrollment;
    const sponsored = await sponsoredCourseAccess(studentId, includeModules, courseId);
    const [access] = mergeCourseAccess(enrollment ? [enrollment, ...sponsored] : sponsored);
    if (!access) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado entre os cursos adquiridos.');
    return access;
  }

  function shapeLesson(lesson: any, rows?: Map<string, ProgressRow>) {
    const video = lesson.videos?.[0];
    const status = !video ? 'NONE' : video.processingStatus === 'READY' ? 'READY' : video.processingStatus === 'FAILED' || video.uploadStatus === 'FAILED' || video.uploadStatus === 'EXPIRED' ? 'FAILED' : video.processingStatus === 'QUEUED' || video.processingStatus === 'PROCESSING' || video.uploadStatus === 'UPLOADED' ? 'PROCESSING' : 'UPLOADING';
    return {
      id: lesson.id,
      title: lesson.title,
      position: lesson.position,
      durationSeconds: lesson.durationSeconds ?? null,
      video: { status, hasCaptions: false },
      progress: lessonProgressView(rows?.get(lesson.id)),
    };
  }

  const byPosition = (a: any, b: any) => (a.position ?? 0) - (b.position ?? 0);
  /** Aulas na ordem de exibição (módulo, depois aula), como o aluno as vê. */
  function orderedLessons(course: any): any[] {
    return [...(course.modules ?? [])].sort(byPosition).flatMap((module: any) => [...module.lessons].sort(byPosition));
  }
  function courseProgress(course: any, rows: Map<string, ProgressRow>) {
    const lessons: OrderedLesson[] = orderedLessons(course).map((lesson: any) => ({ id: lesson.id, durationSeconds: lesson.durationSeconds ?? null, ready: lesson.videos?.[0]?.processingStatus === 'READY' }));
    return buildCourseProgress(lessons, rows);
  }
  async function progressRows(studentId: string, courseIds: string[]) {
    const byCourse = new Map<string, Map<string, ProgressRow>>();
    for (const row of await progressStore.listForCourses(studentId, courseIds)) {
      const map = byCourse.get(row.courseId) ?? new Map<string, ProgressRow>(); map.set(row.lessonId, row); byCourse.set(row.courseId, map);
    }
    return byCourse;
  }

  async function shapeSummary(course: any, acquiredAt: Date, accessEndsAt: Date | null, rows: Map<string, ProgressRow> = new Map()) {
    const lessons = (course.modules ?? []).flatMap((module: any) => module.lessons);
    const videos = lessons.map((lesson: any) => lesson.videos?.[0]).filter(Boolean);
    return {
      id: course.id,
      title: course.title,
      description: course.description ?? '',
      coverUrl: await resolveCourseCoverUrl(courseVideoStorage, course.coverKey, now()),
      teacherName: course.teacher?.fullName ?? null,
      monitorId: course.monitor?.id ?? null,
      monitorName: course.monitor?.name ?? null,
      lessonCount: lessons.length,
      readyLessonCount: videos.filter((video: any) => video.processingStatus === 'READY').length,
      totalDurationSeconds: lessons.reduce((total: number, lesson: any) => total + (lesson.durationSeconds ?? 0), 0),
      acquiredAt: acquiredAt.toISOString(),
      accessEndsAt: accessEndsAt?.toISOString() ?? null,
      progress: courseProgress(course, rows),
    };
  }

  app.get('/', async (request) => {
    const studentId = await studentIdFor(request.user);
    const [enrollments, sponsored] = await Promise.all([
      db.videoCourseEnrollment.findMany({
        where: { ...activeEnrollmentWhere(studentId), course: { status: 'PUBLISHED' } },
        orderBy: { startsAt: 'desc' },
        include: { course: { include: courseInclude(true) } },
      }),
      sponsoredCourseAccess(studentId, true),
    ]);
    const rows = mergeCourseAccess([...enrollments, ...sponsored])
      .sort((first, second) => second.startsAt.getTime() - first.startsAt.getTime());
    const progress = await progressRows(studentId, rows.map((row: any) => row.course.id));
    return { data: await Promise.all(rows.map((row: any) => shapeSummary(row.course, row.startsAt, row.endsAt, progress.get(row.course.id)))) };
  });

  app.get<{ Params: { courseId: string } }>('/:courseId', async (request) => {
    const studentId = await studentIdFor(request.user);
    const enrollment = await accessibleCourse(studentId, request.params.courseId, true);
    const rows = (await progressRows(studentId, [enrollment.course.id])).get(enrollment.course.id) ?? new Map<string, ProgressRow>();
    const summary = await shapeSummary(enrollment.course, enrollment.startsAt, enrollment.endsAt, rows);
    return {
      data: {
        ...summary,
        modules: (enrollment.course.modules ?? []).map((module: any) => ({
          id: module.id,
          title: module.title,
          position: module.position,
          parentId: module.parentId ?? null,
          lessons: module.lessons.map((lesson: any) => shapeLesson(lesson, rows)),
        })),
      },
    };
  });

  app.get<{ Params: { courseId: string } }>('/:courseId/materials', async (request) => {
    const studentId = await studentIdFor(request.user);
    const { courseId } = request.params;
    await accessibleCourse(studentId, courseId);
    const materials = await db.videoCourseMaterial.findMany({
      where: { courseId },
      select: { id: true, title: true, fileName: true, mimeType: true, kind: true, sizeBytes: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    return {
      data: materials.map((material: any) => ({
        id: material.id,
        title: material.title,
        fileName: material.fileName,
        mimeType: material.mimeType,
        kind: material.kind,
        sizeBytes: Number(material.sizeBytes),
        downloadUrl: `/api/v1/student/courses/${courseId}/materials/${material.id}/download`,
        createdAt: material.createdAt instanceof Date ? material.createdAt.toISOString() : material.createdAt,
      })),
    };
  });

  app.get<{ Params: { courseId: string; materialId: string } }>('/:courseId/materials/:materialId/download', async (request, reply) => {
    const studentId = await studentIdFor(request.user);
    const { courseId, materialId } = request.params;
    await accessibleCourse(studentId, courseId);
    if (!uuid.safeParse(materialId).success) fail('COURSE_MATERIAL_NOT_FOUND', 404, 'Material não encontrado.');
    const material = await db.videoCourseMaterial.findFirst({
      where: { id: materialId, courseId },
      select: { fileName: true, mimeType: true, storageKey: true },
    });
    if (!material) fail('COURSE_MATERIAL_NOT_FOUND', 404, 'Material não encontrado.');
    let contents: Buffer;
    try { contents = await courseMaterialStorage.download(material.storageKey); }
    catch (error) { courseMaterialStorageError(error); }
    return reply
      .header('Content-Type', material.mimeType)
      .header('Content-Disposition', courseMaterialContentDisposition(material.fileName))
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .send(contents!);
  });

  app.get<{ Params: { courseId: string; lessonId: string } }>('/:courseId/lessons/:lessonId/playback', async (request) => {
    const studentId = await studentIdFor(request.user);
    const { courseId, lessonId } = request.params;
    if (!uuid.safeParse(lessonId).success) fail('LESSON_NOT_FOUND', 404, 'Aula não encontrada.');
    const enrollment = await accessibleCourse(studentId, courseId);
    const lesson = await db.videoCourseLesson.findFirst({
      where: { id: lessonId, module: { courseId } },
      include: { videos: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!lesson) fail('LESSON_NOT_FOUND', 404, 'Aula não encontrada.');
    const video = lesson.videos[0];
    if (!video || video.processingStatus !== 'READY' || !video.outputKey) fail('VIDEO_NOT_READY', 404, 'A aula ainda não está disponível para reprodução.');
    const apiPath = `/api/v1/student/courses/${enrollment.course.id}/lessons/${lesson.id}/playback`;
    const manifestName = video.outputKey.split('/').slice(-1)[0] ?? 'index.m3u8';
    const manifestPath = `${apiPath}/${encodeURIComponent(manifestName)}`;
    const token = nativeToken(request.user!.id, enrollment.course.id, lesson.id, readSessionClaims(getRequestAccessToken(request))?.sessionId);
    const resumePositionSeconds = resumePositionFor(await progressStore.get(studentId, lesson.id), lesson.durationSeconds ?? null);
    return { data: {
      playbackUrl: absoluteApiUrl(request, manifestPath, publicApiUrl),
      resumePositionSeconds,
      // só para HLS nativo (iOS/Safari), que não envia Authorization; o hls.js continua usando playbackUrl + Authorization
      ...(token ? { nativePlaybackUrl: absoluteApiUrl(request, `${manifestPath}?${PLAYBACK_TOKEN_PARAM}=${token}`, publicApiUrl) } : {}),
      captions: [],
    } };
  });

  /** Progresso + telemetria: o player envia um pulso a cada ~60 s, ao pausar/sair e ao terminar (ended). Grava o progresso por aula e registra log estruturado. */
  app.post<{ Params: { courseId: string; lessonId: string } }>('/:courseId/lessons/:lessonId/playback/heartbeat', async (request, reply) => {
    const studentId = await studentIdFor(request.user);
    const { courseId, lessonId } = request.params;
    if (!uuid.safeParse(lessonId).success) fail('LESSON_NOT_FOUND', 404, 'Aula não encontrada.');
    const parsed = heartbeatSchema.safeParse(request.body ?? {});
    if (!parsed.success) fail('VIDEO_HEARTBEAT_INVALID', 400, 'Dados de reprodução inválidos.');
    const enrollment = await accessibleCourse(studentId, courseId);
    const lesson = await db.videoCourseLesson.findFirst({
      where: { id: lessonId, module: { courseId } },
      include: { videos: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!lesson) fail('LESSON_NOT_FOUND', 404, 'Aula não encontrada.');
    const video = lesson.videos[0];
    // Estado no banco (linha do aluno+aula travada durante o pulso): vale entre instâncias; pulsos repetidos/rápidos não inflam o crédito.
    const result = await progressStore.applyHeartbeat({ studentId, courseId: enrollment.course.id, lessonId: lesson.id, durationSeconds: lesson.durationSeconds ?? null, pulse: parsed.data!, now: now() });
    if (result.rateLimited) fail('VIDEO_HEARTBEAT_RATE_LIMITED', 429, 'Pulsos de reprodução enviados com frequência acima do permitido.'); // não registra nem renova a janela
    const credited = result.credited;
    telemetry('video.watch_heartbeat', { studentId, courseId: enrollment.course.id, lessonId: lesson.id, videoId: video?.id ?? null,
      delivery: videoDelivery?.provider ?? 'gcs-proxy', ...parsed.data!, watchedSeconds: credited,
      ...(credited < parsed.data!.watchedSeconds ? { watchedSecondsReported: parsed.data!.watchedSeconds, watchedClamped: true } : {}),
    });
    return reply.code(204).send();
  });

  app.get<{ Params: { courseId: string; lessonId: string; '*': string } }>('/:courseId/lessons/:lessonId/playback/*', async (request, reply) => {
    const studentId = await studentIdFor(request.user);
    const { courseId, lessonId } = request.params;
    if (!uuid.safeParse(lessonId).success) fail('LESSON_NOT_FOUND', 404, 'Aula não encontrada.');
    const enrollment = await accessibleCourse(studentId, courseId);
    const lesson = await db.videoCourseLesson.findFirst({
      where: { id: lessonId, module: { courseId } },
      include: { videos: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!lesson) fail('LESSON_NOT_FOUND', 404, 'Aula não encontrada.');
    const video = lesson.videos[0];
    if (!video || video.processingStatus !== 'READY' || !video.outputKey) fail('VIDEO_NOT_READY', 404, 'A aula ainda não está disponível para reprodução.');
    const assetPath = playbackAssetPath(request.params['*']);
    const outputPrefix = video.outputKey.slice(0, video.outputKey.lastIndexOf('/') + 1);
    const isManifest = assetPath.toLowerCase().endsWith('.m3u8');
    const objectKey = `${outputPrefix}${assetPath}`;
    let objectStream: Readable;
    try { objectStream = courseVideoStorage.readStream(objectKey); }
    catch (error) { courseVideoStorageError(error); }
    if (isManifest) {
      if (!video.outputKey.toLowerCase().endsWith('.m3u8')) fail('VIDEO_MANIFEST_INVALID', 502, 'O processador não retornou uma lista HLS válida.');
      const apiPath = `/api/v1/student/courses/${enrollment.course.id}/lessons/${lesson.id}/playback`;
      // pedido por token: as playlists-filhas (e segmentos do proxy) herdam um token novo, renovado a cada playlist; segmentos do R2 vão sem credencial
      const renewed = tokenAuthenticated.has(request) ? nativeToken(request.user!.id, enrollment.course.id, lesson.id, tokenSession.get(request)) : null;
      const text = rewriteHlsManifest(await readHlsManifest(objectStream!), apiPath, assetPath,
        videoDelivery ? (asset) => videoDelivery.presignGet(`${outputPrefix}${asset}`, now()) : undefined,
        renewed ? `?${PLAYBACK_TOKEN_PARAM}=${renewed}` : '');
      telemetry('video.playback_manifest', { audience: 'student', studentId, courseId: enrollment.course.id, lessonId: lesson.id,
        videoId: video.id, playlist: assetPath, segments: countHlsSegments(text), delivery: videoDelivery?.provider ?? 'gcs-proxy' });
      return reply.header('Content-Type', 'application/vnd.apple.mpegurl').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer').header('Cross-Origin-Resource-Policy', 'cross-origin').send(text);
    }
    const counted = countingStream(objectStream!, (bytes, aborted) => telemetry('video.proxy_segment', { audience: 'student', videoId: video.id, bytes, aborted }));
    const contentType = assetPath.endsWith('.m4s') ? 'video/iso.segment' : assetPath.endsWith('.ts') ? 'video/mp2t' : 'application/octet-stream';
    return reply.header('Content-Type', contentType).header('Cache-Control', 'private, no-store').header('Cross-Origin-Resource-Policy', 'cross-origin').send(counted);
  });
}
