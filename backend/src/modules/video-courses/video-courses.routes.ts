import { randomUUID } from 'node:crypto';
import { absoluteApiUrl } from './services/public-api-url.js';
import { validateCourseModuleTree } from './course-module-tree.js';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import { prisma } from '../../lib/prisma.js';
import { authMiddleware } from '../../middleware/auth.middleware.js';
import { env } from '../../config/env.js';
import { CatalogPriceOutOfRangeError, CatalogPricingError, ComboMonitorBelowFloorError, MAX_CATALOG_PRICE_CENTS, PriceBelowPlatformFloorError, quoteGrossPricing, type PricingPolicy } from '../payments/domain/gross-pricing.js';
import { loadGrossPricingPolicy } from '../payments/gross-pricing-policy.js';
import { COURSE_COVER_CONTENT_TYPES, COURSE_COVER_MAX_BYTES, courseCoverKey, resolveCourseCoverUrl } from './storage/course-cover-url.js';
import { createGoogleCourseMaterialStorage, type CourseMaterialStorage } from './storage/course-material-storage.js';
import { createCourseVideoGcsStorage, type CourseVideoStorage } from './storage/course-video-gcs.storage.js';
import { validateCourseCover } from './services/cover-validation.js';
import { COURSE_MATERIAL_MAX_BYTES, courseMaterialContentDisposition, sanitizeCourseMaterialFileName, validateCourseMaterial } from './services/course-material-validation.js';
import { loadTranscriptStatuses, NO_TRANSCRIPT } from './transcription/transcript-repository.js';
import { countHlsSegments, countingStream, playbackAssetPath, playbackDeliveryFromEnv, readHlsManifest, rewriteHlsManifest } from './services/hls-playback.js';
import type { VideoDelivery } from './storage/r2-video-delivery.js';
import { consoleVideoTelemetry, type VideoTelemetry } from './services/video-telemetry.js';

export { rewriteHlsManifest } from './services/hls-playback.js';

type Db = PrismaClient;
type Dependencies = { db?: Db; pricingPolicy?: PricingPolicy; storageEnv?: Record<string, string | undefined>; now?: () => Date; fetcher?: typeof fetch; auth?: typeof authMiddleware; courseMaterialStorage?: CourseMaterialStorage; courseVideoStorage?: CourseVideoStorage; videoDelivery?: VideoDelivery | null; telemetry?: VideoTelemetry; enqueueVideo?: (input: { videoId: string; version: number; requestId: string }) => Promise<boolean> };
const uuid = z.string().uuid();
const titleBody = z.object({ title: z.string().trim().min(1).max(180) });
const moduleBody = z.object({ title: z.string().trim().min(1).max(180), subjectId: uuid.nullable().optional() }).strict();
const orderBody = z.object({ moduleIds: z.array(uuid).min(1).max(100) });
const moduleTreeBody = z.object({ modules: z.array(z.object({ id: uuid, parentId: uuid.nullable() }).strict()).min(1).max(100) }).strict();
const lessonOrderBody = z.object({ lessonIds: z.array(uuid).min(1).max(300) });
const coursePrice = z.number().int().min(1).max(MAX_CATALOG_PRICE_CENTS);
const coursePatchBody = z.object({
  title: z.string().trim().min(1).max(180).optional(),
  description: z.string().trim().max(10_000).nullable().optional(),
  monitorId: uuid.nullable().optional(),
  subjectId: uuid.nullable().optional(),
  priceCents: coursePrice.optional(),
  /** Acréscimo anual próprio do combo; null remove o preço próprio (volta à fórmula padrão). */
  comboExtraAnnualCents: z.number().int().min(0).max(MAX_CATALOG_PRICE_CENTS).nullable().optional(),
}).strict();
const uploadBody = z.object({ fileName: z.string().trim().min(1).max(180), sizeBytes: z.number().int().positive().max(2_147_483_647), contentType: z.enum(['video/mp4', 'video/webm', 'video/quicktime']) }).strict();
const VIDEO_UPLOAD_SESSION_TTL_MS = 6 * 24 * 60 * 60_000;

function fail(code: string, statusCode: number, publicMessage: string, details?: unknown): never {
  throw new AppError({ code, statusCode, publicMessage, internalDetails: details });
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) fail('VALIDATION_ERROR', 422, 'Dados de entrada inválidos.');
  return result.data;
}
function requireTeacher(request: { user?: { id: string; role?: string } | null }) {
  if (!request.user) fail('UNAUTHENTICATED', 401, 'Sessão de professor obrigatória.');
  if (request.user.role?.toLowerCase() !== 'teacher') fail('FORBIDDEN', 403, 'Somente professores podem gerenciar cursos.');
  return request.user.id;
}
function storageError(error: unknown): never {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('VIDEO_STORAGE_NOT_CONFIGURED:') || message.startsWith('VIDEO_STORAGE_ENDPOINT_')) fail('VIDEO_STORAGE_NOT_CONFIGURED', 503, 'O armazenamento privado de vídeos ainda não está configurado corretamente.');
  if (message.startsWith('VIDEO_UPLOAD_OBJECT_NOT_FOUND')) fail('VIDEO_UPLOAD_NOT_FOUND', 422, 'O vídeo não foi encontrado no armazenamento.');
  if (message.startsWith('VIDEO_UPLOAD_OBJECT_INVALID_SIZE')) fail('VIDEO_UPLOAD_INVALID', 422, 'O vídeo enviado está vazio ou inválido.');
  if (message.startsWith('VIDEO_PLAYBACK_OBJECT_UNAVAILABLE')) fail('VIDEO_PLAYBACK_UNAVAILABLE', 502, 'O vídeo processado não está disponível no armazenamento.');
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
  if (message.startsWith('COURSE_VIDEO_OBJECT_INVALID_SIZE')) fail('VIDEO_UPLOAD_INVALID', 422, 'O vídeo enviado está vazio ou inválido.');
  if (message.includes('Not Found') || message.includes('No such object') || message.includes('404')) fail('VIDEO_UPLOAD_NOT_FOUND', 422, 'O vídeo não foi encontrado no armazenamento.');
  fail('VIDEO_STORAGE_FAILED', 502, 'Não foi possível acessar o armazenamento privado de vídeos.');
}

const courseMaterialFields = { id: true, title: true, fileName: true, mimeType: true, kind: true, sizeBytes: true, createdAt: true, storageKey: true } as const;

function courseMaterialDto(material: any, downloadUrl: string) {
  return {
    id: material.id,
    title: material.title,
    fileName: material.fileName,
    mimeType: material.mimeType,
    kind: material.kind,
    sizeBytes: Number(material.sizeBytes),
    downloadUrl,
    createdAt: material.createdAt instanceof Date ? material.createdAt.toISOString() : material.createdAt,
  };
}

function getMaterialTitle(value: unknown, fileName: string): string {
  const title = typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 180) : '';
  return title || fileName.replace(/\.[^.]+$/, '') || fileName;
}

export async function videoCoursesRoutes(app: FastifyInstance, dependencies: Dependencies = {}) {
  const db = dependencies.db ?? prisma;
  const pricingPolicy = dependencies.pricingPolicy ?? loadGrossPricingPolicy(env);
  const courseQuote = (priceCents: number) => quoteGrossPricing({ type: 'COURSE', priceCents }, pricingPolicy);
  function validateCoursePrice(priceCents: number) {
    const quote = courseQuote(priceCents);
    if (!quote.isValid) {
      const error = new PriceBelowPlatformFloorError(quote);
      fail(error.code, 422, error.message);
    }
  }
  /** O combo próprio é validado com o monitor vinculado: curso, monitor e piso do combo precisam passar. */
  async function validateComboExtra(userId: string, courseId: string, priceCents: number, comboExtraCents: number) {
    const full = await ownedCourse(userId, courseId, true);
    if (!full.monitor || full.monitor.teacherId !== full.teacherId) fail('COMBO_MONITOR_REQUIRED', 409, 'Vincule um monitor próprio ao curso para definir o preço do combo.');
    let quote;
    try {
      quote = quoteGrossPricing({ type: 'COMBO', priceCents, monitorPriceCents: full.monitor.priceCents, monitorTeacherPercentage: full.monitor.teacher.teacherPercentage.toString(), comboExtraCents }, pricingPolicy);
    } catch (error) {
      if (error instanceof CatalogPricingError) fail(error.code, 422, error.message);
      throw error;
    }
    if (!quote.isValid) {
      const monitorQuote = quoteGrossPricing({ type: 'MONITOR', priceCents: full.monitor.priceCents, monitorTeacherPercentage: full.monitor.teacher.teacherPercentage.toString() });
      const error = monitorQuote.isValid ? new PriceBelowPlatformFloorError(quote) : new ComboMonitorBelowFloorError(monitorQuote);
      fail(error.code, 422, error.message, error instanceof ComboMonitorBelowFloorError ? { monitorPriceCents: error.monitorPriceCents, minimumMonthlyCents: error.minimumMonthlyCents } : undefined);
    }
  }
  const storageEnv = dependencies.storageEnv ?? process.env;
  const now = dependencies.now ?? (() => new Date());
  const courseMaterialStorage = dependencies.courseMaterialStorage ?? createGoogleCourseMaterialStorage(storageEnv);
  const courseVideoStorage = dependencies.courseVideoStorage ?? createCourseVideoGcsStorage(storageEnv);
  const videoDelivery = dependencies.videoDelivery !== undefined ? dependencies.videoDelivery : playbackDeliveryFromEnv(storageEnv);
  const telemetry = dependencies.telemetry ?? consoleVideoTelemetry;
  // R1: com TASK_QUEUE_DRIVER_VIDEO_PROCESSING=cloudtasks, cada pedido de processamento vira uma tarefa; em legado, o worker por polling.
  const enqueueVideo = dependencies.enqueueVideo ?? (async (input: { videoId: string; version: number; requestId: string }) => {
    const [{ getTaskQueue }, { enqueueVideoProcessing }] = await Promise.all([import('../../core/tasks/index.js'), import('../../core/tasks/producer.js')]);
    return enqueueVideoProcessing(getTaskQueue(), input);
  });

  async function ownedCourse(userId: string, courseId: string, include = false) {
    if (!uuid.safeParse(courseId).success) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
    const course = await db.videoCourse.findFirst({
      where: { id: courseId, teacher: { userId } },
      ...(include ? { include: { teacher: { select: { status: true, paymentAccounts: { where: { environment: (process.env.ASAAS_ENV ?? 'SANDBOX').toUpperCase() }, orderBy: { revision: 'desc' }, take: 1, select: { status: true, generalStatus: true, walletId: true } } } }, monitor: { select: { id: true, name: true, status: true, priceCents: true, teacherId: true, teacher: { select: { teacherPercentage: true } } } }, modules: { orderBy: { position: 'asc' }, include: { lessons: { orderBy: { position: 'asc' }, include: { videos: { orderBy: { version: 'desc' }, take: 1 } } } } } } } : {}),
    });
    if (!course) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
    return course as any;
  }

  async function lessonOwner(userId: string, courseId: string, lessonId: string) {
    if (!uuid.safeParse(lessonId).success) fail('LESSON_NOT_FOUND', 404, 'Aula não encontrada.');
    const lesson = await db.videoCourseLesson.findFirst({ where: { id: lessonId, module: { courseId, course: { teacher: { userId } } } }, include: { videos: { orderBy: { version: 'desc' }, take: 1 } } });
    if (!lesson) fail('LESSON_NOT_FOUND', 404, 'Aula não encontrada.');
    return lesson;
  }

  async function validateCourseSubject(monitorId: string | null, subjectId: string | null | undefined) {
    if (subjectId == null) return;
    if (!monitorId) fail('SUBJECT_MONITOR_REQUIRED', 422, 'Vincule um monitor ao curso antes de escolher a matéria.');
    const [subject] = await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM monitor_subjects WHERE id = ${subjectId}::uuid AND monitor_id = ${monitorId}::uuid`;
    if (!subject) fail('SUBJECT_NOT_IN_MONITOR', 422, 'A matéria selecionada não pertence ao monitor do curso.');
  }

  function readiness(course: any) {
    const pending: Array<{ code: string; message: string; lessonId?: string; moduleId?: string }> = [];
    if (!course.title?.trim()) pending.push({ code: 'TITLE_REQUIRED', message: 'Informe o título do curso.' });
    if (!course.coverKey) pending.push({ code: 'COVER_REQUIRED', message: 'Adicione uma capa ao curso.' });
    if (!course.monitorId) pending.push({ code: 'MONITOR_REQUIRED', message: 'Vincule um monitor próprio ao curso.' });
    else if (!course.monitor || course.monitor.teacherId !== course.teacherId) pending.push({ code: 'MONITOR_NOT_OWNED', message: 'O monitor vinculado precisa pertencer a este professor.' });
    else if (course.monitor.status !== 'PUBLISHED') pending.push({ code: 'MONITOR_UNAVAILABLE', message: 'O monitor vinculado precisa estar publicado.' });
    // Conta do ambiente atual (maior revisão), a mesma regra do monitor e do checkout; o FK current_payment_account_id não é ciente de ambiente.
    if (String(course.teacher?.status ?? '').toLowerCase() !== 'active') pending.push({ code: 'TEACHER_NOT_ACTIVE', message: 'Seu perfil de professor ainda não foi aprovado.' });
    const account = course.teacher?.paymentAccounts?.[0];
    const payoutEligible = account?.walletId && (account.status?.toUpperCase() === 'APPROVED' || account.generalStatus?.toUpperCase() === 'APPROVED') && account.status?.toUpperCase() !== 'SUSPENDED';
    if (!payoutEligible) pending.push({ code: 'PAYOUT_ACCOUNT_NOT_READY', message: 'Conclua a aprovação da conta de recebimento antes de publicar.' });
    const lessons = course.modules.flatMap((module: any) => module.lessons.map((lesson: any) => ({ ...lesson, moduleId: module.id })));
    if (!lessons.length) pending.push({ code: 'LESSONS_REQUIRED', message: 'Adicione ao menos uma aula.' });
    for (const lesson of lessons) {
      const video = lesson.videos[0];
      const uploadExpired = video?.uploadStatus === 'UPLOADING' && video.uploadExpiresAt < now();
      if (video?.processingStatus !== 'READY') pending.push({ code: video?.uploadStatus === 'FAILED' || video?.uploadStatus === 'EXPIRED' || uploadExpired ? 'VIDEO_UPLOAD_FAILED' : video?.processingStatus === 'FAILED' ? 'VIDEO_PROCESSING_FAILED' : 'VIDEO_NOT_READY', message: `O vídeo da aula “${lesson.title}” ainda não está pronto.`, lessonId: lesson.id, moduleId: lesson.moduleId });
    }
    if (Number.isInteger(course.priceCents) && course.priceCents > MAX_CATALOG_PRICE_CENTS) {
      const error = new CatalogPriceOutOfRangeError();
      pending.push({ code: error.code, message: error.message });
    } else if (!coursePrice.safeParse(course.priceCents).success) {
      pending.push({ code: 'PRICE_REQUIRED', message: 'Informe um preço válido para o curso.' });
    } else {
      const quote = courseQuote(course.priceCents);
      if (!quote.annual.policyConfigured) {
        pending.push({ code: 'COURSE_PRICING_POLICY_REQUIRED', message: 'A publicação depende da definição da política de preços de cursos.' });
      } else if (!quote.isValid) {
        const error = new PriceBelowPlatformFloorError(quote);
        pending.push({ code: error.code, message: error.message });
      }
    }
    return { canPublish: pending.length === 0, pending };
  }

  async function shapeCourse(userId: string, courseId: string) {
    const course = await ownedCourse(userId, courseId, true);
    const ready = readiness(course);
    const transcripts = await loadTranscriptStatuses(db as never, course.modules.flatMap((module: any) => module.lessons.flatMap((lesson: any) => lesson.videos.slice(0, 1).map((video: any) => ({ id: video.id, version: video.version ?? 1 })))), (error) => console.error({ event: 'video_courses.transcript_status_unavailable', errorType: error instanceof Error ? error.name : 'UnknownError' }));
    const modules = await Promise.all(course.modules.map(async (module: any) => ({
      id: module.id, title: module.title, position: module.position, parentId: module.parentId ?? null,
      lessons: await Promise.all(module.lessons.map(async (lesson: any) => {
        const video = lesson.videos[0];
        const uploadExpired = video?.uploadStatus === 'UPLOADING' && video.uploadExpiresAt < now();
        const status = !video ? 'NONE' : video.processingStatus === 'READY' ? 'READY' : video.processingStatus === 'FAILED' || video.uploadStatus === 'FAILED' || video.uploadStatus === 'EXPIRED' || uploadExpired ? 'FAILED' : video.processingStatus === 'QUEUED' || video.processingStatus === 'PROCESSING' || video.uploadStatus === 'UPLOADED' ? 'PROCESSING' : 'UPLOADING';
        return { id: lesson.id, title: lesson.title, position: lesson.position, durationSeconds: lesson.durationSeconds, video: {
          status,
          progressPercent: null,
          fileName: video?.fileName ?? null,
          sizeBytes: video?.sizeBytes === null || video?.sizeBytes === undefined ? null : Number(video.sizeBytes),
          failureStage: status === 'FAILED' ? (video.uploadStatus === 'FAILED' || video.uploadStatus === 'EXPIRED' || uploadExpired ? 'UPLOAD' : 'PROCESSING') : null,
          failureReason: status === 'FAILED' ? (uploadExpired ? 'UPLOAD_EXPIRED' : video.errorCode) : null,
          hasCaptions: false,
          transcript: video ? (transcripts.get(video.id) ?? NO_TRANSCRIPT) : NO_TRANSCRIPT,
        } };
      })),
    })));
    const lessons = modules.flatMap((module) => module.lessons);
    const latestVideo = course.modules.flatMap((module: any) => module.lessons.flatMap((lesson: any) => lesson.videos)).filter(Boolean);
    const readyLessonCount = latestVideo.filter((video: any) => video.processingStatus === 'READY').length;
    const coverUrl = await resolveCourseCoverUrl(courseVideoStorage, course.coverKey, now());
    return {
      id: course.id, title: course.title, description: course.description ?? '', priceCents: course.priceCents, comboExtraAnnualCents: course.comboExtraAnnualCents ?? null, status: course.status,
      coverUrl, monitorId: course.monitorId, monitorName: course.monitor?.name ?? null,
      moduleCount: modules.length, lessonCount: lessons.length, readyLessonCount,
      pendingCount: ready.pending.length, updatedAt: course.updatedAt.toISOString(),
      modules, readiness: ready,
    };
  }

  app.addHook('onRequest', dependencies.auth ?? authMiddleware);

  app.get('/', async (request) => {
    const userId = requireTeacher(request);
    const rows = await db.videoCourse.findMany({ where: { teacher: { userId } }, orderBy: { updatedAt: 'desc' }, include: { monitor: { select: { id: true, name: true } }, modules: { include: { lessons: { include: { videos: { orderBy: { version: 'desc' }, take: 1 } } } } } } });
    return { data: await Promise.all(rows.map(async (course: any) => {
      const full = await shapeCourse(userId, course.id);
      return { id: full.id, title: full.title, status: full.status, hidden: course.hiddenAt != null, coverUrl: full.coverUrl, monitorId: full.monitorId, monitorName: full.monitorName, moduleCount: full.moduleCount, lessonCount: full.lessonCount, readyLessonCount: full.readyLessonCount, pendingCount: full.pendingCount, updatedAt: full.updatedAt };
    })) };
  });

  app.patch('/:courseId/visibility', async (request) => {
    const userId = requireTeacher(request);
    const { courseId } = request.params as { courseId: string };
    if (!uuid.safeParse(courseId).success) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
    const { hidden } = parse(z.object({ hidden: z.boolean() }).strict(), request.body);
    const result = await db.videoCourse.updateMany({ where: { id: courseId, teacher: { userId } }, data: { hiddenAt: hidden ? now() : null } });
    if (!result.count) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
    return { data: { hidden } };
  });

  app.post('/', async (request, reply) => {
    const userId = requireTeacher(request);
    const body = parse(z.object({ title: z.string().trim().min(1).max(180), description: z.string().trim().max(10_000).optional(), priceCents: coursePrice.optional() }).strict(), request.body);
    const teacher = await db.teacher.findUnique({ where: { userId }, select: { id: true } });
    if (!teacher) fail('TEACHER_NOT_FOUND', 404, 'Professor não encontrado.');
    if (body.priceCents !== undefined) validateCoursePrice(body.priceCents);
    const course = await db.videoCourse.create({ data: { teacherId: teacher.id, title: body.title, description: body.description ?? null, priceCents: body.priceCents, status: 'DRAFT' } });
    return reply.code(201).send({ data: await shapeCourse(userId, course.id) });
  });

  app.get('/:courseId', async (request) => {
    const userId = requireTeacher(request);
    const { courseId } = request.params as { courseId: string };
    return { data: await shapeCourse(userId, courseId) };
  });

  app.patch('/:courseId', async (request) => {
    const userId = requireTeacher(request);
    const { courseId } = request.params as { courseId: string };
    const body = parse(coursePatchBody, request.body);
    const course = await ownedCourse(userId, courseId);
    const priceKeys = ['priceCents', 'comboExtraAnnualCents'];
    if (course.status === 'PUBLISHED' && (Object.keys(body).length === 0 || Object.keys(body).some((key) => !priceKeys.includes(key)))) {
      fail('COURSE_ALREADY_PUBLISHED', 409, 'Apenas o preço pode ser alterado em um curso publicado.');
    }
    if (body.priceCents !== undefined) {
      validateCoursePrice(body.priceCents);
      // Rascunho aceita preço sem política; curso publicado (à venda) não muda de preço sem política de curso definida.
      if (course.status === 'PUBLISHED' && !courseQuote(body.priceCents).annual.policyConfigured) {
        fail('COURSE_PRICING_POLICY_REQUIRED', 409, 'A alteração de preço de um curso publicado depende da definição da política de preços de cursos.');
      }
    }
    // Combo próprio: revalida quando o acréscimo ou o preço do curso mudam.
    const effectiveComboExtra = body.comboExtraAnnualCents === undefined ? course.comboExtraAnnualCents ?? null : body.comboExtraAnnualCents;
    if (effectiveComboExtra !== null && (body.comboExtraAnnualCents !== undefined || body.priceCents !== undefined)) {
      await validateComboExtra(userId, courseId, body.priceCents ?? course.priceCents, effectiveComboExtra);
    }
    if (body.monitorId) {
      const monitor = await db.monitor.findFirst({ where: { id: body.monitorId, teacher: { userId } }, select: { id: true } });
      if (!monitor) fail('MONITOR_NOT_FOUND', 404, 'Monitor não encontrado ou não pertence a este professor.');
    }
    const effectiveMonitorId = body.monitorId === undefined ? course.monitorId : body.monitorId;
    await validateCourseSubject(effectiveMonitorId, body.subjectId);
    const { subjectId, ...courseData } = body;
    await db.videoCourse.update({ where: { id: courseId }, data: courseData });
    if (subjectId !== undefined) await db.$executeRaw`UPDATE video_courses SET subject_id = ${subjectId}::uuid WHERE id = ${courseId}::uuid`;
    return { data: await shapeCourse(userId, courseId) };
  });

  app.post('/:courseId/cover', async (request) => {
    const userId = requireTeacher(request);
    const { courseId } = request.params as { courseId: string };
    const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    const part = await request.file({ limits: { fileSize: COURSE_COVER_MAX_BYTES, files: 1 } });
    if (!part) fail('COVER_FILE_REQUIRED', 400, 'Selecione uma imagem de capa.');
    const contentType = part.mimetype.toLowerCase();
    if (!(COURSE_COVER_CONTENT_TYPES as readonly string[]).includes(contentType)) { part.file.resume(); fail('COVER_TYPE_INVALID', 400, 'Envie uma imagem JPEG, PNG ou WebP.'); }
    let bytes: Buffer;
    try { bytes = await part.toBuffer(); }
    catch (error) { if ((error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') fail('COVER_TOO_LARGE', 400, 'A capa deve ter no máximo 5 MB.'); throw error; }
    if (part.file.truncated || bytes.length > COURSE_COVER_MAX_BYTES) fail('COVER_TOO_LARGE', 400, 'A capa deve ter no máximo 5 MB.');
    try { await validateCourseCover(bytes, contentType); }
    catch (error) { fail(error instanceof Error && error.message === 'COVER_ASPECT_RATIO_INVALID' ? 'COVER_ASPECT_RATIO_INVALID' : 'INVALID_COVER_FILE', 422, error instanceof Error && error.message === 'COVER_ASPECT_RATIO_INVALID' ? 'A imagem de capa deve ter proporção 16:9.' : 'Envie uma imagem JPEG, PNG ou WebP válida.'); }
    const key = courseCoverKey(courseId, randomUUID());
    try { await courseVideoStorage.uploadBuffer(key, bytes, contentType); }
    catch (error) { app.log.error({ err: error, courseId }, 'Course cover upload failed'); courseVideoStorageError(error); }
    await db.videoCourse.update({ where: { id: courseId }, data: { coverKey: key } });
    return { data: await shapeCourse(userId, courseId) };
  });

  app.post('/:courseId/modules', async (request, reply) => {
    const userId = requireTeacher(request); const { courseId } = request.params as { courseId: string };
    const body = parse(moduleBody, request.body); const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    await validateCourseSubject(course.monitorId, body.subjectId);
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM video_courses WHERE id = ${courseId}::uuid FOR UPDATE`;
      const last = await tx.videoCourseModule.findFirst({ where: { courseId }, orderBy: { position: 'desc' }, select: { position: true } });
      const position = (last?.position ?? -1) + 1;
      const [module] = await tx.$queryRaw<Array<{ id: string }>>`INSERT INTO video_course_modules (course_id, title, position, subject_id, updated_at) VALUES (${courseId}::uuid, ${body.title}, ${position}, ${body.subjectId ?? null}::uuid, now()) RETURNING id`;
      if (!module) throw new Error('Falha ao criar módulo do curso.');
    });
    return reply.code(201).send({ data: await shapeCourse(userId, courseId) });
  });

  app.patch('/:courseId/modules/:moduleId', async (request) => {
    const userId = requireTeacher(request); const { courseId, moduleId } = request.params as { courseId: string; moduleId: string };
    if (!uuid.safeParse(moduleId).success) fail('MODULE_NOT_FOUND', 404, 'Módulo não encontrado.');
    const body = parse(moduleBody, request.body); const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    await validateCourseSubject(course.monitorId, body.subjectId);
    const result = await db.videoCourseModule.updateMany({ where: { id: moduleId, courseId, course: { teacher: { userId } } }, data: { title: body.title } });
    if (!result.count) fail('MODULE_NOT_FOUND', 404, 'Módulo não encontrado.');
    if (body.subjectId !== undefined) await db.$executeRaw`UPDATE video_course_modules SET subject_id = ${body.subjectId}::uuid WHERE id = ${moduleId}::uuid AND course_id = ${courseId}::uuid`;
    return { data: await shapeCourse(userId, courseId) };
  });

  app.put('/:courseId/modules/tree', async (request) => {
    const userId = requireTeacher(request); const { courseId } = request.params as { courseId: string };
    const { modules } = parse(moduleTreeBody, request.body);
    await ownedCourse(userId, courseId);
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM video_courses WHERE id = ${courseId}::uuid FOR UPDATE`;
      const course = await tx.videoCourse.findFirst({ where: { id: courseId, teacher: { userId } }, select: { status: true } });
      if (!course) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
      if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
      const current = await tx.videoCourseModule.findMany({ where: { courseId }, select: { id: true, parentId: true } });
      if (!validateCourseModuleTree(current, modules)) fail('INVALID_MODULE_TREE', 422, 'A estrutura deve conter todas as pastas do curso, sem ciclos.');
      for (let i = 0; i < modules.length; i++) await tx.videoCourseModule.update({ where: { id: modules[i]!.id }, data: { position: -(i + 1) } });
      for (let i = 0; i < modules.length; i++) await tx.videoCourseModule.update({ where: { id: modules[i]!.id }, data: { position: i, parentId: modules[i]!.parentId } });
    });
    return { data: await shapeCourse(userId, courseId) };
  });

  app.put('/:courseId/modules/order', async (request) => {
    const userId = requireTeacher(request); const { courseId } = request.params as { courseId: string };
    const { moduleIds } = parse(orderBody, request.body); const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM video_courses WHERE id = ${courseId}::uuid FOR UPDATE`;
      const lockedCourse = await tx.videoCourse.findFirst({ where: { id: courseId, teacher: { userId } }, select: { status: true } });
      if (!lockedCourse) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
      if (lockedCourse.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
      const rows = await tx.videoCourseModule.findMany({ where: { courseId }, select: { id: true, parentId: true } });
      const byId = new Map(rows.map((row) => [row.id, row.parentId]));
      const proposed = moduleIds.map((id) => ({ id, parentId: byId.get(id) ?? null }));
      if (!validateCourseModuleTree(rows, proposed)) fail('INVALID_MODULE_ORDER', 422, 'A ordem deve conter todas as pastas do curso, preservando sua hierarquia.');
      for (let index = 0; index < moduleIds.length; index++) await tx.videoCourseModule.update({ where: { id: moduleIds[index] }, data: { position: -(index + 1) } });
      for (let index = 0; index < moduleIds.length; index++) await tx.videoCourseModule.update({ where: { id: moduleIds[index] }, data: { position: index } });
    });
    return { data: await shapeCourse(userId, courseId) };
  });

  app.post('/:courseId/modules/:moduleId/lessons', async (request, reply) => {
    const userId = requireTeacher(request); const { courseId, moduleId } = request.params as { courseId: string; moduleId: string };
    if (!uuid.safeParse(moduleId).success) fail('MODULE_NOT_FOUND', 404, 'Módulo não encontrado.');
    const body = parse(titleBody, request.body); const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    const module = await db.videoCourseModule.findFirst({ where: { id: moduleId, courseId, course: { teacher: { userId } } }, select: { id: true } });
    if (!module) fail('MODULE_NOT_FOUND', 404, 'Módulo não encontrado.');
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM video_course_modules WHERE id = ${moduleId}::uuid FOR UPDATE`;
      const last = await tx.videoCourseLesson.findFirst({ where: { moduleId }, orderBy: { position: 'desc' }, select: { position: true } });
      await tx.videoCourseLesson.create({ data: { moduleId, title: body.title, position: (last?.position ?? -1) + 1 } });
    });
    return reply.code(201).send({ data: await shapeCourse(userId, courseId) });
  });

  app.patch('/:courseId/lessons/:lessonId', async (request) => {
    const userId = requireTeacher(request); const { courseId, lessonId } = request.params as { courseId: string; lessonId: string };
    const body = parse(titleBody, request.body); const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    const result = await db.videoCourseLesson.updateMany({ where: { id: lessonId, module: { courseId, course: { teacher: { userId } } } }, data: { title: body.title } });
    if (!result.count) fail('LESSON_NOT_FOUND', 404, 'Aula não encontrada.');
    return { data: await shapeCourse(userId, courseId) };
  });

  app.put('/:courseId/modules/:moduleId/lessons/order', async (request) => {
    const userId = requireTeacher(request); const { courseId, moduleId } = request.params as { courseId: string; moduleId: string };
    if (!uuid.safeParse(moduleId).success) fail('MODULE_NOT_FOUND', 404, 'Módulo não encontrado.');
    const { lessonIds } = parse(lessonOrderBody, request.body); const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    const rows = await db.videoCourseLesson.findMany({ where: { moduleId, module: { courseId, course: { teacher: { userId } } } }, select: { id: true } });
    if (rows.length !== lessonIds.length || new Set(lessonIds).size !== lessonIds.length || lessonIds.some((id) => !rows.some((row) => row.id === id))) fail('INVALID_LESSON_ORDER', 422, 'A ordem deve conter todas as aulas do módulo uma única vez.');
    await db.$transaction(async (tx) => {
      for (let index = 0; index < lessonIds.length; index++) await tx.videoCourseLesson.update({ where: { id: lessonIds[index] }, data: { position: -(index + 1) } });
      for (let index = 0; index < lessonIds.length; index++) await tx.videoCourseLesson.update({ where: { id: lessonIds[index] }, data: { position: index } });
    });
    return { data: await shapeCourse(userId, courseId) };
  });

  app.post('/:courseId/lessons/:lessonId/video-uploads', async (request, reply) => {
    const userId = requireTeacher(request); const { courseId, lessonId } = request.params as { courseId: string; lessonId: string };
    const body = parse(uploadBody, request.body); const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    const lesson = await lessonOwner(userId, courseId, lessonId);
    const fileName = body.fileName.replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(0, 180) || 'video';
    const videoId = randomUUID(); const key = `video-courses/${courseId}/lessons/${lessonId}/${videoId}/source`;
    let uploadUrl: string;
    try { uploadUrl = await courseVideoStorage.createResumableUpload(key, body.contentType, request.headers.origin); }
    catch (error) { courseVideoStorageError(error); }
    const video = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM video_course_lessons WHERE id = ${lessonId}::uuid FOR UPDATE`;
      const last = await tx.videoCourseVideo.findFirst({ where: { lessonId }, orderBy: { version: 'desc' }, select: { version: true } });
      return tx.videoCourseVideo.create({ data: { id: videoId, lessonId, version: (last?.version ?? 0) + 1, storageKey: key, contentType: body.contentType, fileName, sizeBytes: BigInt(body.sizeBytes), uploadStatus: 'UPLOADING', processingStatus: 'NOT_QUEUED', uploadExpiresAt: new Date(now().getTime() + VIDEO_UPLOAD_SESSION_TTL_MS) } });
    });
    return reply.code(201).send({ data: { uploadId: video.id, uploadUrl: uploadUrl!, method: 'PUT', headers: { 'Content-Type': body.contentType } } });
  });

  app.post('/:courseId/lessons/:lessonId/video-uploads/:uploadId/complete', async (request) => {
    const userId = requireTeacher(request); const { courseId, lessonId, uploadId } = request.params as { courseId: string; lessonId: string; uploadId: string };
    if (!uuid.safeParse(uploadId).success) fail('VIDEO_UPLOAD_NOT_FOUND', 404, 'Envio de vídeo não encontrado.');
    const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    await lessonOwner(userId, courseId, lessonId);
    const video = await db.videoCourseVideo.findFirst({ where: { id: uploadId, lessonId } });
    if (!video) fail('VIDEO_UPLOAD_NOT_FOUND', 404, 'Envio de vídeo não encontrado.');
    if (video.uploadStatus === 'UPLOADED' && video.processingStatus !== 'FAILED') {
      // Complete repetido com o vídeo ainda na fila (ex.: o enqueue anterior falhou): reenfileira com a mesma chave
      // do pedido atual; se a tarefa já existir, o Cloud Tasks deduplica pelo nome.
      if (video.processingStatus === 'QUEUED') {
        const pending = await db.videoCourseProcessingJob?.findUnique?.({ where: { videoId: video.id }, select: { idempotencyKey: true } });
        if (pending?.idempotencyKey) await enqueueVideo({ videoId: video.id, version: video.version, requestId: pending.idempotencyKey });
      }
      return { data: await shapeCourse(userId, courseId) };
    }
    if (video.uploadExpiresAt < now()) {
      await db.videoCourseVideo.update({ where: { id: video.id }, data: { uploadStatus: 'EXPIRED', errorCode: 'UPLOAD_EXPIRED' } });
      fail('VIDEO_UPLOAD_EXPIRED', 410, 'O link de envio expirou. Inicie um novo envio.');
    }
    let object: Awaited<ReturnType<CourseVideoStorage['getMetadata']>>;
    try { object = await courseVideoStorage.getMetadata(video.storageKey); }
    catch (error) {
      console.error('Failed to verify uploaded course video in GCS', {
        videoId: video.id,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        errorCode: typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'UNKNOWN',
      });
      courseVideoStorageError(error);
    }
    if (object.sizeBytes !== Number(video.sizeBytes) || object.contentType?.toLowerCase() !== video.contentType.toLowerCase()) {
      await db.videoCourseVideo.update({ where: { id: video.id }, data: { uploadStatus: 'FAILED', errorCode: 'UPLOADED_FILE_MISMATCH' } });
      await courseVideoStorage.delete(video.storageKey).catch((cleanupError) => {
        app.log.error({ err: cleanupError, storageKey: video.storageKey, videoId: video.id }, 'Failed to clean up invalid course video upload');
      });
      fail('VIDEO_UPLOAD_INVALID', 422, 'O arquivo enviado não corresponde ao tamanho ou formato informado.');
    }
    const queuedJob = await db.$transaction(async (tx) => {
      await tx.videoCourseVideo.update({ where: { id: video.id }, data: { uploadStatus: 'UPLOADED', processingStatus: 'QUEUED', sizeBytes: BigInt(object.sizeBytes), etag: object.etag, errorCode: null } });
      return tx.videoCourseProcessingJob.upsert({ where: { videoId: video.id }, create: { videoId: video.id, status: 'PENDING' }, update: { status: 'PENDING', idempotencyKey: randomUUID(), providerJobId: null, attempts: 0, availableAt: now(), lockedAt: null, errorCode: null, completedAt: null } });
    });
    await enqueueVideo({ videoId: video.id, version: video.version, requestId: queuedJob?.idempotencyKey ?? randomUUID() });
    return { data: await shapeCourse(userId, courseId) };
  });

  app.post('/:courseId/lessons/:lessonId/video/retry', async (request) => {
    const userId = requireTeacher(request); const { courseId, lessonId } = request.params as { courseId: string; lessonId: string };
    const course = await ownedCourse(userId, courseId);
    if (course.status === 'PUBLISHED') fail('COURSE_ALREADY_PUBLISHED', 409, 'Um curso publicado não pode ser editado.');
    const lesson = await lessonOwner(userId, courseId, lessonId); const video = lesson.videos[0];
    if (!video || video.processingStatus !== 'FAILED' || video.uploadStatus !== 'UPLOADED') fail('VIDEO_RETRY_NOT_AVAILABLE', 409, 'Só é possível repetir o processamento de um vídeo enviado.');
    const queuedJob = await db.$transaction(async (tx) => {
      await tx.videoCourseVideo.update({ where: { id: video.id }, data: { processingStatus: 'QUEUED', errorCode: null } });
      return tx.videoCourseProcessingJob.upsert({ where: { videoId: video.id }, create: { videoId: video.id, status: 'PENDING' }, update: { status: 'PENDING', idempotencyKey: randomUUID(), providerJobId: null, attempts: 0, availableAt: now(), lockedAt: null, errorCode: null, completedAt: null } });
    });
    await enqueueVideo({ videoId: video.id, version: video.version, requestId: queuedJob?.idempotencyKey ?? randomUUID() });
    return { data: await shapeCourse(userId, courseId) };
  });

  app.get('/:courseId/lessons/:lessonId/preview', async (request) => {
    const userId = requireTeacher(request); const { courseId, lessonId } = request.params as { courseId: string; lessonId: string };
    await ownedCourse(userId, courseId); const lesson = await lessonOwner(userId, courseId, lessonId); const video = lesson.videos[0];
    if (!video || video.processingStatus !== 'READY' || !video.outputKey) fail('VIDEO_NOT_READY', 409, 'A prévia estará disponível quando o processamento terminar.');
    const apiPath = `/api/v1/teachers/me/courses/${courseId}/lessons/${lessonId}/playback`;
    const manifestName = video.outputKey.split('/').slice(-1)[0] ?? 'index.m3u8';
    return { data: { playbackUrl: absoluteApiUrl(request, `${apiPath}/${encodeURIComponent(manifestName)}`, storageEnv.PUBLIC_API_URL), captions: [] } };
  });

  app.get<{ Params: { courseId: string; lessonId: string; '*': string } }>('/:courseId/lessons/:lessonId/playback/*', async (request, reply) => {
    const userId = requireTeacher(request); const { courseId, lessonId } = request.params;
    await ownedCourse(userId, courseId); const lesson = await lessonOwner(userId, courseId, lessonId); const video = lesson.videos[0];
    if (!video || video.processingStatus !== 'READY' || !video.outputKey) fail('VIDEO_NOT_READY', 409, 'A prévia estará disponível quando o processamento terminar.');
    const assetPath = playbackAssetPath(request.params['*']);
    const outputPrefix = video.outputKey.slice(0, video.outputKey.lastIndexOf('/') + 1);
    const manifestKey = video.outputKey;
    const isManifest = assetPath.toLowerCase().endsWith('.m3u8');
    const objectKey = `${outputPrefix}${assetPath}`;
    let objectStream: Readable;
    try { objectStream = courseVideoStorage.readStream(objectKey); }
    catch (error) { courseVideoStorageError(error); }
    if (isManifest) {
      if (!manifestKey.toLowerCase().endsWith('.m3u8')) fail('VIDEO_MANIFEST_INVALID', 502, 'O processador não retornou uma lista HLS válida.');
      const apiPath = `/api/v1/teachers/me/courses/${courseId}/lessons/${lessonId}/playback`;
      const text = rewriteHlsManifest(await readHlsManifest(objectStream!), apiPath, assetPath,
        videoDelivery ? (asset) => videoDelivery.presignGet(`${outputPrefix}${asset}`, now()) : undefined);
      telemetry('video.playback_manifest', { audience: 'teacher', courseId, lessonId, videoId: video.id, playlist: assetPath,
        segments: countHlsSegments(text), delivery: videoDelivery?.provider ?? 'gcs-proxy' });
      return reply.header('Content-Type', 'application/vnd.apple.mpegurl').header('Cache-Control', 'private, no-store').header('Cross-Origin-Resource-Policy', 'cross-origin').send(text);
    }
    const counted = countingStream(objectStream!, (bytes, aborted) => telemetry('video.proxy_segment', { audience: 'teacher', videoId: video.id, bytes, aborted }));
    const contentType = assetPath.endsWith('.m4s') ? 'video/iso.segment' : assetPath.endsWith('.ts') ? 'video/mp2t' : 'application/octet-stream';
    return reply.header('Content-Type', contentType).header('Cache-Control', 'private, no-store').header('Cross-Origin-Resource-Policy', 'cross-origin').send(counted);
  });

  app.get('/:courseId/offer-preview', async (request) => {
    const userId = requireTeacher(request); const { courseId } = request.params as { courseId: string };
    const course = await ownedCourse(userId, courseId, true);
    if (!course.monitor || course.monitor.teacherId !== course.teacherId || course.monitor.status !== 'PUBLISHED') fail('COURSE_OFFER_NOT_AVAILABLE', 409, 'Vincule um monitor publicado para pré-visualizar a oferta.');
    if (!Number.isInteger(course.priceCents) || course.priceCents <= 0) fail('COURSE_PRICE_REQUIRED', 409, 'Informe o preço do curso antes de pré-visualizar a oferta.');
    if (!Number.isInteger(course.monitor.priceCents) || course.monitor.priceCents <= 0) fail('MONITOR_PLAN_NOT_AVAILABLE', 409, 'O plano anual do monitor não está disponível.');
    const monitorTeacherPercentage = course.monitor.teacher.teacherPercentage.toString();
    let monitorPricing, coursePricing, pricing;
    try {
      monitorPricing = quoteGrossPricing({ type: 'MONITOR', priceCents: course.monitor.priceCents, monitorTeacherPercentage });
      coursePricing = courseQuote(course.priceCents);
      pricing = quoteGrossPricing({
        type: 'COMBO', priceCents: course.priceCents, monitorPriceCents: course.monitor.priceCents, monitorTeacherPercentage,
        comboExtraCents: course.comboExtraAnnualCents ?? null,
      }, pricingPolicy);
    } catch (error) {
      if (error instanceof CatalogPricingError) fail(error.code, 409, error.message);
      throw error;
    }
    const failed = [monitorPricing, coursePricing, pricing].find((quote) => !quote.isValid);
    if (failed) {
      const error = failed === monitorPricing ? new ComboMonitorBelowFloorError(monitorPricing) : new PriceBelowPlatformFloorError(failed);
      fail(error.code, 409, error.message);
    }
    return { data: {
      courseCents: course.priceCents, teacherCents: coursePricing.annual.teacherCents, commissionCents: coursePricing.annual.platformCents,
      monitorPlatformCents: pricing.annual.monitorPlatformCents, studentTotalCents: pricing.annual.saleCents, maxInstallments: 10, pricing,
      comboExtraAnnualCents: course.comboExtraAnnualCents ?? null,
    } };
  });

  app.get('/:courseId/materials', async (request) => {
    const userId = requireTeacher(request);
    const { courseId } = request.params as { courseId: string };
    await ownedCourse(userId, courseId);
    const materials = await db.videoCourseMaterial.findMany({
      where: { courseId },
      select: courseMaterialFields,
      orderBy: { createdAt: 'desc' },
    });
    return {
      data: materials.map((material: any) => courseMaterialDto(
        material,
        `/api/v1/teachers/me/courses/${courseId}/materials/${material.id}/download`,
      )),
    };
  });

  app.post<{ Params: { courseId: string } }>('/:courseId/materials', {
    bodyLimit: COURSE_MATERIAL_MAX_BYTES + 1024 * 1024,
  }, async (request, reply) => {
    const userId = requireTeacher(request);
    const { courseId } = request.params;
    await ownedCourse(userId, courseId);

    let part;
    try {
      part = await request.file({ limits: { fileSize: COURSE_MATERIAL_MAX_BYTES, files: 1, fields: 1, fieldSize: 200 } });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'FST_REQ_FILE_TOO_LARGE') {
        fail('COURSE_MATERIAL_TOO_LARGE', 413, 'O arquivo deve ter até 50 MB.');
      }
      throw error;
    }
    if (!part) fail('COURSE_MATERIAL_FILE_REQUIRED', 400, 'Selecione um arquivo de imagem, apresentação ou PDF.');

    let contents: Buffer;
    try {
      contents = await part.toBuffer();
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'FST_REQ_FILE_TOO_LARGE') {
        fail('COURSE_MATERIAL_TOO_LARGE', 413, 'O arquivo deve ter até 50 MB.');
      }
      throw error;
    }
    if (part.file.truncated || contents.length > COURSE_MATERIAL_MAX_BYTES) {
      fail('COURSE_MATERIAL_TOO_LARGE', 413, 'O arquivo deve ter até 50 MB.');
    }

    const format = validateCourseMaterial(part.filename, part.mimetype, contents);
    if (!format) fail('COURSE_MATERIAL_INVALID_FILE', 422, 'Tipo ou conteúdo do arquivo inválido. Envie PNG, JPG, WebP, PPT, PPTX, ODP ou PDF.');
    const fileName = sanitizeCourseMaterialFileName(part.filename);
    const fields = part.fields as Record<string, any>;
    const title = getMaterialTitle(fields?.title?.value, fileName);
    const extension = fileName.slice(fileName.lastIndexOf('.')).toLowerCase();
    const storageKey = `video-courses/${courseId}/materials/${randomUUID()}${extension}`;

    try {
      await courseMaterialStorage.upload(storageKey, contents, format.mimeType);
    } catch (error) {
      courseMaterialStorageError(error);
    }

    let material: any;
    try {
      material = await db.videoCourseMaterial.create({
        data: { courseId, title, fileName, mimeType: format.mimeType, kind: format.kind, storageKey, sizeBytes: contents.length },
        select: courseMaterialFields,
      });
    } catch (error) {
      await courseMaterialStorage.delete(storageKey).catch((cleanupError) => {
        app.log.error({ err: cleanupError, storageKey }, 'Failed to clean up course material object after database insert failure');
      });
      throw error;
    }
    return reply.code(201).send({
      data: courseMaterialDto(material, `/api/v1/teachers/me/courses/${courseId}/materials/${material.id}/download`),
    });
  });

  app.get<{ Params: { courseId: string; materialId: string } }>('/:courseId/materials/:materialId/download', async (request, reply) => {
    const userId = requireTeacher(request);
    const { courseId, materialId } = request.params;
    await ownedCourse(userId, courseId);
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

  app.delete<{ Params: { courseId: string; materialId: string } }>('/:courseId/materials/:materialId', async (request, reply) => {
    const userId = requireTeacher(request);
    const { courseId, materialId } = request.params;
    await ownedCourse(userId, courseId);
    if (!uuid.safeParse(materialId).success) fail('COURSE_MATERIAL_NOT_FOUND', 404, 'Material não encontrado.');
    const material = await db.videoCourseMaterial.findFirst({ where: { id: materialId, courseId }, select: { id: true, storageKey: true, mimeType: true } });
    if (!material) fail('COURSE_MATERIAL_NOT_FOUND', 404, 'Material não encontrado.');
    let originalContents: Buffer;
    try { originalContents = await courseMaterialStorage.download(material.storageKey); }
    catch (error) { courseMaterialStorageError(error); }
    try { await courseMaterialStorage.delete(material.storageKey); }
    catch (error) { courseMaterialStorageError(error); }
    try {
      await db.videoCourseMaterial.delete({ where: { id: material.id } });
    } catch (error) {
      try {
        await courseMaterialStorage.upload(material.storageKey, originalContents!, material.mimeType);
      } catch (restoreError) {
        app.log.error({ err: restoreError, storageKey: material.storageKey, materialId: material.id }, 'Failed to restore course material object after database delete failure');
      }
      throw error;
    }
    return reply.code(204).send();
  });

  app.post('/:courseId/publish', async (request, reply) => {
    const userId = requireTeacher(request); const { courseId } = request.params as { courseId: string };
    const course = await ownedCourse(userId, courseId, true); const ready = readiness(course);
    if (!ready.canPublish) return reply.code(409).send({ error: { code: 'COURSE_PUBLISH_BLOCKED', message: 'Resolva os itens pendentes antes de publicar.', details: { pending: ready.pending } } });
    await db.videoCourse.update({ where: { id: courseId }, data: { status: 'PUBLISHED' } });
    return { data: await shapeCourse(userId, courseId) };
  });
}
