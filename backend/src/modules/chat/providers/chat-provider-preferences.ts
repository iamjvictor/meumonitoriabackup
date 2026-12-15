/** Sem dependências (usado também pelo script de avaliação offline). */
export type ProviderPreferenceConfig = { providerOrder?: string[]; providerFallbacks?: boolean };

/**
 * provider do body do OpenRouter. Privacidade por padrão (decisão do TL, 15/12/2026): SEMPRE zdr=true e data_collection=deny, inclusive com a env de ordem
 * vazia (aí o OpenRouter escolhe entre os endpoints ZDR). Modelo sem endpoint ZDR → o OpenRouter devolve 404 e a geração FALHA (log
 * monitor.openrouter_zdr_no_endpoint), nunca cai num fornecedor que guarda dados. Com ordem: fornecedor fixo (cache de prompt só vale no mesmo fornecedor),
 * sem fallback por padrão.
 */
export function buildProviderPreferences(config: ProviderPreferenceConfig) {
  const order = (config.providerOrder ?? []).map((item) => item.trim()).filter(Boolean);
  if (order.length === 0) return { data_collection: 'deny' as const, zdr: true };
  const allowFallbacks = config.providerFallbacks ?? false;
  // Com fallback ligado, `only` repete a lista: o failover nunca cai num fornecedor fora dela (todos devem ser ZDR); zdr=true reforça no OpenRouter. O cache só se perde no failover.
  return { order, ...(allowFallbacks ? { only: order } : {}), allow_fallbacks: allowFallbacks, data_collection: 'deny' as const, zdr: true };
}
