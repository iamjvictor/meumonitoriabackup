import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { AppError } from '../../../core/errors/app-error.js';
import { createErrorHandler } from '../../../core/errors/error-handler.js';

// Run with: node --experimental-test-module-mocks --import tsx --import ./src/core/tasks/__tests__/test-env.ts --test <this file>
const authUrl = new URL('../../../middleware/auth.middleware.js', import.meta.url).href;
const canMock = typeof mock.module === 'function';
if (canMock) mock.module(authUrl, { namedExports: { authMiddleware: async (request: { headers: Record<string, unknown>; user: unknown }) => {
  const raw = request.headers['x-test-user'];
  if (typeof raw !== 'string') throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão inválida.' });
  request.user = JSON.parse(raw);
} } });

const url = process.env.CLASSES_TEST_DATABASE_URL;
const as = (id: string, role = 'teacher') => ({ 'x-test-user': JSON.stringify({ id, emailVerified: true, role }) });

test('monitor structure routes: reorder, move-parent and move-leaf are owner-only, optimistic and atomic', { skip: !url || !canMock }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../../lib/prisma.js');
  const { monitorRoutes } = await import('../../../routes/monitor.routes.js');
  const mkTeacher = async () => { const id = randomUUID(); return prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date() } }); };
  const owner = await mkTeacher(); const other = await mkTeacher();
  const monitor = await prisma.monitor.create({ data: { teacherId: owner.id, name: 'M', status: 'PUBLISHED' } });
  const s1 = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: 'S1', position: 0 } });
  const s2 = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: 'S2', position: 1 } });
  const mkTopic = (subjectId: string, name: string, position: number) => prisma.monitorTopic.create({ data: { subjectId, name, position } });
  const t1 = await mkTopic(s1.id, 'T1', 0); const t2 = await mkTopic(s1.id, 'T2', 1); const t3 = await mkTopic(s1.id, 'T3', 2);
  const st1 = await prisma.monitorSubtopic.create({ data: { monitorTopicId: t1.id, name: 'ST1', position: 0 } });
  const st2 = await prisma.monitorSubtopic.create({ data: { monitorTopicId: t1.id, name: 'ST2', position: 1 } });
  const mkLeaf = (parent: string, name: string, position: number) => prisma.monitorSubsubtopic.create({ data: { monitorSubtopicId: parent, name, position } });
  const l1 = await mkLeaf(st1.id, 'L1', 0); const l2 = await mkLeaf(st1.id, 'L2', 1); const l3 = await mkLeaf(st2.id, 'L3', 0); const dup = await mkLeaf(st2.id, 'L1', 1);
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(monitorRoutes, { prefix: '/api/v1/monitors' });
  const post = (path: string, user: ReturnType<typeof as> | undefined, payload: unknown, monitorId = monitor.id) => app.inject({ method: 'POST', url: `/api/v1/monitors/${monitorId}/structure/${path}`, ...(user ? { headers: user } : {}), payload: payload as never });
  const order = async (table: 'monitorSubject' | 'monitorTopic' | 'monitorSubtopic' | 'monitorSubsubtopic', where: Record<string, string>) => ((await (prisma[table] as any).findMany({ where, orderBy: { position: 'asc' }, select: { id: true } })) as Array<{ id: string }>).map((r) => r.id);
  try {
    const reorderSubjects = { kind: 'subject', parentId: monitor.id, expectedIds: [s1.id, s2.id], orderedIds: [s2.id, s1.id] };
    // access: no session 401, student 403, malformed monitor id 400, another teacher 404 and nothing changes
    assert.equal((await post('reorder', undefined, reorderSubjects)).statusCode, 401);
    assert.equal((await post('reorder', as(owner.userId, 'student'), reorderSubjects)).statusCode, 403);
    assert.equal((await post('reorder', as(owner.userId), reorderSubjects, 'not-a-uuid')).statusCode, 400);
    assert.equal((await post('reorder', as(other.userId), reorderSubjects)).statusCode, 404);
    assert.equal((await post('move-parent', as(other.userId), { kind: 'topic', nodeId: t3.id, expectedSourceParentId: s1.id, targetParentId: s2.id, expectedSourceIds: [t1.id, t2.id, t3.id], expectedTargetIds: [], targetIndex: 0 })).statusCode, 404);
    assert.equal((await post('move-leaf', as(other.userId), { leafId: l3.id, expectedSourceParentId: st2.id, targetParentId: st1.id, expectedSourceIds: [l3.id, dup.id], expectedTargetIds: [l1.id, l2.id], targetIndex: 0 })).statusCode, 404);
    assert.deepEqual(await order('monitorSubject', { monitorId: monitor.id }), [s1.id, s2.id]);
    assert.equal((await post('reorder', as(owner.userId), { ...reorderSubjects, extra: 1 })).statusCode, 400);

    // reorder: owner changes the order; a stale expectation (someone else changed it) is a 409 and keeps the order
    const ok = await post('reorder', as(owner.userId), reorderSubjects); assert.equal(ok.statusCode, 200, ok.body); assert.deepEqual(ok.json(), { data: { orderedIds: [s2.id, s1.id] } });
    assert.deepEqual(await order('monitorSubject', { monitorId: monitor.id }), [s2.id, s1.id]);
    assert.equal((await post('reorder', as(owner.userId), reorderSubjects)).statusCode, 409);
    const topics = await post('reorder', as(owner.userId), { kind: 'topic', parentId: s1.id, expectedIds: [t1.id, t2.id, t3.id], orderedIds: [t3.id, t1.id, t2.id] }); assert.equal(topics.statusCode, 200, topics.body);
    assert.deepEqual(await order('monitorTopic', { subjectId: s1.id }), [t3.id, t1.id, t2.id]);
    assert.equal((await post('reorder', as(owner.userId), { kind: 'topic', parentId: randomUUID(), expectedIds: [], orderedIds: [] })).statusCode, 404);

    // move-parent: topic T3 goes to subject S2 at index 0; source and target are renumbered
    const movedTopic = await post('move-parent', as(owner.userId), { kind: 'topic', nodeId: t3.id, expectedSourceParentId: s1.id, targetParentId: s2.id, expectedSourceIds: [t3.id, t1.id, t2.id], expectedTargetIds: [], targetIndex: 0 });
    assert.equal(movedTopic.statusCode, 200, movedTopic.body);
    assert.deepEqual(await order('monitorTopic', { subjectId: s1.id }), [t1.id, t2.id]); assert.deepEqual(await order('monitorTopic', { subjectId: s2.id }), [t3.id]);
    assert.equal((await post('move-parent', as(owner.userId), { kind: 'topic', nodeId: t3.id, expectedSourceParentId: s1.id, targetParentId: s2.id, expectedSourceIds: [t3.id, t1.id, t2.id], expectedTargetIds: [], targetIndex: 0 })).statusCode, 409);

    // move-leaf: name conflict at destination is refused; after renaming, L3 moves to ST1 at index 1
    const leafInput = { leafId: l3.id, expectedSourceParentId: st2.id, targetParentId: st1.id, expectedSourceIds: [l3.id, dup.id], expectedTargetIds: [l1.id, l2.id], targetIndex: 1 };
    assert.equal((await post('move-leaf', as(owner.userId), { ...leafInput, leafId: dup.id, expectedSourceIds: [l3.id, dup.id] })).statusCode, 409); // "L1" already exists in ST1
    const movedLeaf = await post('move-leaf', as(owner.userId), leafInput); assert.equal(movedLeaf.statusCode, 200, movedLeaf.body);
    assert.deepEqual(await order('monitorSubsubtopic', { monitorSubtopicId: st1.id }), [l1.id, l3.id, l2.id]); assert.deepEqual(await order('monitorSubsubtopic', { monitorSubtopicId: st2.id }), [dup.id]);
    assert.equal((await post('move-leaf', as(owner.userId), { ...leafInput, targetIndex: 99 })).statusCode, 409); // stale: L3 is no longer in ST2
  } finally {
    await app.close(); await prisma.monitor.delete({ where: { id: monitor.id } }); await prisma.teacher.deleteMany({ where: { id: { in: [owner.id, other.id] } } }); await prisma.$disconnect();
  }
});
