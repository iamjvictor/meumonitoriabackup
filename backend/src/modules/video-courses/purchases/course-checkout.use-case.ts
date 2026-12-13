/**
 * Checkout de curso e de combo (curso + monitor) no Asaas, seguindo o padrão do monitor (create-checkout.use-case.ts):
 * preço sempre do catálogo (nunca do cliente), split com a carteira do professor (conta de repasse aprovada), idempotência por chave,
 * mensal no cartão = RECURRENT/MONTHLY, anual no cartão = DETACHED ou parcelado até 12x, Pix = DETACHED.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { HostedCheckoutResult, PaymentProvider } from '../../payments/domain/ports/payment-provider.port.js';
import type { PricingPolicy } from '../../payments/domain/gross-pricing.js';
import { resolveCheckoutPayout, CheckoutTeacherPayoutUnavailableError } from '../../payments/domain/checkout-payout.js';
import { AsaasApiError } from '../../payments/infrastructure/providers/asaas/asaas-http.client.js';
import type { AsaasEnvironment } from '../../payments/infrastructure/providers/asaas/asaas.config.js';
import { quoteCoursePurchase, type PurchaseInterval, type PurchaseKind, type PurchaseQuote } from './course-purchase.pricing.js';
import { purchaseFingerprint, PurchaseIdempotencyKeyReusedError } from './course-purchase.service.js';

export { CheckoutTeacherPayoutUnavailableError } from '../../payments/domain/checkout-payout.js';
export { PurchaseIdempotencyKeyReusedError } from './course-purchase.service.js';
export class CourseCheckoutStudentNotFoundError extends Error {}
export class CourseCheckoutStudentRoleError extends Error {}
export class CourseCheckoutCourseNotFoundError extends Error {}
export class CourseCheckoutAlreadyEnrolledError extends Error {}
export class CourseCheckoutComboUnavailableError extends Error {}
export class CourseCheckoutIdempotencyKeyRequiredError extends Error {}
export class CourseCheckoutPendingError extends Error {}
export class CourseCheckoutProviderRejectedError extends Error { constructor(readonly providerStatus: number) { super('O provedor de pagamentos recusou a cobrança.'); } }

export type PurchasableCourse = {
  id: string; title: string; priceCents: number; comboExtraAnnualCents: number | null; teacherId: string;
  teacher: { id: string; currentPaymentAccount: { walletId: string | null; status: string; generalStatus: string | null } | null };
  /** Monitor vinculado ao curso (combo). Deve ser do mesmo professor e estar publicado. */
  monitor: { id: string; name: string; priceCents: number; teacherId: string; teacherPercentage: Prisma.Decimal } | null;
};

export type CourseIntent = { purchaseId: string; status: string; kind: PurchaseKind; amountCents: number; checkoutUrl: string | null; expiresAt: Date | null; reused: boolean };

export interface CourseCheckoutRepository {
  findStudentByUserId(userId: string): Promise<{ id: string; role: string } | null>;
  findPurchasableCourse(courseId: string): Promise<PurchasableCourse | null>;
  hasActiveEnrollment(studentId: string, courseId: string): Promise<boolean>;
  findIntentByKey(studentId: string, key: string): Promise<{ fingerprint: string; intent: CourseIntent; failed: boolean } | null>;
  resetFailed(studentId: string, key: string): Promise<void>;
  createIntent(input: { purchaseId: string; studentId: string; course: PurchasableCourse; kind: PurchaseKind; interval: PurchaseInterval; quote: PurchaseQuote; splitWalletId: string | null; idempotencyKey: string; billingType: string }): Promise<CourseIntent>;
  saveCheckout(purchaseId: string, checkout: HostedCheckoutResult): Promise<CourseIntent>;
  markCheckoutCreationFailed(purchaseId: string, message: string): Promise<void>;
}

export type CreateCourseCheckoutInput = { courseId: string; kind: PurchaseKind; interval?: PurchaseInterval; billingType?: 'PIX' | 'CREDIT_CARD'; idempotencyKey: string; returnBaseUrl: string };
const REJECTION_STATUSES = new Set([400, 404, 409, 422]);
const SPLIT_OR_WALLET = /split|wallet|carteira/i;

export class CreateCourseCheckoutUseCase {
  constructor(
    private readonly repository: CourseCheckoutRepository,
    private readonly provider: PaymentProvider,
    private readonly policy: PricingPolicy,
    private readonly environment: AsaasEnvironment = process.env.ASAAS_ENV === 'production' ? 'production' : 'sandbox',
    private readonly raceWaitMs = 15_000,
  ) {}

  private async awaitWinner(studentId: string, key: string): Promise<CourseIntent> {
    const deadline = Date.now() + this.raceWaitMs;
    for (;;) {
      const found = await this.repository.findIntentByKey(studentId, key);
      if (found?.intent.checkoutUrl) return { ...found.intent, reused: true };
      if (!found || found.failed || Date.now() >= deadline) throw new CourseCheckoutPendingError();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async execute(userId: string, input: CreateCourseCheckoutInput): Promise<CourseIntent> {
    const key = input.idempotencyKey.trim();
    if (!key) throw new CourseCheckoutIdempotencyKeyRequiredError();
    const interval = input.interval ?? 'MONTHLY';
    const billingType = input.billingType ?? 'CREDIT_CARD';
    const student = await this.repository.findStudentByUserId(userId);
    if (!student) throw new CourseCheckoutStudentNotFoundError();
    if (student.role.toLowerCase() !== 'student') throw new CourseCheckoutStudentRoleError();

    const fingerprint = purchaseFingerprint({ courseId: input.courseId, kind: input.kind, interval, billingType });
    const existing = await this.repository.findIntentByKey(student.id, key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new PurchaseIdempotencyKeyReusedError();
      if (existing.failed) await this.repository.resetFailed(student.id, key);
      else if (existing.intent.checkoutUrl) return { ...existing.intent, reused: true };
      else return this.awaitWinner(student.id, key);
    }

    const course = await this.repository.findPurchasableCourse(input.courseId);
    if (!course) throw new CourseCheckoutCourseNotFoundError();
    if (input.kind === 'COMBO' && (!course.monitor || course.monitor.teacherId !== course.teacherId)) throw new CourseCheckoutComboUnavailableError();
    if (await this.repository.hasActiveEnrollment(student.id, course.id)) throw new CourseCheckoutAlreadyEnrolledError();

    const quote = quoteCoursePurchase({
      kind: input.kind, interval, coursePriceCents: course.priceCents, comboExtraAnnualCents: course.comboExtraAnnualCents,
      monitor: input.kind === 'COMBO' ? { priceCents: course.monitor!.priceCents, teacherPercentage: course.monitor!.teacherPercentage.toString() } : null,
      policy: this.policy,
    });
    // Conta de repasse aprovada é pré-requisito: sem carteira elegível a cobrança não é criada em produção (mesma regra do monitor).
    const payout = resolveCheckoutPayout({ currentPaymentAccount: course.teacher.currentPaymentAccount, teacherPercentage: new Prisma.Decimal(quote.splitPercentage) }, this.environment);
    const purchaseId = randomUUID();
    const intent = await this.repository.createIntent({ purchaseId, studentId: student.id, course, kind: input.kind, interval, quote, splitWalletId: payout.walletId, idempotencyKey: key, billingType });
    if (intent.reused) {
      // Outra chamada com a MESMA chave criou a compra primeiro (corrida). Só quem criou fala com o provedor: aqui esperamos o resultado dela
      // (mesma cobrança = mesma URL) e, se não vier a tempo ou falhar, respondemos "pendente" sem criar um segundo checkout.
      if (intent.checkoutUrl) return intent;
      return this.awaitWinner(student.id, key);
    }

    const base = input.returnBaseUrl.replace(/\/$/, '');
    let checkout: HostedCheckoutResult;
    try {
      checkout = await this.provider.createHostedCheckout({
        externalReference: intent.purchaseId,
        monitorName: course.title,
        description: input.kind === 'COMBO' ? (interval === 'ANNUAL' ? 'Combo anual: curso e monitor' : 'Combo mensal: curso e monitor') : (interval === 'ANNUAL' ? 'Acesso anual ao curso' : 'Assinatura mensal do curso'),
        amountCents: quote.grossCents,
        successUrl: `${base}/checkout/retorno?orderId=${intent.purchaseId}&status=success`,
        cancelUrl: `${base}/checkout/retorno?orderId=${intent.purchaseId}&status=cancelled`,
        expiredUrl: `${base}/checkout/retorno?orderId=${intent.purchaseId}&status=expired`,
        nextDueDate: new Date().toISOString().slice(0, 10),
        splits: payout.walletId && payout.percentage !== '0.0000' ? [{ walletId: payout.walletId, percentage: quote.splitPercentage }] : [],
        billingType,
        chargeType: interval === 'MONTHLY' && billingType === 'CREDIT_CARD' ? 'RECURRENT' : 'DETACHED',
        ...(interval === 'ANNUAL' && billingType === 'CREDIT_CARD' ? { chargeTypes: ['DETACHED', 'INSTALLMENT'] as const, maxInstallmentCount: 12 } : {}),
        ...(interval === 'MONTHLY' && billingType === 'CREDIT_CARD' ? { cycle: 'MONTHLY' as const } : {}),
      });
    } catch (error) {
      await this.repository.markCheckoutCreationFailed(intent.purchaseId, error instanceof Error ? error.message : 'CHECKOUT_CREATION_FAILED');
      if (error instanceof AsaasApiError && REJECTION_STATUSES.has(error.status)) {
        const splitRelated = (error.responseBody?.descriptions ?? []).some((text) => SPLIT_OR_WALLET.test(text));
        throw splitRelated ? new CheckoutTeacherPayoutUnavailableError() : new CourseCheckoutProviderRejectedError(error.status);
      }
      throw error;
    }
    try {
      return await this.repository.saveCheckout(intent.purchaseId, checkout);
    } catch (error) {
      await this.repository.markCheckoutCreationFailed(intent.purchaseId, error instanceof Error ? error.message : String(error)).catch(() => undefined);
      throw error;
    }
  }
}
