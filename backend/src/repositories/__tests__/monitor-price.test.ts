import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { MonitorRepository } from '../monitor.repository.js';

test('persiste preço apenas no monitor pertencente ao professor', async (t) => {
  const repository = new MonitorRepository();
  const originalFind = prisma.monitor.findFirst;
  const originalUpdate = prisma.monitor.update;
  let selection: unknown;
  let update: unknown;
  prisma.monitor.findFirst = (async (args: unknown) => { selection = args; return { id: 'm1' }; }) as typeof prisma.monitor.findFirst;
  prisma.monitor.update = (async (args: unknown) => { update = args; return {}; }) as typeof prisma.monitor.update;
  t.after(() => { prisma.monitor.findFirst = originalFind; prisma.monitor.update = originalUpdate; });
  t.mock.method(repository, 'findOwnedByUserId', async () => null);
  await repository.update('user1', 'm1', { priceCents: 4790 });
  assert.deepEqual(selection, { where: { id: 'm1', teacher: { userId: 'user1' } } });
  assert.equal((update as { data: { priceCents: number } }).data.priceCents, 4790);
});
