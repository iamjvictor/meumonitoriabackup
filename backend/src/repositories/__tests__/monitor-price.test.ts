import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { MonitorRepository } from '../monitor.repository.js';

test('persiste preço apenas no monitor pertencente ao professor', async (t) => {
  const repository = new MonitorRepository();
  const originalFind = prisma.monitor.findFirst;
  const originalUpdate = prisma.monitor.update;
  let selection: unknown;
  const updates: Array<{ data: { priceCents: number } }> = [];
  prisma.monitor.findFirst = (async (args: unknown) => { selection = args; return { id: 'm1', teacher: { teacherPercentage: 35 } }; }) as unknown as typeof prisma.monitor.findFirst;
  prisma.monitor.update = (async (args: { data: { priceCents: number } }) => { updates.push(args); return {}; }) as unknown as typeof prisma.monitor.update;
  t.after(() => { prisma.monitor.findFirst = originalFind; prisma.monitor.update = originalUpdate; });
  t.mock.method(repository, 'findOwnedByUserId', async () => null);
  await assert.rejects(repository.update('user1', 'm1', { priceCents: 4500 }), { code: 'PRICE_BELOW_PLATFORM_FLOOR' });
  assert.equal(updates.length, 0);
  await repository.update('user1', 'm1', { priceCents: 4790 });
  assert.deepEqual(selection, { where: { id: 'm1', teacher: { userId: 'user1' } }, include: { teacher: { select: { teacherPercentage: true } } } });
  assert.equal(updates[0]?.data.priceCents, 4790);
});
