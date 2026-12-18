import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { CreateSponsoredRenewalOrderUseCase, type SponsoredRenewalOrderRepository } from '../application/commands/create-sponsored-renewal-order.use-case.js';
import { SponsoredBatchValidationError } from '../application/commands/create-sponsored-seat-batch.use-case.js';
import { standardPrice } from '../domain/standard-pricing.js';

const now = new Date('2026-12-18T12:00:00.000Z');
const teacherUserId = 'teacher-user';

type GroupInput = { monitorId?: string | null; courseId?: string | null; classId?: string; interval: 'MONTHLY' | 'ANNUAL'; beneficiaryEmails: string[] };

let recurring: Set<string>;
let created: Array<Parameters<SponsoredRenewalOrderRepository['createPendingOrder']>[0]>;
let checkouts: Array<Record<string, unknown>>;
let saved: Array<{ orderId: string; checkoutUrl: string | null }>;
let failed: string[];
let stored: Map<string, { fingerprint: string; order: { id: string; totalAmountCents: number; status: string; checkoutUrl: string | null; expiresAt: Date | null } }>;
let failCheckout: boolean;

const batches = {
  async quoteForRenewal(_teacher: string, input: GroupInput) {
    const kind = input.courseId ? 'COURSE' as const : 'MONITOR' as const;
    const productId = (input.courseId ?? input.monitorId)!;
    const emails = input.beneficiaryEmails.map((email) => email.trim().toLowerCase());
    if (emails.some((email) => recurring.has(`${productId}:${email}`))) throw new SponsoredBatchValidationError('SPONSORED_RECURRING_BENEFICIARY');
    const price = standardPrice(kind, input.interval);
    return {
      teacherId: 'teacher-1', kind, productId, productName: kind === 'COURSE' ? 'Curso de Física' : 'Monitor ENEM', emails,
      serviceMonths: price.serviceMonths, grossPriceCents: price.grossCents, platformAmountCents: price.platformCents, teacherPercentage: kind === 'COURSE' ? 70 : 50,
    };
  },
};

const repository: SponsoredRenewalOrderRepository = {
  async findCurrentEnds(_kind, productId, emails) {
    const ends = new Map<string, Date>();
    if (productId === 'mon-1' && emails.includes('ana@example.test')) ends.set('ana@example.test', new Date('2027-01-10T00:00:00.000Z'));
    return ends;
  },
  async findOrderByIdempotency(_teacherId, key) { return stored.get(key) ?? null; },
  async createPendingOrder(input) {
    created.push(input);
    const id = `order-${created.length}`;
    stored.set(input.idempotencyKey, { fingerprint: input.requestFingerprint, order: { id, totalAmountCents: input.totalAmountCents, status: 'PENDING', checkoutUrl: null, expiresAt: null } });
    return { id, externalReference: id };
  },
  async saveCheckout(orderId, checkout) {
    saved.push({ orderId, checkoutUrl: checkout.checkoutUrl });
    for (const entry of stored.values()) if (entry.order.id === orderId) entry.order.checkoutUrl = checkout.checkoutUrl;
  },
  async markCheckoutCreationFailed(orderId) { failed.push(orderId); },
};

const provider = {
  async createHostedCheckout(input: Record<string, unknown>) {
    if (failCheckout) throw new Error('asaas down');
    checkouts.push(input);
    return { providerCheckoutId: `chk-${checkouts.length}`, checkoutUrl: `https://pay.example.test/${checkouts.length}`, expiresAt: null };
  },
};

function useCase() {
  return new CreateSponsoredRenewalOrderUseCase(batches as never, repository, provider as never, () => now);
}

const mixedGroups = [
  { monitorId: 'mon-1', classId: '11111111-1111-4111-8111-111111111111', beneficiaryEmails: ['Ana@Example.test', 'bia@example.test'] },
  { courseId: 'course-1', classId: '22222222-2222-4222-8222-222222222222', beneficiaryEmails: ['ana@example.test', 'caio@example.test'] },
];

beforeEach(() => {
  recurring = new Set();
  created = [];
  checkouts = [];
  saved = [];
  failed = [];
  stored = new Map();
  failCheckout = false;
});

test('cotação mista devolve, por aluno, produto, vencimento atual, novo vencimento e valor, com total geral', async () => {
  const quote = await useCase().quote(teacherUserId, { interval: 'MONTHLY', groups: mixedGroups });
  assert.equal(quote.seatCount, 4);
  assert.equal(quote.totalAmountCents, 2995 * 2 + 2697 * 2);
  const ana = quote.lines.find((line) => line.kind === 'MONITOR' && line.email === 'ana@example.test');
  assert.deepEqual({ currentEndsAt: ana?.currentEndsAt, newEndsAt: ana?.newEndsAt, amountCents: ana?.amountCents }, {
    currentEndsAt: '2027-01-10T00:00:00.000Z', newEndsAt: '2027-02-10T00:00:00.000Z', amountCents: 2995,
  });
  assert.deepEqual(quote.allowedBillingTypes, ['PIX']);
  assert.deepEqual((await useCase().quote(teacherUserId, { interval: 'ANNUAL', groups: mixedGroups })).allowedBillingTypes, ['PIX', 'CREDIT_CARD']);
});

test('cria um único checkout com o total e um item por turma/produto, e um lote filho por grupo', async () => {
  const total = 28752 * 2 + 25891 * 2;
  const result = await useCase().execute(teacherUserId, {
    interval: 'ANNUAL', billingType: 'CREDIT_CARD', groups: mixedGroups, expectedTotalAmountCents: total, idempotencyKey: 'renewal-key-1', returnBaseUrl: 'https://app.example.test/',
  });
  assert.equal(result.amountCents, total);
  assert.equal(checkouts.length, 1);
  const checkout = checkouts[0]!;
  assert.equal(checkout.amountCents, total);
  assert.equal(checkout.externalReference, 'order-1');
  assert.equal(checkout.chargeType, 'DETACHED');
  assert.deepEqual(checkout.chargeTypes, ['DETACHED', 'INSTALLMENT']);
  assert.equal(checkout.maxInstallmentCount, 12);
  assert.equal('cycle' in checkout, false);
  assert.deepEqual(checkout.items, [
    { name: 'Monitor ENEM', description: '2 vagas renovadas', quantity: 2, unitAmountCents: 28752 },
    { name: 'Curso de Física', description: '2 vagas renovadas', quantity: 2, unitAmountCents: 25891 },
  ]);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0]!.batches.map((batch) => [batch.kind, batch.productId, batch.emails, batch.totalAmountCents]), [
    ['MONITOR', 'mon-1', ['ana@example.test', 'bia@example.test'], 57504],
    ['COURSE', 'course-1', ['ana@example.test', 'caio@example.test'], 51782],
  ]);
  assert.equal(created[0]!.totalAmountCents, total);
});

test('cartão mensal recorrente não é aceito na seleção mista; Pix mensal é', async () => {
  await assert.rejects(useCase().execute(teacherUserId, {
    interval: 'MONTHLY', billingType: 'CREDIT_CARD', groups: mixedGroups, expectedTotalAmountCents: 11384, idempotencyKey: 'renewal-key-2', returnBaseUrl: 'https://app.example.test',
  }), { code: 'MIXED_RECURRING_CARD_NOT_ALLOWED' });
  assert.equal(created.length, 0);
  const pix = await useCase().execute(teacherUserId, {
    interval: 'MONTHLY', billingType: 'PIX', groups: mixedGroups, expectedTotalAmountCents: 11384, idempotencyKey: 'renewal-key-3', returnBaseUrl: 'https://app.example.test',
  });
  assert.equal(pix.amountCents, 11384);
  assert.equal(checkouts[0]!.chargeType, 'DETACHED');
});

test('continua bloqueando aluno com cartão recorrente no produto', async () => {
  recurring.add('course-1:caio@example.test');
  await assert.rejects(useCase().quote(teacherUserId, { interval: 'MONTHLY', groups: mixedGroups }), { code: 'SPONSORED_RECURRING_BENEFICIARY' });
  await assert.rejects(useCase().execute(teacherUserId, {
    interval: 'ANNUAL', billingType: 'PIX', groups: mixedGroups, expectedTotalAmountCents: 109286, idempotencyKey: 'renewal-key-4', returnBaseUrl: 'https://app.example.test',
  }), { code: 'SPONSORED_RECURRING_BENEFICIARY' });
  assert.equal(checkouts.length, 0);
});

test('idempotência: a mesma chave devolve o mesmo checkout; outra seleção com a mesma chave é recusada', async () => {
  const input = { interval: 'ANNUAL' as const, billingType: 'PIX' as const, groups: mixedGroups, expectedTotalAmountCents: 109286, idempotencyKey: 'renewal-key-5', returnBaseUrl: 'https://app.example.test' };
  const first = await useCase().execute(teacherUserId, input);
  const again = await useCase().execute(teacherUserId, { ...input, groups: [...mixedGroups].reverse() });
  assert.deepEqual(again, { orderId: first.orderId, amountCents: first.amountCents, checkoutUrl: first.checkoutUrl, expiresAt: null });
  assert.equal(checkouts.length, 1);
  await assert.rejects(useCase().execute(teacherUserId, { ...input, groups: [mixedGroups[0]!, { ...mixedGroups[1]!, beneficiaryEmails: ['caio@example.test'] }] }), { code: 'IDEMPOTENCY_KEY_REUSED' });
});

test('recusa seleção de uma só turma, turma repetida, aluno repetido no mesmo produto e preço divergente', async () => {
  await assert.rejects(useCase().quote(teacherUserId, { interval: 'MONTHLY', groups: [mixedGroups[0]!] }), { code: 'MIXED_SELECTION_REQUIRED' });
  await assert.rejects(useCase().quote(teacherUserId, { interval: 'MONTHLY', groups: [mixedGroups[0]!, mixedGroups[0]!] }), { code: 'DUPLICATE_RENEWAL_GROUP' });
  await assert.rejects(useCase().quote(teacherUserId, { interval: 'MONTHLY', groups: [
    mixedGroups[0]!, { monitorId: 'mon-1', classId: '33333333-3333-4333-8333-333333333333', beneficiaryEmails: ['ANA@example.test'] },
  ] }), { code: 'DUPLICATE_BENEFICIARY_EMAIL' });
  await assert.rejects(useCase().execute(teacherUserId, {
    interval: 'ANNUAL', billingType: 'PIX', groups: mixedGroups, expectedTotalAmountCents: 1, idempotencyKey: 'renewal-key-6', returnBaseUrl: 'https://app.example.test',
  }), { code: 'PRICE_CHANGED' });
  assert.equal(created.length, 0);
});

test('falha ao criar o checkout marca o pedido como falho sem cobrar', async () => {
  failCheckout = true;
  await assert.rejects(useCase().execute(teacherUserId, {
    interval: 'ANNUAL', billingType: 'PIX', groups: mixedGroups, expectedTotalAmountCents: 109286, idempotencyKey: 'renewal-key-7', returnBaseUrl: 'https://app.example.test',
  }), /asaas down/);
  assert.deepEqual(failed, ['order-1']);
  assert.equal(saved.length, 0);
});
