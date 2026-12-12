import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { MonitorContentPublicationBlockedError, MonitorRepository } from '../monitor.repository.js';
import { createMonitorSchema } from '../../models/monitor.model.js';

const base = { name: 'Monitor', subjects: [{ name: 'Matemática', topics: [{ name: 'Álgebra' }] }] };
test('validação da criação aceita preço opcional, inteiro e a partir de 500 centavos', () => {
  assert.equal(createMonitorSchema.parse({ ...base, priceCents: 1000 }).priceCents, 1000);
  assert.equal(createMonitorSchema.parse(base).priceCents, undefined);
  for (const priceCents of [499, 0, -1, 500.5, 100_000_001]) assert.equal(createMonitorSchema.safeParse({ ...base, priceCents }).success, false);
});

test('publicação exige material pronto por matéria ou tópico e questão em cada tópico', async (t) => {
  const repo = new MonitorRepository();
  const oldFind = prisma.monitor.findFirst, oldTeacher = prisma.teacher.findUnique, oldSubjects = prisma.monitorSubject.findMany, oldUpdate = prisma.monitor.update;
  t.after(() => { prisma.monitor.findFirst = oldFind; prisma.teacher.findUnique = oldTeacher; prisma.monitorSubject.findMany = oldSubjects; prisma.monitor.update = oldUpdate; });
  let priceCents = 1000;
  prisma.monitor.findFirst = (async () => ({ id: 'm1', teacherId: 't1', priceCents, allowPublishWithoutPaymentAccount: true })) as typeof prisma.monitor.findFirst;
  prisma.teacher.findUnique = (async () => ({ status: 'active', paymentAccounts: [] })) as unknown as typeof prisma.teacher.findUnique;
  let rows: unknown[] = [];
  let query: any;
  prisma.monitorSubject.findMany = (async (args: unknown) => { query = args; return rows; }) as typeof prisma.monitorSubject.findMany;
  let writes = 0;
  prisma.monitor.update = (async () => { writes++; return {}; }) as unknown as typeof prisma.monitor.update;
  t.mock.method(repo, 'findOwnedByUserId', async () => null);
  const topic = (id: string, withQuestion = true) => ({ id, questions: withQuestion ? [{ id: 'q' }] : [] });
  const run = () => repo.update('user1', 'm1', { status: 'PUBLISHED' });
  await assert.rejects(run(), { code: 'PRICE_BELOW_PLATFORM_FLOOR' });
  assert.equal(writes, 0);
  priceCents = 100_000_001; // legado acima do teto: erro de catálogo, não de piso
  await assert.rejects(run(), { code: 'CATALOG_PRICE_OUT_OF_RANGE' });
  assert.equal(writes, 0);
  priceCents = 5980;
  for (const data of [[], [{ documents: [], topics: [topic('t1')] }], [{ documents: [{ topicId: null }], topics: [topic('t1', false)] }], [{ documents: [{ topicId: 't1' }], topics: [topic('t1'), topic('t2')] }], [{ documents: [{ topicId: null }], topics: [topic('t1')] }, { documents: [], topics: [topic('t2')] }]]) {
    rows = data; await assert.rejects(run(), MonitorContentPublicationBlockedError);
  }
  assert.equal(writes, 0);
  rows = [{ documents: [{ topicId: null }], topics: [topic('t1'), topic('t2')] }];
  await run(); assert.equal(writes, 1);
  rows = [{ documents: [{ topicId: 't1' }, { topicId: 't2' }], topics: [topic('t1'), topic('t2')] }];
  await run(); assert.equal(writes, 2);
  assert.equal(query.where.monitorId, 'm1');
  assert.deepEqual(query.select.documents.where, { status: 'READY' });
});
