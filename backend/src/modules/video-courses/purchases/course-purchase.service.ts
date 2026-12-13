/**
 * Compra de curso/combo: cria a intenção (idempotente) e aplica eventos do pagamento (idempotente, tolerante a ordem/duplicata).
 * Pago => matrícula (source PURCHASE). Cancelado/expirado antes de pago => só marca. Estorno/chargeback => revoga SÓ a matrícula da compra.
 * Combo: o acesso ao monitor entra por porta injetada (grantMonitorAccess/revokeMonitorAccess), na mesma transação.
 */
import { createHash } from 'node:crypto';
import { grantCourseEnrollment, revokeCourseEnrollment, type EnrollmentDb } from '../enrollments/course-enrollment.service.js';
import type { PurchaseInterval, PurchaseKind, PurchaseQuote } from './course-purchase.pricing.js';

export type PurchaseEventType = 'PAID' | 'CANCELLED' | 'REFUNDED' | 'CHARGEBACK_REVERSAL_PENDING' | 'SUBSCRIPTION_ENDED';
export type PurchaseStatus = 'PENDING' | 'PAID' | 'CANCELLED' | 'REFUNDED' | 'CHECKOUT_CREATION_FAILED';

export interface PurchaseRow {
  id: string; studentId: string; courseId: string; monitorId: string | null; teacherId: string; environment: string; kind: string; billingInterval: string;
  serviceMonths: number; status: string; grossCents: number; externalReference: string; requestFingerprint: string; lastEventAt: Date | null;
  providerPaymentId: string | null; providerSubscriptionId?: string | null; cancelAtPeriodEnd?: boolean; paymentOrderId?: string | null;
}
export interface PaymentLedgerRow { id: string; purchaseId: string; status: string; periodStart: Date; periodEnd: Date; grantedAccess: boolean }
export interface PurchaseDb extends EnrollmentDb {
  videoCoursePurchase: {
    findUnique(args: { where: Record<string, unknown> }): Promise<PurchaseRow | null>;
    findFirst(args: { where: Record<string, unknown> }): Promise<PurchaseRow | null>;
    create(args: { data: Record<string, unknown> }): Promise<PurchaseRow>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<PurchaseRow>;
  };
  videoCoursePurchasePayment: {
    findUnique(args: { where: Record<string, unknown> }): Promise<PaymentLedgerRow | null>;
    create(args: { data: Record<string, unknown> }): Promise<PaymentLedgerRow>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<PaymentLedgerRow>;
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

/**
 * Regras (espelham o fluxo do monitor):
 * - ANUAL: o primeiro pagamento (CHECKOUT_PAID ou PAYMENT_CONFIRMED, o que chegar antes) libera 12 meses; parcelas seguintes só entram no livro.
 * - MENSAL: CHECKOUT_PAID não libera (o PAYMENT_CONFIRMED é quem libera); cada pagamento novo estende +1 mês a partir do maior entre agora e o fim atual.
 * - Um pagamento (providerPaymentId) nunca estende duas vezes. Estorno do pagamento mais recente revoga a matrícula da compra; estorno de pagamento antigo só marca o livro.
 * - Cancelamento/expiração só vale antes de pago. Fim da assinatura só impede a próxima renovação (acesso até o fim do período pago).
 */
export async function applyPurchaseEvent(db: PurchaseDb, input: {
  environment: string; externalReference?: string; providerPaymentId?: string; providerSubscriptionId?: string; type: PurchaseEventType; occurredAt: Date; now?: Date; monitorAccess?: MonitorAccessPort;
}): Promise<PurchaseEventResult> {
  const where = input.externalReference
    ? { environment: input.environment, externalReference: input.externalReference }
    : input.providerSubscriptionId ? { environment: input.environment, providerSubscriptionId: input.providerSubscriptionId }
      : input.providerPaymentId ? { environment: input.environment, providerPaymentId: input.providerPaymentId } : null;
  if (!where) return { state: 'NOT_FOUND' };
  const purchase = await db.videoCoursePurchase.findFirst({ where });
  if (!purchase) return { state: 'NOT_FOUND' };
  const base = { purchaseId: purchase.id, studentId: purchase.studentId };
  const now = input.now ?? new Date();
  const monthly = purchase.billingInterval === 'MONTHLY';
  const pid = input.providerPaymentId;
  const link: Record<string, unknown> = {};
  if (input.providerSubscriptionId && !purchase.providerSubscriptionId) link.providerSubscriptionId = input.providerSubscriptionId;
  const ignored = (state: PurchaseEventResult['state']) => ({ ...base, state, status: purchase.status });

  if (input.type === 'SUBSCRIPTION_ENDED') {
    if (purchase.cancelAtPeriodEnd) return ignored('DUPLICATE');
    await db.videoCoursePurchase.update({ where: { id: purchase.id }, data: { cancelAtPeriodEnd: true, ...link } });
    return { ...base, state: 'APPLIED', status: purchase.status };
  }
  if (purchase.lastEventAt && input.occurredAt.getTime() < purchase.lastEventAt.getTime() && input.type === 'REFUNDED') return ignored('IGNORED_STALE');

  if (input.type === 'CANCELLED') {
    if (purchase.status === 'CANCELLED') return ignored('DUPLICATE');
    if (purchase.status !== 'PENDING' && purchase.status !== 'CHECKOUT_CREATION_FAILED') return ignored('IGNORED_TRANSITION');
    await db.videoCoursePurchase.update({ where: { id: purchase.id }, data: { status: 'CANCELLED', cancelledAt: now, lastEventAt: input.occurredAt, ...link } });
    return { ...base, state: 'APPLIED', status: 'CANCELLED' };
  }

  if (input.type === 'PAID') {
    if (purchase.status === 'REFUNDED') {
      // Chargeback em disputa (AWAITING_CHARGEBACK_REVERSAL) revogou o acesso; se o pagamento chega depois (disputa revertida a favor da loja), restaura — igual ao monitor.
      const pending = pid ? await db.videoCoursePurchasePayment.findUnique({ where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId: pid } } }) : null;
      if (!pending || pending.status !== 'CHARGEBACK_REVERSAL_PENDING') return ignored('IGNORED_TRANSITION');
      await db.videoCoursePurchasePayment.update({ where: { id: pending.id }, data: { status: 'CONFIRMED' } });
      if (pending.periodEnd.getTime() > now.getTime()) {
        await grantCourseEnrollment(db, { studentId: purchase.studentId, courseId: purchase.courseId, endsAt: pending.periodEnd, now, source: 'PURCHASE', purchaseId: purchase.id });
        if (purchase.kind === 'COMBO' && purchase.monitorId && input.monitorAccess) await input.monitorAccess.grant(db, { studentId: purchase.studentId, monitorId: purchase.monitorId, purchaseId: purchase.id, endsAt: pending.periodEnd });
      }
      await db.videoCoursePurchase.update({ where: { id: purchase.id }, data: { status: 'PAID', refundedAt: null, lastEventAt: input.occurredAt, ...link } });
      return { ...base, state: 'APPLIED', status: 'PAID' };
    }
    if (monthly && !pid) return ignored('IGNORED_TRANSITION'); // mensal: só o pagamento libera
    const ledger = pid ? await db.videoCoursePurchasePayment.findUnique({ where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId: pid } } }) : null;
    if (ledger) return ignored('DUPLICATE');
    const firstGrant = purchase.status !== 'PAID';
    if (!monthly && !firstGrant) { // anual já liberado: parcela/pagamento extra só no livro
      if (pid) await db.videoCoursePurchasePayment.create({ data: { purchaseId: purchase.id, environment: input.environment, providerPaymentId: pid, periodStart: now, periodEnd: now, grantedAccess: false, occurredAt: input.occurredAt } });
      return ignored('DUPLICATE');
    }
    const current = await db.videoCourseEnrollment.findUnique({ where: { studentId_courseId: { studentId: purchase.studentId, courseId: purchase.courseId } } });
    const ownsEnrollment = current && current.status === 'ACTIVE' && !current.revokedAt && current.purchaseId === purchase.id;
    const start = monthly && ownsEnrollment && current!.endsAt && current!.endsAt.getTime() > now.getTime() ? current!.endsAt : now;
    const endsAt = addMonths(start, purchase.serviceMonths);
    await grantCourseEnrollment(db, { studentId: purchase.studentId, courseId: purchase.courseId, endsAt, now, source: 'PURCHASE', purchaseId: purchase.id });
    if (purchase.kind === 'COMBO' && purchase.monitorId && input.monitorAccess) await input.monitorAccess.grant(db, { studentId: purchase.studentId, monitorId: purchase.monitorId, purchaseId: purchase.id, endsAt });
    if (pid) await db.videoCoursePurchasePayment.create({ data: { purchaseId: purchase.id, environment: input.environment, providerPaymentId: pid, periodStart: start, periodEnd: endsAt, grantedAccess: true, occurredAt: input.occurredAt } });
    await db.videoCoursePurchase.update({ where: { id: purchase.id }, data: { status: 'PAID', paidAt: purchase.status === 'PAID' ? undefined : now, lastEventAt: input.occurredAt, ...(pid && !purchase.providerPaymentId ? { providerPaymentId: pid } : {}), ...link } });
    return { ...base, state: 'APPLIED', status: 'PAID' };
  }

  // REFUNDED | CHARGEBACK_REVERSAL_PENDING (chargeback aguardando reversão: revoga agora, mas pode ser restaurado se o pagamento voltar)
  const pendingReversal = input.type === 'CHARGEBACK_REVERSAL_PENDING';
  if (purchase.status === 'REFUNDED' && !pendingReversal && pid) { // chargeback/estorno definitivo depois do "aguardando reversão": fecha o lançamento (não restaura mais)
    const open = await db.videoCoursePurchasePayment.findUnique({ where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId: pid } } });
    if (open?.status === 'CHARGEBACK_REVERSAL_PENDING') { await db.videoCoursePurchasePayment.update({ where: { id: open.id }, data: { status: 'REFUNDED' } }); return { ...base, state: 'APPLIED', status: 'REFUNDED' }; }
  }
  if (purchase.status === 'REFUNDED') return ignored('DUPLICATE');
  if (purchase.status !== 'PAID') return ignored('IGNORED_TRANSITION');
  let ledger = pid ? await db.videoCoursePurchasePayment.findUnique({ where: { environment_providerPaymentId: { environment: input.environment, providerPaymentId: pid } } }) : null;
  if (pendingReversal && pid && !ledger) { // anual sem lançamento do pagamento: registra com o fim atual do acesso, para poder restaurar
    const current = await db.videoCourseEnrollment.findUnique({ where: { studentId_courseId: { studentId: purchase.studentId, courseId: purchase.courseId } } });
    ledger = await db.videoCoursePurchasePayment.create({ data: { purchaseId: purchase.id, environment: input.environment, providerPaymentId: pid, periodStart: now, periodEnd: current?.endsAt ?? addMonths(now, purchase.serviceMonths), grantedAccess: false, occurredAt: input.occurredAt } });
  }
  if (ledger) {
    if (ledger.status === 'REFUNDED' || (ledger.status === 'CHARGEBACK_REVERSAL_PENDING' && pendingReversal)) return ignored('DUPLICATE');
    const enrollment = await db.videoCourseEnrollment.findUnique({ where: { studentId_courseId: { studentId: purchase.studentId, courseId: purchase.courseId } } });
    // CHECKOUT_PAID (anual) libera o acesso antes do PAYMENT_CONFIRMED, que então só registra o lançamento (periodEnd=agora, sem acesso próprio).
    // Ao entrar em "aguardando reversão", guarda o fim VIGENTE da matrícula no lançamento: é até onde a restauração deve voltar, em qualquer ordem dos eventos.
    const fimVigente = pendingReversal && enrollment?.endsAt && enrollment.endsAt.getTime() > ledger.periodEnd.getTime() ? { periodEnd: enrollment.endsAt } : {};
    await db.videoCoursePurchasePayment.update({ where: { id: ledger.id }, data: { status: pendingReversal ? 'CHARGEBACK_REVERSAL_PENDING' : 'REFUNDED', ...fimVigente } });
    if (!pendingReversal && ledger.grantedAccess && enrollment?.endsAt && ledger.periodEnd.getTime() < enrollment.endsAt.getTime()) return { ...base, state: 'APPLIED', status: 'PAID' }; // pagamento antigo: o mais recente ainda sustenta o acesso
  }
  await revokeCourseEnrollment(db, { studentId: purchase.studentId, courseId: purchase.courseId, now, onlyPurchaseId: purchase.id });
  if (purchase.kind === 'COMBO' && purchase.monitorId && input.monitorAccess) await input.monitorAccess.revoke(db, { studentId: purchase.studentId, monitorId: purchase.monitorId, purchaseId: purchase.id });
  await db.videoCoursePurchase.update({ where: { id: purchase.id }, data: { status: 'REFUNDED', refundedAt: now, lastEventAt: input.occurredAt, ...link } });
  return { ...base, state: 'APPLIED', status: 'REFUNDED' };
}
