/**
 * Tema do monitor e política de pergunta fora do tema.
 * Quando o RAG não acha evidência e a pergunta não é do tema do monitor (nome do monitor, disciplina e tópicos), o chat responde com um
 * redirecionamento curto, SEM chamar o modelo. Dúvidas gerais de estudo do tema, conversa/saudação, pedidos de método de estudo e
 * acompanhamentos curtos de uma conversa em andamento continuam sendo respondidos. Sem tema conhecido, nada é bloqueado.
 * Política global por env CHAT_OFF_TOPIC_POLICY (redirect|allow); não existe campo por monitor no schema (ver relatório).
 */
export type ChatTheme = { monitorName: string; subjectName: string | null; topics: string[] };
export type ChatThemePort = { getTheme(monitorId: string, subjectId: string): Promise<ChatTheme | null> };
export type OffTopicPolicy = 'redirect' | 'allow';
export const noTheme: ChatThemePort = { getTheme: async () => null };

const STOP = new Set(['para', 'como', 'qual', 'quais', 'quando', 'onde', 'porque', 'sobre', 'entre', 'esta', 'este', 'essa', 'esse', 'isso', 'isto', 'com', 'dos', 'das', 'uma', 'uns', 'umas', 'por', 'que', 'nos', 'nas', 'aos', 'mais', 'muito', 'pode', 'poderia', 'voce', 'quero', 'gostaria', 'preciso', 'favor', 'tem', 'ter', 'foi', 'sao', 'ser', 'sua', 'seu', 'meu', 'minha', 'ainda', 'tambem', 'qual', 'nome', 'capital', 'pais', 'ano', 'anos']);
const GREETING = /^(?:oi|ola|opa|bom dia|boa tarde|boa noite|e ai|tudo bem|obrigad[oa]|valeu|ok|certo|entendi|tchau|ate mais|ajuda|help)\b/u;
const META_OR_STUDY = /\b(?:estudar|estudo|estudos|revisar|revisao|dica|dicas|plano de estudo|cronograma|memorizar|concentracao|prova|simulado|resumo|resumir|exercicio|exercicios|questao|questoes|flashcards?|material|conteudo|assunto|topico|disciplina|monitor|voce faz|voce pode|como funciona|o que voce)\b/u;

const FOLLOW_UP_START = /^(?:mas |entao |ok |certo |sim |nao |continue|continua|mais |outro |outra |repita|de novo|por que|porque|como assim|explique melhor|me explique melhor|resuma|resumo|um exemplo|exemplo)/u;
const FOLLOW_UP_ANYWHERE = /\b(?:isso|isto|esse|essa|esses|essas|aquele|aquela|acima|anterior|ultima|resposta|exemplo|exemplos|passo|passos|detalhe|detalhes)\b/u;

export function normalizeForTheme(text: string) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
export function themeStems(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of normalizeForTheme(text).split(' ')) if (word.length >= 4 && !STOP.has(word)) out.add(word.slice(0, 4));
  return out;
}

/** true quando a pergunta pode ser respondida pelo modelo mesmo sem evidência no material. */
export function isWithinTheme(message: string, theme: ChatTheme, opts: { hasHistory: boolean }): boolean {
  const normalized = normalizeForTheme(message);
  if (!normalized) return true;
  if (GREETING.test(normalized) || META_OR_STUDY.test(normalized)) return true;
  const words = normalized.split(' ').filter(Boolean);
  // Acompanhamento de uma conversa em andamento ("dá um exemplo", "e a segunda?", "explique melhor"): só quando a frase REFERE o que veio antes;
  // pergunta curta qualquer (ex.: "Quem ganhou a Copa de 2014?") não é acompanhamento.
  if (opts.hasHistory && (FOLLOW_UP_ANYWHERE.test(normalized) || FOLLOW_UP_START.test(normalized) || (/^e /u.test(normalized) && words.length <= 4))) return true;
  const themeStemSet = themeStems([theme.monitorName, theme.subjectName ?? '', ...theme.topics].join(' '));
  for (const stem of themeStems(message)) if (themeStemSet.has(stem)) return true;
  return false;
}

export function offTopicReply(theme: ChatTheme): string {
  const where = theme.subjectName && normalizeForTheme(theme.subjectName) !== normalizeForTheme(theme.monitorName) ? `${theme.monitorName} (${theme.subjectName})` : theme.monitorName;
  const topics = theme.topics.filter(Boolean).slice(0, 5);
  return [`Esse assunto está fora do tema do monitor ${where}, então não vou responder por aqui.`,
    topics.length ? `Posso ajudar com temas como: ${topics.join(', ')}.` : 'Posso ajudar com as dúvidas sobre o conteúdo deste monitor.',
    'Pergunte sobre eles ou envie uma questão do material.'].join(' ');
}
