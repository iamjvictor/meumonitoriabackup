import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRenewalQuote, type RenewalQuoteGroup } from '../domain/sponsored-renewal-quote.js';
import { standardPrice } from '../domain/standard-pricing.js';

const now = new Date('2026-12-18T12:00:00.000Z');

function groups(interval: 'MONTHLY' | 'ANNUAL'): RenewalQuoteGroup[] {
  return [
    {
      kind: 'MONITOR', productId: 'mon-1', productName: 'Monitor ENEM', classId: 'class-a',
      unitAmountCents: standardPrice('MONITOR', interval).platformCents,
      students: [
        { email: 'ana@example.test', currentEndsAt: new Date('2027-01-10T00:00:00.000Z') },
        { email: 'bia@example.test', currentEndsAt: new Date('2026-12-01T00:00:00.000Z') },
      ],
    },
    {
      kind: 'COURSE', productId: 'course-1', productName: 'Curso de Física', classId: 'class-b',
      unitAmountCents: standardPrice('COURSE', interval).platformCents,
      students: [
        { email: 'ana@example.test', currentEndsAt: new Date('2027-03-31T00:00:00.000Z') },
        { email: 'caio@example.test', currentEndsAt: null },
      ],
    },
  ];
}

test('renovação mista mensal: cada aluno paga o preço do próprio produto (monitor R$ 29,95, curso R$ 26,97)', () => {
  const quote = buildRenewalQuote(groups('MONTHLY'), 1, now);
  assert.deepEqual(quote.lines.map((line) => [line.email, line.kind, line.amountCents]), [
    ['ana@example.test', 'MONITOR', 2995],
    ['bia@example.test', 'MONITOR', 2995],
    ['ana@example.test', 'COURSE', 2697],
    ['caio@example.test', 'COURSE', 2697],
  ]);
  assert.deepEqual(quote.groups.map((group) => [group.kind, group.seatCount, group.subtotalCents]), [['MONITOR', 2, 5990], ['COURSE', 2, 5394]]);
  assert.equal(quote.totalAmountCents, 2 * 2995 + 2 * 2697);
  assert.equal(quote.totalAmountCents, 11384);
});

test('renovação mista anual: monitor R$ 287,52 e curso R$ 258,91 por aluno, total geral somado', () => {
  const quote = buildRenewalQuote(groups('ANNUAL'), 12, now);
  assert.deepEqual(quote.lines.map((line) => line.amountCents), [28752, 28752, 25891, 25891]);
  assert.equal(quote.totalAmountCents, 2 * 28752 + 2 * 25891);
  assert.equal(quote.totalAmountCents, 109286);
  assert.equal(quote.serviceMonths, 12);
});

test('o novo vencimento parte do vencimento individual de cada aluno no produto, com o mesmo período para todos', () => {
  const monthly = buildRenewalQuote(groups('MONTHLY'), 1, now);
  const byKey = new Map(monthly.lines.map((line) => [`${line.kind}:${line.email}`, line]));
  // vigente: soma ao vencimento atual
  assert.equal(byKey.get('MONITOR:ana@example.test')?.currentEndsAt, '2027-01-10T00:00:00.000Z');
  assert.equal(byKey.get('MONITOR:ana@example.test')?.newEndsAt, '2027-02-10T00:00:00.000Z');
  // fim de mês: 31/03 + 1 mês = 30/04
  assert.equal(byKey.get('COURSE:ana@example.test')?.newEndsAt, '2027-04-30T00:00:00.000Z');
  // vencido: começa agora e não mostra vencimento atual
  assert.equal(byKey.get('MONITOR:bia@example.test')?.currentEndsAt, null);
  assert.equal(byKey.get('MONITOR:bia@example.test')?.newEndsAt, '2027-01-18T12:00:00.000Z');
  // sem acesso anterior
  assert.equal(byKey.get('COURSE:caio@example.test')?.newEndsAt, '2027-01-18T12:00:00.000Z');

  const annual = buildRenewalQuote(groups('ANNUAL'), 12, now);
  const annualAna = annual.lines.find((line) => line.kind === 'MONITOR' && line.email === 'ana@example.test');
  assert.equal(annualAna?.newEndsAt, '2028-01-10T00:00:00.000Z');
});

test('rejeita valor unitário inválido em vez de cobrar zero', () => {
  const broken = groups('MONTHLY');
  broken[1]!.unitAmountCents = 0;
  assert.throws(() => buildRenewalQuote(broken, 1, now), /INVALID_UNIT_AMOUNT/);
});
