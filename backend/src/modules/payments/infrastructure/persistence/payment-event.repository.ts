import { observedPaymentSplitWhere } from './observed-payment-split.js';
import { addMonths, calculateServicePeriod } from '../../domain/sponsored-service-period.js';
import { findRemainingPaidAccess, findRemainingSponsoredAccess, lockAccessProjection } from './payment-access-projection.js';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../../../lib/prisma.js';
import { enqueueOptionalEmails, transactionWithEmails } from '../../../email/transactional-email.js';
import type { PurchaseEmailReconciliationCandidate } from './purchase-email-reconciler.js';
import { paidPaymentEmailKey, purchaseEmailIdempotencyKey, type PurchaseEmailIntents } from './purchase-email-intents.js';
import { PURCHASE_EMAIL_SUPPRESSION_REASON, shouldSuppressPaidEmail } from './purchase-email-suppression.js';
import type { SponsoredSeatEmailIntents } from './sponsored-seat-email-intents.js';
import type { SponsoredTeacherNoticeKind } from '../../../email/templates/sponsored-seat-emails.js';

export function getStudentEnrollmentStatusForSubscriptionEvent(eventType: string): 'ACTIVE' | 'REMOVED' {
  return eventType === 'PAYMENT_REFUNDED' || eventType === 'PAYMENT_CHARGEBACK_REQUESTED' ? 'REMOVED' : 'ACTIVE';
}

export type PaymentEventRepositoryResult = {
  updatedRows: number;
  chargeId?: string;
  orderId?: string;
  subscriptionId?: string;
  studentId?: string;
  monitorId?: string;
  accessGranted: boolean;
  state?: string;
};

type SubscriptionEventResult = { updatedRows: number; studentId?: string };

type CheckoutEventResult = { updatedRows: number; studentId?: string };
type SplitEventResult = { updatedRows: number };
type PaymentLifecycleResult = { updatedRows: number; studentId?: string; state: string; accessGranted: false };

export function getSponsoredPaymentEventStatus(eventType: string): 'PENDING' | 'OVERDUE' | 'DECLINED' | null {
  if (eventType === 'PAYMENT_CREATED') return 'PENDING';
  if (eventType === 'PAYMENT_OVERDUE') return 'OVERDUE';
  if (eventType === 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED') return 'DECLINED';
  return null;
}

export function isSponsoredAnnualPeriodAlreadyGranted(billingInterval: string, paidAt: Date | null): boolean {
  return billingInterval === 'ANNUAL' && paidAt !== null;
}

export function isSponsoredBatchTerminalForPayment(status: string, billingInterval: string, billingType: string): boolean {
  if (status === 'CANCELLED' || status === 'REFUNDED' || status === 'REVOKED') return true;
  return status === 'EXPIRED' && !(billingInterval === 'MONTHLY' && billingType === 'PIX');
}

type ProjectionClient = Pick<typeof prisma, 'studentSubscription' | 'studentEnrollment'>;
export type AccessProjectionOwner = { environment: string; expiresAt: Date | null } | null;

/**
 * student_subscriptions/student_enrollments não têm coluna de ambiente (chave studentId+monitorId). O dono é o ambiente do
 * paymentSubscriptionItem vinculado; linha legada sem vínculo é PRODUÇÃO (mesma regra do filtro de leitura de acesso).
 */
export async function readAccessProjectionOwners(client: ProjectionClient, studentId: string, monitorId: string) {
  const where = { studentId_monitorId: { studentId, monitorId } };
  const select = { paymentSubscriptionItem: { select: { subscription: { select: { environment: true } } } } } as const;
  const [subscription, enrollment] = await Promise.all([
    client.studentSubscription.findUnique({ where, select: { expiresAt: true, ...select } }),
    client.studentEnrollment.findUnique({ where, select: { endsAt: true, ...select } }),
  ]);
  const ownerOf = (row: { paymentSubscriptionItem: { subscription: { environment: string } } | null } | null, expiresAt: Date | null): AccessProjectionOwner =>
    row ? { environment: row.paymentSubscriptionItem?.subscription.environment ?? 'PRODUCTION', expiresAt } : null;
  return { subscription: ownerOf(subscription, subscription?.expiresAt ?? null), enrollment: ownerOf(enrollment, enrollment?.endsAt ?? null) };
}

/** Vencimento só vale se for do mesmo ambiente do evento: sandbox nunca estende/lê vencimento de produção e vice-versa. */
export function sameEnvironmentExpiry(owner: AccessProjectionOwner, environment: string): Date | null {
  return owner && owner.environment === environment ? owner.expiresAt : null;
}

/** Sandbox nunca sobrescreve projeção de produção/legado; produção tem prioridade e pode assumir linha de sandbox. */
export function mayWriteAccessProjection(owner: AccessProjectionOwner, environment: string): boolean {
  return !owner || owner.environment === environment || environment === 'PRODUCTION';
}

export class PaymentEventRepository {
  constructor(
    private readonly sponsoredEmails?: SponsoredSeatEmailIntents,
    private readonly purchaseEmails?: PurchaseEmailIntents,
  ) {}

  async applyCheckoutEvent(input: { environment: string; eventId: string; eventType: string; payload: unknown; occurredAt: Date }): Promise<CheckoutEventResult> {
    const payload = asRecord(input.payload);
    const checkoutPayload = asRecord(payload.checkout);
    const providerCheckoutId = readString(checkoutPayload.id) ?? readString(payload.checkoutId);
    if (!providerCheckoutId) return { updatedRows: 0 };

    const nextStatus = input.eventType === 'CHECKOUT_CREATED' ? 'ACTIVE'
      : input.eventType === 'CHECKOUT_PAID' ? 'PAID'
        : input.eventType === 'CHECKOUT_CANCELED' ? 'CANCELED'
          : input.eventType === 'CHECKOUT_EXPIRED' ? 'EXPIRED' : null;
    if (!nextStatus) return { updatedRows: 0 };

    const checkout = await prisma.paymentCheckout.findFirst({
      where: { environment: input.environment, providerCheckoutId, order: { environment: input.environment } },
      select: { id: true, status: true, order: { select: { id: true, billingInterval: true } } },
    });
    if (!checkout) return this.applySponsoredCheckoutEvent(input, providerCheckoutId, nextStatus);

    // Checkout notifications can arrive late or out of order. Never reopen a
    // checkout after any terminal state, and never downgrade a paid checkout.
    if (['PAID', 'CANCELED', 'EXPIRED'].includes(checkout.status) && nextStatus === 'ACTIVE') return { updatedRows: 1 };
    if (checkout.status === 'PAID' && nextStatus !== 'PAID') return { updatedRows: 1 };
    const updated = await prisma.paymentCheckout.updateMany({
      where: { id: checkout.id, environment: input.environment },
      data: { status: nextStatus },
    });
    if (input.eventType === 'CHECKOUT_PAID' && checkout.order.billingInterval === 'ANNUAL') {
      const grant = await this.grantDirectAnnualCheckout(checkout.order.id, input.eventId, input.occurredAt, input.environment);
      return { updatedRows: updated.count || grant.updatedRows, studentId: grant.studentId };
    }
    return { updatedRows: updated.count };
  }

  private async applySponsoredCheckoutEvent(input: { environment: string; eventId: string; eventType: string; occurredAt: Date }, providerCheckoutId: string, nextStatus: string): Promise<CheckoutEventResult> {
    const batch = await prisma.sponsoredSeatBatch.findFirst({ where: { environment: input.environment, providerCheckoutId }, select: { id: true, status: true, billingInterval: true, billingType: true, serviceMonths: true, monitorId: true, courseId: true, paidAt: true, classId: true, seats: { select: { id: true, emailNormalized: true } } } });
    if (!batch) return this.applyRenewalOrderCheckoutEvent(input, providerCheckoutId);
    if (['ACTIVE', 'CANCELLED', 'EXPIRED'].includes(batch.status) && nextStatus === 'ACTIVE') return { updatedRows: 1 };
    if (batch.status === 'ACTIVE' && nextStatus !== 'PAID') return { updatedRows: 1 };
    if (input.eventType === 'CHECKOUT_CREATED') {
      await prisma.sponsoredSeatBatch.updateMany({ where: { id: batch.id, status: { notIn: ['ACTIVE', 'CANCELLED', 'EXPIRED'] } }, data: { status: 'CHECKOUT_PENDING' } });
      return { updatedRows: 1 };
    }
    if (input.eventType === 'CHECKOUT_PAID' && batch.billingInterval === 'MONTHLY') {
      await prisma.sponsoredSeatBatch.updateMany({ where: { id: batch.id, status: { not: 'ACTIVE' } }, data: { status: 'CHECKOUT_PAID_PENDING_PAYMENT' } });
      return { updatedRows: 1 };
    }
    if (input.eventType === 'CHECKOUT_PAID' && isSponsoredAnnualPeriodAlreadyGranted(batch.billingInterval, batch.paidAt)) return { updatedRows: 1 };
    if (input.eventType === 'CHECKOUT_PAID' && batch.billingInterval === 'ANNUAL') {
      await transactionWithEmails(prisma, async (transaction) => {
        await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`sponsored-period:${input.environment}:${batch.courseId ?? batch.monitorId}`}, 0)) IS NULL`;
        const current = await transaction.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: batch.id }, select: { status: true, paidAt: true, classId: true, monitorId: true, courseId: true } });
        if (current.paidAt || isSponsoredBatchTerminalForPayment(current.status, batch.billingInterval, batch.billingType)) return;
        const { startsAt, endsAt, periods } = await applySponsoredSeatPeriods(transaction, {
          batchId: batch.id, monitorId: batch.monitorId, courseId: batch.courseId, environment: input.environment, paidAt: input.occurredAt, serviceMonths: batch.serviceMonths,
        });
        const classIsActive = await lockSponsoredBatchClass(transaction, batch.id, current.classId);
        await transaction.sponsoredSeatBatch.update({ where: { id: batch.id }, data: { status: 'ACTIVE', paidAt: input.occurredAt, currentPeriodStart: startsAt, currentPeriodEnd: endsAt } });
        if (classIsActive && current.classId) {
          await addSponsoredClassMembers(transaction, batch.id, { classId: current.classId, monitorId: current.monitorId, courseId: current.courseId });
        }
        for (const period of periods) {
          await this.sponsoredEmails?.enqueuePaidSeatInvitations(transaction, { batchId: batch.id, periodStart: period.startsAt, periodEnd: period.endsAt, seatIds: period.seatIds, occurredAt: input.occurredAt });
        }
      });
      return { updatedRows: 1 };
    }
    const terminalStatus = input.eventType === 'CHECKOUT_CANCELED' ? 'CANCELLED' : input.eventType === 'CHECKOUT_EXPIRED' ? 'EXPIRED' : nextStatus;
    const updatedRows = await transactionWithEmails(prisma, async (transaction) => {
      const updated = await transaction.sponsoredSeatBatch.updateMany({ where: { id: batch.id, status: { notIn: ['ACTIVE', 'CANCELLED', 'EXPIRED'] } }, data: { status: terminalStatus } });
      const expiryCanStillBePaid = input.eventType === 'CHECKOUT_EXPIRED' && batch.billingInterval === 'MONTHLY' && batch.billingType === 'PIX';
      if (updated.count && this.sponsoredEmails && !expiryCanStillBePaid && (input.eventType === 'CHECKOUT_CANCELED' || input.eventType === 'CHECKOUT_EXPIRED')) {
        await this.sponsoredEmails.enqueueTeacherNotice(transaction, { batchId: batch.id, kind: input.eventType === 'CHECKOUT_CANCELED' ? 'CHECKOUT_CANCELED' : 'CHECKOUT_EXPIRED', eventKey: `${input.eventType}:${providerCheckoutId}`, occurredAt: input.occurredAt });
      }
      return updated.count;
    });
    return { updatedRows };
  }

  private async grantDirectAnnualCheckout(orderId: string, eventId: string, occurredAt: Date, environment: string) {
    return transactionWithEmails(prisma, async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`payment-order:${orderId}`}, 0)) IS NULL`;
      const order = await transaction.paymentOrder.findUnique({ where: { id: orderId }, select: {
        id: true, studentId: true, status: true, grossCents: true, serviceMonths: true,
        items: { take: 1, select: { monitorId: true } },
        subscription: { select: { id: true, status: true, accessRevocationReason: true, currentPeriodStart: true, currentPeriodEnd: true, items: { take: 1, select: { id: true } } } },
      } });
      if (!order?.subscription || !order.items[0] || !order.subscription.items[0]) return { updatedRows: 0 };
      if (order.subscription.accessRevocationReason === 'REFUND' || order.subscription.accessRevocationReason === 'CHARGEBACK') {
        return { updatedRows: 0, studentId: order.studentId };
      }
      const claimed = await transaction.paymentOrder.updateMany({ where: { id: order.id, status: { not: 'PAYMENT_CONFIRMED' } }, data: { status: 'PAYMENT_CONFIRMED' } });
      if (claimed.count === 0) {
        const periodAlreadyGranted = order.status === 'PAYMENT_CONFIRMED'
          && order.subscription.currentPeriodStart !== null
          && order.subscription.currentPeriodEnd !== null;
        return { updatedRows: 0, ...(periodAlreadyGranted ? { studentId: order.studentId } : {}) };
      }
      const { studentId } = order;
      const monitorId = order.items[0].monitorId;
      await lockAccessProjection(transaction, studentId, monitorId);
      const owners = await readAccessProjectionOwners(transaction, studentId, monitorId);
      const period = calculateServicePeriod(occurredAt, sameEnvironmentExpiry(owners.subscription, environment), order.serviceMonths);
      const itemId = order.subscription.items[0].id;
      await transaction.paymentSubscription.update({ where: { id: order.subscription.id }, data: { status: 'ACTIVE', currentPeriodStart: period.startsAt, currentPeriodEnd: period.endsAt, nextDueDate: period.endsAt, lastProviderEventAt: occurredAt, lastProviderEventId: eventId } });
      await transaction.paymentSubscriptionItem.update({ where: { id: itemId }, data: { status: 'ACTIVE' } });
      if (mayWriteAccessProjection(owners.subscription, environment)) await transaction.studentSubscription.upsert({
        where: { studentId_monitorId: { studentId, monitorId } },
        create: { studentId, monitorId, status: 'active', amountPaid: order.grossCents / 100, startsAt: period.startsAt, expiresAt: period.endsAt, currentPeriodStart: period.startsAt, currentPeriodEnd: period.endsAt, paymentSubscriptionItemId: itemId },
        update: { status: 'active', amountPaid: { increment: order.grossCents / 100 }, startsAt: period.startsAt, expiresAt: period.endsAt, currentPeriodStart: period.startsAt, currentPeriodEnd: period.endsAt, paymentSubscriptionItemId: itemId, cancelledAt: null, cancelAtPeriodEnd: false },
      });
      if (mayWriteAccessProjection(owners.enrollment, environment)) await transaction.studentEnrollment.upsert({
        where: { studentId_monitorId: { studentId, monitorId } },
        create: { studentId, monitorId, status: 'ACTIVE', startsAt: period.startsAt, endsAt: period.endsAt, paymentSubscriptionItemId: itemId },
        update: { status: 'ACTIVE', startsAt: period.startsAt, endsAt: period.endsAt, paymentSubscriptionItemId: itemId },
      });
      if (!mayWriteAccessProjection(owners.subscription, environment) || !mayWriteAccessProjection(owners.enrollment, environment)) console.warn('Projeção de acesso de outro ambiente preservada', { event: 'payments.student_projection_skipped_other_environment', eventId, environment, studentId, monitorId });
      return { updatedRows: 1, studentId };
    });
  }

  async applySplitEvent(input: { environment: string; eventId: string; eventType: string; payload: unknown; occurredAt: Date }): Promise<SplitEventResult> {
    const splitStatuses: Record<string, string> = {
      PAYMENT_SPLIT_DONE: 'SETTLED',
      PAYMENT_SPLIT_CANCELLED: 'CANCELLED',
      PAYMENT_SPLIT_DIVERGENCE_BLOCK: 'DIVERGENCE_BLOCKED',
      PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED: 'DIVERGENCE_BLOCK_FINISHED',
    };
    const nextStatus = splitStatuses[input.eventType];
    if (!nextStatus) return { updatedRows: 0 };
    const payload = asRecord(input.payload);
    const additionalInfo = asRecord(payload.additionalInfo);
    const splitId = readString(additionalInfo.splitId);
    const paymentPayload = asRecord(payload.payment);
    const providerPaymentId = readString(paymentPayload.id);
    if (!splitId) return { updatedRows: 0 };

    const correlated = await prisma.paymentSplit.findFirst({
      where: {
        providerSplitId: splitId,
        charge: { is: { environment: input.environment, ...(providerPaymentId ? { providerPaymentId } : {}) } },
      },
      select: { charge: { select: { providerPaymentId: true } } },
    });
    const chargeProviderId = providerPaymentId ?? correlated?.charge.providerPaymentId;
    if (!chargeProviderId) return { updatedRows: 0 };

    return prisma.$transaction(async (transaction) => {
      const chargeLockKey = `${input.environment}:${chargeProviderId}`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${chargeLockKey}, 0)) IS NULL`;
      const charge = await transaction.paymentCharge.findUnique({
        where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId: chargeProviderId } },
        select: { id: true, grossCents: true, netCents: true, subscription: {
          select: { items: { take: 1, select: { teacherPercentageSnapshot: true } } },
        } },
      });
      if (!charge) return { updatedRows: 0 };

      const current = await transaction.paymentSplit.findFirst({
        where: { chargeId: charge.id, providerSplitId: splitId },
        select: { id: true, status: true, expectedCents: true },
      });
      if (!current) {
        const splits = readEffectiveSplits(input.payload, charge.grossCents, input.eventType, charge.netCents);
        const index = splits.findIndex((observed) => observed.providerSplitId === splitId);
        if (index < 0) return { updatedRows: 0 };
        const observed = splits[index]!;
        const teacherPercentage = Number(charge.subscription.items[0]?.teacherPercentageSnapshot ?? 0);
        await syncObservedPaymentSplit(transaction, charge.id, teacherPercentage, index, {
          ...observed, status: nextStatus, settledCents: nextStatus === 'SETTLED' ? observed.amountCents : null,
        });
        return { updatedRows: 1 };
      }
      if (current.status === nextStatus || current.status === 'SETTLED'
        || (current.status === 'DIVERGENCE_BLOCK_FINISHED' && nextStatus === 'DIVERGENCE_BLOCKED')) return { updatedRows: 1 };
      const updated = await transaction.paymentSplit.updateMany({
        where: { id: current.id },
        data: { status: nextStatus, settledCents: nextStatus === 'SETTLED' ? current.expectedCents ?? undefined : undefined },
      });
      return { updatedRows: updated.count };
    });
  }

  async applyPaymentLifecycleEvent(input: { environment: string; eventId: string; eventType: string; payload: unknown; occurredAt: Date }): Promise<PaymentLifecycleResult> {
    const root = asRecord(input.payload);
    const payment = asRecord(root.payment);
    const providerPaymentId = readString(payment.id);
    if (!providerPaymentId) return { updatedRows: 0, state: 'PAYMENT_STATE_APPLIED', accessGranted: false };

    const externalReference = readString(payment.externalReference);
    const providerCheckoutId = readString(payment.checkoutSession) ?? readString(payment.checkoutId);
    const paymentSubscriptionId = readString(payment.subscription);
    if (getSponsoredPaymentEventStatus(input.eventType)) {
      const sponsored = await this.applySponsoredPaymentEvent({ ...input, providerPaymentId, externalReference, providerCheckoutId, payment });
      if (sponsored) return { updatedRows: sponsored.updatedRows, state: sponsored.state ?? 'PAYMENT_STATE_APPLIED', accessGranted: false };
    }
    if (input.eventType === 'PAYMENT_CHARGEBACK_REQUESTED'
      || input.eventType === 'PAYMENT_CHARGEBACK_DISPUTE'
      || input.eventType === 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL') {
      const applied = await this.applySubscriptionEvent(input);
      return { updatedRows: applied.updatedRows, studentId: applied.studentId, state: 'PAYMENT_STATE_APPLIED', accessGranted: false };
    }
    const order = await prisma.paymentOrder.findFirst({
      where: { environment: input.environment, subscription: { environment: input.environment }, OR: [
        ...(externalReference ? [{ externalReference }] : []),
        ...(paymentSubscriptionId ? [{ subscription: { is: { environment: input.environment, providerSubscriptionId: paymentSubscriptionId } } }] : []),
        ...(providerCheckoutId ? [{ checkouts: { some: { environment: input.environment, providerCheckoutId } } }] : []),
      ] },
      select: { id: true, items: { take: 1, select: { id: true, priceCentsSnapshot: true } }, subscription: { select: { id: true, status: true } } },
    });
    if (!order?.subscription || !order.items[0]) return { updatedRows: 0, state: 'PAYMENT_STATE_APPLIED', accessGranted: false };

    const eventStatuses: Record<string, string> = {
      PAYMENT_CREATED: 'PENDING',
      PAYMENT_CREDIT_CARD_CAPTURE_REFUSED: 'CAPTURE_REFUSED',
      PAYMENT_UPDATED: payment.status ? String(payment.status).toUpperCase() : 'UPDATED',
      PAYMENT_DELETED: 'DELETED',
      PAYMENT_RESTORED: payment.status ? String(payment.status).toUpperCase() : 'PENDING',
      PAYMENT_AWAITING_RISK_ANALYSIS: 'AWAITING_RISK_ANALYSIS',
      PAYMENT_APPROVED_BY_RISK_ANALYSIS: 'APPROVED_BY_RISK_ANALYSIS',
      PAYMENT_REPROVED_BY_RISK_ANALYSIS: 'REPROVED_BY_RISK_ANALYSIS',
      PAYMENT_AUTHORIZED: 'AUTHORIZED',
      PAYMENT_REFUND_IN_PROGRESS: 'REFUND_IN_PROGRESS',
      PAYMENT_REFUND_DENIED: 'REFUND_DENIED',
      PAYMENT_CHARGEBACK_REQUESTED: 'CHARGEBACK',
      PAYMENT_CHARGEBACK_DISPUTE: 'CHARGEBACK',
      PAYMENT_AWAITING_CHARGEBACK_REVERSAL: 'CHARGEBACK_REVERSAL_PENDING',
    };
    const nextStatus = eventStatuses[input.eventType];
    if (!nextStatus) return { updatedRows: 0, state: 'PAYMENT_STATE_APPLIED', accessGranted: false };

    const existing = await prisma.paymentCharge.findUnique({
      where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId } },
      select: { id: true, status: true, lastProviderEventAt: true },
    });
    if (existing?.status === 'REFUNDED' || (existing?.status === 'CHARGEBACK' && input.eventType !== 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL') || existing?.status === 'CHARGEBACK_REVERSAL_PENDING') {
      return { updatedRows: 1, state: 'PAYMENT_TERMINAL_NO_ACCESS', accessGranted: false };
    }
    if (existing?.lastProviderEventAt && existing.lastProviderEventAt > input.occurredAt) {
      return { updatedRows: 1, state: 'PAYMENT_STATE_APPLIED', accessGranted: false };
    }

    const amount = readMoneyInCents(payment.value) ?? order.items[0].priceCentsSnapshot;
    const dueDate = readDate(payment.dueDate);
    const netCents = readMoneyInCents(payment.netValue);
    await prisma.paymentCharge.upsert({
      where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId } },
      create: {
        subscriptionId: order.subscription.id, environment: input.environment, providerPaymentId, providerCheckoutId,
        dueDate, servicePeriodStart: null, servicePeriodEnd: null, status: nextStatus, grossCents: amount,
        netCents, feeCents: netCents === null ? null : amount - netCents,
        lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId,
      },
      update: {
        status: nextStatus, grossCents: amount, dueDate: dueDate ?? undefined, netCents: netCents ?? undefined,
        feeCents: netCents === null ? undefined : amount - netCents,
        lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId,
      },
      select: { id: true },
    });

    return { updatedRows: 1, state: 'PAYMENT_STATE_APPLIED', accessGranted: false };
  }

  async applySubscriptionEvent(input: { environment: string; eventId: string; eventType: string; payload: unknown; occurredAt: Date }): Promise<SubscriptionEventResult> {
    const payload = asRecord(input.payload);
    const subscriptionPayload = asRecord(payload.subscription);
    const paymentPayload = asRecord(payload.payment);
    const providerSubscriptionId = readString(subscriptionPayload.id) ?? readString(payload.subscriptionId) ?? readString(paymentPayload.subscription);
    const paymentExternalReference = readString(paymentPayload.externalReference);
    const paymentId = readString(paymentPayload.id);
    if (input.eventType === 'PAYMENT_OVERDUE' && paymentId && paymentExternalReference) {
      const sponsored = await this.applySponsoredPaymentEvent({
        ...input,
        providerPaymentId: paymentId,
        externalReference: paymentExternalReference,
        providerCheckoutId: readString(paymentPayload.checkoutSession) ?? readString(paymentPayload.checkoutId),
        payment: paymentPayload,
      });
      if (sponsored) return { updatedRows: sponsored.updatedRows };
    }
    const externalReference = readString(subscriptionPayload.externalReference) ?? paymentExternalReference;
    if (!providerSubscriptionId && !externalReference && !paymentId) return { updatedRows: 0 };

    const renewalOrder = !providerSubscriptionId
      ? await this.findRenewalOrder(input.environment, { externalReference, providerPaymentId: paymentId })
      : null;
    if (renewalOrder) return this.revokeRenewalOrder(renewalOrder.id, input, paymentId);

    const sponsoredBatch = await prisma.sponsoredSeatBatch.findFirst({
      where: { environment: input.environment, OR: [
        ...(providerSubscriptionId ? [{ providerSubscriptionId }] : []),
        ...(externalReference ? [{ externalReference }] : []),
        ...(paymentId ? [{ payments: { some: { environment: input.environment, providerPaymentId: paymentId } } }] : []),
      ] },
      select: { id: true, status: true, currentPeriodEnd: true, monitorId: true, courseId: true, seats: { select: { id: true } } },
    });
    if (sponsoredBatch) {
      const isAccessRevoked = input.eventType === 'PAYMENT_REFUNDED' || input.eventType === 'PAYMENT_CHARGEBACK_REQUESTED' || input.eventType === 'PAYMENT_CHARGEBACK_DISPUTE' || input.eventType === 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL';
      const isCancelled = input.eventType === 'SUBSCRIPTION_DELETED' || input.eventType === 'SUBSCRIPTION_INACTIVATED';
      const isOverdue = input.eventType === 'PAYMENT_OVERDUE';
      const isPartialRefund = input.eventType === 'PAYMENT_PARTIALLY_REFUNDED';
      if (!isAccessRevoked && !isCancelled && !isOverdue && !isPartialRefund) return { updatedRows: 0 };
      const providerPaymentId = readString(paymentPayload.id);
      await transactionWithEmails(prisma, async (transaction) => {
        await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`sponsored-period:${input.environment}:${sponsoredBatch.courseId ?? sponsoredBatch.monitorId}`}, 0)) IS NULL`;
        const currentBatch = await transaction.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: sponsoredBatch.id }, select: { status: true } });
        const alreadyRevoked = currentBatch.status === 'REVOKED';
        const terminal = ['REVOKED', 'REFUNDED', 'CANCELLED', 'EXPIRED'].includes(currentBatch.status);
        if (terminal && !isAccessRevoked) return;
        const nextStatus = isAccessRevoked ? 'REVOKED' : isCancelled ? 'CANCEL_PENDING' : isOverdue ? 'PAST_DUE' : currentBatch.status;
        const alreadyNotifiedState = currentBatch.status === nextStatus;
        if (!alreadyNotifiedState) await transaction.sponsoredSeatBatch.update({ where: { id: sponsoredBatch.id }, data: {
          status: nextStatus,
          ...(providerSubscriptionId ? { providerSubscriptionId } : {}),
          ...(isCancelled ? { cancelAtPeriodEnd: true } : {}),
          ...(isAccessRevoked ? { cancelledAt: input.occurredAt } : {}),
        } });
        if (isAccessRevoked && !alreadyRevoked) {
          await transaction.sponsoredSeat.updateMany({ where: { batchId: sponsoredBatch.id, status: { in: ['ACTIVE', 'PAID_UNCLAIMED'] } }, data: { status: 'REVOKED', accessRevokedAt: input.occurredAt, endsAt: input.occurredAt } });
          if (providerPaymentId) await transaction.sponsoredSeatPayment.updateMany({ where: { batchId: sponsoredBatch.id, providerPaymentId }, data: { status: input.eventType === 'PAYMENT_REFUNDED' ? 'REFUNDED' : 'CHARGEBACK', lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId } });
        }
        if (isOverdue) {
          await transaction.sponsoredSeatPayment.updateMany({ where: { batchId: sponsoredBatch.id, status: { in: ['CONFIRMED', 'RECEIVED'] } }, data: { status: 'OVERDUE', lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId } });
        }
        if (isPartialRefund && providerPaymentId) await transaction.sponsoredSeatPayment.updateMany({ where: { batchId: sponsoredBatch.id, providerPaymentId }, data: { status: 'PARTIALLY_REFUNDED', lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId } });

        let notice: { kind: SponsoredTeacherNoticeKind; eventKey: string } | null = null;
        if (isAccessRevoked && !alreadyRevoked) notice = { kind: input.eventType === 'PAYMENT_REFUNDED' ? 'REFUNDED' : 'CHARGEBACK', eventKey: `${input.eventType === 'PAYMENT_REFUNDED' ? 'refunded' : 'chargeback'}:${providerPaymentId ?? input.eventId}` };
        else if (isPartialRefund) notice = { kind: 'PARTIALLY_REFUNDED', eventKey: `partial-refund:${providerPaymentId ?? input.eventId}` };
        else if (isCancelled && !alreadyNotifiedState) notice = { kind: 'CANCELED', eventKey: `subscription-canceled:${providerSubscriptionId ?? sponsoredBatch.id}` };
        else if (isOverdue && !alreadyNotifiedState) notice = { kind: 'OVERDUE', eventKey: `overdue:${providerPaymentId ?? input.eventId}` };
        if (notice) await this.sponsoredEmails?.enqueueTeacherNotice(transaction, { batchId: sponsoredBatch.id, ...notice, occurredAt: input.occurredAt });
      });
      return { updatedRows: 1 };
    }

    if (!providerSubscriptionId && !externalReference) return { updatedRows: 0 };

    const providerPeriodEnd = input.eventType === 'PAYMENT_DELETED' && paymentPayload.deleted === true
      ? readDate(paymentPayload.dueDate)
      : null;
    if (input.eventType === 'PAYMENT_DELETED' && !providerPeriodEnd) return { updatedRows: 0 };

    let subscription = providerSubscriptionId
      ? await prisma.paymentSubscription.findFirst({ where: { environment: input.environment, providerSubscriptionId }, include: { items: true } })
      : null;
    if (!subscription && externalReference) {
      const order = await prisma.paymentOrder.findFirst({
        where: { environment: input.environment, externalReference },
        select: { subscription: { select: { id: true } } },
      });
      if (order?.subscription) subscription = await prisma.paymentSubscription.findUnique({ where: { id: order.subscription.id, environment: input.environment }, include: { items: true } });
    }
    if (!subscription) return { updatedRows: 0 };

    const splitSubscriptionStatuses: Record<string, string> = {
      SUBSCRIPTION_SPLIT_DISABLED: 'DISABLED',
      SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK: 'DIVERGENCE_BLOCKED',
      SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK_FINISHED: 'DIVERGENCE_BLOCK_FINISHED',
    };
    const splitStatus = splitSubscriptionStatuses[input.eventType];
    if (splitStatus) {
      if (subscription.splitStatusEventAt && subscription.splitStatusEventAt > input.occurredAt) return { updatedRows: 1 };
      await transactionWithEmails(prisma, async (transaction) => {
        await transaction.paymentSubscription.update({ where: { id: subscription.id }, data: { splitStatus, splitStatusEventAt: input.occurredAt } });
        await transaction.paymentAuditEntry.create({ data: { origin: 'ASAAS_WEBHOOK', reason: input.eventType, studentId: subscription.studentId, after: { providerSubscriptionId: subscription.providerSubscriptionId, splitStatus, eventId: input.eventId } } });
      });
      return { updatedRows: 1 };
    }
    if (subscription.lastProviderEventAt && subscription.lastProviderEventAt > input.occurredAt) return { updatedRows: 1 };

    const isAccessRevoked = input.eventType === 'PAYMENT_REFUNDED'
      || input.eventType === 'PAYMENT_CHARGEBACK_REQUESTED'
      || input.eventType === 'PAYMENT_CHARGEBACK_DISPUTE'
      || input.eventType === 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL';
    const isTerminal = input.eventType === 'SUBSCRIPTION_DELETED' || isAccessRevoked;
    const isInactivated = input.eventType === 'SUBSCRIPTION_INACTIVATED';
    const nextDueDate = readDate(subscriptionPayload.nextDueDate);
    const providerChargeStatus = input.eventType === 'PAYMENT_REFUNDED' ? 'REFUNDED'
      : input.eventType === 'PAYMENT_PARTIALLY_REFUNDED' ? 'PARTIALLY_REFUNDED'
        : input.eventType === 'PAYMENT_CHARGEBACK_REQUESTED' || input.eventType === 'PAYMENT_CHARGEBACK_DISPUTE' ? 'CHARGEBACK'
          : input.eventType === 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL' ? 'CHARGEBACK_REVERSAL_PENDING'
          : input.eventType === 'PAYMENT_OVERDUE' ? 'OVERDUE'
            : input.eventType === 'PAYMENT_DELETED' ? 'DELETED' : null;
    const applied = await transactionWithEmails(prisma, async (transaction) => {
      const orderLockKey = `payment-order:${subscription.orderId}`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${orderLockKey}, 0)) IS NULL`;
      if (paymentId) {
        const chargeLockKey = `${input.environment}:${paymentId}`;
        await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${chargeLockKey}, 0)) IS NULL`;
      }
      const currentSubscription = await transaction.paymentSubscription.findUnique({ where: { id: subscription.id }, include: { items: true } });
      if (!currentSubscription) return false;
      if (currentSubscription.lastProviderEventAt && currentSubscription.lastProviderEventAt > input.occurredAt) return false;
      const currentCharge = paymentId ? await transaction.paymentCharge.findUnique({
        where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId: paymentId } },
        select: { id: true, status: true, grossCents: true, lastProviderEventAt: true },
      }) : null;
      if (currentCharge?.lastProviderEventAt && currentCharge.lastProviderEventAt > input.occurredAt) return false;
      const end = providerPeriodEnd ?? currentSubscription.currentPeriodEnd ?? input.occurredAt;
      const nextStatus = isTerminal ? 'CANCELLED' : isInactivated ? 'CANCEL_PENDING' : input.eventType === 'PAYMENT_OVERDUE' ? 'PAST_DUE' : currentSubscription.status;
      await transaction.paymentSubscription.update({ where: { id: currentSubscription.id }, data: {
        ...(providerSubscriptionId ? { providerSubscriptionId } : {}),
        status: nextStatus,
        accessRevocationReason: isAccessRevoked ? (input.eventType === 'PAYMENT_REFUNDED' ? 'REFUND' : 'CHARGEBACK') : undefined,
        lastProviderEventAt: input.occurredAt,
        lastProviderEventId: input.eventId,
        cancelAtPeriodEnd: isTerminal || isInactivated || input.eventType === 'PAYMENT_DELETED' || currentSubscription.cancelAtPeriodEnd,
        cancelledAt: isTerminal ? input.occurredAt : undefined,
        currentPeriodEnd: providerPeriodEnd ?? undefined,
        nextDueDate: providerPeriodEnd ?? nextDueDate ?? undefined,
      } });
      if (providerChargeStatus && paymentId) {
        if (currentCharge) {
          await transaction.paymentCharge.update({ where: { id: currentCharge.id }, data: { status: providerChargeStatus, lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId } });
        } else {
          const orderItem = currentSubscription.items[0];
          if (orderItem) await transaction.paymentCharge.create({ data: {
            subscriptionId: currentSubscription.id, environment: input.environment, providerPaymentId: paymentId,
            providerCheckoutId: readString(paymentPayload.checkoutSession) ?? readString(paymentPayload.checkoutId),
            dueDate: readDate(paymentPayload.dueDate), servicePeriodStart: currentSubscription.currentPeriodStart,
            servicePeriodEnd: currentSubscription.currentPeriodEnd, status: providerChargeStatus,
            grossCents: readMoneyInCents(paymentPayload.value) ?? orderItem.priceCentsSnapshot,
            netCents: readMoneyInCents(paymentPayload.netValue),
            lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId,
          } });
        }
      }
      if (isTerminal) {
        await transaction.paymentSubscriptionItem.updateMany({ where: { subscriptionId: currentSubscription.id, status: { in: ['ACTIVE', 'CANCEL_PENDING'] } }, data: { status: 'CANCELLED' } });
      }
      if (isTerminal || input.eventType === 'PAYMENT_DELETED') {
        // Order and charge locks were acquired above. Order the remaining locks
        // by monitor so concurrent purchases or refunds cannot lose an entitlement.
        const items = [...currentSubscription.items].sort((left, right) => left.monitorId.localeCompare(right.monitorId));
        for (const item of items) {
          await lockAccessProjection(transaction, currentSubscription.studentId, item.monitorId);
          const replacement = await findRemainingPaidAccess(
            transaction, currentSubscription.studentId, item.monitorId, currentSubscription.id, input.environment, input.occurredAt,
          );
          const where = { studentId: currentSubscription.studentId, monitorId: item.monitorId, paymentSubscriptionItemId: item.id };
          if (replacement && (isAccessRevoked || replacement.endsAt > end)) {
            const startsAt = replacement.startsAt ?? undefined;
            await transaction.studentSubscription.updateMany({ where, data: {
              status: 'active', startsAt, expiresAt: replacement.endsAt,
              currentPeriodStart: replacement.startsAt, currentPeriodEnd: replacement.endsAt,
              paymentSubscriptionItemId: replacement.paymentSubscriptionItemId, lastPaymentChargeId: null,
              gatewaySubscriptionId: replacement.gatewaySubscriptionId, cancelledAt: replacement.cancelledAt,
              cancelAtPeriodEnd: replacement.cancelAtPeriodEnd,
            } });
            await transaction.studentEnrollment.updateMany({ where, data: {
              status: 'ACTIVE', startsAt, endsAt: replacement.endsAt,
              paymentSubscriptionItemId: replacement.paymentSubscriptionItemId, subscriptionItemId: replacement.subscriptionItemId,
            } });
            continue;
          }
          const sponsored = isAccessRevoked ? await findRemainingSponsoredAccess(transaction, currentSubscription.studentId, item.monitorId, input.environment, input.occurredAt) : null;
          if (sponsored) { // vaga patrocinada ainda vale: a projeção volta a ela (sem dono de compra); só o que a compra concedeu é revogado
            await transaction.studentSubscription.updateMany({ where, data: {
              status: 'active', startsAt: sponsored.startsAt ?? undefined, expiresAt: sponsored.endsAt, currentPeriodStart: sponsored.startsAt, currentPeriodEnd: sponsored.endsAt,
              paymentSubscriptionItemId: null, lastPaymentChargeId: null, gatewaySubscriptionId: null, cancelledAt: null, cancelAtPeriodEnd: false,
            } });
            await transaction.studentEnrollment.updateMany({ where, data: { status: getStudentEnrollmentStatusForSubscriptionEvent(input.eventType), endsAt: input.occurredAt } });
            continue;
          }
          const expiresAt = isAccessRevoked ? input.occurredAt : end;
          await transaction.studentSubscription.updateMany({ where, data: {
            status: isAccessRevoked ? 'cancelled' : 'active',
            cancelAtPeriodEnd: true,
            cancelledAt: isTerminal ? input.occurredAt : undefined,
            expiresAt,
          } });
          await transaction.studentEnrollment.updateMany({ where, data: {
            status: getStudentEnrollmentStatusForSubscriptionEvent(input.eventType), endsAt: expiresAt,
          } });
        }
      }
      await transaction.paymentAuditEntry.create({ data: { origin: 'ASAAS_WEBHOOK', reason: input.eventType, studentId: currentSubscription.studentId, after: { providerSubscriptionId: providerSubscriptionId ?? currentSubscription.providerSubscriptionId, status: nextStatus, eventId: input.eventId } } });
      if (this.purchaseEmails && currentSubscription.items[0] && this.isPurchaseEmailEvent(input.eventType)) {
        await enqueueOptionalEmails(transaction, { paymentId, subscriptionId: currentSubscription.id }, () => this.enqueueSubscriptionLifecycleEmails(transaction, {
          input, paymentPayload, paymentId, providerSubscriptionId: providerSubscriptionId ?? currentSubscription.providerSubscriptionId,
          subscription: currentSubscription, accessUntil: end, amountCents: currentCharge?.grossCents ?? currentSubscription.items[0]!.priceCentsSnapshot,
        }));
      }
      return true;
    // Estorno de compra parcelada também chega uma vez por parcela, tudo junto.
    }, { transaction: { maxWait: 10_000, timeout: 20_000 } });
    return { updatedRows: applied ? 1 : 0, ...(applied ? { studentId: subscription.studentId } : {}) };
  }

  /** Recria só as intenções, sob o mesmo lock de pedido usado pelo webhook. */
  async recoverPurchaseEmails(environment: string, candidate: PurchaseEmailReconciliationCandidate) {
    if (!this.purchaseEmails) return false;
    return transactionWithEmails(prisma, async (transaction) => {
      const order = await transaction.paymentSubscription.findFirst({
        where: { id: candidate.subscriptionId, environment }, select: { orderId: true },
      });
      if (!order) return false;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`payment-order:${order.orderId}`}, 0)) IS NULL`;
      const subscription = await transaction.paymentSubscription.findUnique({
        where: { id: candidate.subscriptionId, environment }, include: { items: { take: 1 } },
      });
      const item = subscription?.items[0];
      if (!subscription || !item) return false;
      const charge = candidate.chargeId ? await transaction.paymentCharge.findUnique({ where: { id: candidate.chargeId, environment } }) : null;
      const event = await transaction.paymentWebhookEvent.findUnique({ where: { id: candidate.eventId, environment } });
      if (!event || (candidate.chargeId && charge?.subscriptionId !== subscription.id)) return false;
      const paymentPayload = asRecord(asRecord(event.payload).payment);
      if (event.eventType === 'PAYMENT_CONFIRMED' || event.eventType === 'PAYMENT_RECEIVED') {
        if (event.state !== 'PAYMENT_ACCESS_APPLIED' || !charge?.servicePeriodEnd) return false;
        if (await shouldSuppressPaidEmail(transaction, environment, charge.providerPaymentId, charge)) {
          const keys = [
            { idempotencyKey: paidPaymentEmailKey(charge.providerPaymentId), purpose: 'PAYMENT_SUCCESS' },
            { idempotencyKey: purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', charge.providerPaymentId, 'PAID'), purpose: 'TEACHER_NEW_SALE' },
          ];
          await transaction.emailOutboxMessage.createMany({
            data: keys.map((key) => ({
              ...key, environment, status: 'BLOCKED', lastError: PURCHASE_EMAIL_SUPPRESSION_REASON, encryptedPayload: '', recipientHash: '',
            })),
            skipDuplicates: true,
          });
          return true;
        }
        await this.enqueuePaidEmails(transaction, {
          payment: { ...paymentPayload, id: charge.providerPaymentId }, order: subscription, subscription, item,
          chargeId: charge.id, amountCents: charge.grossCents, netCents: charge.netCents, nextDueAt: charge.servicePeriodEnd,
          recurring: Boolean(subscription.providerSubscriptionId),
        });
        return true;
      }
      if (event.state !== 'SUBSCRIPTION_STATE_APPLIED' || !this.isPurchaseEmailEvent(event.eventType)) return false;
      const occurredAt = readDate(asRecord(event.payload).dateCreated) ?? event.createdAt;
      await this.enqueueSubscriptionLifecycleEmails(transaction, {
        input: event, paymentPayload, paymentId: charge?.providerPaymentId, providerSubscriptionId: candidate.resourceId,
        subscription, accessUntil: subscription.currentPeriodEnd ?? occurredAt,
        amountCents: readMoneyInCents(paymentPayload.value) ?? charge?.grossCents ?? item.priceCentsSnapshot,
        recovering: true,
      });
      return true;
    });
  }

  /** PAYMENT_OVERDUE, cancelamento e estorno/chargeback de uma assinatura comum (não patrocinada). */
  private async enqueueSubscriptionLifecycleEmails(transaction: Prisma.TransactionClient, context: {
    input: { eventType: string }; paymentPayload: Record<string, unknown>; paymentId?: string; providerSubscriptionId?: string | null;
    subscription: { id: string; studentId: string; accessRevocationReason: string | null; items: Array<{ monitorId: string }> };
    accessUntil: Date; amountCents: number; recovering?: boolean;
  }) {
    const { input, paymentPayload } = context;
    const purchaseEmails = this.purchaseEmails!;
    const item = context.subscription.items[0];
    if (!item || !this.isPurchaseEmailEvent(input.eventType)) return;
    const student = await transaction.student.findUnique({ where: { id: context.subscription.studentId }, select: { fullName: true, email: true } });
    const monitor = await transaction.monitor.findUnique({ where: { id: item.monitorId }, select: { name: true } });
    if (!student || !monitor) return;
    const common = { studentName: student.fullName, studentEmail: student.email, productName: monitor.name };

    if (input.eventType === 'PAYMENT_OVERDUE') {
      if (!context.paymentId) return;
      await purchaseEmails.enqueuePaymentOverdue(transaction, {
        ...common, paymentId: context.paymentId, amountCents: context.amountCents,
        dueAt: readDate(paymentPayload.dueDate) ?? context.accessUntil, invoiceUrl: readString(paymentPayload.invoiceUrl) ?? '',
      });
      return;
    }
    if (input.eventType === 'SUBSCRIPTION_DELETED' || input.eventType === 'SUBSCRIPTION_INACTIVATED') {
      await purchaseEmails.enqueueSubscriptionCanceled(transaction, {
        studentName: student.fullName, studentEmail: student.email, planName: monitor.name,
        resourceId: context.providerSubscriptionId ?? context.subscription.id, accessUntil: context.accessUntil,
      });
      return;
    }

    // Só o estorno concluído (total ou parcial) avisa o aluno; chargeback em andamento não gera e-mail.
    if (!context.recovering && input.eventType === 'PAYMENT_PARTIALLY_REFUNDED' && context.subscription.accessRevocationReason === 'REFUND') return;
    if (!context.paymentId) return;
    const partial = input.eventType === 'PAYMENT_PARTIALLY_REFUNDED';
    // Valor estornado real: estornos concluídos do webhook; no estorno total sem eles, o valor do próprio pagamento.
    let refundedAmountCents = readRefundedCents(paymentPayload)
      ?? (partial ? null : readMoneyInCents(paymentPayload.value));
    // Sem o valor real não há e-mail a enviar: nunca se usa o preço do item nem R$ 0,00.
    if (refundedAmountCents === null) return;
    // Estorno total de compra parcelada: um e-mail só (a chave é o parcelamento), com o valor da compra.
    const installmentId = partial ? null : readString(paymentPayload.installment);
    if (installmentId) {
      const total = await transaction.paymentSubscription.findUnique({ where: { id: context.subscription.id }, select: { order: { select: { grossCents: true } } } });
      refundedAmountCents = total?.order.grossCents || refundedAmountCents;
    }
    await purchaseEmails.enqueuePaymentRefunded(transaction, {
      ...common, paymentId: installmentId ?? context.paymentId,
      event: partial ? 'PARTIALLY_REFUNDED' : 'REFUNDED',
      refundedAmountCents, accessEffect: partial ? 'KEPT' : 'REVOKED',
    });
  }

  private isPurchaseEmailEvent(eventType: string) {
    return eventType === 'PAYMENT_OVERDUE' || eventType === 'SUBSCRIPTION_DELETED' || eventType === 'SUBSCRIPTION_INACTIVATED'
      || eventType === 'PAYMENT_REFUNDED' || eventType === 'PAYMENT_PARTIALLY_REFUNDED';
  }

  private async enqueuePaidEmails(transaction: Prisma.TransactionClient, context: {
    payment: Record<string, unknown>;
    order: { studentId: string }; subscription: { id: string; providerSubscriptionId: string | null };
    item: { monitorId: string; teacherId: string; teacherPercentageSnapshot: Prisma.Decimal };
    chargeId: string; amountCents: number; netCents: number | null; nextDueAt: Date; recurring: boolean;
  }) {
    const { payment } = context;
    const purchaseEmails = this.purchaseEmails!;
    const providerPaymentId = readString(payment.id);
    if (!providerPaymentId) return;
    // Compra parcelada: o Asaas manda um evento por parcela. A compra é uma só, então só a 1ª gera e-mail, com o total.
    const installment = Boolean(readString(payment.installment));
    if (installment && Number(payment.installmentNumber ?? 1) !== 1) return;
    let amountCents = context.amountCents;
    let totalRatio = 1;
    if (installment) {
      const total = await transaction.paymentSubscription.findUnique({ where: { id: context.subscription.id }, select: { order: { select: { grossCents: true } } } });
      if (total?.order.grossCents && context.amountCents > 0) {
        amountCents = total.order.grossCents;
        totalRatio = amountCents / context.amountCents;
      }
    }
    const student = await transaction.student.findUnique({ where: { id: context.order.studentId }, select: { fullName: true, email: true } });
    const monitor = await transaction.monitor.findUnique({ where: { id: context.item.monitorId }, select: { name: true } });
    if (!student || !monitor) return;
    const teacher = await transaction.teacher.findUnique({ where: { id: context.item.teacherId }, select: { fullName: true, email: true } });
    const split = await transaction.paymentSplit.findFirst({ where: { chargeId: context.chargeId, role: 'TEACHER', ...observedPaymentSplitWhere }, select: { expectedCents: true } });
    const teacherPercentage = Number(context.item.teacherPercentageSnapshot);
    const estimatedTeacherCents = teacherPercentage <= 0 ? 0
      : context.netCents === null ? null
        : Math.round(context.netCents * teacherPercentage / 100);
    const teacherCents = split?.expectedCents ?? estimatedTeacherCents;
    const common = {
      paymentId: providerPaymentId, subscriptionId: context.subscription.id, recurring: context.recurring, studentName: student.fullName, studentEmail: student.email, productName: monitor.name,
      amountCents, paymentMethod: readString(payment.billingType) ?? '', nextDueAt: context.nextDueAt,
      teacher: teacher ? { name: teacher.fullName, email: teacher.email } : null,
      teacherNetAmountCents: teacherCents === null ? null : Math.round(teacherCents * totalRatio),
    };

    await purchaseEmails.enqueuePendingPaidEmails(transaction, common);
  }

  private async findRenewalOrder(environment: string, refs: { externalReference?: string; providerCheckoutId?: string; providerPaymentId?: string }) {
    const or = [
      ...(refs.externalReference ? [{ externalReference: refs.externalReference }] : []),
      ...(refs.providerCheckoutId ? [{ providerCheckoutId: refs.providerCheckoutId }] : []),
      ...(refs.providerPaymentId ? [{ providerPaymentId: refs.providerPaymentId }] : []),
    ];
    if (!or.length) return null;
    return prisma.sponsoredRenewalOrder.findFirst({ where: { environment, OR: or }, select: { id: true } });
  }

  private async applyRenewalOrderCheckoutEvent(input: { environment: string; eventId: string; eventType: string; occurredAt: Date }, providerCheckoutId: string): Promise<CheckoutEventResult> {
    const order = await prisma.sponsoredRenewalOrder.findFirst({ where: { environment: input.environment, providerCheckoutId }, select: { id: true } });
    if (!order) return { updatedRows: 0 };
    if (input.eventType === 'CHECKOUT_PAID') {
      await this.grantRenewalOrder(order.id, input);
      return { updatedRows: 1 };
    }
    const nextStatus = input.eventType === 'CHECKOUT_CREATED' ? 'CHECKOUT_PENDING'
      : input.eventType === 'CHECKOUT_CANCELED' ? 'CANCELLED'
        : input.eventType === 'CHECKOUT_EXPIRED' ? 'EXPIRED' : null;
    if (!nextStatus) return { updatedRows: 0 };
    await prisma.$transaction(async (transaction) => {
      const updated = await transaction.sponsoredRenewalOrder.updateMany({ where: { id: order.id, paidAt: null, status: { notIn: ['ACTIVE', 'CANCELLED', 'EXPIRED', 'REVOKED'] } }, data: { status: nextStatus } });
      if (updated.count) await transaction.sponsoredSeatBatch.updateMany({ where: { renewalOrderId: order.id, paidAt: null, status: { notIn: ['ACTIVE', 'CANCELLED', 'EXPIRED', 'REVOKED'] } }, data: { status: nextStatus } });
    });
    return { updatedRows: 1 };
  }

  /**
   * Ativa todos os lotes filhos do pedido numa única transação: ou todos os alunos
   * ganham o novo período, ou nenhum. O pedido pago (paidAt) torna o webhook
   * repetido inofensivo, e cada aluno estende a partir do próprio vencimento.
   */
  private async grantRenewalOrder(orderId: string, input: { environment: string; eventId: string; occurredAt: Date; providerPaymentId?: string }): Promise<'GRANTED' | 'ALREADY_GRANTED' | 'NOT_GRANTABLE'> {
    return transactionWithEmails(prisma, async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM sponsored_renewal_orders WHERE id = ${orderId}::uuid FOR UPDATE`;
      const order = await transaction.sponsoredRenewalOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, paidAt: true, providerPaymentId: true } });
      if (order.paidAt) return 'ALREADY_GRANTED' as const;
      if (order.status === 'REVOKED') return 'NOT_GRANTABLE' as const;
      const children = await transaction.sponsoredSeatBatch.findMany({
        where: { renewalOrderId: orderId },
        orderBy: { id: 'asc' },
        select: { id: true, paidAt: true, classId: true, monitorId: true, courseId: true, serviceMonths: true },
      });
      const productLocks = [...new Set(children.map((child) => `sponsored-period:${input.environment}:${child.courseId ?? child.monitorId}`))].sort();
      for (const lock of productLocks) await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0)) IS NULL`;
      for (const child of children) {
        if (child.paidAt) continue;
        const { startsAt, endsAt, periods } = await applySponsoredSeatPeriods(transaction, {
          batchId: child.id, monitorId: child.monitorId, courseId: child.courseId, environment: input.environment, paidAt: input.occurredAt, serviceMonths: child.serviceMonths,
        });
        const classIsActive = await lockSponsoredBatchClass(transaction, child.id, child.classId);
        await transaction.sponsoredSeatBatch.update({ where: { id: child.id }, data: { status: 'ACTIVE', paidAt: input.occurredAt, currentPeriodStart: startsAt, currentPeriodEnd: endsAt } });
        if (classIsActive && child.classId) await addSponsoredClassMembers(transaction, child.id, { classId: child.classId, monitorId: child.monitorId, courseId: child.courseId });
        for (const period of periods) {
          await this.sponsoredEmails?.enqueuePaidSeatInvitations(transaction, { batchId: child.id, periodStart: period.startsAt, periodEnd: period.endsAt, seatIds: period.seatIds, occurredAt: input.occurredAt });
        }
      }
      await transaction.sponsoredRenewalOrder.update({ where: { id: orderId }, data: {
        status: 'ACTIVE', paidAt: input.occurredAt,
        ...(input.providerPaymentId && !order.providerPaymentId ? { providerPaymentId: input.providerPaymentId } : {}),
      } });
      return 'GRANTED' as const;
    });
  }

  private async revokeRenewalOrder(orderId: string, input: { environment: string; eventId: string; eventType: string; occurredAt: Date }, providerPaymentId: string | undefined): Promise<SubscriptionEventResult> {
    const isAccessRevoked = ['PAYMENT_REFUNDED', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL'].includes(input.eventType);
    if (!isAccessRevoked) return { updatedRows: 0 };
    await transactionWithEmails(prisma, async (transaction) => {
      await transaction.$queryRaw`SELECT id FROM sponsored_renewal_orders WHERE id = ${orderId}::uuid FOR UPDATE`;
      const order = await transaction.sponsoredRenewalOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } });
      if (order.status === 'REVOKED') return;
      const children = await transaction.sponsoredSeatBatch.findMany({ where: { renewalOrderId: orderId }, select: { id: true } });
      await transaction.sponsoredRenewalOrder.update({ where: { id: orderId }, data: { status: 'REVOKED', revokedAt: input.occurredAt, ...(providerPaymentId ? { providerPaymentId } : {}) } });
      await transaction.sponsoredSeatBatch.updateMany({ where: { renewalOrderId: orderId }, data: { status: 'REVOKED', cancelledAt: input.occurredAt } });
      await transaction.sponsoredSeat.updateMany({ where: { batchId: { in: children.map((child) => child.id) }, status: { in: ['ACTIVE', 'PAID_UNCLAIMED'] } }, data: { status: 'REVOKED', accessRevokedAt: input.occurredAt, endsAt: input.occurredAt } });
      const kind: SponsoredTeacherNoticeKind = input.eventType === 'PAYMENT_REFUNDED' ? 'REFUNDED' : 'CHARGEBACK';
      for (const child of children) {
        await this.sponsoredEmails?.enqueueTeacherNotice(transaction, { batchId: child.id, kind, eventKey: `${kind.toLowerCase()}:${providerPaymentId ?? input.eventId}`, occurredAt: input.occurredAt });
      }
    });
    return { updatedRows: 1 };
  }

  private async applySponsoredPaymentEvent(input: {
    environment: string; eventId: string; eventType: string; occurredAt: Date;
    providerPaymentId: string; externalReference?: string; providerCheckoutId?: string; payment: Record<string, unknown>;
  }): Promise<PaymentEventRepositoryResult | null> {
    const providerSubscriptionId = readString(input.payment.subscription);
    const batch = await prisma.sponsoredSeatBatch.findFirst({
      where: { environment: input.environment, OR: [
        ...(input.externalReference ? [{ externalReference: input.externalReference }] : []),
        ...(input.providerCheckoutId ? [{ providerCheckoutId: input.providerCheckoutId }] : []),
        ...(providerSubscriptionId ? [{ providerSubscriptionId }] : []),
      ] },
      select: { id: true, status: true, billingInterval: true, billingType: true, serviceMonths: true, totalAmountCents: true, currentPeriodStart: true, currentPeriodEnd: true, classId: true, monitorId: true, courseId: true },
    });
    if (!batch) return null;

    if (isSponsoredBatchTerminalForPayment(batch.status, batch.billingInterval, batch.billingType)) return { updatedRows: 1, accessGranted: false, state: 'PAYMENT_TERMINAL_NO_ACCESS' };
    const valueCents = readMoneyInCents(input.payment.value) ?? batch.totalAmountCents;
    const paidAt = readDate(input.payment.clientPaymentDate) ?? readDate(input.payment.paymentDate) ?? readDate(input.payment.dateCreated) ?? input.occurredAt;
    const requestedStatus = getSponsoredPaymentEventStatus(input.eventType)
      ?? (input.eventType === 'PAYMENT_RECEIVED' ? 'RECEIVED' : 'CONFIRMED');

    const result = await transactionWithEmails(prisma, async (transaction) => {
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`sponsored-period:${input.environment}:${batch.courseId ?? batch.monitorId}`}, 0)) IS NULL`;
      const currentBatch = await transaction.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: batch.id }, select: { status: true, billingInterval: true, billingType: true, serviceMonths: true, paidAt: true, currentPeriodStart: true, currentPeriodEnd: true, classId: true, monitorId: true, courseId: true } });
      if (isSponsoredBatchTerminalForPayment(currentBatch.status, currentBatch.billingInterval, currentBatch.billingType)) {
        return { state: 'PAYMENT_TERMINAL_NO_ACCESS', accessGranted: false };
      }
      const batchClassIsActive = !currentBatch.paidAt && await lockSponsoredBatchClass(transaction, batch.id, currentBatch.classId);
      const existing = await transaction.sponsoredSeatPayment.findUnique({
        where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId: input.providerPaymentId } },
        select: { id: true, status: true, lastProviderEventAt: true },
      });
      if (existing?.lastProviderEventAt && existing.lastProviderEventAt > input.occurredAt) return { state: 'PAYMENT_STALE_EVENT_IGNORED', accessGranted: false };
      if (existing?.status === 'REFUNDED' || existing?.status === 'CHARGEBACK') return { state: 'PAYMENT_TERMINAL_NO_ACCESS', accessGranted: false };
      if (requestedStatus === 'DECLINED') {
        if (existing?.status === 'RECEIVED' || existing?.status === 'CONFIRMED') return { state: 'SPONSORED_PAYMENT_DUPLICATE', accessGranted: false };
        if (existing) {
          await transaction.sponsoredSeatPayment.update({ where: { id: existing.id }, data: { status: 'DECLINED', lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId } });
        } else {
          await transaction.sponsoredSeatPayment.create({ data: {
            batchId: batch.id, environment: input.environment, providerPaymentId: input.providerPaymentId,
            providerCheckoutId: input.providerCheckoutId, status: 'DECLINED', grossCents: valueCents,
            servicePeriodStart: currentBatch.currentPeriodStart, servicePeriodEnd: currentBatch.currentPeriodEnd,
            lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId,
          } });
        }
        await this.sponsoredEmails?.enqueueTeacherNotice(transaction, { batchId: batch.id, kind: 'DECLINED', eventKey: `declined:${input.providerPaymentId}`, occurredAt: input.occurredAt });
        return { state: 'SPONSORED_PAYMENT_DECLINED', accessGranted: false };
      }
      if (requestedStatus === 'PENDING' || requestedStatus === 'OVERDUE') {
        const paymentStatus = requestedStatus === 'OVERDUE'
          ? 'OVERDUE'
          : existing?.status === 'RECEIVED' || existing?.status === 'CONFIRMED' ? existing.status : requestedStatus;
        if (existing) {
          await transaction.sponsoredSeatPayment.update({ where: { id: existing.id }, data: {
            status: paymentStatus,
            lastProviderEventAt: input.occurredAt,
            lastProviderEventId: input.eventId,
          } });
        } else {
          await transaction.sponsoredSeatPayment.create({ data: {
            batchId: batch.id, environment: input.environment, providerPaymentId: input.providerPaymentId,
            providerCheckoutId: input.providerCheckoutId, status: paymentStatus, grossCents: valueCents,
            servicePeriodStart: currentBatch.currentPeriodStart, servicePeriodEnd: currentBatch.currentPeriodEnd,
            lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId,
          } });
        }
        if (requestedStatus === 'OVERDUE' && currentBatch.status !== 'PAST_DUE') {
          await transaction.sponsoredSeatBatch.update({ where: { id: batch.id }, data: { status: 'PAST_DUE' } });
          await this.sponsoredEmails?.enqueueTeacherNotice(transaction, { batchId: batch.id, kind: 'OVERDUE', eventKey: `overdue:${input.providerPaymentId}`, occurredAt: input.occurredAt });
        }
        return { state: requestedStatus === 'OVERDUE' ? 'SPONSORED_PAYMENT_OVERDUE' : 'SPONSORED_PAYMENT_PENDING', accessGranted: false };
      }
      if (existing && !(existing.status === 'DECLINED' || (currentBatch.billingInterval === 'MONTHLY' && existing.status === 'PENDING'))) {
        const status = existing.status === 'RECEIVED' && requestedStatus === 'CONFIRMED' ? 'RECEIVED' : requestedStatus;
        if (isSponsoredAnnualPeriodAlreadyGranted(currentBatch.billingInterval, currentBatch.paidAt)) {
          await transaction.sponsoredSeatPayment.update({ where: { id: existing.id }, data: {
            status, ...(requestedStatus === 'RECEIVED' ? { receivedAt: input.occurredAt } : { confirmedAt: input.occurredAt }),
            servicePeriodStart: currentBatch.currentPeriodStart, servicePeriodEnd: currentBatch.currentPeriodEnd,
            lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId,
          } });
          return { state: 'SPONSORED_ANNUAL_INSTALLMENT_RECORDED', accessGranted: false };
        }
        await transaction.sponsoredSeatPayment.update({
          where: { id: existing.id },
          data: {
            status,
            ...(requestedStatus === 'RECEIVED' ? { receivedAt: input.occurredAt } : { confirmedAt: input.occurredAt }),
            lastProviderEventAt: input.occurredAt,
            lastProviderEventId: input.eventId,
          },
        });
        return { state: 'SPONSORED_PAYMENT_DUPLICATE', accessGranted: true };
      }
      if (isSponsoredAnnualPeriodAlreadyGranted(currentBatch.billingInterval, currentBatch.paidAt)) {
        await transaction.sponsoredSeatPayment.create({ data: {
          batchId: batch.id, environment: input.environment, providerPaymentId: input.providerPaymentId,
          providerCheckoutId: input.providerCheckoutId, status: requestedStatus, grossCents: valueCents,
          confirmedAt: requestedStatus === 'CONFIRMED' ? input.occurredAt : null,
          receivedAt: requestedStatus === 'RECEIVED' ? input.occurredAt : null,
          servicePeriodStart: currentBatch.currentPeriodStart, servicePeriodEnd: currentBatch.currentPeriodEnd,
          lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId,
        } });
        return { state: 'SPONSORED_ANNUAL_INSTALLMENT_RECORDED', accessGranted: false };
      }
      const { startsAt, endsAt, periods } = await applySponsoredSeatPeriods(transaction, {
        batchId: batch.id, monitorId: currentBatch.monitorId, courseId: currentBatch.courseId, environment: input.environment, paidAt, serviceMonths: currentBatch.serviceMonths,
      });
      const paymentData = {
        batchId: batch.id, environment: input.environment, providerPaymentId: input.providerPaymentId,
        providerCheckoutId: input.providerCheckoutId, status: requestedStatus, grossCents: valueCents,
        confirmedAt: requestedStatus === 'CONFIRMED' ? input.occurredAt : null,
        receivedAt: requestedStatus === 'RECEIVED' ? input.occurredAt : null,
        servicePeriodStart: startsAt, servicePeriodEnd: endsAt,
        lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId,
      };
      if (existing) await transaction.sponsoredSeatPayment.update({ where: { id: existing.id }, data: paymentData });
      else await transaction.sponsoredSeatPayment.create({ data: paymentData });
      await transaction.sponsoredSeatBatch.update({ where: { id: batch.id }, data: {
        status: 'ACTIVE',
        paidAt: currentBatch.paidAt ?? input.occurredAt,
        ...(providerSubscriptionId ? { providerSubscriptionId } : {}),
        currentPeriodStart: startsAt,
        currentPeriodEnd: endsAt,
      } });
      if (batchClassIsActive && currentBatch.classId) {
        await addSponsoredClassMembers(transaction, batch.id, { classId: currentBatch.classId, monitorId: currentBatch.monitorId, courseId: currentBatch.courseId });
      }
      for (const period of periods) {
        await this.sponsoredEmails?.enqueuePaidSeatInvitations(transaction, { batchId: batch.id, periodStart: period.startsAt, periodEnd: period.endsAt, seatIds: period.seatIds, occurredAt: input.occurredAt });
      }
      return { state: 'SPONSORED_SEAT_PAYMENT_APPLIED', accessGranted: true };
    });
    return { updatedRows: 1, accessGranted: result.accessGranted, state: result.state };
  }

  async applyPaymentEvent(input: { environment: string; eventId: string; eventType: string; payload: unknown; occurredAt: Date }): Promise<PaymentEventRepositoryResult> {
    if (input.eventType !== 'PAYMENT_CONFIRMED' && input.eventType !== 'PAYMENT_RECEIVED') {
      const lifecycle = await this.applyPaymentLifecycleEvent(input);
      return { ...lifecycle };
    }
    const payload = asRecord(input.payload);
    const payment = asRecord(payload.payment);
    const providerPaymentId = readString(payment.id);
    if (!providerPaymentId) {
      console.warn('Webhook financeiro sem identificador de pagamento', { event: 'payments.payment_event_missing_provider_id', eventId: input.eventId, eventType: input.eventType });
      return { updatedRows: 0, accessGranted: false };
    }

    const externalReference = readString(payment.externalReference);
    const providerCheckoutId = readString(payment.checkoutSession) ?? readString(payment.checkoutId);
    const paymentSubscriptionId = readString(payment.subscription);
    console.log('Correlação de pagamento Asaas iniciada', { event: 'payments.payment_correlation_started', eventId: input.eventId, eventType: input.eventType, providerPaymentId, externalReference, providerCheckoutId });
    const renewalOrder = await this.findRenewalOrder(input.environment, { externalReference, providerCheckoutId, providerPaymentId });
    if (renewalOrder) {
      const granted = await this.grantRenewalOrder(renewalOrder.id, { ...input, providerPaymentId });
      return { updatedRows: 1, accessGranted: granted === 'GRANTED', state: granted === 'GRANTED' ? 'SPONSORED_RENEWAL_GRANTED' : 'SPONSORED_PAYMENT_DUPLICATE' };
    }
    const sponsoredResult = await this.applySponsoredPaymentEvent({ ...input, providerPaymentId, externalReference, providerCheckoutId, payment });
    if (sponsoredResult) return sponsoredResult;
    const order = await prisma.paymentOrder.findFirst({
      where: {
        environment: input.environment,
        subscription: { environment: input.environment },
        OR: [
          ...(externalReference ? [{ externalReference }] : []),
          ...(paymentSubscriptionId ? [{ subscription: { is: { environment: input.environment, providerSubscriptionId: paymentSubscriptionId } } }] : []),
          ...(providerCheckoutId ? [{ checkouts: { some: { environment: input.environment, providerCheckoutId } } }] : []),
        ],
      },
      select: {
        id: true,
        studentId: true,
        status: true,
        billingInterval: true,
        serviceMonths: true,
        items: { take: 1, select: { id: true, monitorId: true, priceCentsSnapshot: true } },
        subscription: { select: { id: true, status: true, accessRevocationReason: true, providerSubscriptionId: true, currentPeriodStart: true, currentPeriodEnd: true, items: { take: 1, select: { id: true, monitorId: true, teacherId: true, teacherPercentageSnapshot: true, priceCentsSnapshot: true } } } },
      },
    });
    if (!order?.subscription || !order.items[0] || !order.subscription.items[0]) {
      console.log('Pagamento Asaas aguardando correlação com pedido', { event: 'payments.payment_correlation_waiting', eventId: input.eventId, providerPaymentId, externalReference, providerCheckoutId });
      return { updatedRows: 0, accessGranted: false };
    }

    const orderItem = order.items[0];
    const subscription = order.subscription;
    const providerSubscriptionId = readString(payment.subscription) ?? subscription.providerSubscriptionId ?? null;
    const valueCents = readMoneyInCents(payment.value) ?? orderItem.priceCentsSnapshot;
    const providerPaymentDate = readDate(payment.clientPaymentDate) ?? readDate(payment.paymentDate) ?? readDate(payment.dateCreated);
    const paymentPeriodStart = providerPaymentDate ?? input.occurredAt;
    const serviceAlreadyGranted = order.billingInterval === 'ANNUAL' && order.status === 'PAYMENT_CONFIRMED' && Boolean(subscription.currentPeriodEnd);
    let periodStart: Date;
    let periodEnd: Date;
    if (serviceAlreadyGranted) {
      periodStart = subscription.currentPeriodStart ?? paymentPeriodStart;
      periodEnd = subscription.currentPeriodEnd!;
    } else if (order.billingInterval === 'ANNUAL') {
      const currentOwners = await readAccessProjectionOwners(prisma, order.studentId, order.items[0]!.monitorId);
      ({ startsAt: periodStart, endsAt: periodEnd } = calculateServicePeriod(paymentPeriodStart, sameEnvironmentExpiry(currentOwners.subscription, input.environment), order.serviceMonths));
    } else {
      const paymentPeriodEnd = addOneMonth(paymentPeriodStart);
      const advancesPeriod = !subscription.currentPeriodEnd || paymentPeriodEnd > subscription.currentPeriodEnd;
      periodStart = advancesPeriod ? paymentPeriodStart : subscription.currentPeriodStart ?? paymentPeriodStart;
      periodEnd = advancesPeriod ? paymentPeriodEnd : subscription.currentPeriodEnd ?? paymentPeriodEnd;
    }
    const status = input.eventType === 'PAYMENT_RECEIVED' ? 'RECEIVED' : 'CONFIRMED';
    const dueDate = readDate(payment.dueDate);
    const netCents = readMoneyInCents(payment.netValue);
    const feeCents = netCents === null ? null : valueCents - netCents;

    console.log('Persistência financeira e liberação de acesso iniciadas', { event: 'payments.payment_access_persistence_started', eventId: input.eventId, tableNames: ['payment_charges', 'payment_subscriptions', 'payment_subscription_items', 'student_subscriptions', 'student_enrollments'], providerPaymentId, orderId: order.id, subscriptionId: subscription.id, studentId: order.studentId, monitorId: orderItem.monitorId, status, valueCents });
    const result = await transactionWithEmails(prisma, async (transaction) => {
      // Annual checkout and payment events share an order lock so only the
      // first grant chooses the period; later events reuse that persisted one.
      const orderLockKey = `payment-order:${order.id}`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${orderLockKey}, 0)) IS NULL`;
      // Serialize confirmations for this provider charge. The lock must precede
      // the charge read so concurrent webhook workers observe the prior commit.
      const chargeLockKey = `${input.environment}:${providerPaymentId}`;
      await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${chargeLockKey}, 0)) IS NULL`;
      const currentOrder = await transaction.paymentOrder.findUnique({ where: { id: order.id }, select: {
        id: true, studentId: true, status: true, billingInterval: true, serviceMonths: true,
        grossCents: true,
        items: { take: 1, select: { id: true, monitorId: true, priceCentsSnapshot: true } },
        subscription: { select: { id: true, status: true, accessRevocationReason: true, providerSubscriptionId: true, currentPeriodStart: true, currentPeriodEnd: true, items: { take: 1, select: { id: true, monitorId: true, teacherId: true, teacherPercentageSnapshot: true, priceCentsSnapshot: true } } } },
      } });
      if (!currentOrder?.subscription || !currentOrder.items[0] || !currentOrder.subscription.items[0]) {
        return { charge: null, accessGranted: false, state: 'PAYMENT_ORDER_MISSING' };
      }
      const currentSubscription = currentOrder.subscription;
      const currentOrderItem = currentOrder.items[0];
      await lockAccessProjection(transaction, currentOrder.studentId, currentOrderItem.monitorId);
      const currentSubscriptionItem = currentSubscription.items[0]!;
      const currentValueCents = readMoneyInCents(payment.value) ?? currentOrderItem.priceCentsSnapshot;
      const annualPeriodAlreadyGranted = currentOrder.billingInterval === 'ANNUAL'
        && currentOrder.status === 'PAYMENT_CONFIRMED'
        && Boolean(currentSubscription.currentPeriodStart && currentSubscription.currentPeriodEnd);
      if (annualPeriodAlreadyGranted) {
        periodStart = currentSubscription.currentPeriodStart!;
        periodEnd = currentSubscription.currentPeriodEnd!;
      } else if (currentOrder.billingInterval === 'ANNUAL') {
        const currentOwners = await readAccessProjectionOwners(transaction, currentOrder.studentId, currentOrderItem.monitorId);
        ({ startsAt: periodStart, endsAt: periodEnd } = calculateServicePeriod(paymentPeriodStart, sameEnvironmentExpiry(currentOwners.subscription, input.environment), currentOrder.serviceMonths));
      }
      const existingCharge = await transaction.paymentCharge.findUnique({
        where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId } },
        select: { id: true, status: true, lastProviderEventAt: true, servicePeriodStart: true, servicePeriodEnd: true },
      });
      if (existingCharge?.status === 'REFUNDED' || existingCharge?.status === 'CHARGEBACK') {
        return { charge: existingCharge, accessGranted: false, state: 'PAYMENT_TERMINAL_NO_ACCESS' };
      }
      if (existingCharge?.lastProviderEventAt && existingCharge.lastProviderEventAt > input.occurredAt) {
        return { charge: existingCharge, accessGranted: false, state: 'PAYMENT_STALE_EVENT_IGNORED' };
      }
      if (existingCharge?.servicePeriodStart && existingCharge.servicePeriodEnd) {
        periodStart = existingCharge.servicePeriodStart;
        periodEnd = existingCharge.servicePeriodEnd;
      }
      const recoveredFromChargeback = existingCharge?.status === 'CHARGEBACK_REVERSAL_PENDING';
      const chargeStatus = existingCharge?.status === 'RECEIVED' && status === 'CONFIRMED' ? 'RECEIVED' : status;
      const charge = await transaction.paymentCharge.upsert({
        where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId } },
        create: { subscriptionId: currentSubscription.id, environment: input.environment, providerPaymentId, providerCheckoutId, dueDate, servicePeriodStart: periodStart, servicePeriodEnd: periodEnd, status, grossCents: currentValueCents, netCents, feeCents, confirmedAt: status === 'CONFIRMED' ? input.occurredAt : null, receivedAt: status === 'RECEIVED' ? input.occurredAt : null, lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId },
        update: { status: chargeStatus, dueDate, servicePeriodStart: existingCharge?.servicePeriodStart ?? periodStart, servicePeriodEnd: existingCharge?.servicePeriodEnd ?? periodEnd, netCents: netCents ?? undefined, feeCents: feeCents ?? undefined, confirmedAt: status === 'CONFIRMED' ? input.occurredAt : undefined, receivedAt: status === 'RECEIVED' ? input.occurredAt : undefined, lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId },
      });
      if ((currentSubscription.accessRevocationReason === 'CHARGEBACK' && !recoveredFromChargeback) || currentSubscription.accessRevocationReason === 'REFUND') {
        return { charge, accessGranted: false, state: 'PAYMENT_ACCESS_REVOKED' };
      }
      console.log('Cobrança Asaas persistida', { event: 'payments.payment_charge_persisted', tableName: 'payment_charges', eventId: input.eventId, chargeId: charge.id, providerPaymentId, status });

      // Persist only splits identified by Asaas. A contractual percentage
      // alone is not evidence of a payable (or even configured) split.
      const teacherPercentage = Number(currentSubscriptionItem.teacherPercentageSnapshot);
      for (const [index, observed] of readEffectiveSplits(input.payload, currentValueCents, input.eventType, charge.netCents).entries()) {
        await syncObservedPaymentSplit(transaction, charge.id, teacherPercentage, index, observed);
      }

      const keepDetachedCancellation = shouldPreserveDetachedCancellation(currentSubscription.status, providerSubscriptionId);
      await transaction.paymentSubscription.update({ where: { id: currentSubscription.id }, data: { status: keepDetachedCancellation ? 'CANCEL_PENDING' : currentSubscription.status === 'CANCELLED' && !recoveredFromChargeback ? 'CANCELLED' : 'ACTIVE', accessRevocationReason: recoveredFromChargeback ? null : undefined, cancelledAt: recoveredFromChargeback ? null : undefined, cancelAtPeriodEnd: recoveredFromChargeback ? false : undefined, providerSubscriptionId: providerSubscriptionId ?? undefined, currentPeriodStart: periodStart, currentPeriodEnd: periodEnd, nextDueDate: periodEnd, lastProviderEventAt: input.occurredAt, lastProviderEventId: input.eventId } });
      console.log('Assinatura financeira ativada', { event: 'payments.subscription_activated', tableName: 'payment_subscriptions', eventId: input.eventId, subscriptionId: currentSubscription.id, providerSubscriptionId, currentPeriodStart: periodStart, currentPeriodEnd: periodEnd });
      await transaction.paymentSubscriptionItem.update({ where: { id: currentSubscriptionItem.id }, data: { status: keepDetachedCancellation ? 'CANCEL_PENDING' : 'ACTIVE' } });

      const writeOwners = await readAccessProjectionOwners(transaction, currentOrder.studentId, currentOrderItem.monitorId);
      const mayWriteSubscription = mayWriteAccessProjection(writeOwners.subscription, input.environment);
      const mayWriteEnrollment = mayWriteAccessProjection(writeOwners.enrollment, input.environment);
      if (!mayWriteSubscription || !mayWriteEnrollment) console.warn('Projeção de acesso de outro ambiente preservada', { event: 'payments.student_projection_skipped_other_environment', eventId: input.eventId, environment: input.environment, studentId: currentOrder.studentId, monitorId: currentOrderItem.monitorId });
      if (mayWriteSubscription) await transaction.studentSubscription.upsert({
        where: { studentId_monitorId: { studentId: currentOrder.studentId, monitorId: currentOrderItem.monitorId } },
        create: { studentId: currentOrder.studentId, monitorId: currentOrderItem.monitorId, status: 'active', amountPaid: currentValueCents / 100, startsAt: periodStart, expiresAt: periodEnd, gatewaySubscriptionId: providerSubscriptionId, currentPeriodStart: periodStart, currentPeriodEnd: periodEnd, paymentSubscriptionItemId: currentSubscriptionItem.id, lastPaymentChargeId: charge.id, cancelAtPeriodEnd: keepDetachedCancellation },
        update: { status: 'active', amountPaid: annualPeriodAlreadyGranted ? undefined : { increment: currentValueCents / 100 }, startsAt: currentOrder.billingInterval === 'ANNUAL' ? periodStart : undefined, expiresAt: periodEnd, gatewaySubscriptionId: providerSubscriptionId ?? undefined, currentPeriodStart: periodStart, currentPeriodEnd: periodEnd, paymentSubscriptionItemId: currentSubscriptionItem.id, lastPaymentChargeId: charge.id, cancelledAt: currentSubscription.status === 'CANCELLED' && !recoveredFromChargeback ? undefined : null, cancelAtPeriodEnd: keepDetachedCancellation || (currentSubscription.status === 'CANCELLED' && !recoveredFromChargeback) },
      });
      console.log('Projeção de assinatura do aluno atualizada', { event: 'payments.student_subscription_access_upserted', tableName: 'student_subscriptions', eventId: input.eventId, studentId: currentOrder.studentId, monitorId: currentOrderItem.monitorId, chargeId: charge.id, periodEnd });

      if (mayWriteEnrollment) await transaction.studentEnrollment.upsert({
        where: { studentId_monitorId: { studentId: currentOrder.studentId, monitorId: currentOrderItem.monitorId } },
        create: { studentId: currentOrder.studentId, monitorId: currentOrderItem.monitorId, status: 'ACTIVE', startsAt: periodStart, endsAt: periodEnd, paymentSubscriptionItemId: currentSubscriptionItem.id },
        update: { status: 'ACTIVE', startsAt: currentOrder.billingInterval === 'ANNUAL' ? periodStart : undefined, endsAt: periodEnd, paymentSubscriptionItemId: currentSubscriptionItem.id },
      });
      console.log('Enrollment do aluno atualizado', { event: 'payments.student_enrollment_upserted', tableName: 'student_enrollments', eventId: input.eventId, studentId: currentOrder.studentId, monitorId: currentOrderItem.monitorId, paymentSubscriptionItemId: currentSubscriptionItem.id });
      await transaction.paymentOrder.update({ where: { id: currentOrder.id }, data: { status: 'PAYMENT_CONFIRMED' } });
      if (this.purchaseEmails) {
        await enqueueOptionalEmails(transaction, { paymentId: providerPaymentId }, () => this.enqueuePaidEmails(transaction, {
          payment, order: currentOrder, subscription: currentSubscription, item: currentSubscriptionItem, chargeId: charge.id, amountCents: charge.grossCents, netCents: charge.netCents, nextDueAt: periodEnd,
          recurring: Boolean(providerSubscriptionId),
        }));
      }
      return { charge, accessGranted: true, state: 'PAYMENT_ACCESS_APPLIED' };
    // Parcelas do mesmo pedido chegam juntas e fazem fila no lock; o padrão do Prisma (2 s / 5 s) não basta.
    }, { transaction: { maxWait: 10_000, timeout: 20_000 } });
    if (!result.charge) return { updatedRows: 0, accessGranted: false, state: result.state };
    if (!result.accessGranted) {
      console.warn('Pagamento recebido após estorno ou contestação; acesso permanece revogado', { event: 'payments.payment_terminal_state_preserved', eventId: input.eventId, chargeId: result.charge.id, providerPaymentId, priorStatus: result.charge.status });
      return { updatedRows: 1, chargeId: result.charge.id, orderId: order.id, subscriptionId: subscription.id, studentId: order.studentId, monitorId: orderItem.monitorId, accessGranted: false, state: result.state };
    }
    console.log('Acesso do aluno liberado por confirmação financeira', { event: 'payments.student_access_granted', eventId: input.eventId, chargeId: result.charge.id, orderId: order.id, subscriptionId: subscription.id, studentId: order.studentId, monitorId: orderItem.monitorId, periodStart, periodEnd });
    return { updatedRows: 1, chargeId: result.charge.id, orderId: order.id, subscriptionId: subscription.id, studentId: order.studentId, monitorId: orderItem.monitorId, accessGranted: true, state: result.state };
  }
}

export type EffectivePaymentSplit = {
  providerSplitId: string | null;
  walletId: string | null;
  effectivePercentage: number;
  amountCents: number;
  settledCents: number | null;
  status: string;
};

async function syncObservedPaymentSplit(
  transaction: Prisma.TransactionClient, chargeId: string, teacherPercentage: number, index: number, observed: EffectivePaymentSplit,
) {
  const existingById = observed.providerSplitId ? await transaction.paymentSplit.findFirst({
    where: { chargeId, providerSplitId: observed.providerSplitId },
  }) : null;
  const existing = existingById ?? (observed.walletId ? await transaction.paymentSplit.findFirst({
    where: {
      chargeId,
      walletId: observed.walletId,
      ...(observed.providerSplitId ? { providerSplitId: null } : {}),
    },
  }) : null);
  const role = existing?.role ?? (index === 0 ? 'TEACHER' : `SPLIT_${index + 1}`);
  const observedData = {
    walletId: observed.walletId ?? existing?.walletId,
    providerSplitId: observed.providerSplitId ?? existing?.providerSplitId,
    destination: 'TEACHER',
    payoutMode: 'TEACHER_ACCOUNT' as const,
    effectivePercentage: observed.effectivePercentage,
    expectedCents: observed.amountCents,
    settledCents: observed.settledCents,
    status: observed.status,
    fallbackReason: null,
  };
  if (!existing) {
    await transaction.paymentSplit.create({ data: { chargeId, role, contractedPercentage: role === 'TEACHER' ? teacherPercentage : observed.effectivePercentage, ...observedData } });
  } else if (existing.status === 'SETTLED' || (observed.status === 'PENDING' && existing.status !== 'PENDING')) {
    // A later delivery can fill in missing identifiers. It cannot undo a settlement or cancellation.
    await transaction.paymentSplit.update({ where: { id: existing.id }, data: {
      walletId: observedData.walletId, providerSplitId: observedData.providerSplitId,
    } });
  } else {
    await transaction.paymentSplit.update({ where: { id: existing.id }, data: observedData });
  }
}

/**
 * Soma dos estornos concluídos (`payment.refunds[]` com status DONE) informados no webhook. Lista ausente, vazia ou sem
 * entrada válida é valor AUSENTE (null), nunca R$ 0,00.
 */
export function readRefundedCents(payment: Record<string, unknown>): number | null {
  if (!Array.isArray(payment.refunds)) return null;
  let totalDoneCents: number | null = null;
  for (const entry of payment.refunds) {
    const refund = asRecord(entry);
    const status = readString(refund.status);
    if (status && status.toUpperCase() !== 'DONE') continue;
    const cents = readMoneyInCents(refund.value);
    if (cents === null) continue;
    totalDoneCents = (totalDoneCents ?? 0) + cents;
  }
  return totalDoneCents;
}

export function readEffectiveSplits(payload: unknown, grossCents: number, eventType: string, netCents?: number | null): EffectivePaymentSplit[] {
  const root = asRecord(payload);
  const payment = asRecord(root.payment);
  const rawSplits = Array.isArray(payment.split)
    ? payment.split
    : Array.isArray(payment.splits)
      ? payment.splits
      : Array.isArray(root.split)
        ? root.split
        : Array.isArray(root.splits)
          ? root.splits
          : [];
  return rawSplits.flatMap((value) => {
    const split = asRecord(value);
    const reportedPercentage = readNumber(split.percentualValue) ?? readNumber(split.percentageValue);
    const amountCents = readMoneyInCents(split.totalValue) ?? readMoneyInCents(split.value) ?? readMoneyInCents(split.fixedValue)
      ?? (netCents != null && reportedPercentage != null ? Math.round(netCents * reportedPercentage / 100) : null);
    const percentageBase = netCents ?? grossCents;
    const percentage = reportedPercentage ?? (amountCents === null ? null : percentageBase > 0 ? amountCents / percentageBase * 100 : 0);
    const providerSplitId = readString(split.id) ?? null;
    const walletId = readString(split.walletId) ?? null;
    if (amountCents === null || percentage === null || (!providerSplitId && !walletId)) return [];
    const rawStatus = readString(split.status)?.toUpperCase();
    const settled = eventType === 'PAYMENT_SPLIT_DONE' || rawStatus === 'DONE' || rawStatus === 'SETTLED' || rawStatus === 'RECEIVED';
    return [{
      providerSplitId,
      walletId,
      effectivePercentage: percentage,
      amountCents,
      settledCents: settled ? amountCents : null,
      status: settled ? 'SETTLED' : rawStatus && ['CANCELLED', 'REFUSED', 'REFUNDED'].includes(rawStatus) ? rawStatus : 'PENDING',
    }];
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readMoneyInCents(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value * 100);
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Math.round(Number(value) * 100);
  return null;
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function readDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function lockSponsoredBatchClass(transaction: Prisma.TransactionClient, batchId: string, classId: string | null) {
  if (!classId) return false;
  const [row] = await transaction.$queryRaw<Array<{ archived_at: Date | null }>>`SELECT archived_at FROM monitor_classes WHERE id = ${classId}::uuid FOR UPDATE`;
  if (row && !row.archived_at) return true;
  await transaction.sponsoredSeatBatch.updateMany({ where: { id: batchId, classId }, data: { classId: null } });
  return false;
}

async function addSponsoredClassMembers(
  transaction: Prisma.TransactionClient,
  batchId: string,
  productClass: { classId: string; monitorId: string | null; courseId: string | null },
) {
  const seats = await transaction.sponsoredSeat.findMany({
    where: { batchId, status: { not: 'REVOKED' } }, select: { emailNormalized: true, studentId: true },
  });
  await transaction.monitorClassMember.createMany({ data: seats.map((seat) => ({ ...productClass, ...seat })), skipDuplicates: true });
}

async function applySponsoredSeatPeriods(
  transaction: Prisma.TransactionClient,
  input: { batchId: string; monitorId: string | null; courseId: string | null; environment: string; paidAt: Date; serviceMonths: number },
) {
  const seats = await transaction.sponsoredSeat.findMany({
    where: { batchId: input.batchId, status: { not: 'REVOKED' } },
    select: { id: true, emailNormalized: true, studentId: true, startsAt: true, endsAt: true },
  });
  const previous = await transaction.sponsoredSeat.findMany({
    where: {
      batch: { monitorId: input.monitorId, courseId: input.courseId, environment: input.environment },
      batchId: { not: input.batchId },
      emailNormalized: { in: seats.map((seat) => seat.emailNormalized) },
      status: { in: ['ACTIVE', 'PAID_UNCLAIMED'] },
      endsAt: { gt: input.paidAt },
    },
    distinct: ['emailNormalized'],
    orderBy: [{ emailNormalized: 'asc' }, { endsAt: 'desc' }],
    select: { emailNormalized: true, endsAt: true },
  });
  const previousEnds = new Map(previous.map((seat) => [seat.emailNormalized, seat.endsAt]));
  const fallback = calculateServicePeriod(input.paidAt, null, input.serviceMonths);
  const periods = new Map<string, typeof fallback & { seatIds: string[] }>();
  for (const seat of seats) {
    const priorEnd = previousEnds.get(seat.emailNormalized);
    const end = seat.endsAt && (!priorEnd || seat.endsAt >= priorEnd) ? seat.endsAt : priorEnd;
    const period = calculateServicePeriod(input.paidAt, end ?? null, input.serviceMonths);
    const continuing = seat.startsAt && seat.endsAt && seat.endsAt.getTime() === period.startsAt.getTime() && seat.startsAt <= input.paidAt;
    await transaction.sponsoredSeat.update({
      where: { id: seat.id },
      data: { startsAt: continuing ? seat.startsAt : period.startsAt, endsAt: period.endsAt, status: seat.studentId ? 'ACTIVE' : 'PAID_UNCLAIMED' },
    });
    const key = period.startsAt.toISOString();
    const group = periods.get(key);
    if (group) group.seatIds.push(seat.id);
    else periods.set(key, { ...period, seatIds: [seat.id] });
  }
  const ordered = [...periods.values()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  return { startsAt: ordered[0]?.startsAt ?? fallback.startsAt, endsAt: ordered.at(-1)?.endsAt ?? fallback.endsAt, periods: ordered };
}

function addOneMonth(date: Date) {
  return addMonths(date, 1);
}


export function shouldPreserveDetachedCancellation(status: string, providerSubscriptionId: string | null): boolean {
  return status === 'CANCEL_PENDING' && !providerSubscriptionId;
}

export { calculateServicePeriod };
