export type PurchaseConfirmedEmailData = {
  studentName: string;
  productName: string;
  amountCents: number;
  paymentMethod: string;
  /** Absolute URL built from PUBLIC_FRONT_URL by the caller. */
  accessUrl: string;
};

export type TeacherNewSaleEmailData = {
  teacherName: string;
  studentName: string;
  productName: string;
  grossAmountCents: number;
  teacherNetAmountCents: number;
};

export type PaymentOverdueEmailData = {
  studentName: string;
  productName: string;
  amountCents: number;
  dueAt: Date;
  invoiceUrl: string;
};

export type SubscriptionRenewedEmailData = {
  studentName: string;
  planName: string;
  amountCents: number;
  nextDueAt: Date;
};

export type SubscriptionCanceledEmailData = {
  studentName: string;
  planName: string;
  accessUntil: Date;
};

export type PaymentRefundedEmailData = {
  studentName: string;
  productName: string;
  refundedAmountCents: number;
  accessEffect: 'REVOKED' | 'KEPT';
};

export type PurchaseEmailContent = { subject: string; html: string; text: string };

export function renderPurchaseConfirmedEmail(data: PurchaseConfirmedEmailData): PurchaseEmailContent {
  const amount = formatBrl(data.amountCents);
  const paymentMethod = formatPaymentMethod(data.paymentMethod);
  const accessUrl = safeAbsoluteUrl(data.accessUrl);
  const subject = `Compra confirmada: ${data.productName}`;
  return {
    subject,
    html: `<main><h1>Compra confirmada</h1><p>Olá, ${escapeHtml(data.studentName)}.</p><p>Produto: ${escapeHtml(data.productName)}</p><p>Valor: ${amount}</p><p>Forma de pagamento: ${escapeHtml(paymentMethod)}</p><p><a href="${escapeHtml(accessUrl)}">Acessar</a></p></main>`,
    text: `Olá, ${data.studentName}. Sua compra de ${data.productName} foi confirmada. Valor: ${amount}. Forma de pagamento: ${paymentMethod}. Acesse: ${accessUrl}`,
  };
}

export function renderTeacherNewSaleEmail(data: TeacherNewSaleEmailData): PurchaseEmailContent {
  const grossAmount = formatBrl(data.grossAmountCents);
  const teacherNetAmount = formatBrl(data.teacherNetAmountCents);
  const subject = `Nova venda: ${data.productName}`;
  return {
    subject,
    html: `<main><h1>Nova venda</h1><p>Olá, ${escapeHtml(data.teacherName)}.</p><p>Aluno: ${escapeHtml(data.studentName)}</p><p>Produto: ${escapeHtml(data.productName)}</p><p>Valor bruto: ${grossAmount}</p><p>Valor líquido: ${teacherNetAmount}</p></main>`,
    text: `Olá, ${data.teacherName}. Uma nova venda foi realizada. Aluno: ${data.studentName}. Produto: ${data.productName}. Valor bruto: ${grossAmount}. Valor líquido: ${teacherNetAmount}.`,
  };
}

export function renderPaymentOverdueEmail(data: PaymentOverdueEmailData): PurchaseEmailContent {
  const amount = formatBrl(data.amountCents);
  const dueAt = formatDate(data.dueAt);
  const invoiceUrl = safeAbsoluteUrl(data.invoiceUrl);
  const subject = `Pagamento pendente: ${data.productName}`;
  return {
    subject,
    html: `<main><h1>Pagamento pendente</h1><p>Olá, ${escapeHtml(data.studentName)}.</p><p>Produto: ${escapeHtml(data.productName)}</p><p>Valor: ${amount}</p><p>Vencimento: ${dueAt}</p><p><a href="${escapeHtml(invoiceUrl)}">Pagar agora</a></p></main>`,
    text: `Olá, ${data.studentName}. O pagamento de ${data.productName} está pendente. Valor: ${amount}. Vencimento: ${dueAt}. Pague: ${invoiceUrl}`,
  };
}

export function renderSubscriptionRenewedEmail(data: SubscriptionRenewedEmailData): PurchaseEmailContent {
  const amount = formatBrl(data.amountCents);
  const nextDueAt = formatDate(data.nextDueAt);
  const subject = `Assinatura renovada: ${data.planName}`;
  return {
    subject,
    html: `<main><h1>Assinatura renovada</h1><p>Olá, ${escapeHtml(data.studentName)}.</p><p>Plano: ${escapeHtml(data.planName)}</p><p>Valor: ${amount}</p><p>Próximo vencimento: ${nextDueAt}</p></main>`,
    text: `Olá, ${data.studentName}. Sua assinatura ${data.planName} foi renovada. Valor: ${amount}. Próximo vencimento: ${nextDueAt}.`,
  };
}

export function renderSubscriptionCanceledEmail(data: SubscriptionCanceledEmailData): PurchaseEmailContent {
  const accessUntil = formatDate(data.accessUntil);
  const subject = `Assinatura cancelada: ${data.planName}`;
  return {
    subject,
    html: `<main><h1>Assinatura cancelada</h1><p>Olá, ${escapeHtml(data.studentName)}.</p><p>Plano: ${escapeHtml(data.planName)}</p><p>Seu acesso permanece disponível até ${accessUntil}.</p></main>`,
    text: `Olá, ${data.studentName}. Sua assinatura ${data.planName} foi cancelada. Seu acesso permanece disponível até ${accessUntil}.`,
  };
}

export function renderPaymentRefundedEmail(data: PaymentRefundedEmailData): PurchaseEmailContent {
  const refundedAmount = formatBrl(data.refundedAmountCents);
  const accessEffect = data.accessEffect === 'REVOKED'
    ? 'Seu acesso ao produto foi encerrado.'
    : 'Seu acesso ao produto permanece ativo.';
  const subject = `Estorno realizado: ${data.productName}`;
  return {
    subject,
    html: `<main><h1>Estorno realizado</h1><p>Olá, ${escapeHtml(data.studentName)}.</p><p>Produto: ${escapeHtml(data.productName)}</p><p>Valor estornado: ${refundedAmount}</p><p>${escapeHtml(accessEffect)}</p></main>`,
    text: `Olá, ${data.studentName}. O pagamento de ${data.productName} foi estornado. Valor estornado: ${refundedAmount}. ${accessEffect}`,
  };
}

function formatBrl(amountCents: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(amountCents / 100);
}

function formatDate(date: Date): string {
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long', timeZone: 'America/Sao_Paulo' }).format(date);
}

function formatPaymentMethod(billingType: string): string {
  const labels: Record<string, string> = {
    PIX: 'Pix',
    CREDIT_CARD: 'Cartão de crédito',
    BOLETO: 'Boleto',
    UNDEFINED: 'Não informada',
  };
  return labels[billingType] ?? 'Não informada';
}

function safeAbsoluteUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('Email link must use HTTP or HTTPS');
  return url.toString();
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}
