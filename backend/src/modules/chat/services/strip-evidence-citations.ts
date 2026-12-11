// Remove citacoes internas "Fonte: Evidencia N" / "(Evidencia N)" da resposta ao aluno.
const LINE_SOURCE = /^[ \t]*(?:[-*>]\s*)?(?:\*\*|_)?Fontes?(?:\*\*|_)?\s*:\s*(?:\*\*|_)?\s*(?:Evid[eê]ncias?\s*\d+(?:\s*(?:,|e|;|\/)\s*(?:Evid[eê]ncias?\s*)?\d+)*)(?:\s*\([^)\n]*\))?[ \t.]*(?:\n|$)/gimu;
const INLINE_SOURCE = /[ \t]*[\[(]\s*(?:Fontes?\s*:\s*)?Evid[eê]ncias?\s*\d+(?:\s*(?:,|e|;|\/)\s*(?:Evid[eê]ncias?\s*)?\d+)*\s*(?:\([^)\n]*\)\s*)?[\])]/giu;
const TRAILING_SOURCE = /([.!?])?[ \t]*[—-]?\s*Fontes?\s*:\s*Evid[eê]ncias?\s*\d+(?:\s*(?:,|e|;|\/)\s*(?:Evid[eê]ncias?\s*)?\d+)*(?:\s*\([^)\n]*\))?[ \t]*\.?(?=\n|$)/giu;

// Parentese/colchete iniciado por "Fonte(s): Evidencia(s) N" com texto explicativo ate o fechamento.
const NUMS = String.raw`\d+(?:\s*(?:,|e|;|\/)\s*(?:Evid[eê]ncias?\s*)?\d+)*`;
const WRAPPED_SOURCE = new RegExp(String.raw`[ \t]*[\[(]\s*(?:Fontes?\s*:\s*)?Evid[eê]ncias?\s*${NUMS}[^)\]\n]*[\])]`, 'giu');

// Mencoes soltas no corpo: "(Evidência 1, Capítulo 2)", "conforme a Evidência 1", "na Evidência 2".
const EV = String.raw`Evid[eê]ncias?\s*\d+(?:\s*(?:,|e|;|\/)\s*(?:Evid[eê]ncias?\s*)?\d+)*`;
// Parenteses cujo conteudo comeca com "Evidência N" e segue com referencia interna ("Capítulo 2", "Trecho 3"...).
const WRAPPED_REF = new RegExp(String.raw`[ \t]*[\[(]\s*${EV}\s*[,;:–—-]\s*(?:Cap[ií]tulo|Se[cç][aã]o|Trecho|P[aá]gina|P[aá]g\.?|Item|Parte)\s*[^)\]\n]*[\])]`, 'giu');
// Locucao antes da mencao ("conforme a / segundo a / de acordo com a / na / pela / pela ... Evidência N"), com cap. opcional.
const LEAD_IN = new RegExp(String.raw`[ \t]*(?:,\s*)?\b(?:conforme|segundo|de acordo com|como (?:mostra|indica|diz|aponta)|baseado(?:\s+n[ao])?|com base n[ao]|conforme descrito n[ao]|descrit[oa] n[ao]|presente n[ao]|n[ao]|pel[ao])\s+(?:a\s+|o\s+)?${EV}(?:\s*[,(–—-]\s*(?:Cap[ií]tulo|Se[cç][aã]o|Trecho)\s*\d+\)?)?`, 'giu');
const BARE_MENTION = new RegExp(String.raw`[ \t]*\b${EV}(?:\s*,\s*(?:Cap[ií]tulo|Se[cç][aã]o|Trecho)\s*\d+)?`, 'giu');

export function stripEvidenceCitations(text: string): string {
  const cleaned = text
    .replace(WRAPPED_SOURCE, '')
    .replace(WRAPPED_REF, '')
    .replace(LINE_SOURCE, '')
    .replace(INLINE_SOURCE, '')
    .replace(TRAILING_SOURCE, '$1')
    .replace(LEAD_IN, '')
    .replace(BARE_MENTION, '');
  if (cleaned === text) return text;
  return cleaned
    .replace(/[ \t]+([,.;:!?])/g, '$1')
    .replace(/,\s*([.;:!?])/g, '$1')
    .replace(/(^|[.!?])[ \t]*,[ \t]*(\p{L})/gu, (_m, lead: string, ch: string) => `${lead}${lead ? ' ' : ''}${ch.toUpperCase()}`)
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
