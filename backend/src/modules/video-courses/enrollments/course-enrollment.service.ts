/**
 * Matrícula de curso em vídeo (VideoCourseEnrollment): conceder, reativar e revogar de forma idempotente.
 * Usado pela concessão manual (professor/admin) e, no V5, pelo pagamento confirmado/estorno (webhook).
 * A regra de acesso do aluno (status ACTIVE, não revogada, dentro da janela) continua em student-video-courses.routes.ts.
 */
type EnrollmentRow = { id: string; studentId: string; courseId: string; status: string; startsAt: Date; endsAt: Date | null; revokedAt: Date | null; source?: string; purchaseId?: string | null; baseSource?: string | null; baseEndsAt?: Date | null };
export interface EnrollmentDb {
  videoCourseEnrollment: {
    findUnique(args: { where: { studentId_courseId: { studentId: string; courseId: string } } }): Promise<EnrollmentRow | null>;
    create(args: { data: { studentId: string; courseId: string; status: string; startsAt: Date; endsAt: Date | null; source?: string; purchaseId?: string | null; baseSource?: string | null; baseEndsAt?: Date | null } }): Promise<EnrollmentRow>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<EnrollmentRow>;
  };
}

export interface GrantResult { enrollment: EnrollmentRow; outcome: 'created' | 'reactivated' | 'updated' | 'unchanged' }

const sameInstant = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/**
 * Cria a matrícula ou a reativa; chamada repetida com os mesmos dados não altera nada. `endsAt` null = sem validade.
 * Concessão manual: como antes. Compra paga (source PURCHASE): o resultado é sempre endsAt = max(fim atual, fim do período pago) —
 * a compra nunca encurta acesso manual/pago e a concessão manual nunca encurta o pago; matrícula vencida (mesmo com status ACTIVE) é reativada a partir de agora.
 */
export async function grantCourseEnrollment(db: EnrollmentDb, input: { studentId: string; courseId: string; endsAt?: Date | null; now?: Date; source?: 'MANUAL' | 'PURCHASE'; purchaseId?: string }): Promise<GrantResult> {
  const now = input.now ?? new Date();
  const endsAt = input.endsAt ?? null;
  if (endsAt && endsAt.getTime() <= now.getTime()) throw new RangeError('ENROLLMENT_ENDS_IN_PAST');
  const purchase = input.source === 'PURCHASE';
  const origin = purchase ? { source: 'PURCHASE', purchaseId: input.purchaseId ?? null, baseSource: null, baseEndsAt: null } : {};
  const key = { studentId_courseId: { studentId: input.studentId, courseId: input.courseId } };
  const existing = await db.videoCourseEnrollment.findUnique({ where: key });
  if (!existing) {
    const enrollment = await db.videoCourseEnrollment.create({ data: { studentId: input.studentId, courseId: input.courseId, status: 'ACTIVE', startsAt: now, endsAt, ...origin } });
    return { enrollment, outcome: 'created' };
  }
  const revoked = existing.status !== 'ACTIVE' || existing.revokedAt !== null;
  const expired = existing.endsAt !== null && existing.endsAt.getTime() <= now.getTime(); // ACTIVE com fim no passado não dá acesso
  if (revoked || expired) {
    const enrollment = await db.videoCourseEnrollment.update({ where: { id: existing.id }, data: { status: 'ACTIVE', revokedAt: null, startsAt: now, endsAt, ...origin } });
    return { enrollment, outcome: 'reactivated' };
  }
  if (purchase) {
    if (existing.endsAt === null) return { enrollment: existing, outcome: 'unchanged' }; // acesso sem validade: a compra não mexe
    const newEnd = endsAt === null || endsAt.getTime() > existing.endsAt.getTime() ? endsAt : existing.endsAt;
    if (existing.purchaseId && existing.purchaseId === input.purchaseId) { // renovação da própria compra
      if (sameInstant(newEnd, existing.endsAt)) return { enrollment: existing, outcome: 'unchanged' };
      return { enrollment: await db.videoCourseEnrollment.update({ where: { id: existing.id }, data: { endsAt: newEnd } }), outcome: 'updated' };
    }
    if (sameInstant(newEnd, existing.endsAt)) return { enrollment: existing, outcome: 'unchanged' }; // o que já existe cobre o período pago
    // estende o acesso existente e guarda o estado anterior: o estorno devolve exatamente isso
    const enrollment = await db.videoCourseEnrollment.update({ where: { id: existing.id }, data: { endsAt: newEnd, purchaseId: input.purchaseId ?? null, baseSource: existing.source ?? 'MANUAL', baseEndsAt: existing.endsAt } });
    return { enrollment, outcome: 'updated' };
  }
  if (existing.purchaseId && existing.endsAt && endsAt && endsAt.getTime() < existing.endsAt.getTime()) return { enrollment: existing, outcome: 'unchanged' }; // manual nunca encurta acesso pago
  if (input.endsAt !== undefined && !sameInstant(existing.endsAt, endsAt)) {
    const enrollment = await db.videoCourseEnrollment.update({ where: { id: existing.id }, data: { endsAt } });
    return { enrollment, outcome: 'updated' };
  }
  return { enrollment: existing, outcome: 'unchanged' };
}

/** Revoga a matrícula (acesso bloqueado na hora). Revogar de novo ou matrícula inexistente não é erro.
 *  `onlyPurchaseId`: estorno/cancelamento só desfaz o que aquela compra concedeu; se ela apenas estendeu um acesso que já existia, devolve o acesso anterior (se ainda vigente). */
export async function revokeCourseEnrollment(db: EnrollmentDb, input: { studentId: string; courseId: string; now?: Date; onlyPurchaseId?: string }): Promise<{ revoked: boolean; restored?: boolean }> {
  const now = input.now ?? new Date();
  const existing = await db.videoCourseEnrollment.findUnique({ where: { studentId_courseId: { studentId: input.studentId, courseId: input.courseId } } });
  if (!existing || (existing.status === 'REVOKED' && existing.revokedAt)) return { revoked: false };
  if (input.onlyPurchaseId && existing.purchaseId !== input.onlyPurchaseId) return { revoked: false };
  if (input.onlyPurchaseId && existing.baseSource && (!existing.baseEndsAt || existing.baseEndsAt.getTime() > now.getTime())) {
    await db.videoCourseEnrollment.update({ where: { id: existing.id }, data: { endsAt: existing.baseEndsAt, source: existing.baseSource, purchaseId: null, baseSource: null, baseEndsAt: null } });
    return { revoked: false, restored: true };
  }
  await db.videoCourseEnrollment.update({ where: { id: existing.id }, data: { status: 'REVOKED', revokedAt: now } });
  return { revoked: true };
}
