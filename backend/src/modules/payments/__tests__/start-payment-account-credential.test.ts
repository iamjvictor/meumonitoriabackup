import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StartPaymentAccountUseCase } from '../application/commands/start-payment-account.use-case.js';

test('passes the transient Asaas apiKey to persistence but never returns it publicly', async () => {
  let persisted: unknown;
  const repository = {
    async findCurrentByUserId() { return { currentPaymentAccount: null }; },
    async reserveSubaccountCreation() { return { acquired: true, id: 'op-1', status: 'STARTED' }; },
    async updateSubaccountCreation() {},
    async persistCreatedAccount(...args: unknown[]) { persisted = args; return { id: 'local-1', providerAccountId: 'acc-1' }; },
    async setProviderWebhookId() {},
    async claimProviderWebhookSync() { return true; },
    async recordProviderWebhookSyncFailure() {},
  } as any;
  const provider = {
    async createSubaccount() {
      const result: any = { providerAccountId: 'acc-1', walletId: 'wal-1', status: 'PENDING', onboardingUrl: null, webhookId: null };
      Object.defineProperty(result, 'apiKey', { value: 'secret-once', enumerable: false });
      return result;
    },
    async ensureAccountStatusWebhook(credential: string) { assert.equal(credential, 'secret-once'); return { webhookId: 'wh-1' }; },
  } as any;

  const result = await new StartPaymentAccountUseCase(repository, provider).execute('user-1', { name: 'Ana', email: 'ana@example.com', cpfCnpj: '12345678901', mobilePhone: '11999999999', incomeValue: 5000, address: 'Rua A', addressNumber: '10', province: 'Centro', postalCode: '01001000' });

  assert.equal((persisted as any[])[2].apiKey, 'secret-once');
  assert.equal('apiKey' in result, false);
});

test('persistência vincula credentialRef à credencial cifrada criada', async () => {
  const rootPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const source = await readFile(resolve(rootPath, 'src/modules/payments/infrastructure/persistence/payment-account.repository.ts'), 'utf8');
  assert.match(source, /credentialRef:\s*credentialId/);
});

test('Asaas não devolve a apiKey: o cadastro conclui sem erro nem pendência de reconciliação', async () => {
  const statuses: string[] = [];
  const repository = {
    async findCurrentByUserId() { return { currentPaymentAccount: null }; },
    async reserveSubaccountCreation() { return { acquired: true, id: 'op-1', status: 'STARTED' }; },
    async updateSubaccountCreation(_id: string, status: string) { statuses.push(status); },
    async persistCreatedAccount() { return { id: 'local-1', providerAccountId: 'acc-1', webhookSyncState: 'ACTIVE' }; },
    async claimProviderWebhookSync() { throw new Error('sem chave não sincroniza'); },
  } as any;
  const provider = {
    async createSubaccount() { return { providerAccountId: 'acc-1', walletId: 'wal-1', status: 'PENDING', onboardingUrl: null, webhookId: null }; },
    async ensureAccountStatusWebhook() { throw new Error('sem chave não sincroniza'); },
  } as any;
  const result = await new StartPaymentAccountUseCase(repository, provider).execute('user-1', { name: 'Ana', email: 'ana@example.com', cpfCnpj: '12345678901', mobilePhone: '11999999999', incomeValue: 5000, address: 'Rua A', addressNumber: '10', province: 'Centro', postalCode: '01001000' });
  assert.equal(result.id, 'local-1');
  assert.deepEqual(statuses, ['REMOTE_CREATED', 'COMPLETED']);
});
