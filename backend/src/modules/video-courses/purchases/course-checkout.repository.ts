import { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import type { HostedCheckoutResult } from '../../payments/domain/ports/payment-provider.port.js';
import type { AsaasEnvironment } from '../../payments/infrastructure/providers/asaas/asaas.config.js';
import { purchaseFingerprint } from './course-purchase.service.js';
import type { CourseCheckoutRepository, CourseIntent, PurchasableCourse } from './course-checkout.use-case.js';
import type { CoursePurchaseStatusReader } from './course-checkout.routes.js';
import type { PurchaseKind } from './course-purchase.pricing.js';

export class PrismaCoursePurchaseStatusReader implements CoursePurchaseStatusReader {
  constructor(private readonly environment: AsaasEnvironment) {}
  async findOwn(userId: string, purchaseId: string) {
    const purchase = await prisma.videoCoursePurchase.findFirst({
      where: { id: purchaseId, environment: this.environment.toUpperCase(), student: { userId } },
      select: { id: true, courseId: true, kind: true, status: true, payments: { where: { status: 'CONFIRMED', grantedAccess: true, periodEnd: { gt: new Date() } }, select: { id: true }, take: 1 } },
    });
    return purchase ? { purchaseId: purchase.id, courseId: purchase.courseId, kind: purchase.kind, status: purchase.status, accessGranted: purchase.status === 'PAID' && purchase.payments.length > 0 } : null;
  }
}

export class PrismaCourseCheckoutRepository implements CourseCheckoutRepository {
  private readonly databaseEnvironment: string;
  constructor(environment: AsaasEnvironment) { this.databaseEnvironment = environment.toUpperCase(); }

  findStudentByUserId(userId: string) { return prisma.student.findUnique({ where: { userId }, select: { id: true, role: true } }); }

  async findPurchasableCourse(courseId: string): Promise<PurchasableCourse | null> {
    const course = await prisma.videoCourse.findFirst({
      where: { id: courseId, status: 'PUBLISHED', hiddenAt: null, priceCents: { gt: 0 }, teacher: { status: { equals: 'active', mode: 'insensitive' } } },  // professor não aprovado não vende (curso nem combo)
      select: {
        id: true, title: true, priceCents: true, comboExtraAnnualCents: true, teacherId: true,
        teacher: { select: { id: true, paymentAccounts: { where: { environment: this.databaseEnvironment }, orderBy: { revision: 'desc' }, take: 1, select: { walletId: true, status: true, generalStatus: true } } } },
        monitor: { select: { id: true, name: true, priceCents: true, status: true, teacherId: true, teacher: { select: { teacherPercentage: true } } } },
      },
    });
    if (!course) return null;
    const monitor = course.monitor && course.monitor.status === 'PUBLISHED'
      ? { id: course.monitor.id, name: course.monitor.name, priceCents: course.monitor.priceCents, teacherId: course.monitor.teacherId, teacherPercentage: course.monitor.teacher.teacherPercentage }
      : null;
    return {
      id: course.id, title: course.title, priceCents: course.priceCents, comboExtraAnnualCents: course.comboExtraAnnualCents, teacherId: course.teacherId,
      teacher: { id: course.teacher.id, currentPaymentAccount: course.teacher.paymentAccounts[0] ?? null }, monitor,
    };
  }

  async hasActiveEnrollment(studentId: string, courseId: string) {
    const now = new Date();
    const row = await prisma.videoCourseEnrollment.findFirst({
      where: { studentId, courseId, status: 'ACTIVE', revokedAt: null, startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] }, select: { id: true },
    });
    return Boolean(row);
  }

  async findIntentByKey(studentId: string, key: string) {
    const p = await prisma.videoCoursePurchase.findUnique({ where: { studentId_idempotencyKey: { studentId, idempotencyKey: key } } });
    if (!p) return null;
    return { fingerprint: p.requestFingerprint, failed: p.status === 'CHECKOUT_CREATION_FAILED', intent: toIntent(p, false) };
  }

  async resetFailed(studentId: string, key: string) {
    // Não apaga nada: libera a chave renomeando a tentativa que falhou.
    const p = await prisma.videoCoursePurchase.findUnique({ where: { studentId_idempotencyKey: { studentId, idempotencyKey: key } }, select: { id: true, status: true } });
    if (p?.status === 'CHECKOUT_CREATION_FAILED') await prisma.videoCoursePurchase.update({ where: { id: p.id }, data: { idempotencyKey: `${key}:failed:${p.id}` } });
  }

  async createIntent(input: Parameters<CourseCheckoutRepository['createIntent']>[0]): Promise<CourseIntent> {
    const { quote, course, kind, interval } = input;
    const environment = this.databaseEnvironment;
    const fingerprint = purchaseFingerprint({ courseId: course.id, kind, interval, billingType: input.billingType });
    try {
      const purchase = await prisma.$transaction(async (tx) => {
        const created = await tx.videoCoursePurchase.create({ data: {
          id: input.purchaseId, studentId: input.studentId, courseId: course.id, monitorId: kind === 'COMBO' ? course.monitor!.id : null, teacherId: course.teacherId,
          environment, kind, billingInterval: interval, serviceMonths: quote.serviceMonths, status: 'PENDING', grossCents: quote.grossCents, teacherCents: quote.teacherCents,
          platformCents: quote.platformCents, splitPercentage: new Prisma.Decimal(quote.splitPercentage), splitWalletId: input.splitWalletId, externalReference: input.purchaseId,
          idempotencyKey: input.idempotencyKey, requestFingerprint: fingerprint, paymentOrderId: kind === 'COMBO' ? input.purchaseId : null,
        } });
        if (kind === 'COMBO') {
          // O acesso ao monitor do combo passa pelo MESMO fluxo da compra de monitor (pedido/assinatura/projeção de acesso, estorno, renovação, dono por ambiente).
          const monitor = course.monitor!;
          await tx.paymentOrder.create({ data: {
            id: input.purchaseId, studentId: input.studentId, environment, status: 'PENDING', grossCents: quote.grossCents, currency: 'BRL', externalReference: input.purchaseId,
            requestFingerprint: fingerprint, billingInterval: interval, serviceMonths: quote.serviceMonths, splitPolicy: input.splitWalletId ? 'TEACHER_ELIGIBLE' : 'NONE',
            items: { create: { monitorId: monitor.id, teacherId: course.teacherId, descriptionSnapshot: `${course.title} + ${monitor.name}`, priceCentsSnapshot: quote.grossCents, teacherPercentageSnapshot: new Prisma.Decimal(quote.splitPercentage), quantity: 1 } },
            subscription: { create: { studentId: input.studentId, environment, status: 'PENDING', items: { create: { studentId: input.studentId, monitorId: monitor.id, teacherId: course.teacherId, priceCentsSnapshot: quote.grossCents, teacherPercentageSnapshot: new Prisma.Decimal(quote.splitPercentage), status: 'PENDING' } } } },
          } });
        }
        return created;
      });
      return toIntent(purchase, false);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') { // corrida na mesma chave: devolve a existente
        const again = await prisma.videoCoursePurchase.findUnique({ where: { studentId_idempotencyKey: { studentId: input.studentId, idempotencyKey: input.idempotencyKey } } });
        if (again) return toIntent(again, true);
      }
      throw error;
    }
  }

  async saveCheckout(purchaseId: string, checkout: HostedCheckoutResult): Promise<CourseIntent> {
    const saved = await prisma.$transaction(async (tx) => {
      const purchase = await tx.videoCoursePurchase.update({ where: { id: purchaseId }, data: { providerCheckoutId: checkout.providerCheckoutId, checkoutUrl: checkout.checkoutUrl } });
      if (purchase.paymentOrderId) await tx.paymentCheckout.create({ data: { orderId: purchase.paymentOrderId, environment: this.databaseEnvironment, providerCheckoutId: checkout.providerCheckoutId, checkoutUrl: checkout.checkoutUrl, externalReference: purchase.externalReference, status: 'PENDING', expiresAt: checkout.expiresAt } });
      return purchase;
    });
    return { ...toIntent(saved, false), expiresAt: checkout.expiresAt };
  }

  async markCheckoutCreationFailed(purchaseId: string, message: string) {
    const purchase = await prisma.videoCoursePurchase.update({ where: { id: purchaseId }, data: { status: 'CHECKOUT_CREATION_FAILED' } });
    if (purchase.paymentOrderId) await prisma.paymentOrder.updateMany({ where: { id: purchase.paymentOrderId }, data: { status: 'CHECKOUT_CREATION_FAILED' } });
    await prisma.paymentAuditEntry.create({ data: { origin: 'VIDEO_COURSE_CHECKOUT', reason: 'CHECKOUT_CREATION_FAILED', before: {}, after: { purchaseId, message: message.slice(0, 500) } } });
  }
}

function toIntent(p: { id: string; status: string; kind: string; grossCents: number; checkoutUrl: string | null }, reused: boolean): CourseIntent {
  return { purchaseId: p.id, status: p.status, kind: p.kind as PurchaseKind, amountCents: p.grossCents, checkoutUrl: p.checkoutUrl, expiresAt: null, reused };
}
