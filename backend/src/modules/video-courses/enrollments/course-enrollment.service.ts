/**
 * Matrícula de curso em vídeo (VideoCourseEnrollment): conceder, reativar e revogar de forma idempotente.
 * Usado pela concessão manual (professor/admin) e, no V5, pelo pagamento confirmado/estorno (webhook).
 * A regra de acesso do aluno (status ACTIVE, não revogada, dentro da janela) continua em student-video-courses.routes.ts.
 */
type EnrollmentRow = { id: string; studentId: string; courseId: string; status: string; startsAt: Date; endsAt: Date | null; revokedAt: Date | null; source?: string; purchaseId?: string | null };
export interface EnrollmentDb {
  videoCourseEnrollment: {
    findUnique(args: { where: { studentId_courseId: { studentId: string; courseId: string } } }): Promise<EnrollmentRow | null>;
    create(args: { data: { studentId: string; courseId: string; status: string; startsAt: Date; endsAt: Date | null; source?: string; purchaseId?: string | null } }): Promise<EnrollmentRow>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<EnrollmentRow>;
  };
}

export interface GrantResult { enrollment: EnrollmentRow; outcome: 'created' | 'reactivated' | 'updated' | 'unchanged' }

const sameInstant = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/** Cria a matrícula ou a reativa; chamada repetida com os mesmos dados não altera nada. `endsAt` null = sem validade. */
export async function grantCourseEnrollment(db: EnrollmentDb, input: { studentId: string; courseId: string; endsAt?: Date | null; now?: Date; source?: 'MANUAL' | 'PURCHASE'; purchaseId?: string }): Promise<GrantResult> {
  const now = input.now ?? new Date();
  const endsAt = input.endsAt ?? null;
  if (endsAt && endsAt.getTime() <= now.getTime()) throw new RangeError('ENROLLMENT_ENDS_IN_PAST');
  const origin = input.source === 'PURCHASE' ? { source: 'PURCHASE', purchaseId: input.purchaseId ?? null } : {};
  const key = { studentId_courseId: { studentId: input.studentId, courseId: input.courseId } };
  const existing = await db.videoCourseEnrollment.findUnique({ where: key });
  if (!existing) {
    const enrollment = await db.videoCourseEnrollment.create({ data: { studentId: input.studentId, courseId: input.courseId, status: 'ACTIVE', startsAt: now, endsAt, ...origin } });
    return { enrollment, outcome: 'created' };
  }
  const revoked = existing.status !== 'ACTIVE' || existing.revokedAt !== null;
  if (revoked) {
    const enrollment = await db.videoCourseEnrollment.update({ where: { id: existing.id }, data: { status: 'ACTIVE', revokedAt: null, startsAt: now, endsAt, ...origin } });
    return { enrollment, outcome: 'reactivated' };
  }
  if (input.source === 'PURCHASE' && existing.source !== 'PURCHASE') return { enrollment: existing, outcome: 'unchanged' }; // compra nunca encurta/altera concessão manual ativa
  if (input.endsAt !== undefined && !sameInstant(existing.endsAt, endsAt)) {
    const enrollment = await db.videoCourseEnrollment.update({ where: { id: existing.id }, data: { endsAt } });
    return { enrollment, outcome: 'updated' };
  }
  return { enrollment: existing, outcome: 'unchanged' };
}

/** Revoga a matrícula (acesso bloqueado na hora). Revogar de novo ou matrícula inexistente não é erro.
 *  `onlyPurchaseId`: estorno/cancelamento só revoga a matrícula criada por aquela compra (nunca uma concessão manual). */
export async function revokeCourseEnrollment(db: EnrollmentDb, input: { studentId: string; courseId: string; now?: Date; onlyPurchaseId?: string }): Promise<{ revoked: boolean }> {
  const now = input.now ?? new Date();
  const existing = await db.videoCourseEnrollment.findUnique({ where: { studentId_courseId: { studentId: input.studentId, courseId: input.courseId } } });
  if (!existing || (existing.status === 'REVOKED' && existing.revokedAt)) return { revoked: false };
  if (input.onlyPurchaseId && existing.purchaseId !== input.onlyPurchaseId) return { revoked: false };
  await db.videoCourseEnrollment.update({ where: { id: existing.id }, data: { status: 'REVOKED', revokedAt: now } });
  return { revoked: true };
}
