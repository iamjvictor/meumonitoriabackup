import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { prisma } from '../../../lib/prisma.js';
import { TeacherPayoutService } from '../application/services/teacher-payout.service.js';
import { TeacherPayoutRepository } from '../infrastructure/persistence/teacher-payout.repository.js';

const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = Boolean(databaseUrl && databaseUrl === process.env.DATABASE_URL && databaseUrl.includes('mm_asaas_flow_test'));
after(() => prisma.$disconnect());

test('painel do professor: monitor/combo × mensal/anual com valores exatos em centavos; anual ÷ 12 só com a parte do professor (split)', { skip: !canRun, timeout: 60_000 }, async () => {
  const id = randomUUID().slice(0, 8);
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), email: `t-${id}@example.test`, fullName: 'Professor teste', termsAcceptedAt: new Date(), username: `t${id}`, pageSlug: `t${id}`, area: 'Matemática', teacherPercentage: 50 } });
  const monitor = await prisma.monitor.create({ data: { name: 'Monitor combo teste', teacherId: teacher.id, status: 'PUBLISHED', priceCents: 9900, allowPublishWithoutPaymentAccount: true } });
  const course = await prisma.videoCourse.create({ data: { teacherId: teacher.id, monitorId: monitor.id, title: 'Curso do combo teste', priceCents: 8990, status: 'PUBLISHED' } });

  async function purchase(label: string, input: { combo: boolean; interval: 'MONTHLY' | 'ANNUAL'; months: number; grossCents: number; teacherCents: number; percentage: string }) {
    const student = await prisma.student.create({ data: { userId: randomUUID(), email: `${label}-${id}@example.test`, fullName: `Aluno ${label}` } });
    const order = await prisma.paymentOrder.create({ data: { studentId: student.id, environment: 'SANDBOX', status: 'PAID', grossCents: input.grossCents, externalReference: `ext-${label}-${id}`, requestFingerprint: `fp-${label}-${id}`, billingInterval: input.interval, serviceMonths: input.months } });
    const subscription = await prisma.paymentSubscription.create({ data: { studentId: student.id, orderId: order.id, environment: 'SANDBOX', status: 'ACTIVE', currentPeriodEnd: new Date('2027-12-15T00:00:00Z') } });
    await prisma.paymentSubscriptionItem.create({ data: { subscriptionId: subscription.id, studentId: student.id, monitorId: monitor.id, teacherId: teacher.id, priceCentsSnapshot: input.combo ? 9900 : input.grossCents, teacherPercentageSnapshot: input.percentage, status: 'ACTIVE' } });
    const charge = await prisma.paymentCharge.create({ data: { subscriptionId: subscription.id, environment: 'SANDBOX', providerPaymentId: `pay-${label}-${id}`, status: 'RECEIVED', grossCents: input.grossCents } });
    await prisma.paymentSplit.create({ data: { chargeId: charge.id, role: 'TEACHER', walletId: `wallet-${id}`, contractedPercentage: input.percentage, effectivePercentage: input.percentage, expectedCents: input.teacherCents, settledCents: 0, status: 'PENDING' } });
    if (input.combo) {
      await prisma.videoCoursePurchase.create({ data: { studentId: student.id, courseId: course.id, monitorId: monitor.id, teacherId: teacher.id, environment: 'SANDBOX', kind: 'COMBO', billingInterval: input.interval, serviceMonths: input.months, status: 'PAID', grossCents: input.grossCents, teacherCents: input.teacherCents, platformCents: input.grossCents - input.teacherCents, splitPercentage: input.percentage, externalReference: `vp-${label}-${id}`, idempotencyKey: `idem-${label}-${id}`, requestFingerprint: `vfp-${label}-${id}`, paymentOrderId: order.id } });
    }
    return student.id;
  }
  await purchase('monitor-mensal', { combo: false, interval: 'MONTHLY', months: 1, grossCents: 9_900, teacherCents: 4_950, percentage: '50' });
  await purchase('monitor-anual', { combo: false, interval: 'ANNUAL', months: 12, grossCents: 95_040, teacherCents: 47_520, percentage: '50' });
  await purchase('combo-mensal', { combo: true, interval: 'MONTHLY', months: 1, grossCents: 11_074, teacherCents: 7_335, percentage: '66.2367' });
  await purchase('combo-anual', { combo: true, interval: 'ANNUAL', months: 12, grossCents: 106_302, teacherCents: 70_411, percentage: '66.2367' });

  const result = await new TeacherPayoutService(new TeacherPayoutRepository()).list(teacher.id);
  const byName = Object.fromEntries(result.items.map((item) => [item.studentName.replace('Aluno ', ''), item]));
  const pick = (name: string) => { const item = byName[name]!; return { kind: item.kind, billingInterval: item.billingInterval, serviceMonths: item.serviceMonths, courseTitle: item.courseTitle, grossCents: item.grossCents, expectedTeacherCents: item.expectedTeacherCents, monthlyTeacherCents: item.monthlyTeacherCents, monthlyGrossCents: item.monthlyGrossCents }; };
  assert.equal(result.items.length, 4);
  assert.deepEqual(pick('monitor-mensal'), { kind: 'MONITOR', billingInterval: 'MONTHLY', serviceMonths: 1, courseTitle: null, grossCents: 9_900, expectedTeacherCents: 4_950, monthlyTeacherCents: 4_950, monthlyGrossCents: 9_900 });
  assert.deepEqual(pick('monitor-anual'), { kind: 'MONITOR', billingInterval: 'ANNUAL', serviceMonths: 12, courseTitle: null, grossCents: 95_040, expectedTeacherCents: 47_520, monthlyTeacherCents: 3_960, monthlyGrossCents: 7_920 });
  assert.deepEqual(pick('combo-mensal'), { kind: 'COMBO', billingInterval: 'MONTHLY', serviceMonths: 1, courseTitle: 'Curso do combo teste', grossCents: 11_074, expectedTeacherCents: 7_335, monthlyTeacherCents: 7_335, monthlyGrossCents: 11_074 });
  assert.deepEqual(pick('combo-anual'), { kind: 'COMBO', billingInterval: 'ANNUAL', serviceMonths: 12, courseTitle: 'Curso do combo teste', grossCents: 106_302, expectedTeacherCents: 70_411, monthlyTeacherCents: 5_868, monthlyGrossCents: 8_859 });
  // totais antigos intactos + mensal correto: 4950 + 3960 + 7335 + 5868 = 22113 (e não 130216, a soma dos valores anuais como se fossem mensais)
  assert.equal(result.summary.grossCents, 222_316); assert.equal(result.summary.expectedTeacherCents, 130_216);
  assert.equal(result.summary.monthlyTeacherCents, 22_113); assert.equal(result.summary.monthlyGrossCents, 37_753);
});
