import assert from 'node:assert/strict';
import test from 'node:test';
import {
  renderPaymentOverdueEmail,
  renderPaymentRefundedEmail,
  renderPurchaseConfirmedEmail,
  renderSubscriptionCanceledEmail,
  renderSubscriptionRenewedEmail,
  renderTeacherNewSaleEmail,
} from '../purchase-emails.js';

const frontUrl = 'https://app.example.test';

test('renders the PURCHASE_CONFIRMED template snapshot', () => {
  assert.deepEqual(renderPurchaseConfirmedEmail({
    studentName: 'Ana', productName: 'Monitor de Direito', amountCents: 12990,
    paymentMethod: 'PIX', accessUrl: `${frontUrl}/dashboard`,
  }), {
    subject: 'Compra confirmada: Monitor de Direito',
    html: '<main><h1>Compra confirmada</h1><p>Olá, Ana.</p><p>Produto: Monitor de Direito</p><p>Valor: R$ 129,90</p><p>Forma de pagamento: Pix</p><p><a href="https://app.example.test/dashboard">Acessar</a></p></main>',
    text: 'Olá, Ana. Sua compra de Monitor de Direito foi confirmada. Valor: R$ 129,90. Forma de pagamento: Pix. Acesse: https://app.example.test/dashboard',
  });
});

test('renders the TEACHER_NEW_SALE template snapshot without student contact data', () => {
  const result = renderTeacherNewSaleEmail({
    teacherName: 'Carlos', studentName: 'Ana', productName: 'Curso de Direito',
    grossAmountCents: 12990, teacherNetAmountCents: 10392,
  });
  assert.deepEqual(result, {
    subject: 'Nova venda: Curso de Direito',
    html: '<main><h1>Nova venda</h1><p>Olá, Carlos.</p><p>Aluno: Ana</p><p>Produto: Curso de Direito</p><p>Valor bruto: R$ 129,90</p><p>Valor líquido: R$ 103,92</p></main>',
    text: 'Olá, Carlos. Uma nova venda foi realizada. Aluno: Ana. Produto: Curso de Direito. Valor bruto: R$ 129,90. Valor líquido: R$ 103,92.',
  });
  assert.doesNotMatch(`${result.html} ${result.text}`, /@|\d{3}\.\d{3}\.\d{3}-\d{2}/);
});

test('renders the PAYMENT_OVERDUE template snapshot', () => {
  assert.deepEqual(renderPaymentOverdueEmail({
    studentName: 'Ana', productName: 'Monitor de Direito', amountCents: 12990,
    dueAt: new Date('2026-12-10T12:00:00.000Z'), invoiceUrl: 'https://asaas.example.test/invoice/123',
  }), {
    subject: 'Pagamento pendente: Monitor de Direito',
    html: '<main><h1>Pagamento pendente</h1><p>Olá, Ana.</p><p>Produto: Monitor de Direito</p><p>Valor: R$ 129,90</p><p>Vencimento: 10 de dezembro de 2026</p><p><a href="https://asaas.example.test/invoice/123">Pagar agora</a></p></main>',
    text: 'Olá, Ana. O pagamento de Monitor de Direito está pendente. Valor: R$ 129,90. Vencimento: 10 de dezembro de 2026. Pague: https://asaas.example.test/invoice/123',
  });
});

test('renders the SUBSCRIPTION_RENEWED template snapshot', () => {
  assert.deepEqual(renderSubscriptionRenewedEmail({
    studentName: 'Ana', planName: 'Plano anual', amountCents: 9900,
    nextDueAt: new Date('2027-12-10T12:00:00.000Z'),
  }), {
    subject: 'Assinatura renovada: Plano anual',
    html: '<main><h1>Assinatura renovada</h1><p>Olá, Ana.</p><p>Plano: Plano anual</p><p>Valor: R$ 99,00</p><p>Próximo vencimento: 10 de dezembro de 2027</p></main>',
    text: 'Olá, Ana. Sua assinatura Plano anual foi renovada. Valor: R$ 99,00. Próximo vencimento: 10 de dezembro de 2027.',
  });
});

test('renders the SUBSCRIPTION_CANCELED template snapshot', () => {
  assert.deepEqual(renderSubscriptionCanceledEmail({
    studentName: 'Ana', planName: 'Plano anual', accessUntil: new Date('2027-12-10T12:00:00.000Z'),
  }), {
    subject: 'Assinatura cancelada: Plano anual',
    html: '<main><h1>Assinatura cancelada</h1><p>Olá, Ana.</p><p>Plano: Plano anual</p><p>Seu acesso permanece disponível até 10 de dezembro de 2027.</p></main>',
    text: 'Olá, Ana. Sua assinatura Plano anual foi cancelada. Seu acesso permanece disponível até 10 de dezembro de 2027.',
  });
});

test('renders the PAYMENT_REFUNDED template snapshot', () => {
  assert.deepEqual(renderPaymentRefundedEmail({
    studentName: 'Ana', productName: 'Monitor de Direito', refundedAmountCents: 12990,
    accessEffect: 'REVOKED',
  }), {
    subject: 'Estorno realizado: Monitor de Direito',
    html: '<main><h1>Estorno realizado</h1><p>Olá, Ana.</p><p>Produto: Monitor de Direito</p><p>Valor estornado: R$ 129,90</p><p>Seu acesso ao produto foi encerrado.</p></main>',
    text: 'Olá, Ana. O pagamento de Monitor de Direito foi estornado. Valor estornado: R$ 129,90. Seu acesso ao produto foi encerrado.',
  });
});

test('escapes dynamic names in every template', () => {
  const marker = '<script>alert(1)</script>';
  const rendered = [
    renderPurchaseConfirmedEmail({ studentName: marker, productName: 'Produto', amountCents: 100, paymentMethod: 'PIX', accessUrl: `${frontUrl}/dashboard` }),
    renderTeacherNewSaleEmail({ teacherName: marker, studentName: marker, productName: 'Produto', grossAmountCents: 100, teacherNetAmountCents: 80 }),
    renderPaymentOverdueEmail({ studentName: marker, productName: 'Produto', amountCents: 100, dueAt: new Date('2026-12-10T12:00:00.000Z'), invoiceUrl: 'https://asaas.example.test/invoice' }),
    renderSubscriptionRenewedEmail({ studentName: marker, planName: 'Plano', amountCents: 100, nextDueAt: new Date('2027-12-10T12:00:00.000Z') }),
    renderSubscriptionCanceledEmail({ studentName: marker, planName: 'Plano', accessUntil: new Date('2027-12-10T12:00:00.000Z') }),
    renderPaymentRefundedEmail({ studentName: marker, productName: 'Produto', refundedAmountCents: 100, accessEffect: 'REVOKED' }),
  ];
  for (const email of rendered) {
    assert.doesNotMatch(email.html, /<script>/);
    assert.match(email.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  }
  assert.match(renderPaymentRefundedEmail({ studentName: 'Ana', productName: 'Produto', refundedAmountCents: 100, accessEffect: 'KEPT' }).text, /permanece ativo/);
});

test('omits invalid access and invoice links without failing the email render', () => {
  for (const invalidUrl of ['', 'javascript:alert(1)']) {
    const purchase = renderPurchaseConfirmedEmail({
      studentName: 'Ana', productName: 'Monitor', amountCents: 100, paymentMethod: 'PIX', accessUrl: invalidUrl,
    });
    assert.doesNotMatch(purchase.html, /<a\b/);
    assert.match(purchase.html, /Acesse sua área no MeuMonitorIA/);
    assert.match(purchase.text, /Acesse sua área no MeuMonitorIA/);

    const overdue = renderPaymentOverdueEmail({
      studentName: 'Ana', productName: 'Monitor', amountCents: 100,
      dueAt: new Date('2026-12-10T12:00:00.000Z'), invoiceUrl: invalidUrl,
    });
    assert.doesNotMatch(overdue.html, /<a\b/);
    assert.match(overdue.html, /Acesse sua área no MeuMonitorIA/);
    assert.match(overdue.text, /Acesse sua área no MeuMonitorIA/);
  }
});

test('normalizes and limits dynamic subjects', () => {
  const noisyName = '  Plano\r\n  anual  ';
  const renewed = renderSubscriptionRenewedEmail({
    studentName: 'Ana', planName: noisyName, amountCents: 100,
    nextDueAt: new Date('2027-12-10T12:00:00.000Z'),
  });
  assert.equal(renewed.subject, 'Assinatura renovada: Plano anual');

  const longProductName = 'Produto '.repeat(40);
  const purchase = renderPurchaseConfirmedEmail({
    studentName: 'Ana', productName: longProductName, amountCents: 100,
    paymentMethod: 'PIX', accessUrl: `${frontUrl}/dashboard`,
  });
  assert.equal(purchase.subject.length, 150);
  assert.doesNotMatch(purchase.subject, /[\r\n]/);
  assert.doesNotMatch(purchase.subject, /  /);
});
