/**
 * Compra de curso/combo: cria a intenção (idempotente) e aplica eventos do pagamento (idempotente, tolerante a ordem/duplicata).
 * Pago => matrícula (source PURCHASE). Cancelado/expirado antes de pago => só marca. Estorno/chargeback => revoga SÓ a matrícula da compra.
 * Combo: o acesso ao monitor entra por porta injetada (grantMonitorAccess/revokeMonitorAccess), na mesma transação.
 */
import { createHash } from 'node:crypto';
import { grantCourseEnrollment, revokeCourseEnrollment, type EnrollmentDb } from '../enrollments/course-enrollment.service.js';
import type { PurchaseInterval, PurchaseKind, PurchaseQuote } from './course-purchase.pricing.js';

export type PurchaseEventType = 'PAID' | 'CANCELLED' | 'REFUNDED';
export type PurchaseStatus = 'PENDING' | 'PAID' | 'CANCELLED' | 'REFUNDED' | 'CHECKOUT_CREATION_FAILED';

export interface PurchaseRow {
  id: string; studentId: string; courseId: string; monitorId: string | null; teacherId: string; environment: string; kind: string; billingInterval: string;
  serviceMonths: number; status: string; grossCents: number; externalReference: string; requestFingerprint: string; lastEventAt: Date | null;
  providerPaymentId: string | null;
}
export interface PurchaseDb extends EnrollmentDb {
  videoCoursePurchase: {
    findUnique(args: { where: Record<string, unknown> }): Promise<PurchaseRow | null>;
    findFirst(args: { where: Record<string, unknown> }): Promise<PurchaseRow | null>;
    create(args: { data: Record<string, unknown> }): Promise<PurchaseRow>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<PurchaseRow>;
  };
}
export interface MonitorAccessPort {
  grant(db: PurchaseDb, input: { studentId: string; monitorId: string; purchaseId: string; endsAt: Date }): Promise<void>;
  revoke(db: PurchaseDb, input: { studentId: string; monitorId: string; purchaseId: string }): Promise<void>;
}

export class PurchaseIdempotencyKeyReusedError extends Error { constructor() { super('IDEMPOTENCY_KEY_REUSED'); } }

export function purchaseFingerprint(input: { courseId: string; kind: PurchaseKind; interval: PurchaseInterval; billingType?: string }) {
  return createHash('sha256').update(JSON.stringify([input.courseId, input.kind, input.interval, input.billingType ?? 'CREDIT_CARD'])).digest('hex');
}

export async function createPurchaseIntent(db: PurchaseDb, input: {
  id: string; studentId: string; courseId: string; monitorId: string | null; teacherId: string; environment: string; kind: PurchaseKind; interval: PurchaseInterval;
  quote: PurchaseQuote; splitWalletId: string | null; idempotencyKey: string; billingType?: string;
}): Promise<{ purchase: PurchaseRow; reused: boolean }> {
  const fingerprint = purchaseFingerprint({ courseId: input.courseId, kind: input.kind, interval: input.interval, billingType: input.billingType });
  const existing = await db.videoCoursePurchase.findUnique({ where: { studentId_idempotencyKey: { studentId: input.studentId, idempotencyKey: input.idempotencyKey } } });
  if (existing) {
    if (existing.requestFingerprint !== fingerprint) throw new PurchaseIdempotencyKeyReusedError();
    return { purchase: existing, reused: true };
  }
  const purchase = await db.videoCoursePurchase.create({ data: {
    id: input.id, studentId: input.studentId, courseId: input.courseId, monitorId: input.kind === 'COMBO' ? input.monitorId : null, teacherId: input.teacherId,
    environment: input.environment, kind: input.kind, billingInterval: input.interval, serviceMonths: input.quote.serviceMonths, status: 'PENDING',
    grossCents: input.quote.grossCents, teacherCents: input.quote.teacherCents, platformCents: input.quote.platformCents, splitPercentage: input.quote.splitPercentage,
    splitWalletId: input.splitWalletId, externalReference: input.id, idempotencyKey: input.idempotencyKey, requestFingerprint: fingerprint,
  } });
  return { purchase, reused: false };
}

export function addMonths(from: Date, months: number): Date {
  const d = new Date(from.getTime()); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last)); return d;
}

export type PurchaseEventResult = { state: 'APPLIED' | 'DUPLICATE' | 'IGNORED_STALE' | 'IGNORED_TRANSITION' | 'NOT_FOUND'; status?: string; purchaseId?: string; studentId?: string };

/** Transições permitidas: PENDING→PAID|CANCELLED; PAID→REFUNDED; CANCELLED→PAID (pagamento que chega depois do cancelamento do checkout); REFUNDED é final. */
const ALLOWED: Record<string, PurchaseEventType[]> = { PENDING: ['PAID', 'CANCELLED'], CHECKOUT_CREATION_FAILED: ['PAID', 'CANCELLED'], PAID: ['REFUNDED'], CANCELLED: ['PAID'], REFUNDED: [] };
const TARGET: Record<PurchaseEventType, PurchaseStatus> = { PAID: 'PAID', CANCELLED: 'CANCELLED', REFUNDED: 'REFUNDED' };

export async function applyPurchaseEvent(db: PurchaseDb, input: {
  environment: string; externalReference?: string; providerPaymentId?: string; type: PurchaseEventType; occurredAt: Date; now?: Date; monitorAccess?: MonitorAccessPort;
}): Promise<PurchaseEventResult> {
  const where = input.externalReference
    ? { environment: input.environment, externalReference: input.externalReference }
    : input.providerPaymentId ? { environment: input.environment, providerPaymentId: input.providerPaymentId } : null;
  if (!where) return { state: 'NOT_FOUND' };
  const purchase = await db.videoCoursePurchase.findFirst({ where });
  if (!purchase) return { state: 'NOT_FOUND' };
  const base = { purchaseId: purchase.id, studentId: purchase.studentId };
  const target = TARGET[input.type];
  if (purchase.status === target) return { ...base, state: 'DUPLICATE', status: purchase.status };
  if (purchase.lastEventAt && input.occurredAt.getTime() < purchase.lastEventAt.getTime()) return { ...base, state: 'IGNORED_STALE', status: purchase.status };
  if (!ALLOWED[purchase.status]?.includes(input.type)) return { ...base, state: 'IGNORED_TRANSITION', status: purchase.status };
  const now = input.now ?? new Date();
  const stamp: Record<string, unknown> = { status: target, lastEventAt: input.occurredAt };
  if (input.providerPaymentId && !purchase.providerPaymentId) stamp.providerPaymentId = input.providerPaymentId;
  if (target === 'PAID') {
    stamp.paidAt = now;
    const endsAt = addMonths(now, purchase.serviceMonths);
    await grantCourseEnrollment(db, { studentId: purchase.studentId, courseId: purchase.courseId, endsAt, now, source: 'PURCHASE', purchaseId: purchase.id });
    if (purchase.kind === 'COMBO' && purchase.monitorId && input.monitorAccess) await input.monitorAccess.grant(db, { studentId: purchase.studentId, monitorId: purchase.monitorId, purchaseId: purchase.id, endsAt });
  } else {
    stamp[target === 'REFUNDED' ? 'refundedAt' : 'cancelledAt'] = now;
    if (target === 'REFUNDED') {
      await revokeCourseEnrollment(db, { studentId: purchase.studentId, courseId: purchase.courseId, now, onlyPurchaseId: purchase.id });
      if (purchase.kind === 'COMBO' && purchase.monitorId && input.monitorAccess) await input.monitorAccess.revoke(db, { studentId: purchase.studentId, monitorId: purchase.monitorId, purchaseId: purchase.id });
    }
  }
  await db.videoCoursePurchase.update({ where: { id: purchase.id }, data: stamp });
  return { ...base, state: 'APPLIED', status: target };
}
