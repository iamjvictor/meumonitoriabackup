/** Sem dependências (usado também pelo script de avaliação offline). */
export type ProviderPreferenceConfig = { providerOrder?: string[]; providerFallbacks?: boolean };

/**
 * provider do body do OpenRouter. Sem ordem configurada devolve undefined (body idêntico ao anterior). Com ordem: fornecedor fixo (cache de prompt só vale no mesmo
 * fornecedor), sem fallback por padrão, data_collection=deny e zdr=true (só endpoints com retenção zero de dados, LGPD).
 */
export function buildProviderPreferences(config: ProviderPreferenceConfig) {
  const order = (config.providerOrder ?? []).map((item) => item.trim()).filter(Boolean);
  if (order.length === 0) return undefined;
  const allowFallbacks = config.providerFallbacks ?? false;
  // Com fallback ligado, `only` repete a lista: o failover nunca cai num fornecedor fora dela (todos devem ser ZDR); zdr=true reforça no OpenRouter. O cache só se perde no failover.
  return { order, ...(allowFallbacks ? { only: order } : {}), allow_fallbacks: allowFallbacks, data_collection: 'deny' as const, zdr: true };
}
