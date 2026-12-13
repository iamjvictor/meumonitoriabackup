import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import { prisma } from '../../lib/prisma.js';
import { authMiddleware } from '../../middleware/auth.middleware.js';
import { createPresignedVideoReadUrl } from './storage/s3-upload.service.js';
import { createGoogleCourseMaterialStorage, type CourseMaterialStorage } from './storage/course-material-storage.js';
import { createCourseVideoGcsStorage, type CourseVideoStorage } from './storage/course-video-gcs.storage.js';
import { courseMaterialContentDisposition } from './services/course-material-validation.js';
import { countHlsSegments, countingStream, playbackAssetPath, playbackDeliveryFromEnv, readHlsManifest, rewriteHlsManifest } from './services/hls-playback.js';
import type { VideoDelivery } from './storage/r2-video-delivery.js';
import { consoleVideoTelemetry, type VideoTelemetry } from './services/video-telemetry.js';
import { absoluteApiUrl } from './services/public-api-url.js';
import { PLAYBACK_TOKEN_PARAM, PlaybackTokenError, playbackTokenConfigFromEnv, signPlaybackToken, verifyPlaybackToken } from './services/playback-token.js';

type Db = PrismaClient;
type Dependencies = { db?: Db; storageEnv?: Record<string, string | undefined>; now?: () => Date; fetcher?: typeof fetch; auth?: typeof authMiddleware; courseMaterialStorage?: CourseMaterialStorage; courseVideoStorage?: CourseVideoStorage; videoDelivery?: VideoDelivery | null; telemetry?: VideoTelemetry; publicApiUrl?: string | null };

const uuid = z.string().uuid();
const heartbeatSchema = z.object({
  positionSeconds: z.number().finite().min(0).max(86_400),
  watchedSeconds: z.number().finite().min(0).max(3_600),
  level: z.enum(['720p', '360p']).optional(),
  bufferingMs: z.number().int().min(0).max(3_600_000).optional(),
}).strict();

/** Heartbeat: no máximo 1 pulso a cada 20 s por aluno e aula; o delta creditado não passa do relógio desde o último pulso. */
export const HEARTBEAT_MIN_INTERVAL_MS = 20_000;
export const HEARTBEAT_CLOCK_SLACK_SECONDS = 2;
export const HEARTBEAT_FIRST_PULSE_MAX_SECONDS = 120; // sem pulso anterior conhecido: dois intervalos normais do player (60 s)
const HEARTBEAT_STATE_MAX_ENTRIES = 50_000;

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

  const lastHeartbeatAt = new Map<string, number>();
  function pruneHeartbeatState(nowMs: number) {
    if (lastHeartbeatAt.size < HEARTBEAT_STATE_MAX_ENTRIES) return;
    for (const [key, at] of lastHeartbeatAt) if (nowMs - at > 3_600_000) lastHeartbeatAt.delete(key);
    if (lastHeartbeatAt.size >= HEARTBEAT_STATE_MAX_ENTRIES) lastHeartbeatAt.clear();
  }

  const publicApiUrl = dependencies.publicApiUrl !== undefined ? dependencies.publicApiUrl : storageEnv.PUBLIC_API_URL;
  const tokenConfig = playbackTokenConfigFromEnv(storageEnv);
  const baseAuth = dependencies.auth ?? authMiddleware;
  const tokenAuthenticated = new WeakSet<object>();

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
    request.user = { id: claims.userId, role: 'student', emailVerified: true };
    tokenAuthenticated.add(request);
  });
  const nativeToken = (userId: string, courseId: string, lessonId: string) => tokenConfig ? signPlaybackToken(tokenConfig, { userId, courseId, lessonId }, now()) : null;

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

  async function accessibleCourse(studentId: string, courseId: string, includeModules = false) {
    if (!uuid.safeParse(courseId).success) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
    const enrollment = await db.videoCourseEnrollment.findFirst({
      where: { ...activeEnrollmentWhere(studentId), courseId, course: { status: 'PUBLISHED' } },
      include: {
        course: {
          include: {
            teacher: { select: { fullName: true } },
            monitor: { select: { id: true, name: true } },
            ...(includeModules ? {
              modules: {
                orderBy: { position: 'asc' },
                include: {
                  lessons: {
                    orderBy: { position: 'asc' },
                    include: { videos: { orderBy: { version: 'desc' }, take: 1 } },
                  },
                },
              },
            } : {}),
          },
        },
      },
    } as any) as any;
    if (!enrollment) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado entre os cursos adquiridos.');
    return enrollment;
  }

  function coverUrl(coverKey: string | null) {
    if (!coverKey) return null;
    try {
      return createPresignedVideoReadUrl({ env: storageEnv, objectKey: coverKey, now: now() });
    } catch {
      return null;
    }
  }

  function shapeLesson(lesson: any) {
    const video = lesson.videos?.[0];
    const status = !video ? 'NONE' : video.processingStatus === 'READY' ? 'READY' : video.processingStatus === 'FAILED' || video.uploadStatus === 'FAILED' || video.uploadStatus === 'EXPIRED' ? 'FAILED' : video.processingStatus === 'QUEUED' || video.processingStatus === 'PROCESSING' || video.uploadStatus === 'UPLOADED' ? 'PROCESSING' : 'UPLOADING';
    return {
      id: lesson.id,
      title: lesson.title,
      position: lesson.position,
      durationSeconds: lesson.durationSeconds ?? null,
      video: { status, hasCaptions: false },
    };
  }

  function shapeSummary(course: any, acquiredAt: Date, accessEndsAt: Date | null) {
    const lessons = (course.modules ?? []).flatMap((module: any) => module.lessons);
    const videos = lessons.map((lesson: any) => lesson.videos?.[0]).filter(Boolean);
    return {
      id: course.id,
      title: course.title,
      description: course.description ?? '',
      coverUrl: coverUrl(course.coverKey),
      teacherName: course.teacher?.fullName ?? null,
      monitorId: course.monitor?.id ?? null,
      monitorName: course.monitor?.name ?? null,
      lessonCount: lessons.length,
      readyLessonCount: videos.filter((video: any) => video.processingStatus === 'READY').length,
      totalDurationSeconds: lessons.reduce((total: number, lesson: any) => total + (lesson.durationSeconds ?? 0), 0),
      acquiredAt: acquiredAt.toISOString(),
      accessEndsAt: accessEndsAt?.toISOString() ?? null,
    };
  }

  app.get('/', async (request) => {
    const studentId = await studentIdFor(request.user);
    const rows = await db.videoCourseEnrollment.findMany({
      where: { ...activeEnrollmentWhere(studentId), course: { status: 'PUBLISHED' } },
      orderBy: { startsAt: 'desc' },
      include: {
        course: {
          include: {
            teacher: { select: { fullName: true } },
            monitor: { select: { id: true, name: true } },
            modules: { include: { lessons: { include: { videos: { orderBy: { version: 'desc' }, take: 1 } } } } },
          },
        },
      },
    });
    return { data: rows.map((row: any) => shapeSummary(row.course, row.startsAt, row.endsAt)) };
  });

  app.get<{ Params: { courseId: string } }>('/:courseId', async (request) => {
    const studentId = await studentIdFor(request.user);
    const enrollment = await accessibleCourse(studentId, request.params.courseId, true);
    const summary = shapeSummary(enrollment.course, enrollment.startsAt, enrollment.endsAt);
    return {
      data: {
        ...summary,
        modules: enrollment.course.modules.map((module: any) => ({
          id: module.id,
          title: module.title,
          position: module.position,
          parentId: module.parentId ?? null,
          lessons: module.lessons.map(shapeLesson),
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
    const token = nativeToken(request.user!.id, enrollment.course.id, lesson.id);
    return { data: {
      playbackUrl: absoluteApiUrl(request, manifestPath, publicApiUrl),
      // só para HLS nativo (iOS/Safari), que não envia Authorization; o hls.js continua usando playbackUrl + Authorization
      ...(token ? { nativePlaybackUrl: absoluteApiUrl(request, `${manifestPath}?${PLAYBACK_TOKEN_PARAM}=${token}`, publicApiUrl) } : {}),
      captions: [],
    } };
  });

  /** Telemetria de consumo: o player envia um pulso a cada ~60 s e ao pausar/sair. Só registra log estruturado. */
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
    const nowMs = now().getTime();
    const stateKey = `${studentId}:${lesson.id}`;
    const previousAt = lastHeartbeatAt.get(stateKey);
    if (previousAt !== undefined && nowMs - previousAt < HEARTBEAT_MIN_INTERVAL_MS) {
      fail('VIDEO_HEARTBEAT_RATE_LIMITED', 429, 'Pulsos de reprodução enviados com frequência acima do permitido.'); // não registra nem renova a janela
    }
    pruneHeartbeatState(nowMs);
    lastHeartbeatAt.set(stateKey, nowMs);
    const allowedSeconds = previousAt === undefined
      ? HEARTBEAT_FIRST_PULSE_MAX_SECONDS
      : (nowMs - previousAt) / 1000 + HEARTBEAT_CLOCK_SLACK_SECONDS;
    const credited = Math.min(parsed.data!.watchedSeconds, allowedSeconds);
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
      const renewed = tokenAuthenticated.has(request) ? nativeToken(request.user!.id, enrollment.course.id, lesson.id) : null;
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
