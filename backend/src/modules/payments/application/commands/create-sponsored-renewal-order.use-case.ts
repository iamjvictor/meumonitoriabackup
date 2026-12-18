import { createHash } from 'node:crypto';
import type { HostedCheckoutResult, PaymentProvider } from '../../domain/ports/payment-provider.port.js';
import { buildRenewalQuote, type RenewalProductKind, type RenewalQuote } from '../../domain/sponsored-renewal-quote.js';
import {
  annualCreditCardInstallments,
  type CreateSponsoredSeatBatchUseCase,
  normalizeEmail,
  SponsoredBatchValidationError,
  sponsoredChargeType,
  sponsoredEnvironment,
  type SponsoredInterval,
} from './create-sponsored-seat-batch.use-case.js';

// Mesmo limite por pedido da compra de vagas e das colunas inteiras do PostgreSQL.
const MAX_RENEWAL_SEATS = 100;
const MAX_RENEWAL_GROUPS = 20;
const MAX_STORABLE_AMOUNT_CENTS = 2_147_483_647;

export type RenewalGroupInput = { monitorId?: string | null; courseId?: string | null; classId?: string; beneficiaryEmails: string[] };
export type RenewalOrderQuoteInput = { interval: SponsoredInterval; groups: RenewalGroupInput[] };
export type CreateRenewalOrderInput = RenewalOrderQuoteInput & {
  billingType: 'PIX' | 'CREDIT_CARD';
  expectedTotalAmountCents?: number;
  idempotencyKey: string;
  returnBaseUrl: string;
};

export type RenewalOrderChildBatch = {
  kind: RenewalProductKind;
  productId: string;
  classId: string | null;
  emails: string[];
  serviceMonths: number;
  grossPriceCents: number;
  platformAmountCents: number;
  teacherPercentage: string;
  totalAmountCents: number;
  requestFingerprint: string;
};

export type RenewalOrderRecord = { id: string; totalAmountCents: number; status: string; checkoutUrl: string | null; expiresAt: Date | null };

export interface SponsoredRenewalOrderRepository {
  /** Vencimento vigente de cada e-mail no produto (o maior fim de vaga ativa ou paga ainda não resgatada). */
  findCurrentEnds(kind: RenewalProductKind, productId: string, emails: string[], environment: string, now: Date): Promise<Map<string, Date>>;
  findOrderByIdempotency(teacherId: string, idempotencyKey: string, environment: string): Promise<{ fingerprint: string; order: RenewalOrderRecord } | null>;
  createPendingOrder(input: {
    teacherId: string;
    environment: string;
    interval: SponsoredInterval;
    billingType: 'PIX' | 'CREDIT_CARD';
    serviceMonths: number;
    totalAmountCents: number;
    idempotencyKey: string;
    requestFingerprint: string;
    batches: RenewalOrderChildBatch[];
  }): Promise<{ id: string; externalReference: string }>;
  saveCheckout(orderId: string, checkout: HostedCheckoutResult): Promise<void>;
  markCheckoutCreationFailed(orderId: string, message: string): Promise<void>;
}

type PreparedGroup = Awaited<ReturnType<CreateSponsoredSeatBatchUseCase['quoteForRenewal']>> & { classId: string | null };

/**
 * Renovação com alunos de turmas e produtos diferentes numa só cobrança.
 * Cada aluno paga o preço do produto que tem; o período é o mesmo para todos e
 * começa no vencimento individual. Cartão mensal recorrente fica só para seleção
 * de um único produto e turma (fluxo de lote existente).
 */
export class CreateSponsoredRenewalOrderUseCase {
  constructor(
    private readonly batches: Pick<CreateSponsoredSeatBatchUseCase, 'quoteForRenewal'>,
    private readonly repository: SponsoredRenewalOrderRepository,
    private readonly provider: PaymentProvider,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async quote(teacherUserId: string, input: RenewalOrderQuoteInput) {
    const { quote } = await this.prepare(teacherUserId, input);
    return formatQuote(input.interval, quote);
  }

  async execute(teacherUserId: string, input: CreateRenewalOrderInput) {
    const idempotencyKey = input.idempotencyKey.trim();
    if (!idempotencyKey) throw new SponsoredBatchValidationError('IDEMPOTENCY_KEY_REQUIRED');
    if (input.billingType !== 'PIX' && input.billingType !== 'CREDIT_CARD') throw new SponsoredBatchValidationError('INVALID_BILLING_TYPE');
    if (input.interval === 'MONTHLY' && input.billingType === 'CREDIT_CARD') throw new SponsoredBatchValidationError('MIXED_RECURRING_CARD_NOT_ALLOWED');
    const { teacherId, groups, quote } = await this.prepare(teacherUserId, input);
    const environment = sponsoredEnvironment();
    const fingerprint = renewalFingerprint(input.interval, input.billingType, groups);

    const previous = await this.repository.findOrderByIdempotency(teacherId, idempotencyKey, environment);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new SponsoredBatchValidationError('IDEMPOTENCY_KEY_REUSED');
      if (!previous.order.checkoutUrl) {
        throw new SponsoredBatchValidationError(previous.order.status === 'CHECKOUT_CREATION_FAILED' ? 'CHECKOUT_CREATION_FAILED' : 'CHECKOUT_PENDING');
      }
      return { orderId: previous.order.id, amountCents: previous.order.totalAmountCents, checkoutUrl: previous.order.checkoutUrl, expiresAt: previous.order.expiresAt };
    }
    if (input.expectedTotalAmountCents !== undefined && input.expectedTotalAmountCents !== quote.totalAmountCents) {
      throw new SponsoredBatchValidationError('PRICE_CHANGED');
    }

    const order = await this.repository.createPendingOrder({
      teacherId,
      environment,
      interval: input.interval,
      billingType: input.billingType,
      serviceMonths: quote.serviceMonths,
      totalAmountCents: quote.totalAmountCents,
      idempotencyKey,
      requestFingerprint: fingerprint,
      batches: groups.map((group) => ({
        kind: group.kind,
        productId: group.productId,
        classId: group.classId,
        emails: group.emails,
        serviceMonths: group.serviceMonths,
        grossPriceCents: group.grossPriceCents,
        platformAmountCents: group.platformAmountCents,
        teacherPercentage: group.teacherPercentage.toFixed(4),
        totalAmountCents: group.platformAmountCents * group.emails.length,
        requestFingerprint: renewalFingerprint(input.interval, input.billingType, [group]),
      })),
    });
    const callbackBase = input.returnBaseUrl.replace(/\/$/, '');
    const seatCount = quote.lines.length;
    try {
      const checkout = await this.provider.createHostedCheckout({
        externalReference: order.externalReference,
        monitorName: 'Renovação de vagas patrocinadas',
        description: `Renovação ${input.interval === 'ANNUAL' ? 'anual' : 'mensal'} patrocinada (${seatCount} ${seatCount === 1 ? 'vaga' : 'vagas'})`,
        amountCents: quote.totalAmountCents,
        successUrl: `${callbackBase}/checkout/retorno?renewalOrderId=${order.id}&status=success`,
        cancelUrl: `${callbackBase}/checkout/retorno?renewalOrderId=${order.id}&status=cancelled`,
        expiredUrl: `${callbackBase}/checkout/retorno?renewalOrderId=${order.id}&status=expired`,
        nextDueDate: this.clock().toISOString().slice(0, 10),
        splits: [],
        billingType: input.billingType,
        chargeType: sponsoredChargeType(input.interval, input.billingType),
        ...annualCreditCardInstallments(input.interval, input.billingType),
        items: quote.groups.map((group) => ({
          name: group.productName,
          description: `${group.seatCount} ${group.seatCount === 1 ? 'vaga renovada' : 'vagas renovadas'}`,
          quantity: group.seatCount,
          unitAmountCents: group.unitAmountCents,
        })),
      });
      await this.repository.saveCheckout(order.id, checkout);
      return { orderId: order.id, amountCents: quote.totalAmountCents, checkoutUrl: checkout.checkoutUrl, expiresAt: checkout.expiresAt };
    } catch (error) {
      await this.repository.markCheckoutCreationFailed(order.id, error instanceof Error ? error.message : 'CHECKOUT_CREATION_FAILED');
      throw error;
    }
  }

  private async prepare(teacherUserId: string, input: RenewalOrderQuoteInput) {
    if (input.interval !== 'MONTHLY' && input.interval !== 'ANNUAL') throw new SponsoredBatchValidationError('INVALID_BILLING_INTERVAL');
    if (!Array.isArray(input.groups) || input.groups.length < 2) throw new SponsoredBatchValidationError('MIXED_SELECTION_REQUIRED');
    if (input.groups.length > MAX_RENEWAL_GROUPS) throw new SponsoredBatchValidationError('TOO_MANY_RENEWAL_GROUPS');
    const seatCount = input.groups.reduce((total, group) => total + (Array.isArray(group.beneficiaryEmails) ? group.beneficiaryEmails.length : 0), 0);
    if (seatCount > MAX_RENEWAL_SEATS) throw new SponsoredBatchValidationError('TOO_MANY_BENEFICIARIES');

    const seenGroups = new Set<string>();
    const seenSeats = new Set<string>();
    for (const group of input.groups) {
      const product = group.courseId ? `COURSE:${group.courseId}` : `MONITOR:${group.monitorId}`;
      const groupKey = `${product}:${group.classId ?? ''}`;
      if (seenGroups.has(groupKey)) throw new SponsoredBatchValidationError('DUPLICATE_RENEWAL_GROUP');
      seenGroups.add(groupKey);
      for (const email of group.beneficiaryEmails ?? []) {
        const seatKey = `${product}:${normalizeEmail(email)}`;
        if (seenSeats.has(seatKey)) throw new SponsoredBatchValidationError('DUPLICATE_BENEFICIARY_EMAIL');
        seenSeats.add(seatKey);
      }
    }

    const groups: PreparedGroup[] = [];
    for (const group of input.groups) {
      const prepared = await this.batches.quoteForRenewal(teacherUserId, {
        monitorId: group.monitorId, courseId: group.courseId, classId: group.classId, interval: input.interval, beneficiaryEmails: group.beneficiaryEmails,
      });
      groups.push({ ...prepared, classId: group.classId ?? null });
    }
    const teacherId = groups[0]!.teacherId;
    if (groups.some((group) => group.teacherId !== teacherId)) throw new SponsoredBatchValidationError('MONITOR_NOT_AVAILABLE');

    const now = this.clock();
    const environment = sponsoredEnvironment();
    const quoteGroups = [];
    for (const group of groups) {
      const ends = await this.repository.findCurrentEnds(group.kind, group.productId, group.emails, environment, now);
      quoteGroups.push({
        kind: group.kind, productId: group.productId, productName: group.productName, classId: group.classId,
        unitAmountCents: group.platformAmountCents,
        students: group.emails.map((email) => ({ email, currentEndsAt: ends.get(email) ?? null })),
      });
    }
    const quote = buildRenewalQuote(quoteGroups, groups[0]!.serviceMonths, now);
    if (quote.totalAmountCents > MAX_STORABLE_AMOUNT_CENTS) throw new SponsoredBatchValidationError('BATCH_AMOUNT_TOO_HIGH');
    return { teacherId, groups, quote };
  }
}

function formatQuote(interval: SponsoredInterval, quote: RenewalQuote) {
  return {
    interval,
    serviceMonths: quote.serviceMonths,
    seatCount: quote.lines.length,
    lines: quote.lines,
    groups: quote.groups,
    totalAmountCents: quote.totalAmountCents,
    allowedBillingTypes: interval === 'MONTHLY' ? ['PIX'] as const : ['PIX', 'CREDIT_CARD'] as const,
  };
}

function renewalFingerprint(interval: SponsoredInterval, billingType: 'PIX' | 'CREDIT_CARD', groups: Array<{ kind: RenewalProductKind; productId: string; classId: string | null; emails: string[] }>) {
  const normalized = groups
    .map((group) => ({ kind: group.kind, productId: group.productId, classId: group.classId, emails: [...group.emails].sort() }))
    .sort((a, b) => `${a.kind}:${a.productId}:${a.classId ?? ''}`.localeCompare(`${b.kind}:${b.productId}:${b.classId ?? ''}`));
  return createHash('sha256').update(JSON.stringify({ interval, billingType, groups: normalized })).digest('hex');
}
