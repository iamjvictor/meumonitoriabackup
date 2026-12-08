import type { AsaasHttpClient } from './asaas-http.client.js';

export type SubscriptionChargeSummary = { id: string; dueDate: Date | null };

/** Falha que deve ser tentada de novo depois; nunca leva a adivinhar a 1ª cobrança. */
export class TransientAsaasListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientAsaasListError';
  }
}

export type ListSubscriptionChargesOptions = { maxPages?: number; timeoutMs?: number; now?: () => number };

/**
 * Lista as cobranças de uma assinatura (GET /subscriptions/{id}/payments) com limites: nº máximo de páginas, prazo total,
 * progresso obrigatório do offset, `hasMore` sempre presente e `dueDate` válido em todas as cobranças. Qualquer violação
 * lança TransientAsaasListError, para o chamador tentar de novo em vez de concluir.
 */
export async function listSubscriptionCharges(client: Pick<AsaasHttpClient, 'request'>, providerSubscriptionId: string, options: ListSubscriptionChargesOptions = {}): Promise<SubscriptionChargeSummary[]> {
  const maxPages = options.maxPages ?? 20;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;
  const charges: SubscriptionChargeSummary[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < maxPages; page += 1) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) throw new TransientAsaasListError('Asaas subscription payments list exceeded the time budget');
    const offset = charges.length;
    const response = await client.request<unknown>(`/subscriptions/${encodeURIComponent(providerSubscriptionId)}/payments?limit=100&offset=${offset}`, { method: 'GET', timeoutMs: remainingMs });
    if (now() >= deadline) throw new TransientAsaasListError('Asaas subscription payments list exceeded the time budget');
    if (!response || typeof response !== 'object' || Array.isArray(response)) throw new TransientAsaasListError('Asaas subscription payments response is not an object');
    const body = response as { data?: unknown; hasMore?: unknown };
    if (!Array.isArray(body.data) || typeof body.hasMore !== 'boolean') throw new TransientAsaasListError('Asaas subscription payments response is incomplete');
    if (body.hasMore && body.data.length === 0) throw new TransientAsaasListError('Asaas subscription payments pagination did not advance');
    for (const entry of body.data) {
      const charge = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
      const dueDate = typeof charge.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(charge.dueDate) ? new Date(charge.dueDate) : null;
      if (typeof charge.id !== 'string' || !charge.id || !dueDate || Number.isNaN(dueDate.getTime()) || dueDate.toISOString().slice(0, 10) !== charge.dueDate) {
        throw new TransientAsaasListError('Asaas subscription payments entry is missing id or has an invalid dueDate');
      }
      if (seen.has(charge.id)) throw new TransientAsaasListError('Asaas subscription payments pagination repeated a charge');
      seen.add(charge.id);
      charges.push({ id: charge.id, dueDate });
    }
    if (!body.hasMore) return charges;
  }
  throw new TransientAsaasListError('Asaas subscription payments list exceeded the page limit');
}
