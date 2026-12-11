// Remove rotulos internos do RAG ("Evidência N") da resposta ao aluno.
// Só o rótulo com "E" maiúsculo é removido: "evidência 3 do processo penal" (texto comum) fica intacto.
const ci = (word: string) => word.replace(/[a-zà-ú]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
const MD = ''; // marcadores markdown são tratados por UNWRAP (só pares que embrulham a menção)
const EVIDENCIA = 'Evid[eê]ncias?';
const NUMS = String.raw`\d+(?:\s*(?:,|e|;|\/)\s*(?:${EVIDENCIA}\s*)?\d+)*`;
const EV = String.raw`${MD}${EVIDENCIA}\s*${NUMS}${MD}`;
const FONTE = `${MD}${ci('Fonte')}s?${MD}`;
const REF = `(?:${ci('n')}[ao]\\s+|${ci('d')}[ao]\\s+)?(?:${ci('Capítulo')}|${ci('Seção')}|${ci('Secao')}|${ci('Trecho')}|${ci('Página')}|${ci('Pagina')}|${ci('Pág')}\\.?|${ci('Item')}|${ci('Parte')})`;
const LEAD_WORDS = [
  'conforme', 'segundo', 'de acordo com', 'como mostra', 'como indica', 'como diz', 'como aponta',
  'com base na', 'com base no', 'baseado na', 'baseado no', 'conforme descrito na', 'conforme descrito no',
  'descrita na', 'descrito no', 'presente na', 'presente no', 'na', 'no', 'pela', 'pelo',
].map((w) => ci(w).replace(/ /g, '\\s+')).join('|');

const rx = (source: string, flags = 'gu') => new RegExp(source, flags);

// "Fonte: Evidência N" em linha própria, no fim da frase ou entre parênteses (aceita "Fonte" em qualquer caixa).
const LINE_SOURCE = rx(String.raw`^[ \t]*(?:[-*>]\s*)?${FONTE}\s*:\s*${MD}\s*${EV}(?:\s*\([^)\n]*\))?[ \t.]*(?:\n|$)`, 'gmu');
const TRAILING_SOURCE = rx(String.raw`([.!?])?[ \t]*[—-]?\s*${FONTE}\s*:\s*${EV}(?:\s*\([^)\n]*\))?[ \t]*\.?(?=\n|$)`);
// Parêntese/colchete que começa com "Evidência N" (com ou sem "Fonte:") e segue com texto explicativo/referência.
const WRAPPED = rx(String.raw`[ \t]*[\[(]\s*(?:${FONTE}\s*:\s*)?${EV}[^)\]\n]*[\])]`);
// Locução + "Evidência N" (+ ", Capítulo N" opcional).
const LEAD_IN = rx(String.raw`[ \t]*(?:,\s*)?\b(?:${LEAD_WORDS})\s+(?:${ci('a')}\s+|${ci('o')}\s+)?${EV}(?:\s*[,(–—-]\s*${REF}\s*\d+\)?)?`);
// Menção solta: só "Evidência N" com maiúscula (rótulo do contexto).
const BARE = rx(String.raw`[ \t]*\b${EV}(?:\s*,\s*${REF}\s*\d+)?`);

// Desembrulha só pares de marcadores que envolvem exatamente a menção ("**Evidência 1**", "`Evidência 3`", "**Capítulo 2**").
// Marcadores de outras partes do texto ("**R$ 30**", "__init__") nunca são tocados.
const UNWRAP = rx(String.raw`(\*\*|__|\*|_|`+'`'+String.raw`)([ \t]*(?:${FONTE}\s*:\s*)?${EV}[ \t]*|[ \t]*${REF}\s*\d+[ \t]*|[ \t]*${FONTE}\s*:?[ \t]*)\1`);

export function stripEvidenceCitations(text: string): string {
  const base = text.replace(UNWRAP, (_m, _mark: string, inner: string) => inner);
  const cleaned = base
    .replace(WRAPPED, '')
    .replace(LINE_SOURCE, '')
    .replace(TRAILING_SOURCE, '$1')
    .replace(LEAD_IN, '')
    .replace(BARE, '');
  if (cleaned === base) return text;
  return cleaned
    .replace(/[ \t]+([,.;:!?])/g, '$1')
    .replace(/,\s*([.;:!?])/g, '$1')
    .replace(/(^|[.!?])[ \t]*,[ \t]*(\p{L})/gu, (_m, lead: string, ch: string) => `${lead}${lead ? ' ' : ''}${ch.toUpperCase()}`)
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
