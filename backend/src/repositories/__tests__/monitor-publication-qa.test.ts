import assert from 'node:assert/strict';
import test from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { MonitorContentPublicationBlockedError, MonitorRepository } from '../monitor.repository.js';
import { createMonitorSchema } from '../../models/monitor.model.js';

const base = { name: 'Monitor', subjects: [{ name: 'Matemática', topics: [{ name: 'Álgebra' }] }] };
test('validação da criação ignora preço enviado: o preço padrão é gravado pelo repositório', () => {
  assert.equal('priceCents' in createMonitorSchema.parse({ ...base, priceCents: 1000 }), false);
  assert.equal('priceCents' in createMonitorSchema.parse(base), false);
});

test('publicação exige material pronto por matéria ou tópico e questão em cada tópico', async (t) => {
  const repo = new MonitorRepository();
  const oldFind = prisma.monitor.findFirst, oldTeacher = prisma.teacher.findUnique, oldSubjects = prisma.monitorSubject.findMany, oldUpdate = prisma.monitor.update;
  t.after(() => { prisma.monitor.findFirst = oldFind; prisma.teacher.findUnique = oldTeacher; prisma.monitorSubject.findMany = oldSubjects; prisma.monitor.update = oldUpdate; });
  const priceCents = 1000;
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
  // O preço gravado (mesmo legado/baixo) não bloqueia a publicação: a cobrança vem da tabela padrão.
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
