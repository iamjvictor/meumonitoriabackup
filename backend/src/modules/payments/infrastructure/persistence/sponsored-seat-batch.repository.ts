import { randomUUID } from 'node:crypto';
import { prisma } from '../../../../lib/prisma.js';
import { sponsoredEnvironment, SponsoredBatchValidationError, type SponsoredSeatBatchRepository, type SponsoredProductKind } from '../../application/commands/create-sponsored-seat-batch.use-case.js';
import type { HostedCheckoutResult } from '../../domain/ports/payment-provider.port.js';

const recurringBatch = {
  billingInterval: 'MONTHLY',
  billingType: 'CREDIT_CARD',
  providerSubscriptionId: { not: null },
  cancelAtPeriodEnd: false,
  status: { in: ['ACTIVE', 'PAST_DUE'] },
};

export class PrismaSponsoredSeatBatchRepository implements SponsoredSeatBatchRepository {
  async hasRecurringBeneficiaries(productId: string, emails: string[], environment: string, kind: SponsoredProductKind = 'MONITOR') {
    return Boolean(await prisma.sponsoredSeat.findFirst({
      where: {
        emailNormalized: { in: emails },
        status: { not: 'REVOKED' },
        batch: { ...recurringBatch, ...productKey(kind, productId), environment },
      },
      select: { id: true },
    }));
  }

  async findActiveClass(teacherUserId: string, productId: string, classId: string, kind: SponsoredProductKind = 'MONITOR') {
    const owner = { teacher: { userId: teacherUserId } };
    const product = kind === 'COURSE' ? { course: { ...owner, id: productId } } : { monitor: { ...owner, id: productId } };
    return Boolean(await prisma.monitorClass.findFirst({ where: { id: classId, archivedAt: null, ...product }, select: { id: true } }));
  }

  async listCoursesForTeacher(teacherUserId: string) {
    const courses = await prisma.videoCourse.findMany({
      where: { teacher: { userId: teacherUserId } },
      orderBy: { title: 'asc' },
      select: { id: true, title: true, status: true, hiddenAt: true, teacher: { select: { status: true } } },
    });
    return courses.map((course) => ({
      id: course.id, name: course.title, status: course.status, eligible: courseCanBeSponsored(course), kind: 'COURSE' as const,
    }));
  }

  async findTeacherCourse(teacherUserId: string, courseId: string) {
    const row = await prisma.videoCourse.findFirst({
      where: { id: courseId, teacher: { userId: teacherUserId } },
      select: { id: true, title: true, status: true, hiddenAt: true, priceCents: true, teacherId: true, teacher: { select: { status: true } } },
    });
    return row && courseCanBeSponsored(row)
      ? { teacherId: row.teacherId, teacherPercentage: 70, monitor: { id: row.id, name: row.title, status: row.status, priceCents: row.priceCents } }
      : null;
  }

  async findTeacherMonitor(teacherUserId: string, monitorId: string) {
    const row = await prisma.monitor.findFirst({
      where: { id: monitorId, status: 'PUBLISHED', teacher: { userId: teacherUserId } },
      select: { id: true, name: true, status: true, priceCents: true, teacher: { select: { id: true, teacherPercentage: true } } },
    });
    if (!row) return null;
    return { teacherId: row.teacher.id, teacherPercentage: row.teacher.teacherPercentage.toString(), monitor: row };
  }

  async findBatchByIdempotency(teacherId: string, idempotencyKey: string) {
    const batch = await prisma.sponsoredSeatBatch.findUnique({
      where: { teacherId_idempotencyKey: { teacherId, idempotencyKey }, environment: sponsoredEnvironment() },
      select: { id: true, requestFingerprint: true, totalAmountCents: true, status: true, checkoutUrl: true, checkoutExpiresAt: true },
    });
    return batch ? {
      fingerprint: batch.requestFingerprint,
      batch: { id: batch.id, amountCents: batch.totalAmountCents, status: batch.status, checkoutUrl: batch.checkoutUrl, expiresAt: batch.checkoutExpiresAt },
    } : null;
  }

  async createPendingBatch(input: Parameters<SponsoredSeatBatchRepository['createPendingBatch']>[0]) {
    const id = randomUUID();
    const product = productKey(input.kind ?? 'MONITOR', input.monitor.id);
    return prisma.$transaction(async (transaction) => {
      if (input.classId) {
        const classes = await transaction.$queryRaw<Array<{ archived_at: Date | null }>>`SELECT archived_at FROM monitor_classes WHERE id = ${input.classId}::uuid AND monitor_id IS NOT DISTINCT FROM ${product.monitorId ?? null}::uuid AND course_id IS NOT DISTINCT FROM ${product.courseId ?? null}::uuid FOR UPDATE`;
        if (!classes[0] || classes[0].archived_at !== null) throw new SponsoredBatchValidationError('CLASS_NOT_AVAILABLE');
      }
      await transaction.sponsoredSeatBatch.create({
        data: {
          id,
          teacherId: input.teacherId,
          ...product,
          environment: input.environment,
          billingInterval: input.interval,
          billingType: input.billingType,
          serviceMonths: input.serviceMonths,
          status: 'PENDING',
          seatCount: input.beneficiaryEmails.length,
          grossPriceCents: input.grossPriceCents,
          platformAmountCents: input.platformAmountCents,
          teacherPercentage: input.teacherPercentage,
          totalAmountCents: input.totalAmountCents,
          externalReference: id,
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: input.requestFingerprint,
          classId: input.classId,
          seats: { create: input.beneficiaryEmails.map((emailNormalized) => ({ emailNormalized, status: 'PENDING_PAYMENT' })) },
        },
        select: { id: true, externalReference: true },
      });
      return { id, externalReference: id };
    });
  }

  async saveCheckout(batchId: string, checkout: HostedCheckoutResult) {
    await prisma.sponsoredSeatBatch.update({ where: { id: batchId }, data: { providerCheckoutId: checkout.providerCheckoutId, checkoutUrl: checkout.checkoutUrl, checkoutExpiresAt: checkout.expiresAt } });
  }

  async markCheckoutCreationFailed(batchId: string, message: string) {
    await prisma.sponsoredSeatBatch.update({ where: { id: batchId }, data: { status: 'CHECKOUT_CREATION_FAILED' } });
    console.error('Falha ao criar checkout do lote patrocinado', { event: 'payments.sponsored_batch_checkout_failed', batchId, errorMessage: message.slice(0, 300) });
  }

  async findBatchForEditing(teacherUserId: string, batchId: string) {
    const batch = await prisma.sponsoredSeatBatch.findFirst({ where: { id: batchId, environment: sponsoredEnvironment(), teacher: { userId: teacherUserId }, renewalOrderId: null }, select: { id: true, monitorId: true, courseId: true, classId: true, billingInterval: true, billingType: true, status: true, providerCheckoutId: true, paidAt: true } });
    return batch ? { id: batch.id, monitorId: batch.monitorId, courseId: batch.courseId, classId: batch.classId, interval: batch.billingInterval as 'MONTHLY' | 'ANNUAL', billingType: batch.billingType as 'PIX' | 'CREDIT_CARD', status: batch.status, providerCheckoutId: batch.providerCheckoutId, paidAt: batch.paidAt } : null;
  }

  async replacePendingBatch(input: Parameters<SponsoredSeatBatchRepository['replacePendingBatch']>[0]) {
    return prisma.$transaction(async (transaction) => {
      if (input.classId) {
        const classes = await transaction.$queryRaw<Array<{ archived_at: Date | null }>>`SELECT archived_at FROM monitor_classes WHERE id = ${input.classId}::uuid FOR UPDATE`;
        if (!classes[0] || classes[0].archived_at !== null) return false;
      }
      const updated = await transaction.sponsoredSeatBatch.updateMany({
        where: { id: input.batchId, paidAt: null, status: { in: ['PENDING', 'CHECKOUT_PENDING', 'CANCELED', 'CANCELLED', 'EXPIRED', 'CHECKOUT_CREATION_FAILED'] }, providerCheckoutId: input.previousCheckoutId },
        data: { seatCount: input.emails.length, classId: input.classId ?? null, grossPriceCents: input.grossPriceCents, platformAmountCents: input.platformAmountCents, totalAmountCents: input.totalAmountCents, teacherPercentage: input.teacherPercentage, requestFingerprint: input.fingerprint, providerCheckoutId: input.checkout.providerCheckoutId, checkoutUrl: input.checkout.checkoutUrl, checkoutExpiresAt: input.checkout.expiresAt, status: 'PENDING' },
      });
      if (!updated.count) return false;
      await transaction.sponsoredSeat.deleteMany({ where: { batchId: input.batchId, status: 'PENDING_PAYMENT', studentId: null } });
      await transaction.sponsoredSeat.createMany({ data: input.emails.map((emailNormalized) => ({ batchId: input.batchId, emailNormalized, status: 'PENDING_PAYMENT' })) });
      return true;
    });
  }

  async markEditedCheckoutFailed(batchId: string, previousCheckoutId: string | null) {
    await prisma.sponsoredSeatBatch.updateMany({ where: { id: batchId, paidAt: null, providerCheckoutId: previousCheckoutId, status: { in: ['PENDING', 'CHECKOUT_PENDING', 'CANCELED', 'CANCELLED', 'EXPIRED'] } }, data: { status: 'CHECKOUT_CREATION_FAILED', providerCheckoutId: null, checkoutUrl: null, checkoutExpiresAt: null } });
  }

  async listForTeacher(teacherUserId: string) {
    const teacher = await prisma.teacher.findUnique({ where: { userId: teacherUserId }, select: { id: true } });
    if (!teacher) return [];
    const batches = await prisma.sponsoredSeatBatch.findMany({
      where: { teacherId: teacher.id, environment: sponsoredEnvironment() },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, monitorId: true, courseId: true, renewalOrderId: true, billingInterval: true, billingType: true, serviceMonths: true, status: true, seatCount: true, paidAt: true,
        grossPriceCents: true, platformAmountCents: true, totalAmountCents: true,
        currentPeriodStart: true, currentPeriodEnd: true, cancelAtPeriodEnd: true, checkoutUrl: true,
        environment: true, providerSubscriptionId: true,
        createdAt: true, monitor: { select: { name: true } }, course: { select: { title: true } },
        seats: { orderBy: { createdAt: 'asc' }, select: { id: true, emailNormalized: true, status: true, startsAt: true, endsAt: true, student: { select: { fullName: true } }, batch: { select: { classId: true, class: { select: { name: true } }, courseClass: { select: { name: true } } } } } },
        // Query memberships separately: a seat can occur in multiple batches,
        // while its current organization is unique per monitor + email.
      },
    });
    const memberships = await prisma.monitorClassMember.findMany({
      where: {
        OR: [
          { monitorId: { in: batches.flatMap((batch) => batch.monitorId ? [batch.monitorId] : []) } },
          { courseId: { in: batches.flatMap((batch) => batch.courseId ? [batch.courseId] : []) } },
        ],
        emailNormalized: { in: [...new Set(batches.flatMap((batch) => batch.seats.map((seat) => seat.emailNormalized)))] },
      },
      select: { monitorId: true, courseId: true, emailNormalized: true, classId: true, class: { select: { name: true } }, courseClass: { select: { name: true } } },
    });
    const membershipByKey = new Map(memberships.map((membership) => [`${membership.courseId ?? membership.monitorId}:${membership.emailNormalized}`, membership]));
    const environment = sponsoredEnvironment();
    return batches.map((batch) => ({
      id: batch.id,
      monitorId: batch.monitorId,
      ...(batch.courseId ? { courseId: batch.courseId } : {}),
      ...(batch.renewalOrderId ? { renewalOrderId: batch.renewalOrderId } : {}),
      monitorName: batch.course?.title ?? batch.monitor?.name,
      interval: batch.billingInterval,
      billingType: batch.billingType,
      serviceMonths: batch.serviceMonths,
      status: batch.status,
      seatCount: batch.seatCount,
      grossPriceCents: batch.grossPriceCents,
      platformAmountCents: batch.platformAmountCents,
      totalAmountCents: batch.totalAmountCents,
      currentPeriodStart: batch.currentPeriodStart,
      currentPeriodEnd: batch.currentPeriodEnd,
      cancelAtPeriodEnd: batch.cancelAtPeriodEnd,
      hasRecurringBilling: batch.environment === environment &&
        batch.billingInterval === recurringBatch.billingInterval &&
        batch.billingType === recurringBatch.billingType &&
        Boolean(batch.providerSubscriptionId) &&
        !batch.cancelAtPeriodEnd &&
        recurringBatch.status.in.includes(batch.status),
      checkoutUrl: batch.checkoutUrl,
      createdAt: batch.createdAt,
      seats: batch.seats.map((seat) => {
        const membership = membershipByKey.get(`${batch.courseId ?? batch.monitorId}:${seat.emailNormalized}`);
        const useBatchTarget = !membership && (seat.status === 'PENDING_PAYMENT' || batch.paidAt === null);
        return { id: seat.id, email: seat.emailNormalized, status: seat.status, startsAt: seat.startsAt, endsAt: seat.endsAt, studentName: seat.student?.fullName ?? null, classId: membership?.classId ?? (useBatchTarget ? seat.batch.classId : null), className: membership?.courseClass?.name ?? membership?.class?.name ?? (useBatchTarget ? seat.batch.courseClass?.name ?? seat.batch.class?.name ?? null : null) };
      }),
    }));
  }

  async findBatchForTeacher(teacherUserId: string, batchId: string) {
    return prisma.sponsoredSeatBatch.findFirst({
      where: { id: batchId, environment: sponsoredEnvironment(), teacher: { userId: teacherUserId } },
      select: { id: true, billingInterval: true, status: true, providerSubscriptionId: true, currentPeriodEnd: true },
    }).then((batch) => batch && ({ id: batch.id, interval: batch.billingInterval, status: batch.status, providerSubscriptionId: batch.providerSubscriptionId, currentPeriodEnd: batch.currentPeriodEnd }));
  }

  async markCancelAtPeriodEnd(batchId: string) {
    await prisma.sponsoredSeatBatch.update({ where: { id: batchId }, data: { cancelAtPeriodEnd: true, status: 'CANCEL_PENDING' } });
  }
}

function productKey(kind: SponsoredProductKind, id: string) {
  return kind === 'COURSE' ? { courseId: id } : { monitorId: id };
}

function courseCanBeSponsored(course: { status: string; hiddenAt: Date | null; teacher: { status: string } }) {
  return course.status === 'PUBLISHED' && !course.hiddenAt && course.teacher.status.toLowerCase() === 'active';
}
