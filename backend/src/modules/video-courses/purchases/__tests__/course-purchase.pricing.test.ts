import assert from 'node:assert/strict';
import test from 'node:test';
import { loadGrossPricingPolicy } from '../../../payments/gross-pricing-policy.js';
import { quoteCoursePurchase } from '../course-purchase.pricing.js';

const policy = loadGrossPricingPolicy({});

test('curso: valor vem do catálogo, professor 70%, plataforma ≥ piso', () => {
  const annual = quoteCoursePurchase({ kind: 'COURSE', interval: 'ANNUAL', coursePriceCents: 86304, policy });
  assert.equal(annual.grossCents, 86304); assert.equal(annual.serviceMonths, 12);
  assert.equal(annual.teacherCents + annual.platformCents, annual.grossCents);
  assert.ok(annual.platformCents >= 25891);
  assert.ok(Math.abs(Number(annual.splitPercentage) - 70) < 0.001); assert.ok(Number(annual.splitPercentage) / 100 * annual.grossCents <= annual.teacherCents + 1e-6);
  const monthly = quoteCoursePurchase({ kind: 'COURSE', interval: 'MONTHLY', coursePriceCents: 86304, policy });
  assert.equal(monthly.serviceMonths, 1); assert.ok(monthly.platformCents >= 2697); assert.ok(monthly.grossCents < annual.grossCents);
});

test('curso abaixo do piso da plataforma é recusado', () => {
  assert.throws(() => quoteCoursePurchase({ kind: 'COURSE', interval: 'ANNUAL', coursePriceCents: 10000, policy }), /piso|mínimo|plataforma/i);
});

test('combo exige monitor; soma curso + parcela da plataforma no monitor e respeita o piso do combo', () => {
  assert.throws(() => quoteCoursePurchase({ kind: 'COMBO', interval: 'ANNUAL', coursePriceCents: 86304, policy }), /COMBO_REQUIRES_MONITOR/);
  const combo = quoteCoursePurchase({ kind: 'COMBO', interval: 'MONTHLY', coursePriceCents: 86304, monitor: { priceCents: 5990, teacherPercentage: 50 }, policy });
  const course = quoteCoursePurchase({ kind: 'COURSE', interval: 'MONTHLY', coursePriceCents: 86304, policy });
  assert.ok(combo.grossCents > course.grossCents);
  assert.ok(combo.platformCents >= 3697);
  assert.equal(combo.teacherCents, course.teacherCents); // professor do curso só recebe a parte do curso
  assert.equal(combo.teacherCents + combo.platformCents, combo.grossCents);
});
