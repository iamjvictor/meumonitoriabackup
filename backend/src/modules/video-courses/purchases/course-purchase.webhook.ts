/**
 * Gancho do webhook do Asaas para compras de curso/combo. Chamado ANTES do roteamento do monitor:
 * - compra só de curso (COURSE): o evento é consumido aqui (não há pedido de monitor);
 * - combo (COMBO): o curso é aplicado aqui e o evento segue para o fluxo normal do monitor (pedido/assinatura/projeção de acesso),
 *   que cuida do monitor, do estorno sem encurtar acesso de outra compra e da renovação.
 * Tudo em transação com trava por compra; eventos repetidos/fora de ordem são tratados por applyPurchaseEvent.
 */
import { prisma } from '../../../lib/prisma.js';
import { applyPurchaseEvent, type PurchaseEventType } from './course-purchase.service.js';

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

const EVENT_TYPE: Record<string, PurchaseEventType> = {
  CHECKOUT_PAID: 'PAID', PAYMENT_CONFIRMED: 'PAID', PAYMENT_RECEIVED: 'PAID',
  CHECKOUT_CANCELED: 'CANCELLED', CHECKOUT_EXPIRED: 'CANCELLED',
  PAYMENT_REFUNDED: 'REFUNDED', PAYMENT_CHARGEBACK_REQUESTED: 'REFUNDED', PAYMENT_CHARGEBACK_DISPUTE: 'REFUNDED', PAYMENT_AWAITING_CHARGEBACK_REVERSAL: 'CHARGEBACK_REVERSAL_PENDING',
  SUBSCRIPTION_DELETED: 'SUBSCRIPTION_ENDED', SUBSCRIPTION_INACTIVATED: 'SUBSCRIPTION_ENDED',
};

export type CoursePurchaseWebhookResult = { handled: boolean; exclusive: boolean; state?: string; studentId?: string };

export class CoursePurchaseWebhookHandler {
  async apply(input: { environment: string; eventType: string; payload: unknown; occurredAt: Date }): Promise<CoursePurchaseWebhookResult> {
    const type = EVENT_TYPE[input.eventType];
    if (!type) return { handled: false, exclusive: false };
    const payload = asRecord(input.payload);
    const payment = asRecord(payload.payment), checkout = asRecord(payload.checkout), subscription = asRecord(payload.subscription);
    const externalReference = str(payment.externalReference) ?? str(subscription.externalReference) ?? str(checkout.externalReference);
    const providerPaymentId = str(payment.id);
    const providerCheckoutId = str(checkout.id) ?? str(payload.checkoutId) ?? str(payment.checkoutSession) ?? str(payment.checkoutId);
    const providerSubscriptionId = str(subscription.id) ?? str(payload.subscriptionId) ?? str(payment.subscription);
    const or = [
      ...(externalReference ? [{ externalReference }] : []),
      ...(providerCheckoutId ? [{ providerCheckoutId }] : []),
      ...(providerSubscriptionId ? [{ providerSubscriptionId }] : []),
      ...(providerPaymentId ? [{ providerPaymentId }] : []),
    ];
    if (!or.length) return { handled: false, exclusive: false };
    const purchase = await prisma.videoCoursePurchase.findFirst({ where: { environment: input.environment, OR: or }, select: { id: true, kind: true, externalReference: true } });
    if (!purchase) return { handled: false, exclusive: false };
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`video-course-purchase:${purchase.id}`}, 0)) IS NULL`;
      return applyPurchaseEvent(tx as never, {
        environment: input.environment, externalReference: purchase.externalReference, providerPaymentId, providerSubscriptionId, type, occurredAt: input.occurredAt,
      });
    });
    // Combo: o monitor é tratado pelo fluxo normal; o evento segue adiante.
    return { handled: true, exclusive: purchase.kind === 'COURSE', state: `COURSE_PURCHASE_${result.state}`, studentId: result.studentId };
  }
}
