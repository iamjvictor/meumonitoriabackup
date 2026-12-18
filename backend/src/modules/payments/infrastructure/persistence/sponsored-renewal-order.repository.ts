import { randomUUID } from 'node:crypto';
import { prisma } from '../../../../lib/prisma.js';
import { SponsoredBatchValidationError } from '../../application/commands/create-sponsored-seat-batch.use-case.js';
import type { SponsoredRenewalOrderRepository } from '../../application/commands/create-sponsored-renewal-order.use-case.js';
import type { HostedCheckoutResult } from '../../domain/ports/payment-provider.port.js';
import type { RenewalProductKind } from '../../domain/sponsored-renewal-quote.js';

function productKey(kind: RenewalProductKind, id: string) {
  return kind === 'COURSE' ? { courseId: id, monitorId: null } : { monitorId: id, courseId: null };
}

export class PrismaSponsoredRenewalOrderRepository implements SponsoredRenewalOrderRepository {
  async findCurrentEnds(kind: RenewalProductKind, productId: string, emails: string[], environment: string, now: Date) {
    if (!emails.length) return new Map<string, Date>();
    const seats = await prisma.sponsoredSeat.findMany({
      where: {
        emailNormalized: { in: emails },
        status: { in: ['ACTIVE', 'PAID_UNCLAIMED'] },
        endsAt: { gt: now },
        batch: { ...(kind === 'COURSE' ? { courseId: productId } : { monitorId: productId }), environment },
      },
      distinct: ['emailNormalized'],
      orderBy: [{ emailNormalized: 'asc' }, { endsAt: 'desc' }],
      select: { emailNormalized: true, endsAt: true },
    });
    return new Map(seats.flatMap((seat) => seat.endsAt ? [[seat.emailNormalized, seat.endsAt] as const] : []));
  }

  async findOrderByIdempotency(teacherId: string, idempotencyKey: string, environment: string) {
    const order = await prisma.sponsoredRenewalOrder.findUnique({
      where: { teacherId_idempotencyKey: { teacherId, idempotencyKey }, environment },
      select: { id: true, requestFingerprint: true, totalAmountCents: true, status: true, checkoutUrl: true, checkoutExpiresAt: true },
    });
    return order ? {
      fingerprint: order.requestFingerprint,
      order: { id: order.id, totalAmountCents: order.totalAmountCents, status: order.status, checkoutUrl: order.checkoutUrl, expiresAt: order.checkoutExpiresAt },
    } : null;
  }

  async createPendingOrder(input: Parameters<SponsoredRenewalOrderRepository['createPendingOrder']>[0]) {
    const orderId = randomUUID();
    return prisma.$transaction(async (transaction) => {
      for (const batch of input.batches) {
        if (!batch.classId) continue;
        const product = productKey(batch.kind, batch.productId);
        const classes = await transaction.$queryRaw<Array<{ archived_at: Date | null }>>`SELECT archived_at FROM monitor_classes WHERE id = ${batch.classId}::uuid AND monitor_id IS NOT DISTINCT FROM ${product.monitorId}::uuid AND course_id IS NOT DISTINCT FROM ${product.courseId}::uuid FOR UPDATE`;
        if (!classes[0] || classes[0].archived_at !== null) throw new SponsoredBatchValidationError('CLASS_NOT_AVAILABLE');
      }
      await transaction.sponsoredRenewalOrder.create({
        data: {
          id: orderId,
          teacherId: input.teacherId,
          environment: input.environment,
          billingInterval: input.interval,
          billingType: input.billingType,
          serviceMonths: input.serviceMonths,
          status: 'PENDING',
          totalAmountCents: input.totalAmountCents,
          externalReference: orderId,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: input.requestFingerprint,
        },
      });
      for (const [index, batch] of input.batches.entries()) {
        const batchId = randomUUID();
        const product = productKey(batch.kind, batch.productId);
        await transaction.sponsoredSeatBatch.create({
          data: {
            id: batchId,
            teacherId: input.teacherId,
            ...(product.courseId ? { courseId: product.courseId } : { monitorId: product.monitorId! }),
            classId: batch.classId,
            renewalOrderId: orderId,
            environment: input.environment,
            billingInterval: input.interval,
            billingType: input.billingType,
            serviceMonths: batch.serviceMonths,
            status: 'PENDING',
            seatCount: batch.emails.length,
            grossPriceCents: batch.grossPriceCents,
            platformAmountCents: batch.platformAmountCents,
            teacherPercentage: batch.teacherPercentage,
            totalAmountCents: batch.totalAmountCents,
            externalReference: batchId,
            idempotencyKey: `renewal:${orderId}:${index}`,
            requestFingerprint: batch.requestFingerprint,
            seats: { create: batch.emails.map((emailNormalized) => ({ emailNormalized, status: 'PENDING_PAYMENT' })) },
          },
        });
      }
      return { id: orderId, externalReference: orderId };
    });
  }

  async saveCheckout(orderId: string, checkout: HostedCheckoutResult) {
    await prisma.sponsoredRenewalOrder.update({
      where: { id: orderId },
      data: { providerCheckoutId: checkout.providerCheckoutId, checkoutUrl: checkout.checkoutUrl, checkoutExpiresAt: checkout.expiresAt },
    });
  }

  async markCheckoutCreationFailed(orderId: string, message: string) {
    await prisma.$transaction([
      prisma.sponsoredRenewalOrder.update({ where: { id: orderId }, data: { status: 'CHECKOUT_CREATION_FAILED' } }),
      prisma.sponsoredSeatBatch.updateMany({ where: { renewalOrderId: orderId, paidAt: null }, data: { status: 'CHECKOUT_CREATION_FAILED' } }),
    ]);
    console.error('Falha ao criar checkout do pedido de renovação patrocinada', { event: 'payments.sponsored_renewal_checkout_failed', orderId, errorMessage: message.slice(0, 300) });
  }
}
