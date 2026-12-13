import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { createErrorHandler } from '../../../../core/errors/error-handler.js';
import { courseCheckoutRoutes, type CoursePurchaseStatusReader } from '../course-checkout.routes.js';

const PID = '22222222-2222-4222-8222-222222222222';
const reader: CoursePurchaseStatusReader = {
  findOwn: async (userId, id) => (userId === 'dono' && id === PID ? { purchaseId: PID, courseId: 'c1', kind: 'COURSE', status: 'PAID', accessGranted: true } : userId === 'dono' && id === '33333333-3333-4333-8333-333333333333' ? { purchaseId: id, courseId: 'c1', kind: 'COMBO', status: 'PENDING', accessGranted: false } : null),
};
const build = async (user: { id: string; role: string } | null) => {
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(async (a) => courseCheckoutRoutes(a, { useCase: { execute: async () => { throw new Error('não deveria'); } }, returnBaseUrl: 'https://app', statusReader: reader, auth: async (request: any, reply: any) => { if (!user) return reply.code(401).send({ error: 'x' }); request.user = user; } }), { prefix: '/api/v1' });
  return app;
};
const get = (app: Awaited<ReturnType<typeof build>>, id: string) => app.inject({ method: 'GET', url: `/api/v1/payments/course-checkout/${id}` });

test('estado da compra: só o dono, só aluno, sem vazar valores', async () => {
  assert.equal((await get(await build(null), PID)).statusCode, 401);
  assert.equal((await get(await build({ id: 'dono', role: 'teacher' }), PID)).statusCode, 403);
  assert.equal((await get(await build({ id: 'outro', role: 'student' }), PID)).statusCode, 404);
  assert.equal((await get(await build({ id: 'dono', role: 'student' }), 'nao-e-uuid')).statusCode, 404);
  const paid = await get(await build({ id: 'dono', role: 'student' }), PID);
  assert.equal(paid.statusCode, 200);
  assert.deepEqual(paid.json().data, { purchaseId: PID, orderId: PID, courseId: 'c1', kind: 'COURSE', status: 'PAID', accessGranted: true });
  const pending = await get(await build({ id: 'dono', role: 'student' }), '33333333-3333-4333-8333-333333333333');
  assert.equal(pending.json().data.accessGranted, false);
  assert.equal(pending.json().data.status, 'PENDING');
});
