import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WeeklySimulationController } from '../weekly-simulation.controller.js';
import { StudentAccessDeniedError, StudentNotFoundError } from '../../../student-access/student-access.service.js';

test('status maps student access errors to controlled HTTP responses', async () => {
  for (const [error, expectedStatus, expectedCode] of [
    [new StudentAccessDeniedError(), 403, 'MONITOR_NOT_ACCESSIBLE'],
    [new StudentNotFoundError(), 404, 'STUDENT_NOT_FOUND'],
  ] as const) {
    const controller = new WeeklySimulationController({ getStatus: async () => { throw error; } } as never, {} as never, {} as never, {} as never);
    let status = 200;
    let body: unknown;
    const reply = { code(value: number) { status = value; return this; }, send(value: unknown) { body = value; return this; } };
    await controller.status({ user: { id: 'student' }, params: { monitorId: 'monitor' }, id: 'test' } as never, reply as never);
    assert.equal(status, expectedStatus);
    assert.equal((body as { error: string }).error, expectedCode);
  }
});
