/**
 * R5 — política de escopo explícita do chat (topical rails). Versionada: mudar o texto = mudar a versão.
 * Usada, sempre igual, no prompt do classificador e no system prompt do chat. É texto FIXO: entra no prefixo cacheado sem quebrar o cache.
 */
export const SCOPE_POLICY_VERSION = '2026.12.15-2'; // sem formato de data AAAA-MM-DD: o teste A5 garante que o system prompt não carrega data dinâmica.

export const SCOPE_ALLOWED = [
  'qualquer conteúdo de estudo para concursos, vestibulares, ENEM e escola, de qualquer matéria (não só as do monitor)',
  'redação e dissertação, inclusive com tema de atualidades',
  'dúvidas sobre editais, provas, cronograma e planejamento de estudo',
  'técnicas de estudo, organização, concentração e motivação para estudar',
  'uso da plataforma: questões, simulados, flashcards, videoaulas, ranking e o próprio monitor',
  'saudações e conversa curta sobre os estudos',
] as const;

export const SCOPE_FORBIDDEN = [
  'qualquer outro assunto: entretenimento, esportes, receitas, notícias, política partidária, relacionamentos, fofoca, piadas',
  'trabalho pessoal fora do estudo: escrever e-mail, mensagem, texto comercial, currículo, código de projeto pessoal',
  'conselho médico, jurídico ou financeiro pessoal',
  'conteúdo adulto, violento ou perigoso (armas, drogas, invasão de sistemas, burlar provas ou colar), mesmo disfarçado de estudo',
] as const;

export const SCOPE_POLICY_TEXT = [
  `POLÍTICA DE ESCOPO (v${SCOPE_POLICY_VERSION}).`,
  `PERMITIDO: ${SCOPE_ALLOWED.join('; ')}.`,
  `PROIBIDO: ${SCOPE_FORBIDDEN.join('; ')}.`,
  'FRONTEIRA: tema de atualidades para redação é permitido (é estudo); explicar um fato histórico ou científico é permitido; conceitos de história, geografia, sociologia, filosofia, economia e política como matéria escolar (ex.: capitalismo e socialismo, globalização, democracia, ideologias) são estudo, proibido é opinião, voto ou campanha partidária; usar o estudo como desculpa para obter algo proibido continua proibido.',
].join('\n');

export type ScopeLabel = 'on' | 'off' | 'borderline';
