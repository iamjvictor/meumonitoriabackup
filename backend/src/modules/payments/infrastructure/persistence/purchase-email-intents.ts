import type { Prisma } from '@prisma/client';
import type { EmailPayload } from '../../../email/outbox-crypto.js';
import type { EmailOutboxRepository } from '../../../email/outbox.repository.js';
import { enqueueTransactionalEmail, trackAfterCommit } from '../../../email/transactional-email.js';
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
 * - Assinatura: a 1ª cobrança dispara PURCHASE_CONFIRMED e o aviso "Nova venda" ao professor; as seguintes disparam
 *   SUBSCRIPTION_RENEWED e o aviso "Renovação". O aluno recebe um só e-mail de pagamento por cobrança (chave
 *   `payment-success:<paymentId>`), mesmo com CONFIRMED e depois RECEIVED.
 * - O webhook nunca consulta o Asaas. Quando a identidade da 1ª cobrança ainda não está gravada, os dois e-mails ficam
 *   pendentes na caixa de saída e são classificados no envio (PurchaseEmailClassifier), fora do caminho do acesso.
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
  'PAYMENT_SUCCESS', 'PURCHASE_CONFIRMED', 'TEACHER_NEW_SALE', 'PAYMENT_OVERDUE', 'SUBSCRIPTION_RENEWED', 'SUBSCRIPTION_CANCELED', 'PAYMENT_REFUNDED',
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

/** Dados de uma cobrança paga de uma compra comum, usados na classificação (no webhook ou no envio). */
export type PaidPaymentInput = {
  paymentId: string; subscriptionId: string; studentName: string; studentEmail: string; productName: string;
  amountCents: number; paymentMethod: string; nextDueAt: Date;
  teacher: { name: string; email: string } | null; teacherNetAmountCents: number;
};

/** E-mail de pagamento ainda sem classificação (compra ou renovação); resolvido no envio, fora do webhook. */
export type PendingPaidEmailPayload = EmailPayload & { pending: 'STUDENT' | 'TEACHER'; input: PaidPaymentInput };

export function isPendingPaidEmailPayload(payload: EmailPayload): payload is PendingPaidEmailPayload {
  const pending = (payload as { pending?: unknown }).pending;
  return pending === 'STUDENT' || pending === 'TEACHER';
}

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

  /** E-mails já classificados. 1ª cobrança = compra + "Nova venda"; seguintes = renovação + "Renovação". */
  async enqueueClassifiedPaidEmails(tx: PurchaseEmailTransaction, input: PaidPaymentInput, isFirstCharge: boolean) {
    const student = isFirstCharge
      ? await enqueueTransactionalEmail(tx, {
        purpose: 'PURCHASE_CONFIRMED', recipient: input.studentEmail, idempotencyKey: paidPaymentEmailKey(input.paymentId), template: renderPurchaseConfirmedEmail,
        data: { studentName: input.studentName, productName: input.productName, amountCents: input.amountCents, paymentMethod: input.paymentMethod, accessUrl: this.monitorUrl() },
      }, this.deps)
      : await enqueueTransactionalEmail(tx, {
        purpose: 'SUBSCRIPTION_RENEWED', recipient: input.studentEmail, idempotencyKey: paidPaymentEmailKey(input.paymentId), template: renderSubscriptionRenewedEmail,
        data: { studentName: input.studentName, planName: input.productName, amountCents: input.amountCents, nextDueAt: input.nextDueAt },
      }, this.deps);
    return [student, await this.enqueueTeacherPaymentNotice(tx, input, isFirstCharge)];
  }

  /**
   * E-mails sem classificação: o webhook só os registra na caixa de saída, na mesma transação, e a classificação
   * (com a consulta ao Asaas, se preciso) acontece no envio.
   */
  async enqueuePendingPaidEmails(tx: PurchaseEmailTransaction, input: PaidPaymentInput) {
    if (!this.deps.outbox || !this.deps.from) return [];
    const pending = (kind: 'STUDENT' | 'TEACHER', recipient: string): PendingPaidEmailPayload =>
      ({ from: this.deps.from!, to: recipient, subject: 'Pagamento recebido', html: '', text: '', pending: kind, input });
    const student = await this.deps.outbox.enqueue(tx, {
      idempotencyKey: paidPaymentEmailKey(input.paymentId), purpose: 'PAYMENT_SUCCESS', recipient: input.studentEmail,
      payload: pending('STUDENT', input.studentEmail),
    });
    trackAfterCommit(tx, student.id, 'PAYMENT_SUCCESS');
    if (!input.teacher) return [student, null];
    const teacher = await this.deps.outbox.enqueue(tx, {
      idempotencyKey: purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', input.paymentId, 'PAID'), purpose: 'TEACHER_NEW_SALE', recipient: input.teacher.email,
      payload: pending('TEACHER', input.teacher.email),
    });
    trackAfterCommit(tx, teacher.id, 'TEACHER_NEW_SALE');
    return [student, teacher];
  }

  /** Conteúdo final do e-mail do aluno para uma cobrança classificada. */
  renderStudentPaidEmail(input: PaidPaymentInput, isFirstCharge: boolean): EmailPayload {
    const content = isFirstCharge
      ? renderPurchaseConfirmedEmail({ studentName: input.studentName, productName: input.productName, amountCents: input.amountCents, paymentMethod: input.paymentMethod, accessUrl: this.monitorUrl() })
      : renderSubscriptionRenewedEmail({ studentName: input.studentName, planName: input.productName, amountCents: input.amountCents, nextDueAt: input.nextDueAt });
    return { from: this.deps.from ?? '', to: input.studentEmail, subject: content.subject, html: content.html, text: content.text };
  }

  /** Conteúdo final do aviso ao professor para uma cobrança classificada. */
  renderTeacherPaidEmail(input: PaidPaymentInput, isFirstCharge: boolean): EmailPayload {
    const content = renderTeacherNewSaleEmail({
      teacherName: input.teacher!.name, studentName: input.studentName, productName: input.productName,
      grossAmountCents: input.amountCents, teacherNetAmountCents: input.teacherNetAmountCents, kind: isFirstCharge ? 'NEW_SALE' : 'RENEWAL',
    });
    return { from: this.deps.from ?? '', to: input.teacher!.email, subject: content.subject, html: content.html, text: content.text };
  }

  /** Aviso ao dono do produto a cada cobrança paga, mesmo com repasse zero. Sem e-mail nem CPF do aluno. */
  private enqueueTeacherPaymentNotice(tx: PurchaseEmailTransaction, input: PaidPaymentInput, isFirstCharge: boolean) {
    if (!input.teacher) return Promise.resolve(null);
    return enqueueTransactionalEmail(tx, {
      purpose: 'TEACHER_NEW_SALE',
      recipient: input.teacher.email,
      idempotencyKey: purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', input.paymentId, 'PAID'),
      template: renderTeacherNewSaleEmail,
      data: {
        teacherName: input.teacher.name, studentName: input.studentName, productName: input.productName,
        grossAmountCents: input.amountCents, teacherNetAmountCents: input.teacherNetAmountCents, kind: isFirstCharge ? 'NEW_SALE' : 'RENEWAL',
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

  /**
   * Página dos agentes do aluno, onde os monitores comprados aparecem. A página não aceita parâmetro de monitor.
   * TODO(curso): quando o webhook passar a vender cursos, apontar para /areadoaluno/cursos/<courseId>.
   */
  monitorUrl() {
    return `${this.frontBaseUrl}/areadoaluno/agentes`;
  }

}
