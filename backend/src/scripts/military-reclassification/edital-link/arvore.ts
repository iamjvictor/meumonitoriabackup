/**
 * E5: árvore canônica por escola (matéria → tópico → subtópico) a partir dos programas dos editais, estável entre os anos,
 * e mapeamento da base reclassificada para ela. Nenhum nó fora do edital: todo nó guarda as linhas de origem
 * (arquivo:linha) e as edições em que aparece. Subtópico só é aceito com concordância de fontes independentes.
 * Entradas sem enunciado; o vocabulário de correção de texto é só de palavras e fica em memória.
 */
import type { Edition } from './link.js';
import { qcTerms, stems } from './base-reclassificada.js';
import { editalDisplay, editalSubjectKeys, fold, mapToEdital } from './subjects.js';

// ---------- limpeza de texto do edital ----------
export type Vocab = ReadonlySet<string>;
const wordKey = (word: string) => word.normalize('NFC').toLowerCase();
const LETTERS = /^\p{L}+$/u;
/** Palavras curtas reais do português: pedaço de 1–2 letras fora daqui é pedaço de palavra ("Onda s", "d e"). */
const PT_SHORT = new Set(['a', 'e', 'o', 'é', 'à', 'as', 'os', 'ao', 'da', 'de', 'do', 'em', 'no', 'na', 'se', 'um', 'ou', 'me', 'te', 'já', 'só', 'há', 'lá', 'cá',
  'nó', 'pé', 'fé', 'vê', 'dê', 'lê', 'si', 'ti', 'mi', 'tu', 'eu', 'ar', 'mar', 'pá', 'pó', 'dó', 'ré', 'fá', 'sol', 'lei', 'ex', 'cm', 'km', 'kg', 'mg', 'ml']);
export const LIGATURES: Record<string, string> = { 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl' };

/** Correções manuais (conferência do Júnior), aplicadas antes das regras. */
export type Correction = { de: string; para: string };

export function knownWord(word: string, vocab: Vocab) {
  const key = wordKey(word);
  return key.length <= 2 ? PT_SHORT.has(key) : vocab.has(key);
}

/**
 * Junta palavra partida pelo PDF ("Pertinê ncia", "Onda s", "e quações", "d e") e hifenização de quebra de linha
 * ("mul- tiplicação", "Causati - vo") quando a palavra junta existe no vocabulário e uma das partes não existe sozinha.
 */
export function cleanText(input: string, vocab: Vocab, corrections: Correction[] = []) {
  let text = input.normalize('NFC');
  for (const [from, to] of Object.entries(LIGATURES)) text = text.split(from).join(to);
  text = text.replace(/\s+/g, ' ').trim();
  for (const { de, para } of corrections) if (de.length >= 20 && !para.includes(';')) text = text.split(de).join(para);
  // R2/IR 2/R² → R², "noR²" → "no R²"
  text = text.replace(/\b(no|em|do|de)(I?R)(?=\s?[23²³])/gi, (_m, a: string, r: string) => `${a} ${r.toUpperCase()}`).replace(/\b(no|em|do|de)r([²³])/gi, '$1 R$2').replace(/\bI?R\s?(2|²)(?!\d)/g, 'R²').replace(/\bI?R\s?(3|³)(?!\d)/g, 'R³');
  const known = (word: string) => knownWord(word, vocab);
  text = text.replace(/(\p{L}) -(\p{Ll})/gu, '$1-$2'); // "vice -versa"
  const tokens = text.split(' ');
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    let joined = false;
    for (const span of [3, 2]) {
      const parts = tokens.slice(i, i + span);
      if (parts.length < span) continue;
      // pedaço interno pode terminar em hífen de quebra ("Pri nci- pais"); vírgula/ponto entre os pedaços = palavras separadas
      if (parts.slice(0, -1).some((part) => /[^\p{L}-]$|[^\p{L}]-$/u.test(part))) continue;
      const core = parts.map((part, k) => (k === 0 ? part.replace(/^[^\p{L}]+/u, '') : part).replace(k === span - 1 ? /[^\p{L}]+$/u : /-$/u, ''));
      if (!core.every((part) => LETTERS.test(part))) continue;
      // ponta só com pontuação: "R²"/"x2" é notação, não pedaço de palavra ("no R²" virava "nor²")
      if (!/^[("“'\[]*$/u.test(parts[0]!.match(/^[^\p{L}]*/u)![0]) || !/^[,;:.)"”'\]]*$/u.test(parts[span - 1]!.match(/[^\p{L}]*$/u)![0])) continue;
      const upper = core[0] === core[0]!.toUpperCase() && core[0]!.length > 1;
      const word = core[0] + core.slice(1).map((part) => (upper ? part.toUpperCase() : part.toLowerCase())).join('');
      // palavras curtas inteiras não são pedaço ("By the way", "in my opinion" não viram "Bytheway"/"myopinion")
      // pedaço sem vogal ("gr", "d") é quebra; palavra curta com vogal é palavra inteira
      const shortOnly = core.every((part) => part.length <= 3 && /[aeiouyáéíóúâêôãõàü]/iu.test(part));
      const shortGlue = core.some((part) => known(part) && part.length >= 4) && core.filter((part) => !known(part)).every((part) => part.length <= 3);
      if (known(word) && core.some((part) => !known(part)) && !shortOnly && !shortGlue) {
        out.push(parts[0]!.match(/^[^\p{L}]*/u)![0] + word + parts[span - 1]!.match(/[^\p{L}]*$/u)![0]);
        i += span - 1;
        joined = true;
        break;
      }
    }
    if (!joined) out.push(tokens[i]!);
  }
  text = out.join(' ');
  // "a- b" (quebra de linha): junta se a palavra inteira existe, senão vira composto "a-b" ("pré- natal" → "pré-natal");
  // "a - b" (espaços dos dois lados) só junta quando uma parte não existe sozinha ("Causati - vo")
  text = text.replace(/(\p{L}+)-\s(\p{Ll}+)/gu, (_match, a: string, b: string) => (known(a + b) ? a + b : `${a}-${b}`));
  text = text.replace(/(\p{L}+)\s-\s(\p{Ll}+)/gu, (match, a: string, b: string) => (known(a + b) && (!known(b) || !known(a)) ? a + b : match));
  // palavra colada sem espaço ("Tagquestions" → "Tag questions"): só se a junção não existe e as duas partes existem
  text = text.replace(/\p{L}{8,}/gu, (word) => {
    if (known(word)) return word;
    for (let cut = 3; cut <= word.length - 3; cut++) {
      const [a, b] = [word.slice(0, cut), word.slice(cut)];
      if (/^\p{Ll}/u.test(b) && known(a) && known(b) && a.length >= 3 && b.length >= 4) return `${a} ${b}`;
    }
    return word;
  });
  return text.replace(/“\s+/g, '“').replace(/\s+”/g, '”').replace(/\s+([,;:.)])/g, '$1').replace(/([(])\s+/g, '$1').trim();
}

/**
 * Vocabulário: palavras do banco (≥ 2 ocorrências) + palavras inteiras dos editais, menos os pedaços: quando "a b" (ou
 * "a- b") junto forma uma palavra que existe inteira em outro lugar, "a" e "b" são pedaços (salvo palavra comum do banco).
 */
export function buildVocab(statementFreq: ReadonlyMap<string, number>, programTexts: string[], common = 20) {
  const words = (text: string) => text.normalize('NFC').toLowerCase().split(/\s+/).map((token) => token.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''));
  const program = new Map<string, number>();
  for (const text of programTexts) for (const word of words(text)) if (LETTERS.test(word)) program.set(word, (program.get(word) ?? 0) + 1);
  const vocab = new Set<string>([...statementFreq].filter(([, n]) => n >= 2).map(([word]) => word));
  program.forEach((_, word) => vocab.add(word));
  const fragments = new Set<string>();
  for (const text of programTexts) {
    const list = words(text);
    for (let i = 0; i + 1 < list.length; i++) {
      const [a, b] = [list[i]!, list[i + 1]!];
      if (!a || !b || !LETTERS.test(a) || !LETTERS.test(b)) continue;
      const joined = a + b;
      if (!(program.get(joined) || (statementFreq.get(joined) ?? 0) >= 2)) continue;
      for (const part of [a, b]) if ((statementFreq.get(part) ?? 0) < common && !PT_SHORT.has(part)) fragments.add(part);
    }
  }
  fragments.forEach((word) => vocab.delete(word));
  return vocab;
}

/** Artefatos de PDF que sobram num nome (o teste exige zero; a lista vai para a conferência do Júnior). */
export function artifacts(name: string, vocab: Vocab) {
  const found: string[] = [];
  // "a- b" é quebra de linha; "a - b" entre palavras inteiras é separador de lista ("notas - escala - pauta"), só conta se cleanText juntaria
  if (/\p{L}-\s\p{Ll}/u.test(name)) found.push('hifenização');
  if (cleanText(name, vocab) !== name) found.push('espaço quebrado');
  if (/\s{2,}|^\s|\s$/.test(name)) found.push('espaço sobrando');
  if (Object.keys(LIGATURES).some((lig) => name.includes(lig))) found.push('ligadura');
  if (/\p{L}{2,}[rR][²³23](?![\p{L}\d])|\p{L}{2,}IR\s?[23]/u.test(name)) found.push('notação colada (ex.: nor²)');
  if (/(^|\s)(E|Ou|e|ou)\s*$|^\s*(E|Ou)\s|^[,;:]/u.test(name)) found.push('conjunção ou pontuação solta');
  if (/[\p{L})]\.\s*\d{1,3}$/u.test(name)) found.push('número de página');
  return found;
}

/** Palavras longas fora do vocabulário (suspeitas de pedaço): só para a conferência manual. */
export function unknownWords(name: string, vocab: Vocab) {
  return (name.match(/\p{L}+/gu) ?? []).filter((word) => word.length > 4 && !vocab.has(wordKey(word)));
}

// ---------- nomes ----------
const SMALL = new Set(['e', 'de', 'da', 'do', 'das', 'dos', 'em', 'a', 'o', 'as', 'os', 'com', 'para', 'por', 'no', 'na', 'nos', 'nas', 'à', 'às', 'ao', 'aos', 'ou', 'um', 'uma']);
const ROMAN = /^(?=[IVXLC]+$)M{0,3}(C[MD]|D?C{0,3})(X[CL]|L?X{0,3})(I[XV]|V?I{0,3})$/;
const ACRONYM = /^(SI|MRU|MRUV|MHS|DNA|RNA|PA|PG|MMC|MDC|EUA|URSS|ONU|GPS|II|III)$/;

/** "ANÁLISE E ÁLGEBRA" / "Análise E Álgebra" → "Análise e Álgebra" (siglas e romanos preservados). */
export function titleCase(name: string) {
  return name.split(' ').map((word, index) => {
    const bare = word.replace(/[^\p{L}]/gu, '');
    if (bare.length >= 2 && (ROMAN.test(bare) || ACRONYM.test(bare))) return word;
    const lower = word.toLocaleLowerCase('pt-BR');
    if (index > 0 && SMALL.has(lower)) return lower;
    return lower.replace(/\p{L}/u, (letter) => letter.toLocaleUpperCase('pt-BR'));
  }).join(' ');
}

/** Subtópico em maiúsculas vira frase; misto fica como está (só a 1ª letra maiúscula). */
export function sentenceCase(name: string) {
  const letters = name.replace(/[^\p{L}]/gu, '');
  const base = letters && letters === letters.toUpperCase() && letters.length > 4 ? name.toLocaleLowerCase('pt-BR') : name;
  return base.replace(/\p{L}/u, (letter) => letter.toLocaleUpperCase('pt-BR'));
}

/** Tira numeração de item ("10 ", "5.8 ", "19) ", "II - ", "a) ", "- ") e pontuação solta das pontas. */
export const stripNumbering = (name: string) => name
  .replace(/^\s*(?:\d+(?:\.\d+)*\s*[.)\-–]?|[IVXLC]+\s*[.)\-–]|[a-z]\)|[-–•])\s*/u, '')
  .replace(/^[\s,;:.\-–]+|[\s,;:\-–]+$/gu, '').replace(/\.$/, '').trim();

const DISPLAY: Array<[RegExp, string]> = [
  [/^(LINGUA )?PORTUGUESA?$|^PORTUGUES$/, 'Língua Portuguesa'],
  [/^(LINGUA )?INGLES(A)?$/, 'Língua Inglesa'],
];
/** Matéria canônica: sinônimos do edital ("Português" = "Língua Portuguesa") num nome só. */
export function canonicalSubject(name: string) {
  const folded = fold(name);
  for (const [pattern, display] of DISPLAY) if (pattern.test(folded)) return display;
  const specific = name.match(/^Específica:\s*(.+)$/u);
  if (specific) return `Específica: ${titleCase(specific[1]!.replace(/\s+[–-]\s+[A-Z]{2,4}$/u, '').trim())}`; // "ADMINISTRAÇÃO – SAD" = "Administração"
  return editalDisplay(name) ?? titleCase(name.trim());
}

export type Item = { name: string; desc: string };
const HEAD = /^([^:]{3,60}):\s*(.+)$/su;

/**
 * Itens do campo subtópico. Separadores: ";", frase ("x. Y"), "a) b)", " - ". Edital antigo com vírgulas: divide antes de
 * "Cabeça:" e, sem nenhum ";", lista plana com 3+ itens em maiúscula. "Cabeça: descrição" vira o subtópico "Cabeça";
 * item sem cabeça depois de um com cabeça é continuação dele (ex.: "Magnetismo: ímã; Campo de um condutor").
 */
const MASK: Record<string, string> = { ';': '\uE000', ',': '\uE001', '.': '\uE002', '-': '\uE003', '–': '\uE004', '•': '\uE005' };
const UNMASK = Object.fromEntries(Object.entries(MASK).map(([a, b]) => [b, a]));
/** separador dentro de parênteses não divide ("Classificação em cinco Reinos (Monera, Protista, …)") */
const maskParens = (text: string) => {
  let depth = 0; let out = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    out += depth > 0 && MASK[ch] ? MASK[ch] : ch;
  }
  return depth === 0 ? out : text; // parêntese sem fechar: não mascara
};
const unmask = (text: string) => text.replace(/[\uE000-\uE005]/gu, (ch) => UNMASK[ch]!);

export function splitItems(input: string): Item[] {
  // seção seguinte colada na mesma linha ("… 2 ESPECIALIDADES 2.1 …" no EAGS 2019–2023): não é item da matéria
  const text = maskParens(input.replace(/\s\d{1,2}(\.\d{1,2})*\.?\s+ESPECIALIDADES\b.*$/su, ''));
  let parts = text.split(/;|\.\s+(?=\p{Lu})|\s(?=[a-z]\)\s)|\s[-–•]\s(?=\p{L})|,\s+e\s+(?=\p{Lu})/u);
  parts = parts.flatMap((part) => part.split(/,\s+(?=\p{Lu}[^,:]{2,60}:)/u));
  // seções com cabeçalho em minúscula ("termometria: …, calorimetria: …, e termodinâmica: …", EFOMM 2021): só quando a parte
  // começa com cabeçalho e há outro cabeçalho curto depois de vírgula
  parts = parts.flatMap((part) => (/^\s*\p{L}[\p{L} ]{2,30}:\s/u.test(part) && /,\s+(e\s+)?\p{Ll}[\p{L} ]{2,30}:\s/u.test(part)
    ? part.split(/,\s+(?:e\s+)?(?=\p{Ll}[\p{L} ]{2,30}:\s)/u) : [part]));
  // "A, B, C" de nomes próprios; "Prismas, Pirâmides, Cone e Esfera (conceitos…)" com lista qualificada no fim fica junto
  if (!text.includes(';')) parts = parts.flatMap((part) => { const segs = part.split(/,\s+(?=\p{Lu})/u); return segs.length >= 3 && !/\uE002?\)\s*\.?$|\)\s*\.?$/u.test(part) ? segs : [part]; });
  // rodapé de cópia do DOU / página impressa ("29/04/2026, 08", "Imprensa Nacional https") não é item
  // "E identificação…"/"E A Marinha": conjunção de quebra de frase sai; ". 41" no fim é número de página
  const clean = parts.map(unmask).map((part) => stripNumbering(part.replace(/\s*\d{2}\/\d{2}\/\d{4}.*$/u, '').replace(/\s*=+\s*P[AÁ]GINA\s*\d+\s*=+.*$/iu, '')
    .replace(/\s+\d+(\.\d+){2,}\.?\s*$/u, '').replace(/\.\s*\d{1,3}\s*$/u, '')).replace(/^(E|Ou|e|ou)\s+(?=[\p{L}“"'(•])/u, '').replace(/^[•·]\s*/u, '').replace(/[,;]?\s+(e|ou)\s*$/iu, ''))
    .filter((part) => part.length >= 3 && /\p{L}{3}/u.test(part) && !/https?:|www\.|Imprensa Nacional|Diário Oficial|^(Os|O) candidatos? (devem|deve|deverão|deverá)|nota zero|Banca Examinadora|serão aplicad|provas? dissertativ|(primeira|segunda) fase|\(\p{L}+\) questões de|corretor(es)?\b|^\s*E?\s*\d+(\.\d+){2,}\s|respectivos originais|documentos informados|no item \d+(\.\d+)+/iu.test(part));
  const headed = clean.filter((part) => HEAD.test(part) && part.match(HEAD)![1]!.split(' ').length <= 7).length;
  const out: Item[] = [];
  for (const part of clean) {
    const m = part.match(HEAD);
    if (m && m[1]!.split(' ').length <= 7) { out.push({ name: stripNumbering(m[1]!), desc: m[2]!.trim() }); continue; }
    // continuação só quando começa em minúscula ("…; lei de Ampère"); item em maiúscula é item próprio do edital
    if (headed >= 2 && out.length && out.at(-1)!.desc && /^\p{Ll}/u.test(part)) { out.at(-1)!.desc += `; ${part}`; continue; }
    out.push({ name: part, desc: '' });
  }
  return out.flatMap(refineItem);
}

const capital = (text: string) => text.replace(/^\p{Ll}/u, (ch) => ch.toUpperCase());
/** Enumeração numa linha só vira itens (vírgula/";" fora de parênteses); "Nome (lista)" no fim vira nome + descrição. */
export function refineItem(item: Item): Item[] {
  const masked = maskParens(item.name);
  const commas = (masked.match(/[,;]/g) ?? []).length;
  // frase de lei/acordo ("assinado em Lisboa, em 16 de dezembro de 1990, por Portugal, Brasil, …") não é enumeração de conteúdos
  const legal = (masked.match(/\b(1[89]|20)\d{2}\b|\bn[ºo°]\s?\d/giu) ?? []).length >= 2;
  const pieces = !legal && (commas > ENUM_COMMAS || (item.name.length > LONG_ITEM && commas >= 2))
    ? masked.split(/[,;]\s*/).map((piece) => unmask(piece).trim().replace(/^(e|ou)\s+/iu, '').replace(/\s+(e|ou)$/iu, '').replace(/\.$/, '')).filter((piece) => /\p{L}{3}/u.test(piece))
    : [item.name];
  return pieces.map((piece, k) => {
    // parêntese sem fechar ("Determinantes (Determiners"): o que vem depois vira descrição
    const open = piece.match(/^(.{3,}?)\s*\(([^()]*)$/su);
    if (open && /\p{L}{3}/u.test(open[1]!)) return { name: capital(open[1]!.trim()), desc: [k === 0 ? item.desc : '', open[2]!.trim()].filter(Boolean).join('; ') };
    const m = piece.match(/^(.{3,}?)\s*\(([^()]*)\)\s*\.?$/su);
    const parenAsDesc = m && (m[2]!.includes(',') || m[2]!.length >= 25) && /\p{L}{3}/u.test(m[1]!);
    const name = capital(parenAsDesc ? m![1]!.trim() : piece);
    const desc = [k === 0 ? item.desc : '', parenAsDesc ? m![2]!.trim() : ''].filter(Boolean).join('; ');
    return { name, desc };
  });
}
export const ENUM_COMMAS = 3;
export const LONG_ITEM = 120;
/** Alerta: subtópico que ainda parece o programa inteiro (mais de 120 caracteres ou mais de 3 vírgulas). */
export function longAlerts(tree: Tree, kept: ReadonlySet<string> = new Set()) {
  return tree.nodes.filter((node) => node.subtopico && !node.historico && !kept.has(fold(node.subtopico))
    && (node.subtopico.length > LONG_ITEM || (maskParens(node.subtopico).match(/,/g) ?? []).length > ENUM_COMMAS))
    .map((node) => ({ chave: node.chave, subtopico: node.subtopico, tamanho: node.subtopico.length }));
}

const NOT_CONTENT = /BIBLIOGRAF|REFERENCIAS?\b|SUGEST(AO|OES) DE LEITURA|^OBRAS?\b|^DISPONIVEL EM\b|^ACESSO EM\b/;

// ---------- árvore ----------
export type Node = {
  escola: string; materia: string; topico: string; subtopico: string; chave: string; descricao: string;
  edicoes: string[]; origens: string[]; nomesAnteriores: string[];
  /** não aparece na edição mais recente da matéria: nó histórico (recolhido no relatório) */
  historico: boolean;
};
export type Tree = {
  escola: string; edicoes: string[]; nodes: Node[];
  /** linha do programa (arquivo:linha) → chave do tópico canônico */
  lineTopic: Map<string, string>;
  /** tópico antigo que se dividiu: chave antiga → chaves dos subtópicos que foram para tópicos atuais */
  moved: Map<string, string[]>;
  excluidas: Array<{ origem: string; motivo: string }>;
  /** linha do programa → matéria (também quando a linha não fixa um tópico só) */
  lineSubject: Map<string, string>;
  /** matéria combinada/agrupadora do edital → matérias reais */
  splitSubjects: Map<string, string[]>;
  reparticao: Array<{ de: string; para: string; criterio: string }>;
  remanejados: Array<{ de: string; para: string; origem: string }>;
};
/** Chave do remanejamento: linha do programa + caminho "Matéria > Tópico[ > Subtópico]" (sem acento/caixa). */
export const remapKey = (origem: string, ...path: string[]) => `${origem}|${path.map((part) => fold(part)).join(' > ')}`;
const SCHOOL_SUBJECTS = new Set(['FISICA', 'QUIMICA', 'BIOLOGIA', 'HISTORIA', 'GEOGRAFIA', 'INGLES', 'PORTUGUES', 'MATEMATICA', 'ESPANHOL']);
const FOCUS: Record<string, RegExp> = {
  GEOGRAFIA: /ESPACO|CLIMA|RELEVO|SOLO|HIDROGRAF|BACIA|BIOMA|VEGETA|POPULA|DEMOGRAF|URBAN|AGRICULT|AGROPEC|INDUSTRI|COMERCIO|ENERGI|TRANSPORT|REGIO|MERCADO DE TRABALHO|DESENVOLVIMENTO HUMANO|AMBIENT|RECURSOS|GEOLOG|GEOMORF|ATMOSFER|FUSO|CARTOGRAF|MINERA|FRONTEIRA|GLOBALIZ|TERRITORIO BRASILEIRO|ECONOMICO BRASILEIRO/g,
  HISTORIA: /PERIODO|COLONI|IMPERI|REPUBLICA|GOVERNO|REVOLU|REVOLTA|GUERRA|INDEPENDENCIA|VARGAS|CONSTITUI|REGENCI|REBELI|INVAS|TRATADO|NATIVIST|BANDEIRA|INSURREI|ESCRAV|ABOLI|REINADO|MONARQUIA|JOANINO|INDIGENA|EXPANSAO ULTRAMARINA|MILITAR|ERA |SECULO/g,
};
function focusScore(subjectKey: string, text: string) {
  const key = editalSubjectKeys(subjectKey).join();
  const pattern = FOCUS[key] ?? FOCUS[fold(subjectKey)];
  return pattern ? (fold(text).match(pattern) ?? []).length : 0;
}
const keyOf = (...parts: string[]) => parts.map((part) => fold(part)).join(' > ');
const tokens = (name: string) => new Set(fold(name).split(' ').filter((word) => word.length >= 3));
const jaccard = (a: Set<string>, b: Set<string>) => {
  const inter = [...a].filter((x) => b.has(x)).length;
  return inter / (a.size + b.size - inter || 1);
};
export const ITEM_MERGE = 0.8;
export const ITEM_SAME_ACROSS_YEARS = 0.6;
export const TOPIC_MERGE_SHARE = 0.5;
/** Tópico antigo vai para o atual que recebe pelo menos esta fração dos seus subtópicos (pluralidade). */
export const TOPIC_PLURALITY = 0.3;

type Acc = { names: Map<string, number>; descs: Map<string, number>; edicoes: Set<string>; origens: Set<string>; aliases: Set<string> };
const newAcc = (): Acc => ({ names: new Map(), descs: new Map(), edicoes: new Set(), origens: new Set(), aliases: new Set() });
const bump = (map: Map<string, number>, key: string, n = 1) => { if (key) map.set(key, (map.get(key) ?? 0) + n); };
const mergeAcc = (into: Acc, from: Acc) => {
  from.names.forEach((n, k) => bump(into.names, k, n)); from.descs.forEach((n, k) => bump(into.descs, k, n));
  from.edicoes.forEach((e) => into.edicoes.add(e)); from.origens.forEach((o) => into.origens.add(o)); from.aliases.forEach((a) => into.aliases.add(a));
};
const copyAcc = (acc: Acc): Acc => ({ names: new Map(acc.names), descs: new Map(acc.descs), edicoes: new Set(acc.edicoes), origens: new Set(acc.origens), aliases: new Set(acc.aliases) });

/** Semelhança de grafia (1 − Levenshtein/maior), na forma dobrada: "Cotidiano" × "Quotidiano" = 0,8. */
export function spelling(a: string, b: string) {
  const x = fold(a); const y = fold(b);
  if (!x.length || !y.length) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[y.length]! / Math.max(x.length, y.length);
}
/** Prefixo com sentido: "Vetores no R² e R³" × "Vetores no R² e R³ adição de vetores…" (versão antiga mais detalhada). */
const prefixOf = (short: string, long: string) => {
  const a = fold(short); const b = fold(long);
  // "X e Y" não é versão detalhada de "X": é composto (vira partes)
  return a.length >= 10 && a.split(' ').length >= 2 && b.length > a.length && b.startsWith(`${a} `) && !/^(E|OU) /.test(b.slice(a.length + 1));
};
/** Mesmo item em anos diferentes: mesmas palavras, grafia quase igual ou um é o começo do outro. */
/** Grafia parecida só une variantes de flexão/grafia: cada palavra que difere tem par no outro nome que só muda numa ponta
 *  ("Perfil/Perfis", "Cotidiano/Quotidiano": prefixo ou sufixo comum ≥ menor − 1, tamanhos com diferença ≤ 2). Barra "Jânio × Jango", "Isótopos × Isótonos", "racionais × naturais" (QA 2). */
export function inflectionOnly(a: string, b: string) {
  const [x, y] = [tokens(a), tokens(b)];
  const onlyX = [...x].filter((w) => !y.has(w)); const onlyY = [...y].filter((w) => !x.has(w));
  if (onlyX.length !== onlyY.length) return false;
  const prefix = (u: string, v: string) => { let i = 0; while (i < u.length && i < v.length && u[i] === v[i]) i++; return i; };
  const used = new Set<string>();
  return onlyX.every((u) => {
    const rev = (t: string) => [...t].reverse().join('');
    const v = onlyY.find((w) => !used.has(w) && Math.abs(w.length - u.length) <= 2
      && Math.max(prefix(u, w), prefix(rev(u), rev(w))) >= Math.min(u.length, w.length) - 1);
    if (v) used.add(v);
    return !!v;
  });
}
export function sameItem(a: string, b: string) {
  const [x, y] = [tokens(a), tokens(b)].sort((p, q) => p.size - q.size) as [Set<string>, Set<string>];
  // uma palavra a mais na versão nova/antiga ("Sentimentos pessoais, opiniões e experiências")
  const plusOne = x.size >= 3 && y.size === x.size + 1 && [...x].every((word) => y.has(word));
  return plusOne || jaccard(tokens(a), tokens(b)) >= ITEM_MERGE || (Math.max(a.length, b.length) <= 60 && spelling(a, b) >= ITEM_SPELLING && inflectionOnly(a, b))
    || prefixOf(a, b) || prefixOf(b, a);
}
/** Nome exibido coerente com a chave (QA 2, EAM "Concordância nominal" × chave "…NOMINAL E VERBAL"): o mais frequente entre os nomes
 *  cuja forma dobrada é a própria chave; os outros nomes unidos vão para nomes anteriores. */
export function nameForKey(key: string, names: Map<string, number>) {
  const own = new Map([...names].filter(([name]) => fold(name) === key));
  return best(own.size ? own : names);
}
export const ITEM_SPELLING = 0.8;
export const ALERT_TOKENS = 0.5;
export const ALERT_SPELLING = 0.7;
const best = (map: Map<string, number>) => [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR'))[0]?.[0] ?? '';
type TopicAcc = { acc: Acc; display: string; aliases: Set<string>; items: Map<string, Acc> };

/** Árvore de uma escola: todas as edições do catálogo dessa escola, todas as especialidades. */
export function buildTree(escola: string, editions: Edition[], files: ReadonlyMap<string, Array<Record<string, string>>>, vocab: Vocab,
  corrections: Correction[] = [], specialtyFix: ReadonlyMap<string, string> = new Map(), merges: ReadonlySet<string> = new Set(),
  remap: ReadonlyMap<string, { materia: string; topico: string }> = new Map()): Tree {
  const mine = editions.filter((edition) => edition.school === escola && edition.programFile);
  const yearOf = new Map(mine.map((edition) => [edition.edition, edition.applicationYear ?? edition.titleYear]));
  const subjects = new Map<string, Acc>();
  const topics = new Map<string, TopicAcc>();
  const lineTopic = new Map<string, string>();
  const lineSubject = new Map<string, string>();
  const descents: Array<{ materia: string; item: Item; origem: string; edition: string }> = [];
  const registerMoved: Array<{ materia: string; topico: string; item: Item; origem: string; edition: string }> = [];
  const moves: Tree['remanejados'] = [];
  const removed = new Set(corrections.filter((c) => c.de && !c.para.trim()).map((c) => fold(c.de)).filter((key) => key.length >= 3));
  const splitSubjects = new Map<string, string[]>();
  const reparticao: Tree['reparticao'] = [];
  const excluidas: Tree['excluidas'] = [];
  /**
   * Matéria combinada do edital (ESA "História e Geografia do Brasil" 2021–2022; sobra de "Ciências"/"Estudos Sociais"):
   * cada tópico vai para a matéria simples que existe na árvore — tópico de mesmo nome, depois itens em comum, depois palavras do foco.
   */
  function splitCombinedSubjects() {
    for (const [sKey, sAcc] of [...subjects]) {
      const keys = editalSubjectKeys(best(sAcc.names));
      if (keys.length < 2) continue;
      const targets = keys.map((key) => [...subjects.keys()].find((other) => other !== sKey && editalSubjectKeys(best(subjects.get(other)!.names)).join() === key)).filter((x): x is string => !!x);
      const combined = best(sAcc.names);
      if (targets.length < 2 && !(targets.length === 1 && keys.length >= 2)) continue;
      splitSubjects.set(fold(combined), [...new Set([...(splitSubjects.get(fold(combined)) ?? []), ...targets.map((key) => best(subjects.get(key)!.names))])]);
      for (const [tKey, t] of [...topics].filter(([key]) => key.startsWith(`${sKey} > `))) {
        const name = best(t.acc.names); const itemNames = [...t.items.values()].map((acc) => best(acc.names));
        const scores = targets.map((target) => {
          const theirs = [...topics].filter(([key]) => key.startsWith(`${target} > `));
          const sameName = theirs.some(([key]) => key === keyOf(best(subjects.get(target)!.names), name)) ? 100 : 0;
          const shared = theirs.reduce((n, [, other]) => n + itemNames.filter((item) => [...other.items.values()].some((acc) => sameItem(best(acc.names), item))).length, 0);
          const words = focusScore(target, [name, ...itemNames].join(' '));
          return { target, total: sameName + 3 * shared + words, sameName, shared, words };
        }).sort((a, b) => b.total - a.total);
        const [win, second] = [scores[0]!, scores[1]];
        const target = win.target; const targetName = best(subjects.get(target)!.names);
        const criterio = win.sameName ? `tópico de mesmo nome em ${targetName}` : win.shared ? `${win.shared} itens iguais aos de ${targetName}`
          : win.words ? `palavras do foco (${targetName} ${win.words} × ${second ? `${best(subjects.get(second.target)!.names)} ${second.words}` : '0'})` : `sem pista: ${targetName} por padrão`;
        const misto = second && second.words > 0 && win.words > 0 && !win.sameName && !win.shared ? 'misto; escolhido pelo foco do texto do edital' : '';
        reparticao.push({ de: `${combined} > ${name}`, para: `${targetName} > ${name}`, criterio: [criterio, misto].filter(Boolean).join('; ') });
        const newKey = keyOf(targetName, name);
        const into = topics.get(newKey);
        t.aliases.add(`${combined} > ${name} (matéria combinada no edital)`);
        if (into) {
          mergeAcc(into.acc, t.acc); t.aliases.forEach((a) => into.aliases.add(a));
          for (const [iKey, acc] of t.items) { const have = into.items.get(iKey); if (have) mergeAcc(have, acc); else into.items.set(iKey, acc); }
        } else topics.set(newKey, t);
        topics.delete(tKey);
        for (const [line, key] of lineTopic) if (key === tKey) { lineTopic.set(line, newKey); lineSubject.set(line, target); }
        const tgt = subjects.get(target)!; t.acc.edicoes.forEach((e) => tgt.edicoes.add(e)); t.acc.origens.forEach((o) => tgt.origens.add(o));
        tgt.aliases.add(`${combined} (matéria combinada no edital)`);
      }
      for (const [line, key] of lineSubject) if (key === sKey && !lineTopic.has(line)) lineSubject.delete(line);
      subjects.delete(sKey);
    }
  }
  const clean = (text: string) => cleanText(text, vocab, corrections);
  for (const edition of mine) {
    (files.get(edition.programFile) ?? []).forEach((row, index) => {
      if (row.concurso !== edition.programContest || !row.edicao?.trim().startsWith(edition.programEdition.trim())) return;
      const origem = `${edition.programFile}:${index + 2}`;
      const disc = clean(row.disciplina ?? ''); const mat = clean(row.materia ?? ''); const top = clean(row.topico ?? ''); const sub = clean(row.subtopico ?? '');
      if (!disc || !(mat || top)) return;
      // linha que é o corpo do edital (regras, datas, inscrição), não o programa: ITA 2025 extraído picado pelos nomes das matérias
      const body = `${top} ${sub}`;
      if ((body.match(/\b\d+\.\d+\.\d+/g) ?? []).length >= 2 && /candidat|inscri[çc]|edital|duração|início: \d|questões (objetivas|dissertativas)|corretor/iu.test(body)
        || /^(e|e no|e as|e a|e o|e 1?\d+ \(\w+\) questões|quanto a)\b.{0,3}$|^(e|quanto a)$/iu.test(sub.trim())
        || /\b(Início: \d+h|Duração: \d+ horas|serão aplicadas provas|questões objetivas de|total de questões)/iu.test(body)) {
        excluidas.push({ origem, motivo: 'texto de regras do edital, não é programa (conferir a extração desta edição)' }); return;
      }
      // especialidade trocada na fonte (EAGS 2019: Laboratório/Obras rotulados Enfermagem), conferida no edital oficial
      const especialidade = specialtyFix.get(origem) ?? row.especialidade ?? '';
      const especifica = !/^(COMUM|GERAL)|TODAS/.test(fold(especialidade));
      const materia = canonicalSubject(edition.family === 'EAGS' && especifica && /ESPECIFICA|CONHECIMENTOS ESPECIALIZADOS/.test(fold(disc))
        ? `Específica: ${especialidade.trim()}` : disc);
      let topicRaw: string; let items: Item[];
      if (!mat || fold(mat) === fold(disc)) { topicRaw = top; items = splitItems(sub); }
      else if (!top || fold(mat) === fold(top)) { topicRaw = mat; items = splitItems(sub); }
      else {
        topicRaw = mat;
        const rest = stripNumbering(top);
        const head = rest.match(HEAD);
        items = [...splitItems(head && fold(head[1]!) === fold(mat) ? head[2]! : rest), ...splitItems(sub)];
      }
      topicRaw = stripNumbering(topicRaw).replace(/[,;]?\s+(e|ou)\s*$/iu, '').replace(/\.\s*\d{1,3}\s*$/u, ''); // texto cortado na fonte ("…, com Sustenidos e")
      const head = topicRaw.match(HEAD);
      if (head && head[1]!.split(' ').length <= 7) { items = [...splitItems(head[2]!), ...items]; topicRaw = stripNumbering(head[1]!); }
      // linha sem nível de tópico (ITA/IME: "Campo Magnético. Ímãs. Lei de Ampère. …"): 1ª frase vira o tópico, as outras, subtópicos
      // tópico truncado na fonte que é o começo do subtópico (ITA: "Campo magnético. Ímãs. Campo magnético produzido por uma co")
      // só quando o corte caiu no meio de uma palavra (o tópico completo do edital termina em palavra inteira)
      const whole = fold(topicRaw); const subFold = fold(sub);
      if (sub && topicRaw.length >= 40 && subFold.length > whole.length && subFold.startsWith(whole) && /[A-Z0-9]/.test(subFold[whole.length]!)) { topicRaw = sub; items = []; }
      const sentences = topicRaw.split(/\.\s+(?=\p{Lu})/u);
      if (sentences.length >= 3 && topicRaw.length > 60) { items = [...splitItems(sentences.slice(1).join('. ')), ...items]; topicRaw = sentences[0]!.trim(); }
      if (!topicRaw || NOT_CONTENT.test(fold(topicRaw)) || NOT_CONTENT.test(fold(mat))) { excluidas.push({ origem, motivo: 'referência bibliográfica, não é conteúdo' }); return; }
      // tópico que é outra matéria escolar (CN "Ciências > Física", "Estudos Sociais > História do Brasil", "Matemática > Língua Portuguesa"):
      // a matéria real passa a ser a do tópico, e a de cima fica guardada como "agrupado no edital"
      const topicKeys = editalSubjectKeys(topicRaw); const subjectKeys = editalSubjectKeys(materia);
      let realSubject = materia; let grouped = '';
      if (!materia.startsWith('Específica') && topicKeys.length === 1 && SCHOOL_SUBJECTS.has(topicKeys[0]!) && fold(topicKeys.join()) !== fold(subjectKeys.join())) {
        realSubject = canonicalSubject(topicRaw); grouped = materia;
      }
      // tópico com o nome da matéria ("Língua Portuguesa > Língua Portuguesa", "Língua Inglesa > Inglês"): desce um nível, item vira tópico
      if (grouped || fold(topicKeys.join()) === fold(editalSubjectKeys(realSubject).join())) {
        const sAcc = subjects.get(fold(realSubject)) ?? newAcc(); bump(sAcc.names, realSubject); sAcc.edicoes.add(edition.edition); sAcc.origens.add(origem);
        if (grouped) {
          sAcc.aliases.add(`${grouped} (agrupado no edital)`);
          const list = splitSubjects.get(fold(grouped)) ?? []; if (!list.includes(realSubject)) list.push(realSubject); splitSubjects.set(fold(grouped), list);
        }
        subjects.set(fold(realSubject), sAcc);
        lineSubject.set(origem, fold(realSubject));
        for (const item of items) descents.push({ materia: realSubject, item, origem, edition: edition.edition });
        return;
      }
      register(materia, topicRaw, items, origem, edition.edition, true);
    });
  }
  function register(materia: string, topicRaw: string, items: Item[], origem: string, edition: string, ownsLine: boolean) {
      // "para" vazio na conferência = não é conteúdo (regra do edital, cabeçalho, referência): o nó sai
      if (removed.has(fold(topicRaw))) { excluidas.push({ origem, motivo: `removido na conferência: ${topicRaw.slice(0, 60)}` }); return; }
      items = items.filter((item) => !removed.has(fold(item.name)));
      const topicFix = corrections.find((c) => fold(c.de) === fold(topicRaw) && c.para);
      let topico = titleCase(topicFix ? topicFix.para : topicRaw);
      if (!topico || topico.length < 3) return;
      // remanejamento conferido no PDF (ex.: CPACN 2025, Biologia extraída dentro da linha de Física): nó vai para a matéria/tópico certos
      const moveTopic = remap.get(remapKey(origem, materia, topico));
      const fromPath = `${materia} > ${topico}`;
      if (moveTopic) {
        const movedItems = items.map((item) => ({ ...item })); const original = { materia, topico };
        materia = moveTopic.materia; topico = titleCase(moveTopic.topico);
        lineSubject.set(origem, fold(materia));
        items = movedItems;
        moves.push({ de: `${original.materia} > ${original.topico}`, para: `${materia} > ${topico}`, origem });
      }
      const movedItems = items.flatMap((item) => {
        const hit = remap.get(remapKey(origem, ...fromPath.split(' > '), sentenceCase(item.name)));
        if (!hit || moveTopic) return [];
        registerMoved.push({ materia: hit.materia, topico: hit.topico, item, origem, edition });
        return [item];
      });
      items = items.filter((item) => !movedItems.includes(item));
      const sAcc = subjects.get(fold(materia)) ?? newAcc(); bump(sAcc.names, materia); sAcc.edicoes.add(edition); sAcc.origens.add(origem); subjects.set(fold(materia), sAcc);
      const topicKey = keyOf(materia, topico);
      const t = topics.get(topicKey) ?? { acc: newAcc(), display: '', aliases: new Set(), items: new Map() };
      bump(t.acc.names, topico); t.acc.edicoes.add(edition); t.acc.origens.add(origem);
      if (topicFix) t.aliases.add(`${titleCase(topicRaw)} (nome no edital)`);
      topics.set(topicKey, t);
      if (ownsLine) lineTopic.set(origem, topicKey);
      lineSubject.set(origem, fold(materia));
      const named = items.flatMap((item) => {
        const fix = corrections.find((c) => c.de === item.name || c.de === sentenceCase(item.name));
        if (!fix) return [item];
        return fix.para.split(';').map((part) => part.trim()).filter(Boolean).map((part, k) => ({ name: part, desc: k === 0 ? item.desc : '' }));
      });
      for (const item of named) {
        const name = sentenceCase(item.name);
        if (fold(name) === fold(topico)) continue;
        const iAcc = t.items.get(fold(name)) ?? newAcc();
        bump(iAcc.names, name); bump(iAcc.descs, item.desc); iAcc.edicoes.add(edition); iAcc.origens.add(origem);
        t.items.set(fold(name), iAcc);
      }
  }
  // item que desceu a tópico: se já é subtópico ou tópico desta matéria em outro ano (ITA 2025 "Bobinas" em "Campo Magnético"), vai para lá
  for (const { materia, item, origem, edition } of descents) {
    const prefix = `${fold(materia)} > `;
    const own = [...topics].filter(([key]) => key.startsWith(prefix) && topics.get(key)!.acc.origens.size && ![...topics.get(key)!.acc.origens].every((o) => o === origem));
    const asTopic = own.find(([, t]) => [...t.acc.names.keys()].some((n) => sameItem(n, item.name)));
    if (asTopic) { register(materia, best(asTopic[1].acc.names), item.desc ? splitItems(item.desc) : [], origem, edition, false); continue; }
    const asItem = own.find(([, t]) => [...t.items.values()].some((acc) => [...acc.names.keys()].some((n) => sameItem(n, item.name))));
    if (asItem) { register(materia, best(asItem[1].acc.names), [item], origem, edition, false); continue; }
    register(materia, item.name, item.desc ? splitItems(item.desc) : [], origem, edition, false);
  }
  for (const m of registerMoved.splice(0)) {
    moves.push({ de: m.item.name, para: `${m.materia} > ${m.topico}`, origem: m.origem });
    register(m.materia, m.topico, [m.item], m.origem, m.edition, false);
  }
  splitCombinedSubjects();
  // 1) itens quase iguais dentro do tópico (redação levemente diferente entre anos) → um nó
  for (const t of topics.values()) {
    const list = [...t.items.entries()].sort((a, b) => b[1].edicoes.size - a[1].edicoes.size || a[0].localeCompare(b[0]));
    const heads: Acc[] = [];
    for (const [, acc] of list) {
      const name = best(acc.names);
      const head = heads.find((h) => [...h.names.keys()].some((other) => sameItem(other, name) || merges.has(pairKey(other, name))));
      if (head) mergeAcc(head, acc); else heads.push(copyAcc(acc));
    }
    // item composto (contém 2+ outros itens do tópico): divide nas partes, que herdam edições/origens e guardam o nome composto
    const composite = heads.filter((h) => heads.filter((other) => other !== h && fold(best(other.names)).length >= 10
      && fold(best(h.names)).includes(fold(best(other.names)))).length >= 2);
    for (const whole of composite) {
      const parts = heads.filter((other) => other !== whole && !composite.includes(other) && fold(best(whole.names)).includes(fold(best(other.names))));
      for (const part of parts) {
        whole.edicoes.forEach((e) => part.edicoes.add(e)); whole.origens.forEach((o) => part.origens.add(o));
        part.aliases.add(`parte de "${best(whole.names)}"`);
      }
    }
    t.items = new Map(heads.filter((h) => !composite.includes(h)).map((h) => {
      const name = best(h.names);
      [...h.names.keys()].filter((other) => fold(other) !== fold(name)).forEach((other) => h.aliases.add(other));
      return [fold(name), h] as const;
    }));
  }
  // 2) tópico renomeado/reagrupado entre anos: tópico que não está na edição mais recente da matéria vai para o tópico atual
  //    que recebe a maioria dos seus subtópicos; se eles se espalham, só os subtópicos migram e o tópico antigo fica marcado
  const moved = new Map<string, string[]>();
  for (const sKey of subjects.keys()) {
    const mineTopics = [...topics.entries()].filter(([key]) => key.split(' > ')[0] === sKey);
    const latest = Math.max(...mineTopics.flatMap(([, t]) => [...t.acc.edicoes].map((e) => yearOf.get(e) ?? 0)));
    const latestEditions = new Set([...yearOf].filter(([, y]) => y === latest).map(([e]) => e));
    const current = mineTopics.filter(([, t]) => [...t.acc.edicoes].some((e) => latestEditions.has(e)));
    for (const [key, t] of current) t.display = best(t.acc.names);
    for (const [oldKey, old] of mineTopics.filter((entry) => !current.includes(entry))) {
      const isCurrent = (acc: Acc) => [...acc.edicoes].some((e) => latestEditions.has(e));
      const matches = [...old.items.entries()].map(([itemKey, acc]) => {
        let found: { cKey: string; iKey: string; score: number; historical: boolean } | null = null;
        for (const [cKey, c] of current) for (const [cItemKey, cAcc] of c.items) {
          const score = Math.max(jaccard(tokens(best(acc.names)), tokens(best(cAcc.names))), sameItem(best(acc.names), best(cAcc.names)) ? 1 : 0);
          if (score >= ITEM_SAME_ACROSS_YEARS && (!found || score > found.score)) found = { cKey, iKey: cItemKey, score, historical: !isCurrent(cAcc) };
        }
        return { itemKey, acc, found };
      });
      // só conta subtópico que ainda existe: item antigo que casa com outro item antigo não puxa o tópico para o atual
      const share = new Map<string, number>();
      for (const m of matches) if (m.found && !m.found.historical) bump(share, m.found.cKey);
      const top = best(share);
      const nameMatch = current.find(([, c]) => jaccard(tokens(c.display), tokens(best(old.acc.names))) >= TOPIC_MERGE_SHARE)?.[0];
      // tópico atual que recebe mais subtópicos (pluralidade); sem nenhum subtópico em comum, só pelo nome
      const target = (top && share.get(top)! / Math.max(1, matches.length) >= TOPIC_PLURALITY) ? top : nameMatch ?? '';
      if (target) {
        const c = topics.get(target)!;
        mergeAcc(c.acc, old.acc); c.aliases.add(best(old.acc.names));
        const elsewhere: string[] = [];
        for (const m of matches) {
          if (m.found && m.found.cKey === target) mergeAcc(c.items.get(m.found.iKey)!, m.acc);
          else if (m.found) { mergeAcc(topics.get(m.found.cKey)!.items.get(m.found.iKey)!, m.acc); elsewhere.push(`${m.found.cKey} > ${m.found.iKey}`); }
          else c.items.set(m.itemKey, m.acc);
        }
        // questão ligada ao tópico antigo pode cair num subtópico que foi para outro tópico atual (ex.: Derivadas → Cálculo)
        if (elsewhere.length) moved.set(target, [...new Set([...(moved.get(target) ?? []), ...elsewhere])]);
        for (const origin of old.acc.origens) lineTopic.set(origin, target);
        topics.delete(oldKey);
      } else {
        // tópico histórico (ex.: Funções comunicativas 2015–2017): os itens antigos iguais que estavam em tópico atual voltam para ele
        const out: string[] = [];
        for (const m of matches) {
          if (!m.found) continue;
          const holder = topics.get(m.found.cKey)!;
          const target = holder.items.get(m.found.iKey);
          if (!target) continue; // já puxado por outro item antigo igual
          if (m.found.historical) {
            mergeAcc(m.acc, target);
            holder.items.delete(m.found.iKey);
            continue;
          }
          mergeAcc(target, m.acc);
          old.items.delete(m.itemKey);
          out.push(`${m.found.cKey} > ${m.found.iKey}`);
        }
        if (out.length) moved.set(oldKey, out);
        old.display = best(old.acc.names);
      }
    }
  }
  const sortEd = (set: Set<string>) => [...set].sort((a, b) => (yearOf.get(a) ?? 0) - (yearOf.get(b) ?? 0) || a.localeCompare(b, 'pt-BR'));
  const nodes: Node[] = [];
  const latestOf = new Map([...subjects].map(([sKey, acc]) => [sKey, Math.max(...[...acc.edicoes].map((e) => yearOf.get(e) ?? 0))]));
  const old = (sKey: string, edicoes: Set<string>) => ![...edicoes].some((e) => (yearOf.get(e) ?? 0) === latestOf.get(sKey));
  for (const [sKey, acc] of subjects) {
    nodes.push({ escola, materia: best(acc.names), topico: '', subtopico: '', chave: sKey, descricao: '', edicoes: sortEd(acc.edicoes), origens: [...acc.origens].sort(),
      nomesAnteriores: [...acc.aliases].sort(), historico: false });
  }
  for (const [tKey, t] of topics) {
    const sKey = tKey.split(' > ')[0]!;
    const materia = best(subjects.get(sKey)!.names);
    const topico = t.display || best(t.acc.names);
    nodes.push({ escola, materia, topico, subtopico: '', chave: tKey, descricao: '', edicoes: sortEd(t.acc.edicoes), origens: [...t.acc.origens].sort(),
      nomesAnteriores: [...t.aliases].filter((a) => fold(a) !== fold(topico)).sort(), historico: old(sKey, t.acc.edicoes) });
    for (const [iKey, acc] of t.items) {
      const subtopico = nameForKey(iKey, acc.names);
      nodes.push({ escola, materia, topico, subtopico, chave: `${tKey} > ${iKey}`, descricao: best(acc.descs), edicoes: sortEd(acc.edicoes),
        origens: [...acc.origens].sort(), nomesAnteriores: cleanAliases(subtopico, new Set([...acc.aliases, ...acc.names.keys()])), historico: old(sKey, acc.edicoes) });
    }
  }
  nodes.sort((a, b) => a.chave.localeCompare(b.chave));
  return { escola, edicoes: sortEd(new Set(mine.map((edition) => edition.edition))), nodes, lineTopic, moved, excluidas, lineSubject, splitSubjects, reparticao, remanejados: moves };
}

const LOOSE_END = /\b(DE|DA|DO|DAS|DOS|E|OU|A|O|EM|NO|NA|COM|POR|PARA)$/;
/** Nomes anteriores legíveis: sem repetir o nome atual nem variação só de aspas/acentos, sem pedaço cortado ("Classes de"). */
function cleanAliases(name: string, aliases: Iterable<string>) {
  const seen = new Set([fold(name)]);
  const out: string[] = [];
  for (const alias of [...aliases].sort()) {
    const key = fold(alias);
    if (seen.has(key) || LOOSE_END.test(key) || /^(E|OU)\s/.test(key)) continue;
    seen.add(key); out.push(alias);
  }
  return out;
}

/** Par de subtópicos (ordem indiferente) para as decisões unir/manter da conferência. */
export const pairKey = (a: string, b: string) => [fold(a), fold(b)].sort().join(' | ');

/** Alerta: subtópicos do mesmo tópico com palavras ou grafia parecidas que não foram unidos (conferência manual). */
export function similarAlerts(tree: Tree, distinct: ReadonlySet<string> = new Set()) {
  const alerts: Array<{ topico: string; a: string; b: string; palavras: number; grafia: number }> = [];
  for (const topic of tree.nodes.filter((n) => n.topico && !n.subtopico)) {
    const items = tree.nodes.filter((n) => n.subtopico && n.chave.startsWith(`${topic.chave} > `));
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
      const [a, b] = [items[i]!.subtopico, items[j]!.subtopico];
      if (distinct.has(pairKey(a, b))) continue;
      const palavras = jaccard(tokens(a), tokens(b)); const grafia = Math.max(a.length, b.length) <= 60 ? spelling(a, b) : 0;
      if (palavras >= ALERT_TOKENS || grafia >= ALERT_SPELLING) alerts.push({ topico: `${topic.materia} > ${topic.topico}`, a, b, palavras: +palavras.toFixed(2), grafia: +grafia.toFixed(2) });
    }
  }
  return alerts;
}

// ---------- mapeamento da base ----------
export type BaseInput = Record<'id' | 'escola' | 'prova' | 'edicao_edital' | 'materia_atual' | 'materia_proposta' | 'linha_edital_id' | 'decisao_topico' | 'motivo' | 'origem', string>;
export type Sources = { qc?: string | undefined; banco?: string | undefined; modelo?: string | undefined };
export type Mapped = {
  id: string; escola: string; origem: string; edicao: string; materia: string; topico: string; subtopico: string;
  estado_materia: 'canonica' | 'fora_do_edital' | 'sem_materia' | 'duplicata';
  estado_topico: 'aceito' | 'sugerido' | 'pendente';
  estado_subtopico: 'aceito' | 'sugerido' | 'pendente' | 'nao_se_aplica';
  fontes: string; motivo: string;
  /** prova reatribuída a outra escola (decisão registrada em origem-provas.csv) */
  origem_reatribuida?: string; escola_original?: string;
  /** id canônico da mesma questão já presente na escola de destino */
  duplicata_de?: string;
};

/** Mesma questão: fim do enunciado (a pergunta; textos-base longos se repetem entre questões) e alternativas quase iguais. */
export type QuestionText = { enunciado: string; alternativas: string };
export const DUPLICATE = 0.98;
export const POSSIBLE_DUPLICATE = 0.85;
export function questionSimilarity(a: QuestionText, b: QuestionText) {
  const x = fold(a.enunciado); const y = fold(b.enunciado);
  if (!x || !y || Math.abs(x.length - y.length) > 0.2 * Math.max(x.length, y.length)) return 0;
  return Math.min(spelling(x.slice(-500), y.slice(-500)), spelling(fold(a.alternativas).slice(0, 500), fold(b.alternativas).slice(0, 500)));
}
/** Para cada questão nova, a mais parecida entre as que já existem (cada existente casa com uma só). */
export function matchDuplicates(incoming: ReadonlyMap<string, QuestionText>, existing: ReadonlyMap<string, QuestionText>) {
  const pairs: Array<{ id: string; de: string; score: number }> = [];
  for (const [id, q] of incoming) for (const [other, e] of existing) {
    const score = questionSimilarity(q, e);
    if (score >= POSSIBLE_DUPLICATE) pairs.push({ id, de: other, score });
  }
  pairs.sort((a, b) => b.score - a.score);
  const out = new Map<string, { de: string; score: number }>(); const taken = new Set<string>();
  for (const pair of pairs) if (!out.has(pair.id) && !taken.has(pair.de)) { out.set(pair.id, { de: pair.de, score: pair.score }); taken.add(pair.de); }
  return out;
}

// subtópico: só o nome (a descrição junta vários conteúdos e gerava falso positivo, ex.: probabilidade em "Sequências")
const nodeText = (node: Node, all: Node[]) => node.subtopico ? node.subtopico
  : [node.topico, ...all.filter((n) => n.subtopico && n.chave.startsWith(`${node.chave} > `)).map((n) => `${n.subtopico} ${n.descricao}`)].join(' ');

/** Nós candidatos de uma fonte: o texto do nó cobre todos os termos específicos do assunto da fonte. */
export function candidates(source: string | undefined, nodes: Node[], all: Node[] = nodes) {
  if (!source?.trim()) return null;
  if (source.includes(' > ')) return nodes.filter((node) => node.chave === source.trim()).map((node) => node.chave); // voto direto (modelo: chave do nó)
  const terms = qcTerms(source);
  if (!terms.size) return null;
  return nodes.filter((node) => { const s = stems(nodeText(node, all)); return [...terms].every((term) => s.has(term)); }).map((node) => node.chave);
}

/** Concordância: ≥ 2 fontes apontam um único e o mesmo nó, e nenhuma fonte aponta outro único. */
export function agree(sources: Sources, nodes: Node[], all: Node[] = nodes) {
  const votes = Object.entries(sources).map(([name, value]) => [name, candidates(value, nodes, all)] as const)
    .filter((entry): entry is readonly [string, string[]] => entry[1] !== null);
  const single = votes.filter(([, list]) => list.length === 1);
  const keys = new Set(single.map(([, list]) => list[0]!));
  const describe = votes.map(([name, list]) => `${name}: ${list.length === 0 ? 'nenhum' : list.length === 1 ? '1' : `${list.length} empatados`}`).join(', ');
  if (single.length >= 2 && keys.size === 1) return { chave: [...keys][0]!, sugerido: '', fontes: single.map(([name]) => name).join('+'), motivo: '' };
  if (!votes.length) return { chave: '', sugerido: '', fontes: '', motivo: 'sem fonte com assunto específico (QC/banco/modelo)' };
  if (keys.size > 1) return { chave: '', sugerido: '', fontes: describe, motivo: 'fontes discordam' };
  if (single.length === 1) return { chave: '', sugerido: [...keys][0]!, fontes: describe, motivo: 'só uma fonte aponta (sem concordância)' };
  return { chave: '', sugerido: '', fontes: describe, motivo: 'assunto das fontes não cabe num nó único' };
}

/** Linhas votadas pelo híbrido do E1 (modelo/banco/QC) → tópico canônico; concordância de 2+ no mesmo tópico. */
export type LineVotes = { modelo?: string | undefined; banco?: string | undefined; qc?: string | undefined };
export function agreeLines(votes: LineVotes, tree: Tree) {
  const topicsVoted = Object.entries(votes).filter(([, line]) => line).map(([name, line]) => [name, tree.lineTopic.get(line!)] as const)
    .filter((entry): entry is readonly [string, string] => !!entry[1]);
  const keys = new Set(topicsVoted.map(([, key]) => key));
  if (topicsVoted.length >= 2 && keys.size === 1) return { chave: [...keys][0]!, fontes: topicsVoted.map(([name]) => name).join('+') };
  return { chave: '', fontes: topicsVoted.map(([name]) => name).join('+') };
}

/** Voto isolado do modelo (TL, após o QA 2 reprovar 4/41): mínimo de candidatos e escolas aprovadas na medição cega (EEAR 0/24). */
export const MODEL_MIN_CANDIDATES = 2;
export const MODEL_ALONE_SCHOOLS: ReadonlySet<string> = new Set(['EEAR']);
/** TL (medição v2 do QA 2: EEAR 0/44, Escola Naval 0/22; CIAGA 4/16, EAM 2/16): subtópico aceito automaticamente só nessas escolas.
 *  Nas outras, todo subtópico (inclusive com concordância QC/banco) fica sugerido para a planilha; o tópico não muda. Configurável no CLI. */
export const SUBTOPIC_AUTO_SCHOOLS: ReadonlySet<string> = new Set(['EEAR', 'Escola Naval']);
export type SubtopicPolicy = { auto: ReadonlySet<string>; modelAlone: ReadonlySet<string> };
export const DEFAULT_POLICY: SubtopicPolicy = { auto: SUBTOPIC_AUTO_SCHOOLS, modelAlone: MODEL_ALONE_SCHOOLS };

export function mapRow(row: BaseInput, tree: Tree, sources: Sources, lineVotes: LineVotes = {}, policy: SubtopicPolicy = DEFAULT_POLICY): Mapped {
  const base = { id: row.id, escola: row.escola, origem: row.origem, edicao: row.edicao_edital };
  const subjects = tree.nodes.filter((node) => !node.topico);
  const materiaName = row.materia_proposta ? canonicalSubject(row.materia_proposta) : '';
  let subjectNode = subjects.find((node) => fold(node.materia) === fold(materiaName));
  let regra = '';
  const lineSubject = row.linha_edital_id ? tree.lineTopic.get(row.linha_edital_id)?.split(' > ')[0] : undefined;
  if (!subjectNode && lineSubject && /ESPECIFICA/.test(fold(row.materia_proposta))) {
    subjectNode = subjects.find((node) => node.chave === lineSubject); // parte específica: a linha do edital diz a especialidade
    regra = 'matéria pela linha do edital (parte específica)';
  }
  const targets = materiaName ? tree.splitSubjects.get(fold(materiaName)) : undefined;
  if (!subjectNode && targets) {
    // matéria combinada/agrupadora do edital (ESA "História e Geografia do Brasil", CN "Ciências"): a linha do edital ou a matéria do banco escolhe
    const bySubjectKey = (key?: string) => subjects.find((node) => node.chave === key && targets.includes(node.materia));
    const fromLine = row.linha_edital_id ? bySubjectKey(tree.lineSubject.get(row.linha_edital_id)) : undefined;
    const bankKeys = row.materia_atual ? editalSubjectKeys(row.materia_atual).join() : '';
    const fromBank = subjects.find((node) => targets.includes(node.materia) && editalSubjectKeys(node.materia).join() === bankKeys);
    subjectNode = fromLine ?? fromBank;
    if (subjectNode) regra = `"${materiaName}" do edital repartida: ${fromLine ? 'linha do edital' : `matéria do banco "${row.materia_atual}"`} → ${subjectNode.materia}`;
    else {
      return { ...base, materia: '', topico: '', subtopico: '', estado_materia: 'sem_materia', estado_topico: 'pendente', estado_subtopico: 'pendente', fontes: '',
        motivo: `"${materiaName}" do edital repartida em ${targets.join('/')}: falta linha do edital ou matéria do banco para escolher` };
    }
  }
  if (!subjectNode && !row.materia_proposta && row.edicao_edital && row.materia_atual) {
    // E1 sem matéria do edital (ex.: "História" × "História e Geografia do Brasil"): sinônimo do edital resolve aqui
    const inEd = subjects.filter((node) => node.edicoes.includes(row.edicao_edital)).map((node) => node.materia);
    const target = mapToEdital(row.materia_atual, inEd).target;
    subjectNode = target ? subjects.find((node) => node.materia === target) : undefined;
    if (subjectNode) regra = `matéria do banco "${row.materia_atual}" pelo sinônimo do edital`;
  }
  if (!subjectNode) {
    const why = /^ESPECIFICA DA ESPECIALIDADE$/.test(fold(row.materia_proposta)) ? 'parte específica sem especialidade identificada na prova'
      : row.materia_proposta ? `matéria "${row.materia_proposta}" não está nos editais da escola`
      : `matéria do banco "${row.materia_atual}" sem correspondente no edital${row.edicao_edital ? ` ${row.edicao_edital}` : ' (sem edital vinculado)'}`;
    return { ...base, materia: '', topico: '', subtopico: '', estado_materia: row.materia_proposta ? 'fora_do_edital' : 'sem_materia',
      estado_topico: 'pendente', estado_subtopico: 'pendente', fontes: '', motivo: why };
  }
  const inEdition = (node: Node) => !row.edicao_edital || node.edicoes.includes(row.edicao_edital);
  const topicsOf = tree.nodes.filter((node) => node.topico && !node.subtopico && node.chave.startsWith(`${subjectNode.chave} > `));
  let topicKey = row.linha_edital_id ? tree.lineTopic.get(row.linha_edital_id) : undefined;
  let conflito = '';
  if (topicKey && !topicKey.startsWith(`${subjectNode.chave} > `)) {
    // linha do edital de outra matéria (ex.: matéria Matemática com linha de Física): não decide aqui, vai para revisão
    const other = topicKey.split(' > ')[0];
    conflito = `linha do edital ${row.linha_edital_id} é de ${tree.nodes.find((n) => n.chave === other)?.materia ?? 'outra matéria'}, não de ${subjectNode.materia}`;
    topicKey = undefined;
  }
  let estadoTopico: Mapped['estado_topico'] = topicKey ? (row.decisao_topico === 'aceito' ? 'aceito' : 'sugerido') : 'pendente';
  let fontesTopico = '';
  let motivoTopico = '';
  if (!topicKey && !conflito) {
    // fila sem linha proposta: tópico canônico sugerido (nunca aceito aqui) quando as linhas do híbrido concordam no tópico
    // canônico (linhas diferentes, mesmo tópico) ou, sem isso, quando os assuntos de QC/banco/modelo concordam
    const byLines = agreeLines(lineVotes, tree);
    const vote = byLines.chave ? null : agree(sources, topicsOf.filter(inEdition), tree.nodes);
    if (byLines.chave && tree.nodes.find((node) => node.chave === byLines.chave)?.chave.startsWith(`${subjectNode.chave} > `)) {
      topicKey = byLines.chave; estadoTopico = 'sugerido'; fontesTopico = `tópico: linhas ${byLines.fontes}`;
    } else if (vote?.chave) { topicKey = vote.chave; estadoTopico = 'sugerido'; fontesTopico = `tópico: ${vote.fontes}`; }
    else if (vote) motivoTopico = `tópico: ${vote.motivo}${vote.fontes ? ` (${vote.fontes})` : ''}`;
  }
  const topicNode = topicKey ? tree.nodes.find((node) => node.chave === topicKey) : undefined;
  if (!topicNode) {
    return { ...base, materia: subjectNode.materia, topico: '', subtopico: '', estado_materia: 'canonica', estado_topico: 'pendente',
      estado_subtopico: 'pendente', fontes: fontesTopico, motivo: [regra, conflito, row.motivo, motivoTopico].filter(Boolean).join('; ') || 'sem tópico proposto' };
  }
  const movedKeys = new Set(tree.moved.get(topicNode.chave) ?? []);
  const items = tree.nodes.filter((node) => node.subtopico && inEdition(node)
    && (node.chave.startsWith(`${topicNode.chave} > `) || movedKeys.has(node.chave)));
  const topicOk = estadoTopico === 'aceito';
  const pending = [regra, topicOk ? '' : row.motivo].filter(Boolean).join('; ');
  if (!items.length) {
    return { ...base, materia: subjectNode.materia, topico: topicNode.topico, subtopico: '', estado_materia: 'canonica', estado_topico: estadoTopico,
      estado_subtopico: 'nao_se_aplica', fontes: fontesTopico, motivo: pending };
  }
  let vote = agree(sources, items, tree.nodes);
  // TL (fechamento E5): voto do modelo local com confiança alta (as duas ordens concordam) é um dos subtópicos candidatos e nenhuma
  // outra fonte aponta outro nó único. Só aceita sozinho com ≥ 2 candidatos e em escola aprovada na medição cega (QA 2); senão, sugerido.
  let modelOnly = '';
  if (!vote.chave && sources.modelo && vote.motivo !== 'fontes discordam') {
    const modelKey = items.find((item) => item.chave === sources.modelo!.trim())?.chave;
    if (modelKey) {
      vote = { chave: modelKey, sugerido: '', fontes: 'modelo (confiança alta)', motivo: '' };
      if (items.length < MODEL_MIN_CANDIDATES) modelOnly = `subtópico só do modelo com ${items.length} candidato (mínimo ${MODEL_MIN_CANDIDATES})`;
      else if (!policy.modelAlone.has(row.escola)) modelOnly = 'subtópico só do modelo em escola sem aprovação na medição cega (QA 2)';
    }
  }
  const node = vote.chave ? items.find((item) => item.chave === vote.chave)! : undefined;
  const notAuto = policy.auto.has(row.escola) ? '' : 'subtópico sugerido: escola sem aceite automático de subtópico (medição cega do QA 2)';
  // subtópico que migrou de um tópico antigo dividido: o tópico passa a ser o atual que o contém
  const finalTopic = node && !node.chave.startsWith(`${topicNode.chave} > `) ? tree.nodes.find((n) => n.chave === node.chave.slice(0, node.chave.lastIndexOf(' > ')))! : topicNode;
  const fontes = [fontesTopico, vote.fontes ? `subtópico: ${vote.fontes}` : ''].filter(Boolean).join('; ');
  if (node) {
    return { ...base, materia: subjectNode.materia, topico: finalTopic.topico, subtopico: node.subtopico, estado_materia: 'canonica', estado_topico: estadoTopico,
      estado_subtopico: topicOk && !modelOnly && !notAuto ? 'aceito' : 'sugerido', fontes, motivo: [pending, modelOnly, notAuto].filter(Boolean).join('; ') };
  }
  const suggested = vote.sugerido ? items.find((item) => item.chave === vote.sugerido) : undefined;
  return { ...base, materia: subjectNode.materia, topico: topicNode.topico, subtopico: suggested?.subtopico ?? '', estado_materia: 'canonica',
    estado_topico: estadoTopico, estado_subtopico: 'pendente', fontes, motivo: [pending, `subtópico: ${vote.motivo}`].filter(Boolean).join('; ') };
}

// ---------- contagens e relatório ----------
export type Count = { total: number; classificadas: number; pendentes: number };
export function counts(mapped: Mapped[]) {
  const byNode = new Map<string, Count>();
  const add = (key: string, ok: boolean) => {
    const c = byNode.get(key) ?? { total: 0, classificadas: 0, pendentes: 0 };
    c.total++; if (ok) c.classificadas++; else c.pendentes++;
    byNode.set(key, c);
  };
  for (const row of mapped) {
    if (row.estado_materia !== 'canonica') continue;
    add(keyOf(row.materia), true);
    if (!row.topico) continue;
    add(keyOf(row.materia, row.topico), row.estado_topico === 'aceito');
    if (row.subtopico && row.estado_subtopico !== 'pendente') add(`${keyOf(row.materia, row.topico)} > ${fold(row.subtopico)}`, row.estado_subtopico === 'aceito');
  }
  return byNode;
}

/** Reconciliação: matérias canônicas + fora do edital + sem matéria = total da escola. */
export function reconcile(mapped: Mapped[]) {
  const parts = { canonica: 0, fora_do_edital: 0, sem_materia: 0, duplicata: 0 };
  for (const row of mapped) parts[row.estado_materia]++;
  const total = mapped.length;
  if (parts.canonica + parts.fora_do_edital + parts.sem_materia + parts.duplicata !== total) throw new Error('soma por escola não bate com o total');
  return { total, ...parts };
}

export function report(tree: Tree, mapped: Mapped[], fora: Array<{ materia: string; n: number; motivo: string }>) {
  const c = counts(mapped);
  const r = reconcile(mapped);
  // denominador: edições da escola (matéria) ou edições da matéria (tópico/subtópico)
  const span = (node: Node, of: string[] = tree.edicoes) => {
    if (node.edicoes.length === of.length) return of === tree.edicoes ? 'todas as edições' : 'todas as edições da matéria';
    if (node.edicoes.length === 1) return `só em ${node.edicoes[0]}`;
    return `${node.edicoes.length} de ${of.length} edições (${node.edicoes[0]} a ${node.edicoes.at(-1)})`;
  };
  const fmt = (key: string) => { const x = c.get(key); return x ? `${x.classificadas} classificadas, ${x.pendentes} pendentes` : '0 questões'; };
  const lines = [`# Árvore canônica — ${tree.escola}`, '',
    `Edições do edital: ${tree.edicoes.join(', ')}.`, '',
    `Questões da escola: ${r.total} = ${r.canonica} em matéria do edital + ${r.fora_do_edital} em matéria fora do edital + ${r.sem_materia} sem matéria/edital`
      + `${r.duplicata ? ` + ${r.duplicata} duplicatas de questões que já estão na escola (não contam em dobro)` : ''} (detalhe no fim).`, '',
    'Contagens: "classificadas" = aceitas naquele nível; "pendentes" = sugeridas ou na fila de revisão. Subtópico só é aceito quando duas fontes concordam.', ''];
  for (const subject of tree.nodes.filter((node) => !node.topico)) {
    const all = mapped.filter((row) => row.estado_materia === 'canonica' && row.materia === subject.materia);
    const noTopic = all.filter((row) => !row.topico).length;
    lines.push(`## ${subject.materia} — ${all.length} questões (${noTopic} ainda sem tópico) · ${span(subject)}`, '');
    const topicNodes = tree.nodes.filter((node) => node.topico && !node.subtopico && node.chave.startsWith(`${subject.chave} > `));
    for (const topic of [...topicNodes.filter((n) => !n.historico), ...topicNodes.filter((n) => n.historico)]) {
      const items = tree.nodes.filter((node) => node.subtopico && node.chave.startsWith(`${topic.chave} > `));
      if (topic.historico) {
        lines.push(`- *${topic.topico}* (histórico, só até ${topic.edicoes.at(-1)}) — ${fmt(topic.chave)}; ${items.length} subtópicos recolhidos (lista no CSV)`);
        continue;
      }
      const pendingSub = mapped.filter((row) => row.materia === subject.materia && row.topico === topic.topico && row.estado_subtopico === 'pendente').length;
      const alias = topic.nomesAnteriores.length ? ` · antes: ${topic.nomesAnteriores.join(', ')}` : '';
      lines.push(`- **${topic.topico}** — ${fmt(topic.chave)}; ${pendingSub} com subtópico pendente · ${span(topic, subject.edicoes)}${alias}`);
      for (const item of items.filter((n) => !n.historico)) {
        const alias = item.nomesAnteriores.length ? ` · também: ${item.nomesAnteriores.join('; ')}` : '';
        lines.push(`  - ${item.subtopico} — ${fmt(item.chave)} · ${span(item, subject.edicoes)}${alias}`);
      }
      const hist = items.filter((n) => n.historico);
      if (hist.length) lines.push(`  - *${hist.length} subtópicos históricos recolhidos* (não estão na edição mais recente; lista no CSV)`);
    }
    lines.push('');
  }
  lines.push('## Fora da árvore (matéria fora do edital, prova suspeita ou sem edital)', '');
  if (!fora.length) lines.push('Nenhuma.');
  for (const f of fora) lines.push(`- **${f.materia}** (${f.n}): ${f.motivo}`);
  if (tree.excluidas.length) lines.push('', `Linhas do programa fora da árvore: ${tree.excluidas.length} (referências bibliográficas, não são conteúdo).`);
  return lines.join('\n') + '\n';
}

/** Sinal de subitens na célula do edital: ≥ 2 marcadores "a) b)" ou ≥ 2 cabeçalhos "nome: …". */
export function subitemSignal(text: string) {
  const letters = (text.match(/(^|[\s,;])[a-z]\)\s/gu) ?? []).length;
  const heads = (text.match(/(^|[,;]\s*(e\s+)?)\p{L}[\p{L} ]{2,30}:\s/gu) ?? []).length;
  return letters >= 2 ? `${letters} marcadores a) b)` : heads >= 2 ? `${heads} cabeçalhos "nome:"` : '';
}
