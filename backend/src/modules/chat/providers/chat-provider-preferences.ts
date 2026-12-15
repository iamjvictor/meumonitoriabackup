/** Sem dependências (usado também pelo script de avaliação offline). */
export type ProviderPreferenceConfig = { providerOrder?: string[]; providerFallbacks?: boolean };

/**
 * provider do body do OpenRouter. Sem ordem configurada devolve undefined (body idêntico ao anterior). Com ordem: fornecedor fixo (cache de prompt só vale no mesmo
 * fornecedor), sem fallback por padrão, data_collection=deny e zdr=true (só endpoints com retenção zero de dados, LGPD).
 */
export function buildProviderPreferences(config: ProviderPreferenceConfig) {
  const order = (config.providerOrder ?? []).map((item) => item.trim()).filter(Boolean);
  if (order.length === 0) return undefined;
  return { order, allow_fallbacks: config.providerFallbacks ?? false, data_collection: 'deny' as const, zdr: true };
}
