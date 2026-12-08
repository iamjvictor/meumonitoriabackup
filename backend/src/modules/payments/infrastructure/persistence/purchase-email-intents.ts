import type { Prisma } from '@prisma/client';
import type { EmailOutboxRepository } from '../../../email/outbox.repository.js';
import { enqueueTransactionalEmail } from '../../../email/transactional-email.js';
import {
  renderPaymentOverdueEmail,
  renderPaymentRefundedEmail,
  renderPurchaseConfirmedEmail,
  renderSubscriptionCanceledEmail,
  renderSubscriptionRenewedEmail,
  renderTeacherNewSaleEmail,
} from '../../../email/templates/purchase-emails.js';

/**
 * E-mails de compra (aluno e professor), gravados na caixa de saída dentro da mesma transação que aplica o webhook do Asaas.
 *
 * - Idempotência: `payment-success:<asaasPaymentId>` para o e-mail de pagamento aceito e
 *   `<purpose>:<asaasPaymentId | subscriptionId>:<evento>` nos demais. O webhook repetido gera um único e-mail.
 * - Assinatura: a 1ª cobrança da assinatura (identidade consultada no Asaas e gravada) dispara PURCHASE_CONFIRMED (+ TEACHER_NEW_SALE); as
 *   seguintes, SUBSCRIPTION_RENEWED. As duas dividem a mesma chave por cobrança, então uma cobrança nunca gera as duas,
 *   mesmo recebendo CONFIRMED e depois RECEIVED.
 * - Estorno: só PAYMENT_REFUNDED e PAYMENT_PARTIALLY_REFUNDED avisam o aluno. Chargeback pedido, em disputa ou
 *   aguardando reversão não gera e-mail.
 * - Turma patrocinada tem e-mails próprios (SponsoredSeatEmailIntents) e nunca passa por aqui.
 * - O professor recebe apenas nome do aluno, produto e valores; nunca e-mail ou CPF.
 * - Ambiente: com ASAAS_ENV=sandbox o processador da outbox só envia para EMAIL_SANDBOX_ALLOWED_RECIPIENTS; os demais
 *   destinatários ficam BLOCKED e nada sai pela Resend.
 */
export type PurchaseEmailTransaction = Prisma.TransactionClient;
export type TransactionalEmailDeps = { outbox?: Pick<EmailOutboxRepository, 'enqueue'>; from?: string };
export type PurchaseEmailIntentsOptions = TransactionalEmailDeps & { frontBaseUrl?: string };

export const PURCHASE_EMAIL_PURPOSES = [
  'PURCHASE_CONFIRMED', 'TEACHER_NEW_SALE', 'PAYMENT_OVERDUE', 'SUBSCRIPTION_RENEWED', 'SUBSCRIPTION_CANCELED', 'PAYMENT_REFUNDED',
] as const;

/** Chave única do e-mail de pagamento aceito, dividida por PURCHASE_CONFIRMED e SUBSCRIPTION_RENEWED. */
export function paidPaymentEmailKey(paymentId: string) {
  if (!paymentId.trim()) throw new Error('Paid payment email key requires a payment id');
  return `payment-success:${paymentId.trim()}`;
}
export type PurchaseEmailPurpose = typeof PURCHASE_EMAIL_PURPOSES[number];

/** Chave estável do e-mail. Eventos distintos da mesma cobrança (ex.: estorno total e parcial) geram e-mails distintos. */
export function purchaseEmailIdempotencyKey(purpose: PurchaseEmailPurpose, resourceId: string, event: string): string {
  if (!purpose || !resourceId.trim() || !event.trim()) throw new Error('Purchase email idempotency key requires purpose, resource and event');
  return `${purpose}:${resourceId.trim()}:${event.trim()}`;
}

export type PurchaseConfirmedInput = {
  paymentId: string; studentName: string; studentEmail: string; productName: string; amountCents: number;
  paymentMethod: string; accessUrl: string;
};
export type TeacherNewSaleInput = {
  paymentId: string; teacherName: string; teacherEmail: string; studentName: string; productName: string;
  grossAmountCents: number; teacherNetAmountCents: number;
};
export type PaymentOverdueInput = {
  paymentId: string; studentName: string; studentEmail: string; productName: string; amountCents: number; dueAt: Date; invoiceUrl: string;
};
export type SubscriptionRenewedInput = {
  paymentId: string; studentName: string; studentEmail: string; planName: string; amountCents: number; nextDueAt: Date;
};
export type SubscriptionCanceledInput = {
  resourceId: string; studentName: string; studentEmail: string; planName: string; accessUntil: Date;
};
export type PaymentRefundedInput = {
  paymentId: string; event: 'REFUNDED' | 'PARTIALLY_REFUNDED';
  studentName: string; studentEmail: string; productName: string; refundedAmountCents: number; accessEffect: 'REVOKED' | 'KEPT';
};

export class PurchaseEmailIntents {
  private readonly deps: TransactionalEmailDeps;
  private readonly frontBaseUrl: string;

  constructor(options: PurchaseEmailIntentsOptions = {}) {
    const { frontBaseUrl, ...deps } = options;
    this.deps = deps;
    this.frontBaseUrl = (frontBaseUrl ?? process.env.PUBLIC_FRONT_URL ?? '').trim().replace(/\/+$/, '');
  }

  /** Confirmação da 1ª cobrança que libera o acesso. Aluno. O botão leva à página do produto comprado. */
  enqueuePurchaseConfirmed(tx: PurchaseEmailTransaction, input: PurchaseConfirmedInput) {
    return enqueueTransactionalEmail(tx, {
      purpose: 'PURCHASE_CONFIRMED',
      recipient: input.studentEmail,
      idempotencyKey: paidPaymentEmailKey(input.paymentId),
      template: renderPurchaseConfirmedEmail,
      data: {
        studentName: input.studentName, productName: input.productName, amountCents: input.amountCents,
        paymentMethod: input.paymentMethod, accessUrl: input.accessUrl,
      },
    }, this.deps);
  }

  /** Nova venda para o dono do produto, mesmo com repasse zero. Sem e-mail nem CPF do aluno. */
  enqueueTeacherNewSale(tx: PurchaseEmailTransaction, input: TeacherNewSaleInput) {
    return enqueueTransactionalEmail(tx, {
      purpose: 'TEACHER_NEW_SALE',
      recipient: input.teacherEmail,
      idempotencyKey: purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', input.paymentId, 'PAID'),
      template: renderTeacherNewSaleEmail,
      data: {
        teacherName: input.teacherName, studentName: input.studentName, productName: input.productName,
        grossAmountCents: input.grossAmountCents, teacherNetAmountCents: input.teacherNetAmountCents,
      },
    }, this.deps);
  }

  enqueuePaymentOverdue(tx: PurchaseEmailTransaction, input: PaymentOverdueInput) {
    return enqueueTransactionalEmail(tx, {
      purpose: 'PAYMENT_OVERDUE',
      recipient: input.studentEmail,
      idempotencyKey: purchaseEmailIdempotencyKey('PAYMENT_OVERDUE', input.paymentId, 'OVERDUE'),
      template: renderPaymentOverdueEmail,
      data: {
        studentName: input.studentName, productName: input.productName, amountCents: input.amountCents,
        dueAt: input.dueAt, invoiceUrl: input.invoiceUrl,
      },
    }, this.deps);
  }

  enqueueSubscriptionRenewed(tx: PurchaseEmailTransaction, input: SubscriptionRenewedInput) {
    return enqueueTransactionalEmail(tx, {
      purpose: 'SUBSCRIPTION_RENEWED',
      recipient: input.studentEmail,
      idempotencyKey: paidPaymentEmailKey(input.paymentId),
      template: renderSubscriptionRenewedEmail,
      data: { studentName: input.studentName, planName: input.planName, amountCents: input.amountCents, nextDueAt: input.nextDueAt },
    }, this.deps);
  }

  enqueueSubscriptionCanceled(tx: PurchaseEmailTransaction, input: SubscriptionCanceledInput) {
    return enqueueTransactionalEmail(tx, {
      purpose: 'SUBSCRIPTION_CANCELED',
      recipient: input.studentEmail,
      idempotencyKey: purchaseEmailIdempotencyKey('SUBSCRIPTION_CANCELED', input.resourceId, 'CANCELED'),
      template: renderSubscriptionCanceledEmail,
      data: { studentName: input.studentName, planName: input.planName, accessUntil: input.accessUntil },
    }, this.deps);
  }

  enqueuePaymentRefunded(tx: PurchaseEmailTransaction, input: PaymentRefundedInput) {
    return enqueueTransactionalEmail(tx, {
      purpose: 'PAYMENT_REFUNDED',
      recipient: input.studentEmail,
      idempotencyKey: purchaseEmailIdempotencyKey('PAYMENT_REFUNDED', input.paymentId, input.event),
      template: renderPaymentRefundedEmail,
      data: {
        studentName: input.studentName, productName: input.productName,
        refundedAmountCents: input.refundedAmountCents, accessEffect: input.accessEffect,
      },
    }, this.deps);
  }

  /** Página dos agentes do aluno, onde os monitores comprados aparecem. A página não aceita parâmetro de monitor. */
  monitorUrl() {
    return `${this.frontBaseUrl}/areadoaluno/agentes`;
  }

  /** Página de um curso comprado. */
  courseUrl(courseId: string) {
    return `${this.frontBaseUrl}/areadoaluno/cursos/${encodeURIComponent(courseId)}`;
  }

  /** Área do aluno, usada quando a compra é uma assinatura de plano. */
  studentAreaUrl() {
    return `${this.frontBaseUrl}/areadoaluno`;
  }
}
