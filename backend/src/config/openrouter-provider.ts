/**
 * Bloco `provider` do OpenRouter para chamadas que levam DADO DO ALUNO (mensagem, texto da busca) ou do professor (documento):
 * sempre zdr=true (só endpoints de retenção zero) e data_collection=deny (LGPD). Sem dependências (usado pelo cliente, pelo chat e pelos scripts).
 * - ordem vazia → só ZDR + deny, o OpenRouter escolhe entre os fornecedores ZDR;
 * - com ordem e fallback desligado → só o primeiro disponível da ordem, sem sair dela;
 * - com ordem e fallback ligado → `only` repete a ordem: o failover nunca sai da lista (todos devem ser ZDR; zdr=true reforça).
 */
export type ZdrProviderConfig = { order?: string[]; allowFallbacks?: boolean };

export function zdrProviderPreferences(config: ZdrProviderConfig = {}) {
  const order = (config.order ?? []).map((item) => item.trim()).filter(Boolean);
  const base = { zdr: true as const, data_collection: 'deny' as const };
  if (order.length === 0) return base;
  const allowFallbacks = config.allowFallbacks ?? false;
  return { ...base, order, allow_fallbacks: allowFallbacks, ...(allowFallbacks ? { only: order } : {}) };
}

/** "a, b" → ["a","b"]; vazio → []. */
export function parseProviderList(value: string | undefined) {
  return (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}
