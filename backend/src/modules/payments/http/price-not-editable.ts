import { AppError } from '../../../core/errors/app-error.js';

/** Campos de preço/divisão que o cliente não pode mais enviar: o preço vem da tabela padrão. */
export const NON_EDITABLE_PRICE_FIELDS = [
  'priceCents', 'annualPriceCents', 'monthlyPriceCents', 'price', 'monitorPriceCents',
  'comboExtraAnnualCents', 'comboExtraCents', 'teacherPercentage', 'splitPercentage', 'teacherCents', 'platformCents',
] as const;

/** Recusa (400 PRICE_NOT_EDITABLE) qualquer corpo que traga preço, acréscimo de combo ou divisão. */
export function assertNoPriceFields(body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const sent = NON_EDITABLE_PRICE_FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(body, field));
  if (sent.length) {
    throw new AppError({ code: 'PRICE_NOT_EDITABLE', statusCode: 400, publicMessage: 'Os preços são padronizados e não podem ser alterados.', internalDetails: { fields: sent } });
  }
}
