import assert from 'node:assert/strict';
import test from 'node:test';
import { AsaasCheckoutProvider } from '../infrastructure/providers/asaas/asaas-checkout.provider.js';

test('serializa Pix mensal como checkout avulso sem payload de assinatura', async () => {
  let requestBody: any;
  const provider = new AsaasCheckoutProvider({
    async request<T>(_path: string, request: { method: 'POST'; body?: unknown }): Promise<T> {
      requestBody = request.body;
      return { id: 'checkout-pix-monthly', link: 'https://sandbox.asaas.com/checkout-pix-monthly' } as T;
    },
  }, 'sandbox');

  await provider.createHostedCheckout({
    externalReference: 'batch-pix-monthly', monitorName: 'Matemática ENEM', description: 'Acesso mensal', amountCents: 2995,
    successUrl: 'https://app.example/checkout/success', cancelUrl: 'https://app.example/checkout/cancel', expiredUrl: 'https://app.example/checkout/expired',
    nextDueDate: '2026-11-01', splits: [], billingType: 'PIX', chargeType: 'DETACHED',
  });

  assert.deepEqual(requestBody.billingTypes, ['PIX']);
  assert.deepEqual(requestBody.chargeTypes, ['DETACHED']);
  assert.equal(requestBody.subscription, undefined);
  assert.equal(requestBody.installment, undefined);
});

test('mantém ciclo de assinatura no checkout mensal recorrente de cartão', async () => {
  let requestBody: any;
  const provider = new AsaasCheckoutProvider({
    async request<T>(_path: string, request: { method: 'POST'; body?: unknown }): Promise<T> {
      requestBody = request.body;
      return { id: 'checkout-card-monthly', link: 'https://sandbox.asaas.com/checkout-card-monthly' } as T;
    },
  }, 'sandbox');

  await provider.createHostedCheckout({
    externalReference: 'batch-card-monthly', monitorName: 'Matemática ENEM', description: 'Acesso mensal', amountCents: 2995,
    successUrl: 'https://app.example/checkout/success', cancelUrl: 'https://app.example/checkout/cancel', expiredUrl: 'https://app.example/checkout/expired',
    nextDueDate: '2026-11-01', splits: [], billingType: 'CREDIT_CARD', chargeType: 'RECURRENT', cycle: 'MONTHLY',
  });

  assert.deepEqual(requestBody.billingTypes, ['CREDIT_CARD']);
  assert.deepEqual(requestBody.chargeTypes, ['RECURRENT']);
  assert.deepEqual(requestBody.subscription, { cycle: 'MONTHLY', nextDueDate: '2026-11-01' });
});


test('limita apenas o nome do item no provedor em checkout comum e patrocinado', async () => {
  const names = [
    'a'.repeat(30), 'b'.repeat(31), 'c'.repeat(55), 'd'.repeat(120),
    'Álgebra e funções avançadas '.repeat(3),
    'a'.repeat(28) + 'e\u0301' + 'restante',
  ];
  for (const name of names) {
    for (const mode of ['monthly', 'annual', 'pix', 'sponsored'] as const) {
      let received: any;
      const provider = new AsaasCheckoutProvider({
        async request<T>(_path: string, request: { method: 'POST'; body?: unknown }): Promise<T> {
          received = request.body;
          assert.ok(received.items.every((item: { name: string }) => item.name.length <= 30));
          return { id: 'fake' } as T;
        },
      }, 'sandbox');
      const item = { name, description: '2 vagas patrocinadas', quantity: 2, unitAmountCents: 500 };
      const command = { externalReference: 'order-id', monitorName: name, description: 'Acesso ao monitor', amountCents: 1000,
        successUrl: 'https://example.test/s', cancelUrl: 'https://example.test/c', expiredUrl: 'https://example.test/e', nextDueDate: '2026-12-12', splits: [],
        ...(mode === 'sponsored' ? { items: [item] } : {}),
        ...(mode === 'pix' ? { billingType: 'PIX' as const, chargeType: 'DETACHED' as const } : {}),
        ...(mode === 'annual' ? { chargeType: 'DETACHED' as const } : {}),
      };
      await provider.createHostedCheckout(command);
      const actual = received.items[0].name as string;
      if (name.length <= 30) assert.equal(actual, name);
      else {
        assert.ok(actual.endsWith('…'));
        assert.ok(name.startsWith(actual.slice(0, -1)));
      }
      assert.equal(actual.includes('�'), false);
      assert.equal(command.monitorName, name);
      assert.equal(item.name, name);
      assert.equal(received.items[0].description, mode === 'sponsored' ? item.description : command.description);
      assert.equal(received.externalReference, command.externalReference);
    }
  }
});


test('remove emoji antes de limitar o nome sem alterar o comando original', async () => {
  const cases = [
    ['😀 Matemática', 'Matemática'],
    ['Matemática 😀 Avançada', 'Matemática Avançada'],
    ['😀👨‍👩‍👧‍👦', 'Monitor'],
    ['Família 👨‍👩‍👧‍👦 & física', 'Família & física'],
    ['a'.repeat(30) + ' 😀', 'a'.repeat(30)],
    ['😀 ' + 'b'.repeat(31), 'b'.repeat(29) + '…'],
    ['Sol ☀️ e matemática', 'Sol e matemática'],
    ['123  # + Matemática', '123 # + Matemática'],
    ['A🀄B', 'AB'],
  ];
  for (const [original, expected] of cases) {
    for (const sponsored of [false, true]) {
      let body: any;
      const provider = new AsaasCheckoutProvider({ async request<T>(_path: string, request: { method: 'POST'; body?: unknown }): Promise<T> { body = request.body; return { id: 'fake' } as T; } }, 'sandbox');
      const item = { name: original!, description: 'Acesso', quantity: 1, unitAmountCents: 1000 };
      const command = { externalReference: 'order', monitorName: original!, description: 'Acesso', amountCents: 1000, successUrl: 'https://example.test/s', cancelUrl: 'https://example.test/c', expiredUrl: 'https://example.test/e', nextDueDate: '2026-12-12', splits: [], ...(sponsored ? { items: [item] } : {}) };
      await provider.createHostedCheckout(command);
      assert.equal(body.items[0].name, expected);
      assert.equal(command.monitorName, original);
      assert.equal(item.name, original);
    }
  }
});
