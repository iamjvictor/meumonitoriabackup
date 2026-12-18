import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { AsaasApiError } from '../infrastructure/providers/asaas/asaas-http.client.js';
import { PaymentAccountCreationInProgressError, PaymentAccountReconciliationRequiredError } from '../application/commands/start-payment-account.use-case.js';
import { PaymentAccountController } from '../http/payment-account.controller.js';

test('criação de conta traduz invalid_object do Asaas em mensagem acionável sem detalhes sensíveis', async () => {
  const controller = new PaymentAccountController(
    {} as never,
    { execute: async () => { throw new AsaasApiError(400, 'Asaas request failed (400)', { code: 'invalid_object', descriptions: ['CEP rejeitado'] }); } } as never,
  );

  await assert.rejects(
    () => controller.start({ id: 'req-1', user: { id: 'teacher-1', role: 'teacher' }, body: {
      name: 'João Victor', email: 'teste2@gmail.com', cpfCnpj: '09648277940', birthDate: '2002-02-25', mobilePhone: '65478852855', incomeValue: 10000,
      postalCode: '24912710', address: 'Rua Jacinto', addressNumber: '123', province: 'Caxito',
    } } as never, {} as never),
    (error: any) => error.code === 'ASAAS_ACCOUNT_VALIDATION_ERROR'
      && error.statusCode === 422
      && error.publicMessage.includes('CEP')
      && !error.publicMessage.includes('CEP rejeitado'),
  );
});

test('indisponibilidade ou limite do Asaas vira erro temporário acionável sem expor resposta do provider', async () => {
  const controller = new PaymentAccountController(
    {} as never,
    { execute: async () => { throw new AsaasApiError(429, 'Asaas request failed (429)', { code: 'rate_limit', descriptions: ['dados privados'] }); } } as never,
  );
  await assert.rejects(
    () => controller.start({ id: 'req-2', user: { id: 'teacher-1', role: 'teacher' }, body: {
      name: 'João Victor', email: 'teste2@gmail.com', cpfCnpj: '09648277940', birthDate: '2002-02-25', mobilePhone: '65478852855', incomeValue: 10000,
      postalCode: '24912710', address: 'Rua Jacinto', addressNumber: '123', province: 'Caxito',
    } } as never, {} as never),
    (error: any) => error.code === 'ASAAS_ACCOUNT_PROVIDER_UNAVAILABLE'
      && error.statusCode === 503
      && !error.publicMessage.includes('dados privados'),
  );
});

test('concorrência e reconciliação ficam explícitas para o cliente sem sugerir nova criação', async () => {
  for (const [cause, code, statusCode] of [
    [new PaymentAccountCreationInProgressError(), 'PAYMENT_ACCOUNT_CREATION_IN_PROGRESS', 409],
    [new PaymentAccountReconciliationRequiredError(), 'PAYMENT_ACCOUNT_RECONCILIATION_REQUIRED', 503],
  ] as const) {
    const controller = new PaymentAccountController({} as never, { execute: async () => { throw cause; } } as never);
    await assert.rejects(
      () => controller.start({ id: 'req-3', user: { id: 'teacher-1', role: 'teacher' }, body: {
        name: 'João Victor', email: 'teste2@gmail.com', cpfCnpj: '09648277940', birthDate: '2002-02-25', mobilePhone: '65478852855', incomeValue: 10000,
        postalCode: '24912710', address: 'Rua Jacinto', addressNumber: '123', province: 'Caxito',
      } } as never, {} as never),
      (error: any) => error.code === code && error.statusCode === statusCode && /Asaas/.test(error.publicMessage),
    );
  }
});

test('403 do Asaas na criação de subconta (limite do teste controlado) vira erro claro, não indisponibilidade', async () => {
  const controller = new PaymentAccountController(
    {} as never,
    { execute: async () => { throw new AsaasApiError(403, 'Asaas request failed (403)', { code: 'forbidden', descriptions: ['limite do teste controlado atingido'] }); } } as never,
  );
  await assert.rejects(
    () => controller.start({ id: 'req-4', user: { id: 'teacher-1', role: 'teacher' }, body: {
      name: 'Professor Teste', email: 'prof@example.invalid', cpfCnpj: '11144477735', birthDate: '1990-01-01', mobilePhone: '11999999999', incomeValue: 5000,
      postalCode: '01310100', address: 'Rua Teste', addressNumber: '100', province: 'Centro',
    } } as never, {} as never),
    (error: any) => error.code === 'ASAAS_ACCOUNT_CREATION_NOT_ALLOWED'
      && error.statusCode === 409
      && /Asaas não autorizou.*responsável pelo MeuMonitorIA/.test(error.publicMessage)
      && !/limite|homolog|equipe foi avisada/i.test(error.publicMessage),
  );
});

test('resposta HTTP diferencia campo confirmado, recusa genérica, permissão e falha incerta', async () => {
  let cause: Error = new Error();
  let calls = 0;
  const controller = new PaymentAccountController({} as never, {
    execute: async () => { calls += 1; throw cause; },
  } as never);
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  app.post('/', async (request, reply) => {
    request.user = { id: 'teacher-1', role: 'teacher', emailVerified: true };
    return controller.start(request, reply);
  });
  const payload = {
    name: 'Professora Teste', email: 'prof@example.invalid', cpfCnpj: '11144477735',
    birthDate: '1990-01-01', mobilePhone: '11999999999', incomeValue: 5000,
    postalCode: '01310100', address: 'Rua Teste', addressNumber: '100', province: 'Centro',
  };
  try {
    const invalid = await app.inject({ method: 'POST', url: '/', payload: { ...payload, postalCode: '12' } });
    assert.equal(invalid.statusCode, 422);
    assert.ok(invalid.json().error.details.fieldErrors.postalCode);
    assert.equal(calls, 0);

    for (const [error, expected, status] of [
      [new AsaasApiError(400, 'private', { code: 'invalid_object', descriptions: ['CEP não foi localizado. privada@example.invalid'] }), 'ASAAS_ACCOUNT_VALIDATION_ERROR', 422],
      [new AsaasApiError(400, 'private', { code: 'invalid_object', descriptions: ['Requisição recusada. privada@example.invalid'] }), 'ASAAS_ACCOUNT_REQUEST_REJECTED', 422],
      [new AsaasApiError(401, 'private'), 'ASAAS_ACCOUNT_CREATION_NOT_ALLOWED', 409],
      [new AsaasApiError(403, 'private'), 'ASAAS_ACCOUNT_CREATION_NOT_ALLOWED', 409],
      [new AsaasApiError(429, 'private'), 'ASAAS_ACCOUNT_PROVIDER_UNAVAILABLE', 503],
      [new PaymentAccountReconciliationRequiredError(), 'PAYMENT_ACCOUNT_RECONCILIATION_REQUIRED', 503],
    ] as const) {
      cause = error;
      const response = await app.inject({ method: 'POST', url: '/', payload });
      assert.equal(response.statusCode, status);
      assert.equal(response.json().error.code, expected);
      assert.doesNotMatch(response.body, /privada@example|equipe foi avisada/i);
      if (expected === 'ASAAS_ACCOUNT_VALIDATION_ERROR') {
        assert.deepEqual(Object.keys(response.json().error.details.fieldErrors), ['postalCode']);
      } else {
        assert.equal(response.json().error.details, null);
        assert.match(response.json().error.message, /responsável pelo MeuMonitorIA/);
      }
    }
  } finally { await app.close(); }
});
