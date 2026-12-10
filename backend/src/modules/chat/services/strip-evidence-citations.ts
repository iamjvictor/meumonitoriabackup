// Remove citacoes internas "Fonte: Evidencia N" / "(Evidencia N)" da resposta ao aluno.
const LINE_SOURCE = /^[ \t]*(?:[-*>]\s*)?(?:\*\*|_)?Fontes?(?:\*\*|_)?\s*:\s*(?:\*\*|_)?\s*(?:Evid[eê]ncias?\s*\d+(?:\s*(?:,|e|;|\/)\s*(?:Evid[eê]ncias?\s*)?\d+)*)(?:\s*\([^)\n]*\))?[ \t.]*(?:\n|$)/gimu;
const INLINE_SOURCE = /[ \t]*[\[(]\s*(?:Fontes?\s*:\s*)?Evid[eê]ncias?\s*\d+(?:\s*(?:,|e|;|\/)\s*(?:Evid[eê]ncias?\s*)?\d+)*\s*(?:\([^)\n]*\)\s*)?[\])]/giu;
const TRAILING_SOURCE = /([.!?])?[ \t]*[—-]?\s*Fontes?\s*:\s*Evid[eê]ncias?\s*\d+(?:\s*(?:,|e|;|\/)\s*(?:Evid[eê]ncias?\s*)?\d+)*(?:\s*\([^)\n]*\))?[ \t]*\.?(?=\n|$)/giu;

// Parentese/colchete iniciado por "Fonte(s): Evidencia(s) N" com texto explicativo ate o fechamento.
const NUMS = String.raw`\d+(?:\s*(?:,|e|;|\/)\s*(?:Evid[eê]ncias?\s*)?\d+)*`;
const WRAPPED_SOURCE = new RegExp(String.raw`[ \t]*[\[(]\s*(?:Fontes?\s*:\s*)?Evid[eê]ncias?\s*${NUMS}[^)\]\n]*[\])]`, 'giu');

export function stripEvidenceCitations(text: string): string {
  const cleaned = text
    .replace(WRAPPED_SOURCE, '')
    .replace(LINE_SOURCE, '')
    .replace(INLINE_SOURCE, '')
    .replace(TRAILING_SOURCE, '$1');
  if (cleaned === text) return text;
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}
