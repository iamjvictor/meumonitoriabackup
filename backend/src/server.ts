import { grossPricingRoutes } from './modules/payments/http/gross-pricing.routes.js';
import { logRequestReceived } from './core/logging/request-received-log.js';
import { videoCoursesRoutes } from './modules/video-courses/video-courses.routes.js';
import { courseEnrollmentRoutes } from './modules/video-courses/enrollments/course-enrollments.routes.js';
import { studentVideoCoursesRoutes } from './modules/video-courses/student-video-courses.routes.js';
import { studentMaterialsRoutes } from './modules/student-materials/student-materials.routes.js';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import { corsAllowedHeaders, env, isCorsOriginAllowed } from './config/env.js';
import { createCorsOptions, createCorsOriginGuard } from './config/cors-options.js';
import { authRoutes } from './routes/auth.routes.js';
import { createSessionRefresh } from './middleware/session-refresh.hook.js';
import { sessionRefresher, supabaseAuth } from './lib/supabase.js';
import { configureStudentSessionGuard, StudentSessionGuard } from './core/session/student-active-session.js';
import { protectedRoutes } from './routes/protected.routes.js';
import { teacherRoutes } from './routes/teacher.routes.js';
import { profileImageRoutes } from './routes/profile-image.routes.js';
import { monitorRoutes } from './routes/monitor.routes.js';
import { documentRoutes } from './routes/document.routes.js';
import { contentReviewRoutes } from './routes/content-review.routes.js';
import { documentVisualReviewRoutes } from './routes/document-visual-review.routes.js';
import { questionRoutes } from './routes/question.routes.js';
import { studentPurchaseRoutes } from './routes/student-purchase.routes.js';
import { registerDailyChallgensModule } from './modules/daily_challgens/daily-challgens.module.js';
import { studentQuestionAttemptRoutes } from './modules/student-question-attempts/routes/student-question-attempt.routes.js';
import { teacherPracticePreviewRoutes } from './modules/teacher-practice-preview/routes/teacher-practice-preview.routes.js';
import { studentConsistencyRoutes } from './modules/student-consistency/routes/student-consistency.routes.js';
import { studentPerformanceRoutes } from './modules/student-performance/routes/student-performance.routes.js';
import { studentExperienceRoutes } from './modules/student-experience/routes/student-experience.routes.js';
import { chatRoutes } from './modules/chat/chat.routes.js';
import { studentContentReportRoutes } from './modules/student-content-report/routes/student-content-report.routes.js';
import { createStudentProfileModule } from './modules/student-profile/student-profile.module.js';
import { studentProfileRoutes } from './modules/student-profile/student-profile.routes.js';
import { createStudentAccessModule } from './modules/student-access/student-access.module.js';
import { studentAccessRoutes } from './modules/student-access/student-access.routes.js';
import { createStudentFlashcardsModule } from './modules/student-flashcards/student-flashcards.module.js';
import { studentFlashcardsRoutes } from './modules/student-flashcards/student-flashcards.routes.js';
import { registerWeeklySimulationModule } from './modules/weekly-simulations/weekly-simulations.module.js';
import { createErrorHandler } from './core/errors/error-handler.js';
import { createPaymentsWebhookModule } from './modules/payments/payments-webhook.module.js';
import { asaasWebhookRoutes } from './modules/payments/http/asaas-webhook.routes.js';
import { createPaymentAccountModule } from './modules/payments/payments-account.module.js';
import { paymentAccountRoutes } from './modules/payments/http/payment-account.routes.js';
import { paymentAccountCredentialRoutes } from './modules/payments/http/payment-account-credential.routes.js';
import { createPaymentsModule } from './modules/payments/payments.module.js';
import { paymentsRoutes } from './modules/payments/http/payments.routes.js';
import { courseCheckoutRoutes } from './modules/video-courses/purchases/course-checkout.routes.js';
import { CreateCourseCheckoutUseCase } from './modules/video-courses/purchases/course-checkout.use-case.js';
import { PrismaCourseCheckoutRepository, PrismaCoursePurchaseStatusReader } from './modules/video-courses/purchases/course-checkout.repository.js';
import { loadGrossPricingPolicy } from './modules/payments/gross-pricing-policy.js';
import { getAsaasBaseUrl, selectAsaasApiKey } from './modules/payments/infrastructure/providers/asaas/asaas.config.js';
import { resolveWorkerHealthResponse } from './health/worker-health.js';
import { Redis } from 'ioredis';
import { EntitlementService } from './modules/access/application/entitlement.service.js';
import { PaymentEntitlementRepository } from './modules/access/infrastructure/payment-entitlement.repository.js';
import { RedisEntitlementCache } from './modules/access/infrastructure/redis-entitlement-cache.js';
import { EntitlementController } from './modules/access/http/entitlement.controller.js';
import { entitlementRoutes } from './modules/access/http/entitlement.routes.js';
import { ResendWebhookController } from './modules/email/resend-webhook.controller.js';
import { ResendWebhookRepository } from './modules/email/resend-webhook.repository.js';
import { resendWebhookRoutes } from './modules/email/resend-webhook.routes.js';
import { teacherIntelligenceRoutes } from './modules/teacher-intelligence/teacher-intelligence.routes.js';
import { iffReviewRoutes } from './modules/question-bank/review/iff-review.routes.js';
import { registerInternalTasks } from './core/tasks/register-internal-tasks.js';
import { registerScheduledRoutes } from './core/scheduled/register-scheduled.js';

// Railway terminates HTTPS at the public edge; the Node process listens on HTTP internally.
const app = Fastify({
  trustProxy: env.TRUST_PROXY_HOPS, // número de saltos (Cloud Run = 1): XFF forjado pelo cliente não vira o IP do limite
  logger: false,
  bodyLimit: 10 * 1024 * 1024, // 10MB limit for uploading base64 avatars
});

app.addHook('onRequest', async (request) => { logRequestReceived(request); });
app.addHook('onRequest', createCorsOriginGuard(isCorsOriginAllowed));

await app.register(helmet);
await app.register(cookie);
await app.register(rateLimit, { max: env.LOAD_TEST_RATE_LIMIT_MAX, timeWindow: '1 minute' }); // ANTES da rota de refresh: o plugin só limita rotas registradas depois dele
// Sessão única do aluno: cliente Redis próprio com timeout curto (Redis lento/fora → fail-open no guard, sem segurar o pedido).
const studentSessionRedis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, commandTimeout: 300, connectTimeout: 2_000 });
studentSessionRedis.on('error', () => undefined);
void studentSessionRedis.connect().catch(() => undefined); // conecta já no boot; a falha aparece como session_check_fail_open; sem log por tentativa de reconexão
const studentSessions = new StudentSessionGuard({
  redis: studentSessionRedis,
  environment: env.ASAAS_ENV,
  mode: env.STUDENT_SINGLE_SESSION_MODE,
  onReplaced: env.STUDENT_SINGLE_SESSION_REVOKE_OTHERS && env.STUDENT_SINGLE_SESSION_MODE === 'enforce'
    ? async (_claims, accessToken) => { await supabaseAuth.auth.admin.signOut(accessToken, 'others'); }
    : undefined,
});
configureStudentSessionGuard(studentSessions);
const sessionRefresh = createSessionRefresh({
  refresh: (refreshToken) => sessionRefresher.refresh(refreshToken), isOriginAllowed: isCorsOriginAllowed,
  checkSession: async (accessToken) => (await studentSessions.check(accessToken)).allowed,
  isReplacedSession: (accessToken) => studentSessions.wasReplaced(accessToken),
});
app.addHook('onRequest', sessionRefresh.hook); // renova a sessão por cookie antes da autenticação; tem limite por IP e disjuntor próprios (hook de app roda antes do rate limit por rota)
app.post('/api/v1/auth/refresh', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, sessionRefresh.refreshRoute);
await app.register(multipart, { limits: { fileSize: 500 * 1024 * 1024, files: 1 } });
await app.register(cors, createCorsOptions(isCorsOriginAllowed, corsAllowedHeaders));
app.setErrorHandler(createErrorHandler());

app.get('/health', async () => ({ status: 'ok' }));
if (env.EMAIL_ENABLED && env.RESEND_WEBHOOK_SECRET) {
  const resendWebhookController = new ResendWebhookController(env.RESEND_WEBHOOK_SECRET, new ResendWebhookRepository(undefined, env.ASAAS_ENV.toUpperCase()));
  await app.register(async (webhookApp) => resendWebhookRoutes(webhookApp, resendWebhookController), { prefix: '/api/v1' });
}
app.get('/health/worker', async (_request, reply) => {
  const result = await resolveWorkerHealthResponse(entitlementRedis, env.ASAAS_ENV, process.env);
  return reply.code(result.statusCode).send(result.body);
});
// Cadastro e login permanecem publicos. Rotas autenticadas devem ser registradas
// em um plugin separado com o authMiddleware como hook onRequest.
await app.register(authRoutes, { prefix: '/api/v1/auth' });
await app.register(protectedRoutes, { prefix: '/api/v1' });
const studentProfileModule = createStudentProfileModule();
await app.register(async (profileApp) => studentProfileRoutes(profileApp, studentProfileModule.controller), { prefix: '/api/v1' });
const studentAccessModule = createStudentAccessModule();
await app.register(async (accessApp) => studentAccessRoutes(accessApp, studentAccessModule.controller), { prefix: '/api/v1' });
const entitlementRedis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
await registerInternalTasks(app, entitlementRedis);
await registerScheduledRoutes(app);
const entitlementRepository = new PaymentEntitlementRepository();
const entitlementService = new EntitlementService(
  entitlementRepository,
  new RedisEntitlementCache(entitlementRedis, env.ASAAS_ENV),
);
await app.register(async (accessApp) => entitlementRoutes(accessApp, new EntitlementController(entitlementService, entitlementRepository.findStudentIdByUserId.bind(entitlementRepository))), { prefix: '/api/v1' });
const studentFlashcardsModule = createStudentFlashcardsModule({ access: studentAccessModule.service });
await app.register(async (flashcardsApp) => studentFlashcardsRoutes(flashcardsApp, studentFlashcardsModule.controller), { prefix: '/api/v1' });
await app.register(async (simulationApp) => registerWeeklySimulationModule(simulationApp, studentAccessModule.repository), { prefix: '/api/v1/student' });
await app.register(teacherRoutes, { prefix: '/api/v1/teachers' });
await app.register(grossPricingRoutes, { prefix: '/api/v1/pricing' });
await app.register(videoCoursesRoutes, { prefix: '/api/v1/teachers/me/courses' });
await app.register(courseEnrollmentRoutes, { prefix: '/api/v1/teachers/me/courses' });
await app.register(studentVideoCoursesRoutes, { prefix: '/api/v1/student/courses' });
await app.register(teacherIntelligenceRoutes, { prefix: '/api/v1/teachers/me/intelligence' });
await app.register(profileImageRoutes, { prefix: '/api/v1/teachers' });
await app.register(profileImageRoutes, { prefix: '/api/v1/student' });
await app.register(profileImageRoutes, { prefix: '/api/v1' });
await app.register(studentMaterialsRoutes, { prefix: '/api/v1' });
await app.register(monitorRoutes, { prefix: '/api/v1/monitors' });
await app.register(documentRoutes, { prefix: '/api/v1/monitors' });
await app.register(contentReviewRoutes, { prefix: '/api/v1/monitors' });
await app.register(documentVisualReviewRoutes, { prefix: '/api/v1/monitors' });
await app.register(questionRoutes, { prefix: '/api/v1/questions' });
await app.register(iffReviewRoutes, { prefix: '/api/v1/public-review' });
await app.register(studentPurchaseRoutes, { prefix: '/api/v1/student' });
await app.register(registerDailyChallgensModule, { prefix: '/api/v1/student' });
await app.register(studentQuestionAttemptRoutes, { prefix: '/api/v1/student' });
await app.register(teacherPracticePreviewRoutes, { prefix: '/api/v1/teacher/practice-preview' });
await app.register(studentConsistencyRoutes, { prefix: '/api/v1/student' });
await app.register(studentPerformanceRoutes, { prefix: '/api/v1/student' });
await app.register(studentExperienceRoutes, { prefix: '/api/v1/student' });
await app.register(chatRoutes, { prefix: '/api/v1' });
await app.register(studentContentReportRoutes, { prefix: '/api/v1/student' });
const paymentsWebhookModule = createPaymentsWebhookModule();
await app.register(async (paymentsApp) => asaasWebhookRoutes(paymentsApp, paymentsWebhookModule.controller), { prefix: '/api/v1' });
const paymentAccountModule = createPaymentAccountModule();
await app.register(async (paymentsApp) => paymentAccountRoutes(paymentsApp, paymentAccountModule.controller), { prefix: '/api/v1' });
await app.register(async (paymentsApp) => paymentAccountCredentialRoutes(paymentsApp, paymentAccountModule.rotateCredential), { prefix: '/api/v1' });
if (env.PAYMENTS_PROVIDER === 'ASAAS') {
  const paymentsModule = createPaymentsModule({
    apiKey: selectAsaasApiKey(env.ASAAS_ENV, { sandbox: env.ASAAS_API_KEY_SANDBOX, production: env.ASAAS_API_KEY }) ?? '',
    baseUrl: getAsaasBaseUrl(env.ASAAS_ENV),
    environment: env.ASAAS_ENV,
    timeoutMs: env.ASAAS_HTTP_TIMEOUT_MS,
    returnBaseUrl: env.PAYMENTS_RETURN_BASE_URL ?? env.PUBLIC_FRONT_URL ?? 'http://localhost:3000',
    frontBaseUrl: env.PUBLIC_FRONT_URL ?? 'http://localhost:3000',
    emailEnabled: env.EMAIL_ENABLED,
    emailFrom: env.EMAIL_FROM,
    emailOutboxEncryptionKey: env.EMAIL_OUTBOX_ENCRYPTION_KEY,
    invalidateAccess: (studentId, reason) => entitlementService.invalidate(studentId, reason),
    invalidateSponsoredAccess: async (studentUserId) => {
      const studentId = await entitlementRepository.findStudentIdByUserId(studentUserId);
      if (studentId) await entitlementService.invalidate(studentId, 'sponsored_seat_claimed');
    },
  });
  await app.register(async (paymentsApp) => paymentsRoutes(paymentsApp, paymentsModule.controller, paymentsModule.subscriptionController, paymentsModule.teacherPayoutController, paymentsModule.sponsoredSeatController, paymentsModule.sponsoredSeatInvitationController, paymentsModule.monitorClassController), { prefix: '/api/v1' });
  const courseCheckout = new CreateCourseCheckoutUseCase(new PrismaCourseCheckoutRepository(env.ASAAS_ENV), paymentsModule.checkoutProvider, loadGrossPricingPolicy(env), env.ASAAS_ENV);
  await app.register(async (courseApp) => courseCheckoutRoutes(courseApp, { useCase: courseCheckout, statusReader: new PrismaCoursePurchaseStatusReader(env.ASAAS_ENV), returnBaseUrl: env.PAYMENTS_RETURN_BASE_URL ?? env.PUBLIC_FRONT_URL ?? 'http://localhost:3000' }), { prefix: '/api/v1' });
}


app.setErrorHandler(createErrorHandler());

await app.listen({ host: env.HOST, port: env.PORT });
