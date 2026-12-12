import { quoteGrossPricing, requireGrossPrice } from '../../domain/gross-pricing.js';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../../../lib/prisma.js';
import { legacyStudentSubscriptionEnvironmentFilter } from '../../../access/infrastructure/legacy-access-environment.js';
import type { HostedCheckoutResult } from '../../domain/ports/payment-provider.port.js';
import { calculateAnnualPriceCents } from '../../domain/annual-plan-price.js';
import { CheckoutAlreadyActiveError, CheckoutIdempotencyKeyReusedError, CheckoutPendingError } from '../../domain/checkout-idempotency.js';
import { resolveCheckoutPayout } from '../../domain/checkout-payout.js';
import type { AsaasEnvironment } from '../providers/asaas/asaas.config.js';
import { legacyPaidAccessItemWhere, lockAccessProjection, paidAccessItemWhere } from './payment-access-projection.js';
import { env } from '../../../../config/env.js';

const CHECKOUT_OPERATION = 'CREATE_CHECKOUT';

export type CheckoutStudent = { id: string; role: string };
export type CheckoutMonitor = {
  id: string;
  name: string;
  priceCents: number;
  teacher: {
    id: string;
    teacherPercentage: Prisma.Decimal;
    currentPaymentAccount: { walletId: string | null; status: string; generalStatus: string | null } | null;
    referralReceived: { indicatorTeacherId: string; percentage: Prisma.Decimal; status: string } | null;
  };
};

export type CheckoutIntent = {
  order: { id: string; subscriptionId: string; status: string; amountCents: number };
  checkout: { checkoutUrl: string | null; expiresAt: Date | null } | null;
  payout: { walletId: string | null; percentage: string };
};

export interface CreateCheckoutRepository {
  findStudentByUserId(userId: string): Promise<CheckoutStudent | null>;
  findPublishedMonitor(monitorId: string): Promise<CheckoutMonitor | null>;
  hasActiveSubscription(studentId: string, monitorId: string): Promise<boolean>;
  findIdempotency(studentId: string, key: string): Promise<{ requestFingerprint: string; state: string; splitPolicy?: string; order: CheckoutIntent['order'] | null; checkout: CheckoutIntent['checkout'] | null } | null>;
  resetFailedIdempotency(studentId: string, key: string): Promise<void>;
  createIntent(input: { studentId: string; monitor: CheckoutMonitor; interval: 'MONTHLY' | 'ANNUAL'; idempotencyKey: string; requestFingerprint: string }): Promise<CheckoutIntent>;
  saveCheckout(orderId: string, checkout: HostedCheckoutResult): Promise<CheckoutIntent>;
  markCheckoutCreationFailed(orderId: string, message: string): Promise<void>;
}

export class PaymentCheckoutRepository implements CreateCheckoutRepository {
  private readonly databaseEnvironment: string;
  private readonly operation: string;

  constructor(private readonly environment: AsaasEnvironment = env.ASAAS_ENV) {
    this.databaseEnvironment = environment.toUpperCase();
    // A chave atual inclui o ambiente sem alterar o schema nem invalidar tentativas antigas.
    this.operation = `${CHECKOUT_OPERATION}:${this.databaseEnvironment}`;
  }

  findStudentByUserId(userId: string) {
    return prisma.student.findUnique({ where: { userId }, select: { id: true, role: true } });
  }

  findPublishedMonitor(monitorId: string) {
    const monitor = prisma.monitor.findFirst({
      where: { id: monitorId, status: 'PUBLISHED' },
      select: {
        id: true,
        name: true,
        priceCents: true,
        teacher: {
          select: {
            id: true,
            teacherPercentage: true,
            paymentAccounts: {
              where: { environment: this.databaseEnvironment },
              orderBy: { revision: 'desc' },
              take: 1,
              select: { walletId: true, status: true, generalStatus: true },
            },
            referralReceived: { select: { indicatorTeacherId: true, percentage: true, status: true } },
          },
        },
      },
    });
    return monitor.then((result) => result && {
      ...result,
      teacher: {
        ...result.teacher,
        currentPaymentAccount: result.teacher.paymentAccounts[0] ?? null,
      },
    });
  }

  async hasActiveSubscription(studentId: string, monitorId: string, client: Prisma.TransactionClient = prisma) {
    const now = new Date();
    const [payment, legacy, billing] = await Promise.all([
      client.paymentSubscriptionItem.findFirst({ where: paidAccessItemWhere(studentId, monitorId, this.databaseEnvironment, now), select: { id: true } }),
      client.studentSubscription.findFirst({
        where: {
          studentId, monitorId, status: 'active', startsAt: { lte: now },
          ...legacyStudentSubscriptionEnvironmentFilter(this.databaseEnvironment),
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        select: { id: true },
      }),
      this.environment === 'production' ? client.billingSubscriptionItem.findFirst({
        where: legacyPaidAccessItemWhere(studentId, monitorId, now),
        select: { id: true },
      }) : null,
    ]);
    return Boolean(payment || legacy || billing);
  }

  async findIdempotency(studentId: string, key: string) {
    const records = await prisma.paymentIdempotencyKey.findMany({
      where: { studentId, operation: { in: [this.operation, CHECKOUT_OPERATION] }, key },
      select: { requestFingerprint: true, resourceId: true, state: true, operation: true },
    });
    const record = records.find((candidate) => candidate.operation === this.operation)
      ?? records.find((candidate) => candidate.operation === CHECKOUT_OPERATION);
    if (!record) return null;
    const order = record.resourceId ? await this.findOrder(record.resourceId) : null;
    if (!order && record.operation === CHECKOUT_OPERATION) return null;
    return { requestFingerprint: record.requestFingerprint, state: record.state, splitPolicy: order?.splitPolicy, order: order?.order ?? null, checkout: order?.checkout ?? null };
  }

  async resetFailedIdempotency(studentId: string, key: string) {
    await prisma.paymentIdempotencyKey.deleteMany({ where: { studentId, operation: this.operation, key, state: 'FAILED' } });
    // Linhas legadas compartilham a chave entre ambientes. Não removê-las no reset.
  }

  async createIntent(input: { studentId: string; monitor: CheckoutMonitor; interval: 'MONTHLY' | 'ANNUAL'; idempotencyKey: string; requestFingerprint: string }) {
    const amountCents = input.interval === 'ANNUAL' ? calculateAnnualPriceCents(input.monitor.priceCents) : input.monitor.priceCents;
    if (!amountCents || amountCents <= 0) throw new Error('ANNUAL_PLAN_UNAVAILABLE');
    requireGrossPrice(quoteGrossPricing({ type: 'MONITOR', priceCents: input.monitor.priceCents, monitorTeacherPercentage: input.monitor.teacher.teacherPercentage.toString() }));
    const serviceMonths = input.interval === 'ANNUAL' ? 12 : 1;
    const referral = input.monitor.teacher.referralReceived?.status === 'ACTIVE' ? input.monitor.teacher.referralReceived : null;
    const orderId = randomUUID();
    const referralPercentage = referral ? new Prisma.Decimal(referral.percentage).toFixed(4) : '0.0000';
    const environment = this.databaseEnvironment;
    const { order: created, payout } = await prisma.$transaction(async (tx) => {
      const account = this.environment === 'production'
        ? await tx.paymentAccount.findFirst({
          where: { teacherId: input.monitor.teacher.id, environment },
          orderBy: { revision: 'desc' },
          select: { walletId: true, status: true, generalStatus: true },
        })
        : input.monitor.teacher.currentPaymentAccount;
      const payout = resolveCheckoutPayout({ ...input.monitor.teacher, currentPaymentAccount: account }, this.environment);
      const scope = { studentId: input.studentId, operation: this.operation, key: input.idempotencyKey };
      // Reserve the key before writing the order or contacting the provider.
      const reservation = await tx.paymentIdempotencyKey.createMany({
        data: { ...scope, requestFingerprint: input.requestFingerprint, resourceId: orderId, state: 'IN_PROGRESS' },
        skipDuplicates: true,
      });
      if (!reservation.count) {
        const existing = await tx.paymentIdempotencyKey.findUniqueOrThrow({
          where: { studentId_operation_key: scope },
          select: { requestFingerprint: true },
        });
        if (existing.requestFingerprint !== input.requestFingerprint) throw new CheckoutIdempotencyKeyReusedError();
        throw new CheckoutPendingError();
      }

      await lockAccessProjection(tx, input.studentId, input.monitor.id);
      if (await this.hasActiveSubscription(input.studentId, input.monitor.id, tx)) throw new CheckoutAlreadyActiveError();

      const order = await tx.paymentOrder.create({
        data: {
          id: orderId,
          studentId: input.studentId,
          environment,
          status: 'PENDING',
          grossCents: amountCents,
          currency: 'BRL',
          externalReference: orderId,
          requestFingerprint: input.requestFingerprint,
          billingInterval: input.interval,
          serviceMonths,
          splitPolicy: payout.walletId ? 'TEACHER_ELIGIBLE' : 'NONE',
          items: {
            create: {
              monitorId: input.monitor.id,
              teacherId: input.monitor.teacher.id,
              descriptionSnapshot: input.monitor.name,
              priceCentsSnapshot: amountCents,
              teacherPercentageSnapshot: payout.percentage,
              referrerTeacherIdSnapshot: referral?.indicatorTeacherId ?? null,
              referralPercentageSnapshot: referralPercentage,
              quantity: 1,
            },
          },
          subscription: {
            create: {
              studentId: input.studentId,
              environment,
              status: 'PENDING',
              items: {
                create: {
                  studentId: input.studentId,
                  monitorId: input.monitor.id,
                  teacherId: input.monitor.teacher.id,
                  priceCentsSnapshot: amountCents,
                  teacherPercentageSnapshot: payout.percentage,
                  referrerTeacherIdSnapshot: referral?.indicatorTeacherId ?? null,
                  referralPercentageSnapshot: referralPercentage,
                  status: 'PENDING',
                },
              },
            },
          },
        },
        select: { id: true, status: true, grossCents: true, subscription: { select: { id: true } } },
      });
      return { order, payout };
    });
    return { order: { id: created.id, subscriptionId: created.subscription!.id, status: created.status, amountCents: created.grossCents }, checkout: null, payout };
  }

  async saveCheckout(orderId: string, checkout: HostedCheckoutResult) {
    const saved = await prisma.$transaction(async (tx) => {
      const record = await tx.paymentCheckout.create({ data: { orderId, environment: this.databaseEnvironment, providerCheckoutId: checkout.providerCheckoutId, checkoutUrl: checkout.checkoutUrl, externalReference: orderId, status: 'PENDING', expiresAt: checkout.expiresAt }, select: { checkoutUrl: true, expiresAt: true } });
      await tx.paymentIdempotencyKey.updateMany({ where: { resourceId: orderId, operation: this.operation }, data: { state: 'COMPLETED' } });
      const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id: orderId, environment: this.databaseEnvironment }, select: { id: true, status: true, grossCents: true, subscription: { select: { id: true } } } });
      return { order, checkout: record };
    });
    return { order: { id: saved.order.id, subscriptionId: saved.order.subscription!.id, status: saved.order.status, amountCents: saved.order.grossCents }, checkout: saved.checkout, payout: { walletId: null, percentage: '0.0000' } };
  }

  async markCheckoutCreationFailed(orderId: string, message: string) {
    await prisma.$transaction([
      prisma.paymentOrder.update({ where: { id: orderId, environment: this.databaseEnvironment }, data: { status: 'CHECKOUT_CREATION_FAILED' } }),
      prisma.paymentIdempotencyKey.updateMany({ where: { resourceId: orderId, operation: this.operation }, data: { state: 'FAILED' } }),
      prisma.paymentAuditEntry.create({ data: { origin: 'ASAAS_CHECKOUT', reason: 'CHECKOUT_CREATION_FAILED', studentId: undefined, before: {}, after: { orderId, message: message.slice(0, 500) } } }),
    ]);
  }

  private async findOrder(orderId: string) {
    const order = await prisma.paymentOrder.findUnique({ where: { id: orderId, environment: this.databaseEnvironment }, select: { id: true, status: true, grossCents: true, splitPolicy: true, subscription: { select: { id: true } }, checkouts: { where: { environment: this.databaseEnvironment }, orderBy: { attempt: 'desc' }, take: 1, select: { environment: true, checkoutUrl: true, providerCheckoutId: true, expiresAt: true } } } });
    if (!order || !order.subscription) return null;
    const checkout = order.checkouts[0];
    return {
      splitPolicy: order.splitPolicy,
      order: { id: order.id, subscriptionId: order.subscription.id, status: order.status, amountCents: order.grossCents },
      checkout: checkout ? {
        checkoutUrl: checkout.checkoutUrl ?? (checkout.providerCheckoutId ? buildAsaasCheckoutUrl(checkout.environment, checkout.providerCheckoutId) : null),
        expiresAt: checkout.expiresAt,
      } : null,
    };
  }
}

function buildAsaasCheckoutUrl(environment: string, checkoutId: string) {
  const origin = environment.toUpperCase() === 'SANDBOX' ? 'https://sandbox.asaas.com' : 'https://asaas.com';
  return `${origin}/checkoutSession/show/${encodeURIComponent(checkoutId)}`;
}
