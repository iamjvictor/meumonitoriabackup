import { CatalogPriceOutOfRangeError, PriceBelowPlatformFloorError } from '../domain/gross-pricing.js';
import { CheckoutAlreadyActiveError } from '../domain/checkout-idempotency.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../../core/errors/app-error.js';
import {
  CheckoutIdempotencyKeyRequiredError,
  CheckoutIdempotencyKeyReusedError,
  CheckoutMonitorNotFoundError,
  CheckoutPendingError,
  CheckoutStudentNotFoundError,
  CheckoutStudentRoleError,
  CheckoutAnnualPlanUnavailableError,
  CheckoutProviderRejectedError,
  CheckoutTeacherPayoutUnavailableError,
  CreateCheckoutUseCase,
} from '../application/commands/create-checkout.use-case.js';

export const createCheckoutBodySchema = z.object({ monitorId: z.string().uuid(), interval: z.enum(['MONTHLY', 'ANNUAL']).optional(), billingType: z.enum(['PIX', 'CREDIT_CARD']).optional() }).strict();

export class PaymentsController {
  constructor(private readonly createCheckout: CreateCheckoutUseCase, private readonly returnBaseUrl: string) {}

  async create(request: FastifyRequest, reply: FastifyReply) {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão de aluno obrigatória.' });
    if (request.user.role?.toLowerCase() !== 'student') throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Somente alunos podem iniciar uma assinatura.' });
    const parsed = createCheckoutBodySchema.safeParse(request.body);
    if (!parsed.success) throw new AppError({ code: 'VALIDATION_ERROR', statusCode: 422, publicMessage: 'Monitor inválido.', internalDetails: parsed.error.flatten() });
    const idempotencyKey = headerValue(request.headers['idempotency-key']);
    console.log('Criação de checkout Asaas solicitada', { event: 'payments.checkout_creation_requested', requestId: request.id, userId: request.user.id, monitorId: parsed.data.monitorId, hasIdempotencyKey: Boolean(idempotencyKey) });
    try {
      const result = await this.createCheckout.execute(request.user.id, { monitorId: parsed.data.monitorId, interval: parsed.data.interval ?? 'MONTHLY', billingType: parsed.data.billingType ?? 'CREDIT_CARD', idempotencyKey: idempotencyKey ?? '', returnBaseUrl: this.returnBaseUrl });
      console.log('Checkout Asaas criado', { event: 'payments.checkout_creation_completed', requestId: request.id, userId: request.user.id, orderId: result.orderId, subscriptionId: result.subscriptionId, amountCents: result.amountCents, hasCheckoutUrl: Boolean(result.checkoutUrl) });
      return reply.code(201).send({ data: result });
    } catch (error) {
      if (error instanceof PriceBelowPlatformFloorError || error instanceof CatalogPriceOutOfRangeError) throw new AppError({ code: error.code, statusCode: 409, publicMessage: error.message });
      if (error instanceof CheckoutIdempotencyKeyRequiredError) throw new AppError({ code: 'IDEMPOTENCY_KEY_REQUIRED', statusCode: 422, publicMessage: 'A chave de idempotência é obrigatória.' });
      if (error instanceof CheckoutIdempotencyKeyReusedError) throw new AppError({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 409, publicMessage: 'A chave de idempotência já foi usada com outros dados.' });
      if (error instanceof CheckoutAlreadyActiveError) throw new AppError({ code: 'SUBSCRIPTION_ALREADY_ACTIVE', statusCode: 409, publicMessage: 'Você já tem acesso ativo a este monitor. Aguarde o fim do período para comprar novamente.' });
      if (error instanceof CheckoutPendingError) throw new AppError({ code: 'CHECKOUT_PENDING', statusCode: 409, publicMessage: 'Já existe um checkout em processamento para esta solicitação. Aguarde a reconciliação.' });
      if (error instanceof CheckoutStudentNotFoundError) throw new AppError({ code: 'STUDENT_NOT_FOUND', statusCode: 404, publicMessage: 'Perfil de aluno não encontrado.' });
      if (error instanceof CheckoutStudentRoleError) throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Somente alunos podem iniciar uma assinatura.' });
      if (error instanceof CheckoutMonitorNotFoundError) throw new AppError({ code: 'MONITOR_NOT_FOUND', statusCode: 404, publicMessage: 'Monitor não encontrado ou não publicado.' });
      if (error instanceof CheckoutAnnualPlanUnavailableError) throw new AppError({ code: 'ANNUAL_PLAN_UNAVAILABLE', statusCode: 409, publicMessage: 'O plano anual ainda não está disponível para este monitor.' });
      if (error instanceof CheckoutTeacherPayoutUnavailableError) throw new AppError({ code: 'TEACHER_PAYOUT_UNAVAILABLE', statusCode: 409, publicMessage: 'A conta de recebimento do professor não permite a compra agora. Tente novamente mais tarde.' });
      if (error instanceof CheckoutProviderRejectedError) throw new AppError({ code: 'PAYMENT_PROVIDER_REJECTED', statusCode: 422, publicMessage: 'Não foi possível criar a cobrança. Revise os dados ou tente novamente mais tarde.', cause: error });
      throw error;
    }
  }
}

function headerValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}
