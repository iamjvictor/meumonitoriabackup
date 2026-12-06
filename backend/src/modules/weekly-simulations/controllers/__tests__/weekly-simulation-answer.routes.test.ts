import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { AppError } from '../../../../core/errors/app-error.js';

// Run with: node --experimental-test-module-mocks --import tsx --import ./src/core/tasks/__tests__/test-env.ts --test <this file>
const authUrl = new URL('../../../../middleware/auth.middleware.js', import.meta.url).href;
const canMock = typeof mock.module === 'function';
if (canMock) mock.module(authUrl, { namedExports: { authMiddleware: async (request: { headers: Record<string, unknown>; user: unknown }) => {
  const raw = request.headers['x-test-user'];
  if (typeof raw !== 'string') throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão inválida.' });
  request.user = JSON.parse(raw);
} } });

const url = process.env.CLASSES_TEST_DATABASE_URL;
const as = (id: string, role = 'student') => ({ 'x-test-user': JSON.stringify({ id, emailVerified: true, role }) });

test('POST /student/weekly-simulations/:id/items/:itemId/answer: own simulation only, idempotent, fenced by status/deadline', { skip: !url || !canMock }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../../../lib/prisma.js');
  const { registerWeeklySimulationModule } = await import('../../weekly-simulations.module.js');
  const tid = randomUUID();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${tid}@example.test`, username: tid, area: 'x', pageSlug: tid, termsAcceptedAt: new Date() } });
  const mkStudent = async (withAccess: boolean, monitorId: string) => {
    const id = randomUUID(); const student = await prisma.student.create({ data: { userId: randomUUID(), fullName: 'A', email: `${id}@example.test` } });
    if (withAccess) { // access through an active sponsored seat of this monitor (same environment as the service)
      const now = new Date();
      const batch = await prisma.sponsoredSeatBatch.create({ data: { teacherId: teacher.id, monitorId, environment: 'SANDBOX', billingInterval: 'MONTHLY', billingType: 'CREDIT_CARD', serviceMonths: 1, status: 'ACTIVE', seatCount: 1, grossPriceCents: 10000, platformAmountCents: 6000, teacherPercentage: 40, totalAmountCents: 6000, externalReference: randomUUID(), idempotencyKey: randomUUID(), requestFingerprint: randomUUID(), paidAt: now } as never });
      await prisma.sponsoredSeat.create({ data: { batchId: batch.id, emailNormalized: `${id}@example.test`, studentId: student.id, status: 'ACTIVE', startsAt: new Date(now.getTime() - 60_000), endsAt: new Date(now.getTime() + 3_600_000) } as never });
    }
    return student;
  };
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'M', status: 'PUBLISHED' } });
  const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: `S${tid}`, position: 0 } });
  const questions = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => prisma.question.create({ data: { teacherId: teacher.id, monitorId: monitor.id, subjectId: subject.id, text: `q${i}`, alternatives: [], textHash: `${tid}${i}`, sourceKey: `${tid}-${i}`, status: 'APPROVED', correctAnswer: 'B' } as never })));
  const owner = await mkStudent(true, monitor.id); const sameAccess = await mkStudent(true, monitor.id); const noAccess = await mkStudent(false, monitor.id);
  async function simulation(studentId: string, extra: Record<string, unknown> = {}, size = 3) {
    const sim = await prisma.weeklySimulation.create({ data: { studentId, monitorId: monitor.id, cycleStartDate: new Date(), status: 'IN_PROGRESS', questionCount: size, solvingStartedAt: new Date(), deadlineAt: new Date(Date.now() + 3_600_000), ...extra } as never });
    const items = await Promise.all(questions.slice(0, size).map((q, position) => prisma.weeklySimulationItem.create({ data: { simulationId: sim.id, questionId: q.id, position, subjectId: subject.id, difficultyScore: 0.5, selectionPriority: 'NEVER_ANSWERED', selectionReason: 'test' } as never })));
    return { sim, items };
  }
  const { sim, items } = await simulation(owner.id);
  const app = Fastify();
  await app.register(async (scoped) => registerWeeklySimulationModule(scoped), { prefix: '/api/v1/student' });
  const answer = (user: ReturnType<typeof as> | undefined, simulationId: string, itemId: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/v1/student/weekly-simulations/${simulationId}/items/${itemId}/answer`, ...(user ? { headers: user } : {}), payload: payload as never });
  const reload = () => prisma.weeklySimulation.findUniqueOrThrow({ where: { id: sim.id } });
  const created: string[] = [sim.id];
  try {
    // access
    assert.equal((await answer(undefined, sim.id, items[0]!.id, { selectedAnswer: 'B' })).statusCode, 401);
    assert.equal((await answer(as(noAccess.userId), sim.id, items[0]!.id, { selectedAnswer: 'B' })).statusCode, 403); // student without access to the monitor
    assert.equal((await answer(as(sameAccess.userId), sim.id, items[0]!.id, { selectedAnswer: 'B' })).statusCode, 404); // has access, but it is not their simulation
    assert.equal((await answer(as(randomUUID()), sim.id, items[0]!.id, { selectedAnswer: 'B' })).statusCode, 404); // unknown student
    assert.equal((await answer(as(owner.userId), randomUUID(), items[0]!.id, { selectedAnswer: 'B' })).statusCode, 404);
    assert.equal((await answer(as(owner.userId), sim.id, randomUUID(), { selectedAnswer: 'B' })).statusCode, 404);
    assert.deepEqual([(await reload()).answeredCount, await prisma.weeklySimulationItem.count({ where: { simulationId: sim.id, answeredAt: { not: null } } })], [0, 0]);
    // validation (strict body)
    for (const payload of [{}, { selectedAnswer: '' }, { selectedAnswer: 'B', extra: 1 }, { selectedAnswer: 'B', responseTimeMs: -1 }]) assert.equal((await answer(as(owner.userId), sim.id, items[0]!.id, payload)).statusCode, 422);

    // correct answer is stored and counted; replay is idempotent and does not change counters
    const first = await answer(as(owner.userId), sim.id, items[0]!.id, { selectedAnswer: 'b', responseTimeMs: 1500 });
    assert.equal(first.statusCode, 200, first.body); assert.deepEqual({ alreadyAnswered: first.json().data.alreadyAnswered, isCorrect: first.json().data.isCorrect }, { alreadyAnswered: false, isCorrect: true });
    const replay = await answer(as(owner.userId), sim.id, items[0]!.id, { selectedAnswer: 'A' });
    assert.deepEqual({ alreadyAnswered: replay.json().data.alreadyAnswered, isCorrect: replay.json().data.isCorrect }, { alreadyAnswered: true, isCorrect: true });
    let state = await reload(); assert.deepEqual([state.answeredCount, state.correctCount, state.status], [1, 1, 'IN_PROGRESS']);
    // wrong answer, then the last answer completes the simulation
    assert.equal((await answer(as(owner.userId), sim.id, items[1]!.id, { selectedAnswer: 'A' })).json().data.isCorrect, false);
    const last = await answer(as(owner.userId), sim.id, items[2]!.id, { selectedAnswer: 'B' }); assert.equal(last.statusCode, 200);
    state = await reload(); assert.deepEqual([state.answeredCount, state.correctCount, state.status, state.scorePercent === null ? null : Math.round(Number(state.scorePercent))], [3, 2, 'COMPLETED', 67]);
    assert.equal((await answer(as(owner.userId), sim.id, items[1]!.id, { selectedAnswer: 'B' })).statusCode, 409); // completed: no longer answerable

    // generation in progress (Cloud Tasks worker owns the row) and not started simulations are not answerable and are left untouched
    for (const status of ['PROCESSING', 'READY', 'PENDING']) {
      const other = await simulation(owner.id, { status, processingToken: `fence-${status}`, cycleStartDate: new Date(Date.now() - 86_400_000 * (created.length + 1)) }); created.push(other.sim.id);
      const response = await answer(as(owner.userId), other.sim.id, other.items[0]!.id, { selectedAnswer: 'B' });
      assert.equal(response.statusCode, 409, status);
      const row = await prisma.$queryRaw<Array<{ processing_token: string | null; status: string; answered: number }>>`SELECT processing_token, status::text, answered_count AS answered FROM weekly_simulations WHERE id = ${other.sim.id}::uuid`;
      assert.deepEqual(row[0], { processing_token: `fence-${status}`, status, answered: 0 }, status);
    }
    // time is over
    const expired = await simulation(owner.id, { deadlineAt: new Date(Date.now() - 1000), cycleStartDate: new Date(Date.now() - 86_400_000 * 40) }); created.push(expired.sim.id);
    assert.equal((await answer(as(owner.userId), expired.sim.id, expired.items[0]!.id, { selectedAnswer: 'B' })).statusCode, 409);
    assert.equal((await prisma.weeklySimulation.findUniqueOrThrow({ where: { id: expired.sim.id } })).answeredCount, 0);

    // two concurrent submissions of the same item count once
    const race = await simulation(owner.id, { cycleStartDate: new Date(Date.now() - 86_400_000 * 80) }); created.push(race.sim.id);
    const results = await Promise.all([1, 2, 3].map(() => answer(as(owner.userId), race.sim.id, race.items[0]!.id, { selectedAnswer: 'B' })));
    assert.ok(results.some((r) => r.statusCode === 200), JSON.stringify(results.map((r) => r.statusCode)));
    assert.equal((await prisma.weeklySimulation.findUniqueOrThrow({ where: { id: race.sim.id } })).answeredCount, 1);

    // simultaneous answers to DIFFERENT items of one simulation: serialization conflicts are retried, none is lost
    const multi = await simulation(owner.id, { cycleStartDate: new Date(Date.now() - 86_400_000 * 90) }, 10); created.push(multi.sim.id);
    const multiResults = await Promise.all(multi.items.map((item) => answer(as(owner.userId), multi.sim.id, item.id, { selectedAnswer: 'B' })));
    assert.deepEqual(multiResults.map((r) => r.statusCode), Array(10).fill(200), JSON.stringify(multiResults.map((r) => r.body)));
    const multiAfter = await prisma.weeklySimulation.findUniqueOrThrow({ where: { id: multi.sim.id } });
    assert.equal(multiAfter.answeredCount, 10); assert.equal(await prisma.weeklySimulationItem.count({ where: { simulationId: multi.sim.id, answeredAt: { not: null } } }), 10); assert.equal(multiAfter.status, 'COMPLETED');
  } finally {
    await app.close();
    await prisma.weeklySimulation.deleteMany({ where: { id: { in: created } } });
    await prisma.sponsoredSeat.deleteMany({ where: { batch: { monitorId: monitor.id } } }); await prisma.sponsoredSeatBatch.deleteMany({ where: { monitorId: monitor.id } });
    await prisma.question.deleteMany({ where: { monitorId: monitor.id } }); await prisma.monitor.delete({ where: { id: monitor.id } });
    await prisma.student.deleteMany({ where: { id: { in: [owner.id, sameAccess.id, noAccess.id] } } }); await prisma.teacher.delete({ where: { id: teacher.id } }); await prisma.$disconnect();
  }
});
