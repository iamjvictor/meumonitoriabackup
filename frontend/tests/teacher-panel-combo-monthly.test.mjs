import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');
const read = (file) => readFileSync(resolve(root, file), 'utf8');

// roda o util TypeScript real (Node 22: --experimental-strip-types)
function metrics(subscriptions) {
  const script = `import { calculateTeacherDashboardMetrics } from ${JSON.stringify(resolve(root, 'src/modules/teacher/utils/dashboard-metrics.ts'))};
console.log(JSON.stringify(calculateTeacherDashboardMetrics(${JSON.stringify(subscriptions)}, [])));`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split('\n').pop());
}
const base = { studentId: 's', status: 'ACTIVE', itemStatus: 'ACTIVE' };

test('repasse mensal estimado: anual ÷ 12 e só a parte do professor; 3 combos anuais = R$ 176,04 (não R$ 2.112,33)', () => {
  const combo = { ...base, priceCents: 106302, expectedTeacherCents: 70411, billingInterval: 'ANNUAL', serviceMonths: 12, monthlyTeacherCents: 5868, monthlyGrossCents: 8859 };
  const result = metrics([combo, { ...combo, studentId: 's2' }, { ...combo, studentId: 's3' }]);
  assert.equal(result.activeMonthlyPayoutCents, 17604); assert.equal(result.monthlyRevenueCents, 26577); assert.equal(result.activeSubscriptionsCount, 3);
});

test('sem os campos novos da API (resposta antiga), o util converte o anual por conta própria; mensal não muda', () => {
  const annual = { ...base, priceCents: 95040, expectedTeacherCents: 47520, billingInterval: 'ANNUAL' };
  const monthly = { ...base, studentId: 's2', priceCents: 9900, expectedTeacherCents: 4950 };
  const result = metrics([annual, monthly]);
  assert.equal(result.activeMonthlyPayoutCents, 3960 + 4950); assert.equal(result.monthlyRevenueCents, 7920 + 9900);
  assert.equal(metrics([{ ...base, priceCents: 9900 }]).activeMonthlyPayoutCents, 9900); // sem split nem período: comportamento anterior
});

test('tela: combo aparece como combo (curso + monitor), com o período e o equivalente mensal; percentual com 2 casas', () => {
  const overview = read('src/modules/teacher/components/TeacherDashboardOverview.tsx');
  assert.match(overview, /subscription\.kind === 'COMBO'/); assert.match(overview, /subscription\.courseTitle/);
  assert.match(overview, /'\/ano' : '\/mês'/); assert.match(overview, /monthlyTeacherCents/); assert.match(overview, /toFixed\(2\)/);
  const service = read('src/modules/teacher/services/TeacherStudentService.ts');
  for (const field of ['kind', 'courseTitle', 'billingInterval', 'serviceMonths', 'monthlyTeacherCents', 'monthlyGrossCents']) assert.match(service, new RegExp(field));
});
