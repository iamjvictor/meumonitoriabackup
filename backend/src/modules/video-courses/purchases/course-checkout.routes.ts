import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../../core/errors/app-error.js';
import { authMiddleware } from '../../../middleware/auth.middleware.js';
import { CatalogPricingError } from '../../payments/domain/gross-pricing.js';
import {
  CheckoutTeacherPayoutUnavailableError, CourseCheckoutAlreadyEnrolledError, CourseCheckoutComboUnavailableError, CourseCheckoutCourseNotFoundError,
  CourseCheckoutIdempotencyKeyRequiredError, CourseCheckoutPendingError, CourseCheckoutProviderRejectedError, CourseCheckoutStudentNotFoundError,
  CourseCheckoutStudentRoleError, PurchaseIdempotencyKeyReusedError, type CreateCourseCheckoutUseCase,
} from './course-checkout.use-case.js';

export const courseCheckoutBodySchema = z.object({
  courseId: z.string().uuid(), kind: z.enum(['COURSE', 'COMBO']), interval: z.enum(['MONTHLY', 'ANNUAL']).optional(), billingType: z.enum(['PIX', 'CREDIT_CARD']).optional(),
}).strict();

/** POST /payments/course-checkout (aluno). O valor nunca vem do cliente: é recalculado do catálogo. */
export type CoursePurchaseStatus = { purchaseId: string; courseId: string; kind: string; status: string; accessGranted: boolean };
/** Estado de uma compra do próprio aluno (para a página de retorno, inclusive em outro dispositivo). */
export interface CoursePurchaseStatusReader { findOwn(userId: string, purchaseId: string): Promise<CoursePurchaseStatus | null> }

export async function courseCheckoutRoutes(app: FastifyInstance, deps: { useCase: Pick<CreateCourseCheckoutUseCase, 'execute'>; returnBaseUrl: string; auth?: preHandlerHookHandler; statusReader?: CoursePurchaseStatusReader }) {
  /** GET /payments/course-checkout/:purchaseId (aluno, só a própria compra). Não expõe valores nem dados de repasse. */
  app.get<{ Params: { purchaseId: string } }>('/payments/course-checkout/:purchaseId', { onRequest: deps.auth ?? authMiddleware }, async (request, reply) => {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão de aluno obrigatória.' });
    if (request.user.role?.toLowerCase() !== 'student') throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Somente alunos podem consultar compras de cursos.' });
    const id = z.string().uuid().safeParse(request.params.purchaseId);
    const found = id.success && deps.statusReader ? await deps.statusReader.findOwn(request.user.id, id.data) : null;
    if (!found) throw new AppError({ code: 'PURCHASE_NOT_FOUND', statusCode: 404, publicMessage: 'Compra não encontrada.' });
    return reply.code(200).send({ data: { ...found, orderId: found.purchaseId } });
  });

  app.post('/payments/course-checkout', { onRequest: deps.auth ?? authMiddleware }, async (request: FastifyRequest, reply) => {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão de aluno obrigatória.' });
    if (request.user.role?.toLowerCase() !== 'student') throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Somente alunos podem comprar cursos.' });
    const parsed = courseCheckoutBodySchema.safeParse(request.body);
    if (!parsed.success) throw new AppError({ code: 'VALIDATION_ERROR', statusCode: 422, publicMessage: 'Curso inválido.', internalDetails: parsed.error.flatten() });
    const raw = request.headers['idempotency-key']; const idempotencyKey = (Array.isArray(raw) ? raw[0] : raw) ?? '';
    try {
      const result = await deps.useCase.execute(request.user.id, { ...parsed.data, interval: parsed.data.interval ?? 'MONTHLY', billingType: parsed.data.billingType ?? 'CREDIT_CARD', idempotencyKey, returnBaseUrl: deps.returnBaseUrl });
      return reply.code(result.reused ? 200 : 201).send({ data: { orderId: result.purchaseId, purchaseId: result.purchaseId, status: result.status, kind: result.kind, checkoutUrl: result.checkoutUrl, amountCents: result.amountCents, currency: 'BRL', expiresAt: result.expiresAt } });
    } catch (error) {
      if (error instanceof CatalogPricingError) throw new AppError({ code: error.code, statusCode: 409, publicMessage: error.message });
      if (error instanceof CourseCheckoutIdempotencyKeyRequiredError) throw new AppError({ code: 'IDEMPOTENCY_KEY_REQUIRED', statusCode: 422, publicMessage: 'A chave de idempotência é obrigatória.' });
      if (error instanceof PurchaseIdempotencyKeyReusedError) throw new AppError({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 409, publicMessage: 'A chave de idempotência já foi usada com outros dados.' });
      if (error instanceof CourseCheckoutPendingError) throw new AppError({ code: 'CHECKOUT_PENDING', statusCode: 409, publicMessage: 'Já existe um checkout em processamento para esta solicitação.' });
      if (error instanceof CourseCheckoutStudentNotFoundError) throw new AppError({ code: 'STUDENT_NOT_FOUND', statusCode: 404, publicMessage: 'Perfil de aluno não encontrado.' });
      if (error instanceof CourseCheckoutStudentRoleError) throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Somente alunos podem comprar cursos.' });
      if (error instanceof CourseCheckoutCourseNotFoundError) throw new AppError({ code: 'COURSE_NOT_FOUND', statusCode: 404, publicMessage: 'Curso não encontrado ou não publicado.' });
      if (error instanceof CourseCheckoutAlreadyEnrolledError) throw new AppError({ code: 'COURSE_ALREADY_ACTIVE', statusCode: 409, publicMessage: 'Você já tem acesso ativo a este curso.' });
      if (error instanceof CourseCheckoutComboUnavailableError) throw new AppError({ code: 'COMBO_UNAVAILABLE', statusCode: 409, publicMessage: 'Este curso não tem combo disponível.' });
      if (error instanceof CheckoutTeacherPayoutUnavailableError) throw new AppError({ code: 'TEACHER_PAYOUT_UNAVAILABLE', statusCode: 409, publicMessage: 'A conta de recebimento do professor não permite a compra agora. Tente novamente mais tarde.' });
      if (error instanceof CourseCheckoutProviderRejectedError) throw new AppError({ code: 'PAYMENT_PROVIDER_REJECTED', statusCode: 422, publicMessage: 'Não foi possível criar a cobrança. Revise os dados ou tente novamente mais tarde.', cause: error });
      throw error;
    }
  });
}
