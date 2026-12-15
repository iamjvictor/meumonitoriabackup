/**
 * Tema do monitor e política de pergunta fora do tema.
 * Tema do monitor (nome, disciplinas e tópicos). A lista lexical é SÓ um atalho de "sim": se a mensagem casa com o tema ela passa sem classificador.
 * Quem decide "fora do tema" é o classificador barato (chat-topic-classifier.ts), nunca a lista lexical. Sem tema conhecido, nada é bloqueado.
 * Política global por env CHAT_OFF_TOPIC_POLICY (redirect|allow); não existe campo por monitor no schema.
 */
export type ChatTheme = { monitorName: string; /** disciplinas do monitor (nomes legíveis) */ subjects: string[]; /** tópicos do monitor (todas as disciplinas) */ topics: string[] };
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
/** Acompanhamento que refere a conversa anterior ("dá um exemplo", "explique melhor", "e a próxima?"). */
export function isFollowUp(message: string): boolean {
  const normalized = normalizeForTheme(message); const words = normalized.split(' ').filter(Boolean);
  return FOLLOW_UP_ANYWHERE.test(normalized) || FOLLOW_UP_START.test(normalized) || (/^e /u.test(normalized) && words.length <= 4);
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
  if (opts.hasHistory && isFollowUp(message)) return true;
  const themeStemSet = themeStems([theme.monitorName, ...theme.subjects, ...theme.topics].join(' '));
  for (const stem of themeStems(message)) if (themeStemSet.has(stem)) return true;
  return false;
}

const NOT_A_TOPIC = new Set(['simulado', 'simulados', 'teste', 'testes', 'geral', 'outros', 'outro', 'diversos', 'revisao', 'exemplo', 'rascunho']);
/** Tópicos "de verdade": sem nomes de material/teste (Simulado, teste), sem rótulos com número no fim (Quimica3) e sem repetir o nome de uma disciplina. */
export function realTopics(theme: ChatTheme, max = 5): string[] {
  const subjects = new Set(theme.subjects.map(normalizeForTheme)); const seen = new Set<string>(); const out: string[] = [];
  for (const topic of theme.topics) {
    const key = normalizeForTheme(topic);
    if (!key || NOT_A_TOPIC.has(key) || subjects.has(key) || /\d$/u.test(key) || seen.has(key)) continue;
    seen.add(key); out.push(topic.trim()); if (out.length >= max) break;
  }
  return out;
}
const joinPt = (items: string[]) => items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} e ${items.at(-1)}`;

export function offTopicReply(theme: ChatTheme): string {
  const subjects = [...new Set(theme.subjects.map((name) => name.trim()).filter(Boolean))];
  const topics = realTopics(theme);
  return [`Esse assunto está fora do tema do monitor ${theme.monitorName}, então não vou responder por aqui.`,
    subjects.length ? `Posso ajudar com ${joinPt(subjects)}${topics.length ? ` — por exemplo: ${topics.join(', ')}` : ''}.` : (topics.length ? `Posso ajudar com temas como: ${topics.join(', ')}.` : 'Posso ajudar com as dúvidas sobre o conteúdo deste monitor.'),
    'Pergunte sobre eles ou envie uma questão do material.'].join(' ');
}
