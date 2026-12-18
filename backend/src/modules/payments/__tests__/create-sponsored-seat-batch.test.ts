import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CreateSponsoredSeatBatchUseCase } from '../application/commands/create-sponsored-seat-batch.use-case.js';

function setup(overrides: Record<string, unknown> = {}) {
  const calls: any = { created: [], provider: [], saved: [] };
  const repository = {
    hasRecurringBeneficiaries: async () => false,
    findTeacherMonitor: async () => ({
      teacherId: 'teacher-1', teacherPercentage: 40,
      monitor: { id: 'monitor-1', name: 'Física', status: 'PUBLISHED', priceCents: 10000 },
    }),
    findActiveClass: async () => true,
    findBatchByIdempotency: async () => null,
    createPendingBatch: async (input: unknown) => { calls.created.push(input); return { id: 'batch-1', externalReference: 'batch-1' }; },
    saveCheckout: async (_id: string, checkout: unknown) => { calls.saved.push(checkout); },
    markCheckoutCreationFailed: async () => {},
    ...overrides,
  };
  const provider = { createHostedCheckout: async (command: unknown) => { calls.provider.push(command); return { providerCheckoutId: 'co-1', checkoutUrl: 'https://sandbox.asaas.com/co-1', expiresAt: null }; } };
  return { calls, useCase: new CreateSponsoredSeatBatchUseCase(repository as any, provider as any) };
}

test('cobra somente o complemento da plataforma, normaliza emails e nunca envia split', async () => {
  const { calls, useCase } = setup();
  const result = await useCase.execute('teacher-user', {
    monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: [' Aluno@Exemplo.com '],
    idempotencyKey: 'batch-key', returnBaseUrl: 'https://app.example',
  });
  const provider = calls.provider[0];

  assert.equal(result.amountCents, 2995);
  assert.equal(calls.created[0].beneficiaryEmails[0], 'aluno@exemplo.com');
  assert.deepEqual(provider.splits, []);
  assert.equal(provider.amountCents, 2995);
  assert.equal(provider.chargeType, 'RECURRENT');
});

test('usa a tabela padrão (anual 57504, plataforma 28752 por vaga) no checkout detached anual', async () => {
  const { calls, useCase } = setup();
  const result = await useCase.execute('teacher-user', {
    monitorId: 'monitor-1', interval: 'ANNUAL', billingType: 'CREDIT_CARD', beneficiaryEmails: ['a@exemplo.com', 'b@exemplo.com'],
    idempotencyKey: 'annual-key', returnBaseUrl: 'https://app.example',
  });
  const provider = calls.provider[0];

  assert.equal(result.amountCents, 57504);
  assert.equal(calls.created[0].serviceMonths, 12);
  assert.equal(calls.created[0].grossPriceCents, 57504);
  assert.equal(provider.chargeType, 'DETACHED');
  assert.equal(provider.items[0].quantity, 2);
  assert.equal(provider.items[0].unitAmountCents, 28752);
  assert.deepEqual(provider.splits, []);
});

test('checkout anual por Pix preserva o preço anual atual sem desconto adicional', async () => {
  const { calls, useCase } = setup();
  const quote = await useCase.quote('teacher-user', {
    monitorId: 'monitor-1', interval: 'ANNUAL', beneficiaryEmails: ['a@example.com'],
  });
  assert.equal(quote.platformAmountCents, 28752);
  assert.equal(quote.totalAmountCents, 28752);

  const checkout = await useCase.execute('teacher-user', {
    monitorId: 'monitor-1', interval: 'ANNUAL', billingType: 'PIX', beneficiaryEmails: ['a@example.com'],
    expectedTotalAmountCents: quote.totalAmountCents, idempotencyKey: 'annual-pix-key', returnBaseUrl: 'https://app.example',
  });
  assert.equal(checkout.amountCents, 28752);
  assert.equal(calls.provider[0].amountCents, 28752);
  assert.equal(calls.provider[0].items[0].unitAmountCents, 28752);
});

test('rejeita duplicatas normalizadas antes de criar checkout', async () => {
  const { calls, useCase } = setup();
  await assert.rejects(() => useCase.execute('teacher-user', {
    monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: [' A@exemplo.com', 'a@EXEMPLO.com '],
    idempotencyKey: 'dup-key', returnBaseUrl: 'https://app.example',
  }), /DUPLICATE_BENEFICIARY_EMAIL/);
  assert.equal(calls.provider.length, 0);
});

test('retorna checkout já criado quando a mesma chave e fingerprint são repetidos', async () => {
  const fingerprint = createHash('sha256').update(JSON.stringify({ monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', emails: ['a@exemplo.com'] })).digest('hex');
  const { calls, useCase } = setup({
    findBatchByIdempotency: async () => ({
      fingerprint,
      batch: { id: 'batch-existing', amountCents: 6000, status: 'PENDING', checkoutUrl: 'https://sandbox.asaas.com/existing', expiresAt: null },
    }),
  });
  // The repository-provided fingerprint is compared to the normalized request fingerprint.
  const result = await useCase.execute('teacher-user', {
    monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: ['a@exemplo.com'],
    idempotencyKey: 'same-key', returnBaseUrl: 'https://app.example',
  });
  assert.equal(result.checkoutUrl, 'https://sandbox.asaas.com/existing');
  assert.equal(calls.provider.length, 0);
});

test('reutiliza fingerprint legado sem classId sem criar lote, checkout ou escrita', async () => {
  const legacy = { monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', emails: ['a@exemplo.com'] };
  const fingerprint = createHash('sha256').update(JSON.stringify(legacy)).digest('hex');
  const { calls, useCase } = setup({
    findBatchByIdempotency: async () => ({ fingerprint, batch: { id: 'legacy-batch', amountCents: 6000, status: 'PENDING', checkoutUrl: 'https://pay.test/legacy', expiresAt: null } }),
  });
  const result = await useCase.execute('teacher-user', { monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: ['a@exemplo.com'], idempotencyKey: 'legacy-key', returnBaseUrl: 'https://app.example' });
  assert.equal(result.checkoutUrl, 'https://pay.test/legacy');
  assert.equal(calls.created.length, 0);
  assert.equal(calls.provider.length, 0);
  assert.equal(calls.saved.length, 0);
});

test('chave legada conflita ao incluir/remover turma ou mudar método', async () => {
  const legacy = { monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', emails: ['a@exemplo.com'] };
  const fingerprint = createHash('sha256').update(JSON.stringify(legacy)).digest('hex');
  const existing = { fingerprint, batch: { id: 'legacy-batch', amountCents: 6000, status: 'PENDING', checkoutUrl: 'https://pay.test/legacy', expiresAt: null } };
  for (const change of [{ classId: 'class-1' }, { billingType: 'PIX' as const }]) {
    const { calls, useCase } = setup({ findBatchByIdempotency: async () => existing });
    await assert.rejects(() => useCase.execute('teacher-user', { monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: ['a@exemplo.com'], idempotencyKey: 'legacy-key', returnBaseUrl: 'https://app.example', ...change }), /IDEMPOTENCY_KEY_REUSED/);
    assert.equal(calls.created.length, 0);
    assert.equal(calls.provider.length, 0);
  }
});

test('lotes atuais com e sem turma reutilizam fingerprint idêntico; alteração de turma conflita', async () => {
  for (const classId of [undefined, 'class-1']) {
    const request = { monitorId: 'monitor-1', ...(classId ? { classId } : {}), interval: 'MONTHLY' as const, billingType: 'CREDIT_CARD' as const, emails: ['a@exemplo.com'] };
    const fingerprint = createHash('sha256').update(JSON.stringify({ monitorId: request.monitorId, classId: classId ?? null, interval: request.interval, billingType: request.billingType, emails: request.emails })).digest('hex');
    const existing = { fingerprint, batch: { id: 'current-batch', amountCents: 6000, status: 'PENDING', checkoutUrl: 'https://pay.test/current', expiresAt: null } };
    const { calls, useCase } = setup({ findBatchByIdempotency: async () => existing });
    const reused = await useCase.execute('teacher-user', { ...request, beneficiaryEmails: request.emails, idempotencyKey: 'current-key', returnBaseUrl: 'https://app.example' });
    assert.equal(reused.checkoutUrl, 'https://pay.test/current');
    assert.equal(calls.created.length, 0);
    assert.equal(calls.provider.length, 0);
    assert.equal(calls.saved.length, 0);
  }
  const request = { monitorId: 'monitor-1', classId: 'class-1', interval: 'MONTHLY' as const, billingType: 'CREDIT_CARD' as const, emails: ['a@exemplo.com'] };
  for (const classId of ['class-1', 'class-2']) {
    const fingerprint = createHash('sha256').update(JSON.stringify({ monitorId: 'monitor-1', classId, interval: 'MONTHLY', billingType: 'CREDIT_CARD', emails: ['a@exemplo.com'] })).digest('hex');
    const { calls, useCase } = setup({ findBatchByIdempotency: async () => ({ fingerprint, batch: { id: 'current-batch', amountCents: 6000, status: 'PENDING', checkoutUrl: 'https://pay.test/current', expiresAt: null } }) });
    await assert.rejects(() => useCase.execute('teacher-user', { monitorId: 'monitor-1', ...(classId === 'class-1' ? { classId: 'class-2' } : {}), interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: ['a@exemplo.com'], idempotencyKey: 'current-key', returnBaseUrl: 'https://app.example' }), /IDEMPOTENCY_KEY_REUSED/);
    assert.equal(calls.provider.length, 0);
  }
});

test('fingerprint legado preserva erros de checkout pendente e falho', async () => {
  const legacy = { monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', emails: ['a@exemplo.com'] };
  const fingerprint = createHash('sha256').update(JSON.stringify(legacy)).digest('hex');
  for (const status of ['CHECKOUT_PENDING', 'CHECKOUT_CREATION_FAILED']) {
    const { calls, useCase } = setup({ findBatchByIdempotency: async () => ({ fingerprint, batch: { id: 'legacy-batch', amountCents: 6000, status, checkoutUrl: null, expiresAt: null } }) });
    await assert.rejects(() => useCase.execute('teacher-user', { monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: ['a@exemplo.com'], idempotencyKey: 'legacy-key', returnBaseUrl: 'https://app.example' }), new RegExp(status));
    assert.equal(calls.created.length, 0);
    assert.equal(calls.provider.length, 0);
  }
});

test('rejeita criação quando o total enviado pelo professor ficou desatualizado', async () => {
  const { calls, useCase } = setup();
  await assert.rejects(() => useCase.execute('teacher-user', {
    monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: ['a@exemplo.com'], expectedTotalAmountCents: 5999,
    idempotencyKey: 'stale-price-key', returnBaseUrl: 'https://app.example',
  }), /PRICE_CHANGED/);
  assert.equal(calls.provider.length, 0);
  assert.equal(calls.created.length, 0);
});


test('usa cobrança avulsa para Pix e recorrência somente para cartão mensal', async () => {
  for (const interval of ['MONTHLY', 'ANNUAL'] as const) {
    for (const billingType of ['PIX', 'CREDIT_CARD'] as const) {
      const { calls, useCase } = setup();
      await useCase.execute('teacher-user', { monitorId: 'monitor-1', interval, billingType, beneficiaryEmails: ['a@example.com'], idempotencyKey: `${interval}-${billingType}-key`, returnBaseUrl: 'https://app.example' });
      const checkout = calls.provider[0];
      assert.equal(checkout.chargeType, interval === 'MONTHLY' && billingType === 'CREDIT_CARD' ? 'RECURRENT' : 'DETACHED');
      assert.equal(checkout.billingType, billingType);
      assert.equal(checkout.cycle, interval === 'MONTHLY' && billingType === 'CREDIT_CARD' ? 'MONTHLY' : undefined);
      if (interval === 'ANNUAL' && billingType === 'CREDIT_CARD') {
        assert.deepEqual(checkout.chargeTypes, ['DETACHED', 'INSTALLMENT']);
        assert.equal(checkout.maxInstallmentCount, 12);
      } else {
        assert.equal(checkout.chargeTypes, undefined);
        assert.equal(checkout.maxInstallmentCount, undefined);
      }
    }
  }
});

test('mesma chave com outro método conflita, mesma combinação de método reutiliza lote', async () => {
  const fingerprint = createHash('sha256').update(JSON.stringify({ monitorId: 'monitor-1', interval: 'MONTHLY', billingType: 'CREDIT_CARD', emails: ['a@example.com'] })).digest('hex');
  const existing = { fingerprint, batch: { id: 'existing', amountCents: 6000, status: 'PENDING', checkoutUrl: 'https://pay.test/existing', expiresAt: null } };
  const same = setup({ findBatchByIdempotency: async () => existing });
  const request = { monitorId: 'monitor-1', interval: 'MONTHLY' as const, beneficiaryEmails: ['a@example.com'], idempotencyKey: 'reuse-key', returnBaseUrl: 'https://app.example' };
  const reused = await same.useCase.execute('teacher-user', { ...request, billingType: 'CREDIT_CARD' });
  assert.equal(reused.checkoutUrl, 'https://pay.test/existing');
  assert.equal(same.calls.provider.length, 0);
  const different = setup({ findBatchByIdempotency: async () => existing });
  await assert.rejects(() => different.useCase.execute('teacher-user', { ...request, billingType: 'PIX' }), /IDEMPOTENCY_KEY_REUSED/);
  assert.equal(different.calls.provider.length, 0);
});

test('preço gravado no monitor (legado baixo, alto ou acima do teto) e % do professor não mudam a cotação: sempre a tabela', async () => {
  const input = { monitorId: 'monitor-1', interval: 'ANNUAL' as const, beneficiaryEmails: ['a@example.com', 'b@example.com'] };
  for (const [priceCents, teacherPercentage] of [[5979, 50], [100_000_000, 10], [100_000_001, 90], [0, 50]] as const) {
    const { calls, useCase } = setup({
      hasRecurringBeneficiaries: async () => false,
      findTeacherMonitor: async () => ({ teacherId: 'teacher-1', teacherPercentage, monitor: { id: 'monitor-1', name: 'Física', status: 'PUBLISHED', priceCents } }),
    });
    const quote = await useCase.quote('teacher-user', input);
    assert.deepEqual([quote.grossPriceCents, quote.platformAmountCents, quote.totalAmountCents], [57504, 28752, 57504]);
    const monthly = await useCase.quote('teacher-user', { ...input, interval: 'MONTHLY' });
    assert.deepEqual([monthly.grossPriceCents, monthly.platformAmountCents, monthly.totalAmountCents], [5990, 2995, 5990]);
    await useCase.execute('teacher-user', { ...input, billingType: 'PIX', idempotencyKey: `legacy-${priceCents}`, returnBaseUrl: 'https://app.example' });
    assert.equal(calls.provider[0].amountCents, 57504);
  }
});

test('bloqueia cotação e checkout de aluno já coberto por cartão recorrente', async () => {
  const checks: unknown[] = [];
  const { calls, useCase } = setup({
    hasRecurringBeneficiaries: async (...args: unknown[]) => { checks.push(args); return true; },
  });
  const input = { monitorId: 'monitor-1', interval: 'MONTHLY' as const, beneficiaryEmails: [' Aluno@Exemplo.com '] };
  const rejectsRecurring = (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'SPONSORED_RECURRING_BENEFICIARY';

  await assert.rejects(useCase.quote('teacher-user', input), rejectsRecurring);
  await assert.rejects(useCase.execute('teacher-user', {
    ...input, billingType: 'PIX', idempotencyKey: 'renewal-test', returnBaseUrl: 'https://app.example',
  }), rejectsRecurring);
  assert.deepEqual(checks, Array(2).fill(['monitor-1', ['aluno@exemplo.com'], (process.env.ASAAS_ENV ?? 'SANDBOX').toUpperCase()]));
  assert.deepEqual(calls.created, []);
  assert.deepEqual(calls.provider, []);
});
