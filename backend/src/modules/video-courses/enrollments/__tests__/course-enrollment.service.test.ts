import assert from 'node:assert/strict';
import test from 'node:test';
import { grantCourseEnrollment, revokeCourseEnrollment, type EnrollmentDb } from '../course-enrollment.service.js';

function memoryDb() {
  const rows: any[] = []; let seq = 0;
  const db: EnrollmentDb = { videoCourseEnrollment: {
    async findUnique({ where }) { const k = where.studentId_courseId; return rows.find((r) => r.studentId === k.studentId && r.courseId === k.courseId) ?? null; },
    async create({ data }) { const row = { id: `e${++seq}`, revokedAt: null, ...data }; rows.push(row); return row; },
    async update({ where, data }) { const row = rows.find((r) => r.id === where.id)!; Object.assign(row, data); return row; },
  } };
  return { db, rows };
}
const T0 = new Date('2026-12-13T12:00:00Z');

test('concede: cria ACTIVE; repetir é idempotente (1 linha, nada muda)', async () => {
  const { db, rows } = memoryDb();
  const a = await grantCourseEnrollment(db, { studentId: 's1', courseId: 'c1', now: T0 });
  const b = await grantCourseEnrollment(db, { studentId: 's1', courseId: 'c1', now: new Date(T0.getTime() + 5000) });
  assert.equal(a.outcome, 'created'); assert.equal(b.outcome, 'unchanged');
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'ACTIVE'); assert.equal(rows[0].startsAt.getTime(), T0.getTime()); assert.equal(rows[0].endsAt, null);
});
test('revoga: bloqueia na hora, revogar de novo não falha; conceder reativa com nova janela', async () => {
  const { db, rows } = memoryDb();
  await grantCourseEnrollment(db, { studentId: 's1', courseId: 'c1', now: T0 });
  const r1 = await revokeCourseEnrollment(db, { studentId: 's1', courseId: 'c1', now: new Date(T0.getTime() + 1000) });
  const r2 = await revokeCourseEnrollment(db, { studentId: 's1', courseId: 'c1', now: new Date(T0.getTime() + 2000) });
  assert.deepEqual([r1.revoked, r2.revoked], [true, false]);
  assert.equal(rows[0].status, 'REVOKED'); assert.ok(rows[0].revokedAt);
  const later = new Date(T0.getTime() + 60_000);
  const again = await grantCourseEnrollment(db, { studentId: 's1', courseId: 'c1', now: later });
  assert.equal(again.outcome, 'reactivated'); assert.equal(rows[0].status, 'ACTIVE'); assert.equal(rows[0].revokedAt, null); assert.equal(rows[0].startsAt.getTime(), later.getTime());
  assert.equal(rows.length, 1);
  assert.deepEqual(await revokeCourseEnrollment(db, { studentId: 'nunca', courseId: 'c1' }), { revoked: false });
});
test('validade: data passada é recusada; mudar a data atualiza; mesma data não mexe', async () => {
  const { db, rows } = memoryDb();
  await assert.rejects(() => grantCourseEnrollment(db, { studentId: 's1', courseId: 'c1', endsAt: new Date(T0.getTime() - 1), now: T0 }), /ENROLLMENT_ENDS_IN_PAST/);
  const end = new Date(T0.getTime() + 86_400_000);
  assert.equal((await grantCourseEnrollment(db, { studentId: 's1', courseId: 'c1', endsAt: end, now: T0 })).outcome, 'created');
  assert.equal((await grantCourseEnrollment(db, { studentId: 's1', courseId: 'c1', endsAt: new Date(end), now: T0 })).outcome, 'unchanged');
  const end2 = new Date(T0.getTime() + 2 * 86_400_000);
  assert.equal((await grantCourseEnrollment(db, { studentId: 's1', courseId: 'c1', endsAt: end2, now: T0 })).outcome, 'updated');
  assert.equal(rows[0].endsAt.getTime(), end2.getTime());
  assert.equal((await grantCourseEnrollment(db, { studentId: 's1', courseId: 'c1', now: T0 })).outcome, 'unchanged'); // sem endsAt informado não remove a validade
});
