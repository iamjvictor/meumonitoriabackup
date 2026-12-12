import { createHash } from 'node:crypto';
import { observedPaymentSplitWhere } from './observed-payment-split.js';
import { prisma } from '../../../../lib/prisma.js';
import { env } from '../../../../config/env.js';
import type { AsaasEnvironment } from '../providers/asaas/asaas.config.js';

export class PaymentSubscriptionRepository {
  private readonly databaseEnvironment: string;

  constructor(environment: AsaasEnvironment = env.ASAAS_ENV) {
    this.databaseEnvironment = environment.toUpperCase();
  }

  async findStudentIdByUserId(userId: string) {
    const student = await prisma.student.findUnique({ where: { userId }, select: { id: true } });
    return student?.id ?? null;
  }

  findIdempotency(studentId: string, operation: string, key: string) {
    return prisma.paymentIdempotencyKey.findUnique({ where: { studentId_operation_key: { studentId, operation, key } }, select: { state: true, resourceId: true } });
  }

  async startIdempotency(studentId: string, operation: string, key: string, resourceId: string) {
    try {
      await prisma.paymentIdempotencyKey.create({ data: { studentId, operation, key, requestFingerprint: `${operation}:${resourceId}`, resourceId, state: 'IN_PROGRESS' } });
      return true;
    } catch (error) {
      if (typeof error === 'object' && error && 'code' in error && error.code === 'P2002') return false;
      throw error;
    }
  }

  async restartFailedIdempotency(studentId: string, operation: string, key: string) {
    const result = await prisma.paymentIdempotencyKey.updateMany({
      where: { studentId, operation, key, state: 'FAILED' },
      data: { state: 'IN_PROGRESS' },
    });
    return result.count === 1;
  }

  async markProviderCancellationConfirmed(studentId: string, operation: string, key: string) {
    const result = await prisma.paymentIdempotencyKey.updateMany({
      where: { studentId, operation, key, state: 'IN_PROGRESS' },
      data: { state: 'PROVIDER_CONFIRMED' },
    });
    if (result.count !== 1) throw new Error('IDEMPOTENCY_STATE_CONFLICT');
  }

  async completeIdempotency(studentId: string, operation: string, key: string, resourceId: string) {
    if (!key) return;
    await prisma.paymentIdempotencyKey.update({ where: { studentId_operation_key: { studentId, operation, key } }, data: { state: 'COMPLETED', resourceId } });
  }

  async failIdempotency(studentId: string, operation: string, key: string) {
    await prisma.paymentIdempotencyKey.update({ where: { studentId_operation_key: { studentId, operation, key } }, data: { state: 'FAILED' } });
  }

  async findForStudent(subscriptionId: string, studentId: string) {
    const subscription = await prisma.paymentSubscription.findFirst({
      where: { id: subscriptionId, studentId, environment: this.databaseEnvironment },
      include: { items: true, order: { select: { billingInterval: true, requestFingerprint: true } } },
    });
    if (!subscription) return null;
    const item = subscription.items.length === 1 ? subscription.items[0] : undefined;
    const { billingInterval, requestFingerprint } = subscription.order;
    const pixFingerprint = item && createHash('sha256').update(JSON.stringify({
      monitorId: item.monitorId, interval: billingInterval, billingType: 'PIX',
    })).digest('hex');
    const isPix = Boolean(pixFingerprint) && requestFingerprint === pixFingerprint;
    return {
      ...subscription,
      isDetachedMonthlyPix: isPix && billingInterval === 'MONTHLY',
      isDetachedAnnualPix: isPix && billingInterval === 'ANNUAL',
    };
  }

  async detailForStudent(studentId: string, subscriptionId: string) {
    const subscriptions = await this.listForStudent(studentId);
    return subscriptions.find((subscription) => subscription.id === subscriptionId) ?? null;
  }

  updateItem(id: string, data: { status: string }) {
    return prisma.paymentSubscriptionItem.update({ where: { id, subscription: { environment: this.databaseEnvironment } }, data });
  }

  updateSubscription(id: string, data: { status?: string; cancelAtPeriodEnd?: boolean }) {
    return prisma.paymentSubscription.update({ where: { id, environment: this.databaseEnvironment }, data });
  }

  async finalizeCancellation(data: { itemId: string; studentId: string; subscriptionId: string; monitorId: string; actorUserId: string; cancelEntireSubscription: boolean; endsAt: string | null; idempotencyKey?: string }) {
    await prisma.$transaction(async (tx) => {
      const subscription = await tx.paymentSubscription.findFirstOrThrow({ where: { id: data.subscriptionId, environment: this.databaseEnvironment }, select: { orderId: true } });
      const orderLockKey = `payment-order:${subscription.orderId}`;
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${orderLockKey}, 0)) IS NULL`;
      await tx.paymentSubscriptionItem.update({ where: { id: data.itemId, subscriptionId: data.subscriptionId, subscription: { environment: this.databaseEnvironment } }, data: { status: 'CANCEL_PENDING' } });
      if (data.cancelEntireSubscription) {
        await tx.paymentSubscription.update({ where: { id: data.subscriptionId, environment: this.databaseEnvironment }, data: { status: 'CANCEL_PENDING', cancelAtPeriodEnd: true } });
      }
      await tx.paymentAuditEntry.create({
        data: {
          actorUserId: data.actorUserId,
          studentId: data.studentId,
          monitorId: data.monitorId,
          origin: 'STUDENT_APP',
          reason: 'STUDENT_REQUESTED_ITEM_CANCELLATION',
          after: { subscriptionId: data.subscriptionId, itemId: data.itemId, status: 'CANCEL_PENDING', endsAt: data.endsAt },
        },
      });
      if (data.idempotencyKey) {
        const result = await tx.paymentIdempotencyKey.updateMany({
          where: { studentId: data.studentId, operation: 'CANCEL_SUBSCRIPTION_ITEM', key: data.idempotencyKey, state: 'PROVIDER_CONFIRMED' },
          data: { state: 'COMPLETED', resourceId: data.subscriptionId },
        });
        if (result.count !== 1) throw new Error('IDEMPOTENCY_STATE_CONFLICT');
      }
    });
  }

  createAudit(data: { actorUserId: string; studentId: string; subscriptionId: string; monitorId: string; reason: string; endsAt?: string | null }) {
    return prisma.paymentAuditEntry.create({
      data: {
        actorUserId: data.actorUserId,
        studentId: data.studentId,
        monitorId: data.monitorId,
        origin: 'STUDENT_APP',
        reason: data.reason,
        after: { subscriptionId: data.subscriptionId, status: 'CANCEL_PENDING', endsAt: data.endsAt ?? null },
      },
    });
  }

  async listForStudent(studentId: string) {
    const subscriptions = await prisma.paymentSubscription.findMany({
      where: { studentId, environment: this.databaseEnvironment },
      include: {
        items: { include: { monitor: { select: { id: true, name: true } } } },
        charges: { where: { environment: this.databaseEnvironment }, orderBy: { createdAt: 'desc' }, take: 1, include: { splits: { where: observedPaymentSplitWhere } } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return subscriptions.map((subscription) => ({
      id: subscription.id,
      status: subscription.status,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      currentPeriodEnd: subscription.currentPeriodEnd?.toISOString() ?? null,
      nextDueDate: subscription.nextDueDate?.toISOString() ?? null,
      providerSubscriptionId: subscription.providerSubscriptionId,
      items: subscription.items.map((item) => ({
        id: item.id,
        monitorId: item.monitorId,
        monitorName: item.monitor.name,
        status: item.status,
        priceCents: item.priceCentsSnapshot,
      })),
      latestCharge: subscription.charges[0] ? {
        status: subscription.charges[0].status,
        grossCents: subscription.charges[0].grossCents,
        servicePeriodStart: subscription.charges[0].servicePeriodStart?.toISOString() ?? null,
        servicePeriodEnd: subscription.charges[0].servicePeriodEnd?.toISOString() ?? null,
        splits: subscription.charges[0].splits.map((split) => ({ role: split.role, status: split.status, expectedCents: split.expectedCents, settledCents: split.settledCents })),
      } : null,
    }));
  }

  async historyForStudent(studentId: string) {
    const entries = await prisma.paymentAuditEntry.findMany({
      where: { studentId },
      orderBy: { occurredAt: 'desc' },
      take: 100,
      select: { id: true, reason: true, monitorId: true, occurredAt: true, before: true, after: true, monitor: { select: { name: true } } },
    });
    return entries.map((entry) => {
      const after = entry.after && typeof entry.after === 'object' && !Array.isArray(entry.after)
        ? entry.after as Record<string, unknown>
        : {};
      return {
        id: entry.id,
        type: entry.reason.includes('CANCELLATION') ? 'REMOVE' : entry.reason,
        monitorId: entry.monitorId,
        monitorName: entry.monitor?.name ?? null,
        createdAt: entry.occurredAt.toISOString(),
        endsAt: typeof after.endsAt === 'string' ? after.endsAt : null,
        reason: entry.reason,
      };
    });
  }
}
