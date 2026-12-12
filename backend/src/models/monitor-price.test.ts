import test from 'node:test';
import assert from 'node:assert/strict';
import { updateMonitorSchema } from './monitor.model.js';

test('valida preço mensal em centavos e preserva o valor', () => {
  assert.equal(updateMonitorSchema.parse({ priceCents: 500 }).priceCents, 500);
  for (const priceCents of [0, 499, 500.5, -1]) assert.equal(updateMonitorSchema.safeParse({ priceCents }).success, false);
  assert.equal(updateMonitorSchema.safeParse({ name: 'Monitor' }).success, true);
});
