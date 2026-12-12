import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyOperations, estimateMonthlyCostUsd, r2UsageReport } from './r2-usage-report.js';

test('custo zero dentro do free tier e cobrança só do excedente', () => {
  assert.equal(estimateMonthlyCostUsd({ storageBytes: 5e9, classA: 500_000, classB: 9_000_000 }).total, 0);
  const cost = estimateMonthlyCostUsd({ storageBytes: 110e9, classA: 2_000_000, classB: 20_000_000 });
  assert.equal(cost.storage.toFixed(2), '1.50');
  assert.equal(cost.classA.toFixed(2), '4.50');
  assert.equal(cost.classB.toFixed(2), '3.60');
  assert.equal(cost.egress, 0);
});

test('classifica operações em Classe A/B e soma egress de GetObject', () => {
  const result = classifyOperations([
    { dimensions: { actionType: 'PutObject' }, sum: { requests: 10 } },
    { dimensions: { actionType: 'GetObject' }, sum: { requests: 100, responseObjectSize: 5_000 } },
    { dimensions: { actionType: 'HeadObject' }, sum: { requests: 3 } },
  ]);
  assert.deepEqual(result, { classA: 10, classB: 103, egressBytes: 5_000 });
});

test('sem permissão de Analytics, relata só armazenamento e avisa', async () => {
  const fetcher = (async (url: string) => {
    if (url.endsWith('/usage')) return new Response(JSON.stringify({ success: true, result: { payloadSize: '2000000000', metadataSize: '0', objectCount: '42' } }));
    return new Response(JSON.stringify({ data: null, errors: [{ message: 'not authorized for that account' }] }));
  }) as typeof fetch;
  const report = await r2UsageReport({ token: 't', account: 'a', buckets: ['b1'], days: 30, now: new Date('2026-12-12T00:00:00Z'), fetcher });
  assert.equal(report.buckets[0]!.objectCount, 42);
  assert.equal(report.buckets[0]!.storageGb, 2);
  assert.equal(report.buckets[0]!.classB, null);
  assert.equal(report.estimatedMonthlyCostUsd.total, 0);
  assert.equal(report.warnings.length, 1);
});
