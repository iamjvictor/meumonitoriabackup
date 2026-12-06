import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { AppError } from '../../../core/errors/app-error.js';
import { createErrorHandler } from '../../../core/errors/error-handler.js';

// Run with: node --experimental-test-module-mocks --import tsx --import ./src/core/tasks/__tests__/test-env.ts --test <this file>
// The real auth middleware calls Supabase; this stand-in keeps its contract: no session -> 401, otherwise request.user.
const authUrl = new URL('../../../middleware/auth.middleware.js', import.meta.url).href;
const canMock = typeof mock.module === 'function';
if (canMock) mock.module(authUrl, { namedExports: { authMiddleware: async (request: { headers: Record<string, unknown>; user: unknown }) => {
  const raw = request.headers['x-test-user'];
  if (typeof raw !== 'string') throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão inválida.' });
  request.user = JSON.parse(raw);
} } });

const url = process.env.CLASSES_TEST_DATABASE_URL;
const as = (id: string, role = 'teacher') => ({ 'x-test-user': JSON.stringify({ id, emailVerified: true, role }) });

async function buildApp(repository: unknown) {
  const { paymentsRoutes } = await import('../http/payments.routes.js');
  const { MonitorClassController } = await import('../http/monitor-class.controller.js');
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(async (scoped) => paymentsRoutes(scoped, { create: async () => undefined } as never, undefined, undefined, undefined, undefined, new MonitorClassController(repository as never)), { prefix: '/api/v1' });
  return app;
}

test('class routes are registered under /api/v1 and require a teacher session (no repository involved)', { skip: !canMock }, async () => {
  const calls: string[] = []; const stub = new Proxy({}, { get: (_t, name) => async () => { calls.push(String(name)); return null; } });
  const app = await buildApp(stub); const monitorId = randomUUID(); const classId = randomUUID(); const base = `/api/v1/teachers/me/monitors/${monitorId}/classes`;
  try {
    for (const [method, path] of [['GET', base], ['POST', base], ['PATCH', `${base}/${classId}`], ['DELETE', `${base}/${classId}`], ['PUT', `${base}/${classId}/members`], ['DELETE', `${base}/${classId}/members/a%40b.com`]] as const) {
      assert.equal((await app.inject({ method, url: path, payload: method === 'POST' || method === 'PATCH' ? { name: 'T' } : undefined })).statusCode, 401, `${method} ${path} without auth`);
      if (method === 'GET') assert.equal((await app.inject({ method, url: path, headers: as('u1', 'student') })).statusCode, 403);
    }
    assert.deepEqual(calls, []);
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/teachers/me/monitors/not-a-uuid/classes', headers: as('u1') })).statusCode, 422);
    assert.equal((await app.inject({ method: 'POST', url: base, headers: as('u1'), payload: { name: '   ' } })).statusCode, 422);
    assert.equal((await app.inject({ method: 'POST', url: base, headers: as('u1'), payload: { name: 'ok', extra: 1 } })).statusCode, 422);
    assert.equal((await app.inject({ method: 'GET', url: base, headers: as('u1') })).statusCode, 404); // stub returns null -> not found, never a 500
  } finally { await app.close(); }
});

test('class routes with a real repository: owner reads/creates/renames; another teacher and non-owner get 404; duplicate name is 409', { skip: !url || !canMock }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../../lib/prisma.js');
  const { MonitorClassRepository } = await import('../infrastructure/persistence/monitor-class.repository.js');
  const mkTeacher = async () => { const id = randomUUID(); return prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date() } }); };
  const owner = await mkTeacher(); const other = await mkTeacher();
  const monitor = await prisma.monitor.create({ data: { teacherId: owner.id, name: 'M', status: 'PUBLISHED' } });
  const app = await buildApp(new MonitorClassRepository(prisma)); const base = `/api/v1/teachers/me/monitors/${monitor.id}/classes`;
  try {
    assert.deepEqual((await app.inject({ method: 'GET', url: base, headers: as(owner.userId) })).json(), { data: [] });
    const created = await app.inject({ method: 'POST', url: base, headers: as(owner.userId), payload: { name: '  Turma A ' } });
    assert.equal(created.statusCode, 201); const item = created.json().data;
    assert.deepEqual({ name: item.name, monitorId: item.monitorId, archivedAt: item.archivedAt, memberCount: item.memberCount }, { name: 'Turma A', monitorId: monitor.id, archivedAt: null, memberCount: 0 });
    assert.equal((await app.inject({ method: 'POST', url: base, headers: as(owner.userId), payload: { name: 'Turma A' } })).statusCode, 409);
    const renamed = await app.inject({ method: 'PATCH', url: `${base}/${item.id}`, headers: as(owner.userId), payload: { name: 'Turma B' } });
    assert.equal(renamed.statusCode, 200); assert.equal(renamed.json().data.name, 'Turma B');
    const listed = (await app.inject({ method: 'GET', url: base, headers: as(owner.userId) })).json().data; assert.deepEqual(listed.map((c: { name: string }) => c.name), ['Turma B']);

    // another teacher: every operation is a 404 and nothing changes
    assert.equal((await app.inject({ method: 'GET', url: base, headers: as(other.userId) })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: base, headers: as(other.userId), payload: { name: 'Invasora' } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'PATCH', url: `${base}/${item.id}`, headers: as(other.userId), payload: { name: 'Hack' } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'DELETE', url: `${base}/${item.id}`, headers: as(other.userId) })).statusCode, 404);
    assert.equal((await app.inject({ method: 'PUT', url: `${base}/${item.id}/members`, headers: as(other.userId), payload: { email: 'a@b.com' } })).statusCode, 404);
    const stored = await prisma.monitorClass.findMany({ where: { monitorId: monitor.id } });
    assert.deepEqual(stored.map((c) => [c.name, c.archivedAt]), [['Turma B', null]]);

    // archive hides nothing but marks archivedAt; assign requires a sponsored seat for the monitor
    assert.equal((await app.inject({ method: 'PUT', url: `${base}/${item.id}/members`, headers: as(owner.userId), payload: { email: 'sem-vaga@example.test' } })).statusCode, 404);
    const archived = await app.inject({ method: 'DELETE', url: `${base}/${item.id}`, headers: as(owner.userId) });
    assert.deepEqual(archived.json(), { data: { archived: true } });
    assert.ok((await prisma.monitorClass.findUniqueOrThrow({ where: { id: item.id } })).archivedAt);
  } finally { await app.close(); await prisma.monitor.delete({ where: { id: monitor.id } }); await prisma.teacher.deleteMany({ where: { id: { in: [owner.id, other.id] } } }); await prisma.$disconnect(); }
});

test('repository with Postgres: assign requires a seat, is idempotent, moves between classes; remove and archive clean up', { skip: !url || !canMock }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../../lib/prisma.js');
  const { MonitorClassRepository } = await import('../infrastructure/persistence/monitor-class.repository.js');
  const id = randomUUID(); const now = new Date();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: now, teacherPercentage: 40 } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'M', status: 'PUBLISHED', priceCents: 10000 } });
  const batch = (extra: Record<string, unknown> = {}) => prisma.sponsoredSeatBatch.create({ data: { teacherId: teacher.id, monitorId: monitor.id, environment: 'SANDBOX', billingInterval: 'MONTHLY', billingType: 'CREDIT_CARD', serviceMonths: 1, status: 'ACTIVE', seatCount: 1, grossPriceCents: 10000, platformAmountCents: 6000, teacherPercentage: 40, totalAmountCents: 6000, externalReference: randomUUID(), idempotencyKey: randomUUID(), requestFingerprint: randomUUID(), ...extra } as never });
  const paid = await batch({ paidAt: now });
  await prisma.sponsoredSeat.create({ data: { batchId: paid.id, emailNormalized: `aluno-${id}@example.test`, status: 'PAID_UNCLAIMED' } as never });
  const repo = new MonitorClassRepository(prisma); const user = teacher.userId; const email = `Aluno-${id}@Example.test`;
  try {
    const a = await repo.create(user, monitor.id, 'A'); const b = await repo.create(user, monitor.id, 'B');
    assert.equal((await repo.assign(user, monitor.id, a!.id, `sem-vaga-${id}@example.test`)).kind, 'SEAT_NOT_FOUND');
    assert.equal((await repo.assign(randomUUID(), monitor.id, a!.id, email)).kind, 'CLASS_NOT_FOUND');
    await prisma.sponsoredSeat.create({ data: { batchId: paid.id, emailNormalized: `revogado-${id}@example.test`, status: 'REVOKED' } as never });
    assert.equal((await repo.assign(user, monitor.id, a!.id, `revogado-${id}@example.test`)).kind, 'SEAT_NOT_FOUND'); // revoked seat cannot be assigned
    const ok = await repo.assign(user, monitor.id, a!.id, email); assert.equal(ok.kind, 'OK');
    await repo.assign(user, monitor.id, a!.id, email); // idempotent
    assert.equal((await repo.list(user, monitor.id))!.find((c) => c.id === a!.id)!.memberCount, 1);
    await repo.assign(user, monitor.id, b!.id, email); // moves, never duplicates (unique per monitor+email)
    const counts = Object.fromEntries((await repo.list(user, monitor.id))!.map((c) => [c.name, c.memberCount])); assert.deepEqual(counts, { A: 0, B: 1 });
    assert.equal((await repo.remove(user, monitor.id, b!.id, email)).kind, 'OK'); assert.equal((await repo.list(user, monitor.id))!.find((c) => c.id === b!.id)!.memberCount, 0);
    // archive: members removed, unpaid batches detached from the class, paid batches keep it, archived classes refuse new members
    await repo.assign(user, monitor.id, b!.id, email);
    const unpaid = await batch({ status: 'PENDING', classId: b!.id }); const kept = await batch({ paidAt: now, classId: b!.id });
    assert.equal(await repo.archive(user, monitor.id, b!.id), true);
    assert.equal((await prisma.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: unpaid.id } })).classId, null);
    assert.equal((await prisma.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: kept.id } })).classId, b!.id);
    assert.equal(await prisma.monitorClassMember.count({ where: { classId: b!.id } }), 0);
    assert.equal((await repo.assign(user, monitor.id, b!.id, email)).kind, 'CLASS_NOT_FOUND');
    assert.equal(await repo.archive(randomUUID(), monitor.id, a!.id), false);
    assert.deepEqual((await repo.list(user, monitor.id))!.map((c) => [c.name, c.archivedAt === null]), [['A', true], ['B', false]]); // active first
  } finally {
    await prisma.sponsoredSeat.deleteMany({ where: { batch: { monitorId: monitor.id } } }); await prisma.sponsoredSeatBatch.deleteMany({ where: { monitorId: monitor.id } });
    await prisma.monitor.delete({ where: { id: monitor.id } }); await prisma.teacher.delete({ where: { id: teacher.id } }); await prisma.$disconnect();
  }
});
