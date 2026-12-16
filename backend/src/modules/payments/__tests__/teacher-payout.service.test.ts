import assert from 'node:assert/strict';
import test from 'node:test';
import { TeacherPayoutService } from '../application/services/teacher-payout.service.js';

test('calcula o repasse estimado e mantém separado o valor liquidado', async () => {
  const service = new TeacherPayoutService({
    async listForTeacher() {
      return [{
        studentId: 'student_1', studentName: 'Aluno 1', email: 'a@test.com', monitorId: 'monitor_1', monitorName: 'Matemática',
        subscriptionStatus: 'ACTIVE', itemStatus: 'ACTIVE', grossCents: 2990, teacherPercentageSnapshot: '50',
        expectedCents: 1495, settledCents: 1000, splitStatus: 'SETTLED', servicePeriodEnd: '2026-10-24T00:00:00.000Z',
      }];
    },
  });

  const result = await service.list('teacher_1');

  assert.deepEqual(result.items[0], {
    id: null, subscriptionId: null,
    studentId: 'student_1', studentName: 'Aluno 1', email: 'a@test.com', monitorId: 'monitor_1', monitorName: 'Matemática',
    subscriptionStatus: 'ACTIVE', itemStatus: 'ACTIVE', grossCents: 2990, teacherPercentageSnapshot: 50,
    expectedTeacherCents: 1495, settledTeacherCents: 1000, splitStatus: 'SETTLED', servicePeriodEnd: '2026-10-24T00:00:00.000Z',
    createdAt: null, updatedAt: null, cancelledAt: null,
    kind: 'MONITOR', courseId: null, courseTitle: null, billingInterval: 'MONTHLY', serviceMonths: 1, monthlyTeacherCents: 1495, monthlyGrossCents: 2990,
  });
  assert.deepEqual(result.summary, { grossCents: 2990, expectedTeacherCents: 1495, settledTeacherCents: 1000, pendingTeacherCents: 495, monthlyTeacherCents: 1495, monthlyGrossCents: 2990 });
});

test('ignora itens cancelados no resumo de repasse ativo', async () => {
  const service = new TeacherPayoutService({
    async listForTeacher() {
      return [
        {
          studentId: 's1', studentName: 'Aluno 1', email: 'a1@test.com', monitorId: 'm1', monitorName: 'M1',
          subscriptionStatus: 'ACTIVE', itemStatus: 'ACTIVE', grossCents: 2990, teacherPercentageSnapshot: 50,
          expectedCents: 1495, settledCents: 0, splitStatus: 'PENDING', servicePeriodEnd: null,
        },
        {
          studentId: 's2', studentName: 'Aluno 2', email: 'a2@test.com', monitorId: 'm2', monitorName: 'M2',
          subscriptionStatus: 'CANCELLED', itemStatus: 'CANCELLED', grossCents: 2990, teacherPercentageSnapshot: 50,
          expectedCents: 1495, settledCents: 0, splitStatus: 'PENDING', servicePeriodEnd: null,
        },
      ];
    },
  });

  const result = await service.list('teacher_1');
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.summary, { grossCents: 2990, expectedTeacherCents: 1495, settledTeacherCents: 0, pendingTeacherCents: 1495, monthlyTeacherCents: 1495, monthlyGrossCents: 2990 });
});


const row = (over: Record<string, unknown>) => ({
  studentId: 's', studentName: 'Aluno', email: 'a@test.com', monitorId: 'm', monitorName: 'Monitor', subscriptionStatus: 'ACTIVE', itemStatus: 'ACTIVE',
  grossCents: 9900, teacherPercentageSnapshot: '50', expectedCents: 4950, settledCents: 0, splitStatus: 'PENDING', servicePeriodEnd: null, ...over,
}) as never;

test('mensal × anual × combo × curso: equivalente mensal só com a parte do professor, em centavos exatos (anual ÷ 12)', async () => {
  const service = new TeacherPayoutService({ async listForTeacher() {
    return [
      row({ kind: 'MONITOR', billingInterval: 'MONTHLY', serviceMonths: 1, grossCents: 9900, expectedCents: 4950 }),
      row({ kind: 'MONITOR', billingInterval: 'ANNUAL', serviceMonths: 12, grossCents: 95040, expectedCents: 47520 }),
      row({ kind: 'COMBO', courseTitle: 'Curso X', billingInterval: 'MONTHLY', serviceMonths: 1, grossCents: 11074, expectedCents: 7335, teacherPercentageSnapshot: '66.2367' }),
      row({ kind: 'COMBO', courseTitle: 'Curso X', billingInterval: 'ANNUAL', serviceMonths: 12, grossCents: 106302, expectedCents: 70411, teacherPercentageSnapshot: '66.2367' }),
      row({ kind: 'COURSE', courseTitle: 'Curso Y', billingInterval: 'ANNUAL', serviceMonths: 12, grossCents: 86302, expectedCents: 60411 }),
      row({ kind: 'COURSE', courseTitle: 'Curso Y', billingInterval: 'MONTHLY', serviceMonths: 1, grossCents: 8990, expectedCents: 6293 }),
    ];
  } });
  const { items, summary } = await service.list('t');
  assert.deepEqual(items.map((i) => [i.kind, i.billingInterval, i.serviceMonths, i.expectedTeacherCents, i.monthlyTeacherCents, i.monthlyGrossCents]), [
    ['MONITOR', 'MONTHLY', 1, 4950, 4950, 9900],
    ['MONITOR', 'ANNUAL', 12, 47520, 3960, 7920],
    ['COMBO', 'MONTHLY', 1, 7335, 7335, 11074],
    ['COMBO', 'ANNUAL', 12, 70411, 5868, 8859], // 70411 / 12 = 5867,58 → 5868; 106302 / 12 = 8858,5 → 8859
    ['COURSE', 'ANNUAL', 12, 60411, 5034, 7192], // 60411 / 12 = 5034,25; 86302 / 12 = 7191,83
    ['COURSE', 'MONTHLY', 1, 6293, 6293, 8990],
  ]);
  assert.equal(items[3]!.courseTitle, 'Curso X');
  assert.equal(summary.monthlyTeacherCents, 4950 + 3960 + 7335 + 5868 + 5034 + 6293); // 33440
  assert.equal(summary.expectedTeacherCents, 4950 + 47520 + 7335 + 70411 + 60411 + 6293); // soma "bruta" antiga continua igual
});

test('três combos anuais iguais ao do relatório do QA 1: ~R$ 176/mês, nunca R$ 2.112,33', async () => {
  const combo = row({ kind: 'COMBO', billingInterval: 'ANNUAL', serviceMonths: 12, grossCents: 106302, expectedCents: 70411, teacherPercentageSnapshot: '66.2367' });
  const { summary } = await new TeacherPayoutService({ async listForTeacher() { return [combo, combo, combo]; } }).list('t');
  assert.equal(summary.expectedTeacherCents, 211_233); assert.equal(summary.monthlyTeacherCents, 17_604);
});

test('linha antiga sem tipo/período (compatibilidade): vira monitor mensal; período inválido nunca divide por zero; anual sem meses usa 12', async () => {
  const { items } = await new TeacherPayoutService({ async listForTeacher() { return [row({}), row({ serviceMonths: 0 }), row({ billingInterval: 'ANNUAL', serviceMonths: null, expectedCents: 12000 })]; } }).list('t');
  assert.deepEqual(items.map((i) => [i.kind, i.billingInterval, i.serviceMonths, i.monthlyTeacherCents]), [['MONITOR', 'MONTHLY', 1, 4950], ['MONITOR', 'MONTHLY', 1, 4950], ['MONITOR', 'ANNUAL', 12, 1000]]);
});

test('painel (tabela padrão): combo anual 119880 → equivalente mensal 99,90; parte do professor 74319 → 61,93/mês', async () => {
  const { standardPrice } = await import('../domain/standard-pricing.js');
  const { monthlyEquivalentCents, coveredMonths } = await import('../application/services/teacher-payout.service.js');
  const combo = standardPrice('COMBO', 'ANNUAL');
  const months = coveredMonths('ANNUAL', combo.serviceMonths);
  assert.equal(months, 12);
  assert.equal(monthlyEquivalentCents(combo.grossCents, months), 9990);
  assert.equal(monthlyEquivalentCents(combo.teacherCents, months), 6193);
  // combo mensal: sem divisão
  const monthly = standardPrice('COMBO', 'MONTHLY');
  assert.equal(monthlyEquivalentCents(monthly.teacherCents, coveredMonths('MONTHLY', monthly.serviceMonths)), 9293);
});
