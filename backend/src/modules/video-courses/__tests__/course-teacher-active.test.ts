import assert from 'node:assert/strict';
import Fastify from 'fastify';
import test from 'node:test';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { videoCoursesRoutes } from '../video-courses.routes.js';

const courseId = '11111111-1111-4111-8111-111111111111';
const monitorId = '33333333-3333-4333-8333-333333333333';
function setup(db: Record<string, any>) {
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  return { app, register: app.register(videoCoursesRoutes, { db: db as never, storageEnv: {}, auth: async (request: any) => { request.user = { id: 'teacher-user', role: 'teacher' }; } } as never) };
}
const base = { id: courseId, teacherId: 'teacher-1', monitorId, title: 'Curso', description: '', coverKey: 'capa', priceCents: 86_304, status: 'DRAFT', updatedAt: new Date(), modules: [],
  monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 5_990, teacherId: 'teacher-1', teacher: { teacherPercentage: 50 } } };
const account = { status: 'APPROVED', generalStatus: 'APPROVED', walletId: 'wallet-1' };

async function publishPending(teacher: unknown) {
  let updates = 0;
  const { app, register } = setup({ videoCourse: { async findFirst() { return { ...base, teacher }; }, async update() { updates += 1; } } });
  await register;
  try { const r = await app.inject({ method: 'POST', url: `/${courseId}/publish` }); return { status: r.statusCode, codes: (r.json().error?.details?.pending ?? []).map((p: { code: string }) => p.code), updates }; } finally { await app.close(); }
}

test('professor pending não publica curso: TEACHER_NOT_ACTIVE (409) e nada é gravado', async () => {
  const r = await publishPending({ status: 'pending', paymentAccounts: [account] });
  assert.equal(r.status, 409); assert.ok(r.codes.includes('TEACHER_NOT_ACTIVE')); assert.equal(r.updates, 0);
});

test('professor active não recebe TEACHER_NOT_ACTIVE (e a caixa do status não importa)', async () => {
  for (const status of ['active', 'ACTIVE']) {
    const r = await publishPending({ status, paymentAccounts: [account] });
    assert.ok(!r.codes.includes('TEACHER_NOT_ACTIVE'), status); assert.ok(!r.codes.includes('PAYOUT_ACCOUNT_NOT_READY'), status);
  }
});

test('conta de recebimento: usa a do ambiente atual (a consulta filtra environment e maior revisão); sem conta => PAYOUT_ACCOUNT_NOT_READY', async () => {
  let where: any;
  const { app, register } = setup({ videoCourse: { async findFirst(args: any) { where = args.include.teacher.select.paymentAccounts; return { ...base, teacher: { status: 'active', paymentAccounts: [] } }; } } });
  await register;
  try {
    const r = await app.inject({ method: 'POST', url: `/${courseId}/publish` });
    assert.ok(r.json().error.details.pending.map((p: { code: string }) => p.code).includes('PAYOUT_ACCOUNT_NOT_READY'));
    assert.equal(where.where.environment, (process.env.ASAAS_ENV ?? 'SANDBOX').toUpperCase()); assert.deepEqual(where.orderBy, { revision: 'desc' }); assert.equal(where.take, 1);
  } finally { await app.close(); }
});
