import type { EmailPayload } from '../../../email/outbox-crypto.js';
import { TransientEmailError } from '../../../email/transient-email-error.js';
import { prisma } from '../../../../lib/prisma.js';
import { type PaidPaymentInput, isPendingPaidEmailPayload, type PurchaseEmailIntents } from './purchase-email-intents.js';

export type SubscriptionChargesLister = (providerSubscriptionId: string) => Promise<Array<{ id: string; dueDate: Date | null }>>;

/**
 * 1ª cobrança da assinatura: a de menor vencimento; no empate, a de menor id. A lista precisa conter a própria cobrança.
 */
export function pickFirstSubscriptionCharge(paymentId: string, charges: Array<{ id: string; dueDate: Date | null }>): string {
  if (!charges.length || !charges.some((charge) => charge.id === paymentId)) {
    throw new TransientEmailError('Asaas subscription charge list does not include the payment');
  }
  return [...charges].sort((a, b) => (a.dueDate?.getTime() ?? Number.MAX_SAFE_INTEGER) - (b.dueDate?.getTime() ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id))[0]!.id;
}

export type ClassifiedEmail = { purpose: string; payload: EmailPayload };

/**
 * Classifica, no envio e fora do webhook, os e-mails de pagamento que ficaram pendentes. Se a assinatura já tem a
 * identidade da 1ª cobrança gravada, usa ela; senão consulta o Asaas e grava sem sobrescrever quem já gravou
 * (`UPDATE ... WHERE first_charge_payment_id IS NULL`), relendo o valor gravado. Nunca adivinha: falha vira retry.
 */
export class PurchaseEmailClassifier {
  constructor(private readonly listSubscriptionCharges: SubscriptionChargesLister, private readonly intents: PurchaseEmailIntents) {}

  async classify(payload: EmailPayload): Promise<ClassifiedEmail> {
    if (!isPendingPaidEmailPayload(payload)) return { purpose: '', payload };
    const { pending, input } = payload;
    const subscription = await prisma.paymentSubscription.findUnique({
      where: { id: input.subscriptionId },
      select: { providerSubscriptionId: true, firstChargePaymentId: true },
    });
    if (!subscription?.providerSubscriptionId) throw new TransientEmailError('Payment subscription not found for pending email');
    let first = subscription.firstChargePaymentId;
    if (!first) {
      const candidate = pickFirstSubscriptionCharge(input.paymentId, await this.listSubscriptionCharges(subscription.providerSubscriptionId));
      await prisma.$executeRawUnsafe(
        'UPDATE payment_subscriptions SET first_charge_payment_id = $1 WHERE id = $2 AND first_charge_payment_id IS NULL',
        candidate, subscription.id,
      );
      const stored = await prisma.paymentSubscription.findUnique({ where: { id: subscription.id }, select: { firstChargePaymentId: true } });
      first = stored?.firstChargePaymentId ?? null;
      if (!first) throw new TransientEmailError('First charge identity was not stored');
    }
    const isFirstCharge = input.paymentId === first;
    if (pending === 'STUDENT') {
      return {
        purpose: isFirstCharge ? 'PURCHASE_CONFIRMED' : 'SUBSCRIPTION_RENEWED',
        payload: this.intents.renderStudentPaidEmail(input, isFirstCharge),
      };
    }
    if (!input.teacher) throw new TransientEmailError('Teacher notice without teacher');
    return { purpose: 'TEACHER_NEW_SALE', payload: this.intents.renderTeacherPaidEmail(input, isFirstCharge) };
  }
}
