import test from 'node:test';
import assert from 'node:assert/strict';
import { serializable } from '../transaction.js';

test('converte conflito SERIALIZABLE P2034 em resposta recuperável 409', async () => {
  const db = { $transaction: async () => { throw { code: 'P2034' }; } } as any;
  await assert.rejects(serializable(db, async () => null), (error: any) => error.statusCode === 409 && error.code === 'STALE_STRUCTURE');
});

test('converte conflito SERIALIZABLE reportado pelo driver PostgreSQL como P2010 em 409', async () => {
  const db = { $transaction: async () => { throw { code: 'P2010', meta: { driverAdapterError: { cause: { kind: 'TransactionWriteConflict' } } } }; } } as any;
  await assert.rejects(serializable(db, async () => null), (error: any) => error.statusCode === 409 && error.code === 'STALE_STRUCTURE');
});

test('converte timeout de transação P2028 em resposta recuperável 503', async () => {
  const db = { $transaction: async () => { throw { code: 'P2028' }; } } as any;
  await assert.rejects(serializable(db, async () => null), (error: any) => error.statusCode === 503 && error.code === 'TRANSACTION_UNAVAILABLE');
});
