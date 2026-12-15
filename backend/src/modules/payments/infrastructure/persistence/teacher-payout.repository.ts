import { observedPaymentSplitWhere } from './observed-payment-split.js';
import { prisma } from '../../../../lib/prisma.js';

export class TeacherPayoutRepository {
  async listForTeacher(teacherId: string) {
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const items = await prisma.paymentSubscriptionItem.findMany({
      where: {
        teacherId,
        OR: [
          { status: { in: ['ACTIVE', 'CANCEL_PENDING'] } },
          { status: 'CANCELLED', updatedAt: { gte: startOfMonth } },
        ],
      },
      include: {
        student: { select: { id: true, fullName: true, email: true } },
        monitor: { select: { id: true, name: true } },
        subscription: {
          select: {
            orderId: true,
            order: { select: { billingInterval: true, serviceMonths: true } },
            status: true,
            currentPeriodEnd: true,
            cancelledAt: true,
            charges: { orderBy: { createdAt: 'desc' }, take: 1, include: { splits: { where: observedPaymentSplitWhere } } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    // Combo (curso + monitor) nasce como assinatura do monitor, mas pertence a uma compra de vídeo-curso do tipo COMBO ligada ao mesmo pedido.
    const orderIds = [...new Set(items.map((item) => item.subscription.orderId))];
    const comboPurchases = orderIds.length === 0 ? [] : await prisma.videoCoursePurchase.findMany({
      where: { paymentOrderId: { in: orderIds }, kind: 'COMBO' },
      select: { paymentOrderId: true, courseId: true, grossCents: true, teacherCents: true, billingInterval: true, serviceMonths: true, course: { select: { title: true } } },
    });
    const comboByOrder = new Map(comboPurchases.map((purchase) => [purchase.paymentOrderId, purchase]));
    return items.map((item) => {
      const charge = item.subscription.charges[0];
      const split = charge?.splits.find((candidate) => candidate.role === 'TEACHER');
      const combo = comboByOrder.get(item.subscription.orderId);
      const order = item.subscription.order;
      return {
        id: item.id,
        subscriptionId: item.subscriptionId,
        studentId: item.student.id,
        studentName: item.student.fullName,
        email: item.student.email,
        monitorId: item.monitor.id,
        monitorName: item.monitor.name,
        subscriptionStatus: item.subscription.status,
        itemStatus: item.status,
        kind: combo ? 'COMBO' as const : 'MONITOR' as const,
        courseId: combo?.courseId ?? null,
        courseTitle: combo?.course.title ?? null,
        billingInterval: (combo?.billingInterval ?? order.billingInterval) === 'ANNUAL' ? 'ANNUAL' as const : 'MONTHLY' as const,
        serviceMonths: combo?.serviceMonths ?? order.serviceMonths,
        grossCents: charge?.grossCents ?? combo?.grossCents ?? item.priceCentsSnapshot,
        teacherPercentageSnapshot: item.teacherPercentageSnapshot.toString(),
        // Parte do professor: o split observado; sem split, combo usa o valor da compra (nunca o bruto do combo × % do monitor) e monitor usa bruto × %.
        expectedCents: split?.expectedCents ?? combo?.teacherCents ?? Math.round((charge?.grossCents ?? item.priceCentsSnapshot) * Number(item.teacherPercentageSnapshot) / 100),
        settledCents: split?.settledCents ?? 0,
        splitStatus: split?.status ?? 'PENDING',
        servicePeriodEnd: item.subscription.currentPeriodEnd?.toISOString() ?? null,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
        cancelledAt: item.subscription.cancelledAt?.toISOString() ?? (item.status === 'CANCEL_PENDING' || item.status === 'CANCELLED' ? item.updatedAt.toISOString() : null),
      };
    });
  }
}
