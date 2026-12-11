import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AsaasWebhookIngress, WebhookEnvironmentMismatchError } from '../application/commands/accept-webhook.use-case.js';
import { AsaasWebhookController } from '../http/asaas-webhook.controller.js';
import { asaasWebhookRoutes } from '../http/asaas-webhook.routes.js';
import { createErrorHandler } from '../../../core/errors/error-handler.js';

const TOKEN = 'webhook-token-' + 'x'.repeat(32);
function build(environment: string, inbox: { accept: (input: any) => Promise<any> }) {
  const ingress = new AsaasWebhookIngress({ accessToken: TOKEN, environment, inbox: inbox as never });
  return new AsaasWebhookController(ingress);
}

for (const environment of ['SANDBOX', 'PRODUCTION']) {
  const other = environment === 'SANDBOX' ? 'PRODUCTION' : 'SANDBOX';
  test(`${environment}: payload que declara o outro ambiente é recusado (403) sem tocar na inbox`, async () => {
    let inboxCalls = 0;
    const app = Fastify();
    app.setErrorHandler(createErrorHandler());
    await app.register(async (instance) => asaasWebhookRoutes(instance, build(environment, { accept: async () => { inboxCalls++; return { id: 'e', duplicate: false, state: 'RECEIVED' }; } })));
    const response = await app.inject({ method: 'POST', url: '/payments/webhooks/asaas', headers: { 'asaas-access-token': TOKEN }, payload: { id: 'evt_1', event: 'PAYMENT_RECEIVED', environment: other.toLowerCase() } });
    assert.equal(response.statusCode, 403, response.body);
    assert.equal(response.json().error.code, 'WEBHOOK_ENVIRONMENT_MISMATCH');
    assert.equal(inboxCalls, 0);
    assert.ok(!response.body.includes(TOKEN));
    await app.close();
  });

  test(`${environment}: sem campo environment, ou com o ambiente certo, o token do ambiente autentica`, async () => {
    const seen: string[] = [];
    const controller = build(environment, { accept: async (input) => { seen.push(input.providerEventId); return { id: 'e', duplicate: false, state: 'RECEIVED' }; } });
    const ok = (payload: object) => controller.handle({ id: 'r', headers: { 'asaas-access-token': TOKEN }, body: payload } as never, { code: () => ({ send: (b: unknown) => b }) } as never);
    await ok({ id: 'evt_a', event: 'PAYMENT_RECEIVED' });
    await ok({ id: 'evt_b', event: 'PAYMENT_RECEIVED', environment: environment.toLowerCase() });
    assert.deepEqual(seen, ['evt_a', 'evt_b']);
  });

  test(`${environment}: token do outro ambiente (diferente do configurado) é recusado (401) sem efeito`, async () => {
    let inboxCalls = 0;
    const controller = build(environment, { accept: async () => { inboxCalls++; return { id: 'e', duplicate: false, state: 'RECEIVED' }; } });
    await assert.rejects(
      controller.handle({ id: 'r', headers: { 'asaas-access-token': `${other}-token-` + 'y'.repeat(32) }, body: { id: 'evt_c', event: 'PAYMENT_RECEIVED' } } as never, {} as never),
      (error: any) => error.statusCode === 401 && error.code === 'INVALID_WEBHOOK_TOKEN',
    );
    assert.equal(inboxCalls, 0);
  });
}

test('recusa por ambiente errado vindo do inbox (conta de outro ambiente) vira 403', async () => {
  const controller = build('SANDBOX', { accept: async () => { throw new WebhookEnvironmentMismatchError(); } });
  await assert.rejects(
    controller.handle({ id: 'r', headers: { 'asaas-access-token': TOKEN }, body: { id: 'evt_d', event: 'ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED', account: { id: 'acc_prod' } } } as never, {} as never),
    (error: any) => error.statusCode === 403 && error.code === 'WEBHOOK_ENVIRONMENT_MISMATCH',
  );
});
