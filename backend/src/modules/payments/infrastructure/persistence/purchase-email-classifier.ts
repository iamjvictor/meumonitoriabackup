import type { EmailPayload } from '../../../email/outbox-crypto.js';
import { TransientEmailError } from '../../../email/transient-email-error.js';
import { prisma } from '../../../../lib/prisma.js';
import { isPendingPaidEmailPayload, type PurchaseEmailIntents } from './purchase-email-intents.js';

export type SubscriptionChargesLister = (providerSubscriptionId: string) => Promise<Array<{ id: string; dueDate: Date | null }>>;

/**
 * 1ª cobrança da assinatura: a de menor vencimento; no empate, a de menor id. A lista precisa conter a própria cobrança.
 */
export function pickFirstSubscriptionCharge(paymentId: string, charges: Array<{ id: string; dueDate: Date | null }>): string {
  if (!charges.length || !charges.some((charge) => charge.id === paymentId)) {
    throw new TransientEmailError('Asaas subscription charge list does not include the payment');
  }
  if (charges.some(({ dueDate }) => !dueDate || !Number.isFinite(dueDate.getTime()))) {
    throw new TransientEmailError('Asaas subscription charge list has invalid due dates');
  }
  return [...charges].sort((a, b) => a.dueDate!.getTime() - b.dueDate!.getTime() || a.id.localeCompare(b.id))[0]!.id;
}

export type ClassifiedEmail = { purpose: string; payload: EmailPayload };

/**
 * Classifica, no envio e fora do webhook, os e-mails de pagamento que ficaram pendentes. Se a assinatura já tem a
 * identidade da 1ª cobrança gravada, usa ela; senão consulta o Asaas e grava sem sobrescrever quem já gravou
 * (`UPDATE ... WHERE first_charge_payment_id IS NULL`), relendo o valor gravado. Nunca adivinha: falha vira retry.
 */
export class PurchaseEmailClassifier {
  constructor(private readonly listSubscriptionCharges: SubscriptionChargesLister, private readonly intents: PurchaseEmailIntents) {}

  classify = async (payload: EmailPayload): Promise<ClassifiedEmail> => {
    if (!isPendingPaidEmailPayload(payload)) throw new Error('Unsupported pending email payload');
    const { pending, input: storedInput } = payload;
    const input = { ...storedInput, nextDueAt: new Date(storedInput.nextDueAt) };
    const isFirstCharge = !input.recurring || input.paymentId === await this.resolveFirstCharge(input.subscriptionId, input.paymentId);
    if (pending === 'STUDENT') {
      return {
        purpose: isFirstCharge ? 'PURCHASE_CONFIRMED' : 'SUBSCRIPTION_RENEWED',
        payload: this.intents.renderStudentPaidEmail(input, isFirstCharge),
      };
    }
    if (!input.teacher) throw new Error('Teacher notice without teacher');
    return { purpose: 'TEACHER_NEW_SALE', payload: this.intents.renderTeacherPaidEmail(input, isFirstCharge) };
  };

  private async resolveFirstCharge(subscriptionId: string, paymentId: string) {
    try {
      const subscription = await prisma.paymentSubscription.findUniqueOrThrow({
        where: { id: subscriptionId },
        select: { providerSubscriptionId: true, firstChargePaymentId: true },
      });
      if (subscription.firstChargePaymentId) return subscription.firstChargePaymentId;
      if (!subscription.providerSubscriptionId) throw new TransientEmailError('Missing Asaas subscription identity');
      const candidate = pickFirstSubscriptionCharge(paymentId, await this.listSubscriptionCharges(subscription.providerSubscriptionId));
      await prisma.paymentSubscription.updateMany({
        where: { id: subscriptionId, firstChargePaymentId: null },
        data: { firstChargePaymentId: candidate },
      });
      const stored = await prisma.paymentSubscription.findUniqueOrThrow({
        where: { id: subscriptionId }, select: { firstChargePaymentId: true },
      });
      if (!stored.firstChargePaymentId) throw new TransientEmailError('First charge identity was not stored');
      return stored.firstChargePaymentId;
    } catch (error) {
      if (error instanceof TransientEmailError) throw error;
      throw new TransientEmailError('Could not resolve first Asaas subscription charge');
    }
  }
}
