import type { FlashcardKind } from './flashcard.types.js';

export type QuestionAnswerPair = { question: string; answer: string };

/**
 * Pares explícitos "Pergunta: … Resposta: …" (ou "P: … R: …") viram cartões diretamente: a pergunta é a frente e a resposta o verso.
 * O texto extraído do PDF pode vir em uma só linha, então o corte é pelos próprios rótulos.
 * Rótulos: "Pergunta"/"Resposta" (qualquer caixa) ou "P"/"R" MAIÚSCULOS, sempre com ":" e no início do texto ou após espaço
 * (evita "p. 45", "r. 3" de citações). A resposta termina no próximo rótulo, em quebra de parágrafo/linha ou num rótulo "Palavra:"
 * (ex.: "Teoria:"), para não engolir o restante do chunk.
 */
// "Pergunta"/"Resposta" em qualquer caixa (classes explícitas, pois "P"/"R" curtos só valem MAIÚSCULOS); "P"/"R" só com ":".
const WORD_QUESTION = '[Pp][Ee][Rr][Gg][Uu][Nn][Tt][Aa]';
const WORD_ANSWER = '[Rr][Ee][Ss][Pp][Oo][Ss][Tt][Aa]';
const QUESTION_LABEL = `(?:${WORD_QUESTION}|P)\\s*:`;
const ANSWER_LABEL = `(?:${WORD_ANSWER}|R)\\s*:`;
const ANSWER_END = `(?=\\s+${QUESTION_LABEL}\\s|\\s*\\n|\\s+\\p{Lu}[\\p{L}]{2,24}:\\s|$)`;
// A pergunta não pode conter outro rótulo de pergunta (pergunta sem resposta não é fundida com a seguinte).
const QUESTION_BODY = `((?:(?!\\s+${QUESTION_LABEL}\\s)[^\\n])+?)`;
const PAIR_SOURCE = `(?:^|\\s)${QUESTION_LABEL}\\s*${QUESTION_BODY}\\s+${ANSWER_LABEL}\\s*([^\\n]+?)${ANSWER_END}`;

function labelsAreValid(match: RegExpMatchArray) {
  const text = match[0];
  const q = /^\s*(\S+?)\s*:/u.exec(text)?.[1] ?? '';
  const r = /\s(Resposta|R)\s*:/iu.exec(text)?.[1] ?? '';
  const okQ = /^pergunta$/iu.test(q) || q === 'P';
  const okR = /^resposta$/iu.test(r) || r === 'R';
  return okQ && okR;
}

export function splitQuestionAnswerPairs(content: string): { pairs: QuestionAnswerPair[]; leftover: string } {
  const pairs: QuestionAnswerPair[] = [];
  const seen = new Set<string>();
  let leftover = '';
  let cursor = 0;
  const shortOnly: number[] = [];
  for (const match of content.matchAll(new RegExp(PAIR_SOURCE, 'gu'))) {
    if (!labelsAreValid(match)) continue;
    const question = match[1]!.replace(/\s+/g, ' ').trim();
    const answer = match[2]!.replace(/\s+/g, ' ').trim();
    if (!question || !answer) continue;
    leftover += `${content.slice(cursor, match.index)} `;
    cursor = (match.index ?? 0) + match[0].length;
    if (/^\s*P\s*:/u.test(match[0])) shortOnly.push(pairs.length);
    const key = `${question.toLowerCase()}\0${answer.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ question, answer });
  }
  leftover += content.slice(cursor);
  // "P:/R:" de uma letra só vale com ao menos 2 pares ou pergunta terminada em "?" (evita falso positivo em prosa).
  const confirmed = pairs.filter((pair, index) => !shortOnly.includes(index) || pairs.length >= 2 || /\?\s*$/.test(pair.question));
  if (confirmed.length !== pairs.length) return { pairs: confirmed, leftover: content };
  return { pairs, leftover: leftover.replace(/\s+/g, ' ').trim() };
}

export function extractQuestionAnswerPairs(content: string): QuestionAnswerPair[] {
  return splitQuestionAnswerPairs(content).pairs;
}

export function inferKindFromQuestion(question: string): FlashcardKind {
  const normalized = question.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/\b(como se calcula|qual a formula|formula)\b/.test(normalized)) return 'FORMULA';
  if (/\b(quando se aplica|qual a regra|qual condicao)\b/.test(normalized)) return 'RULE';
  if (/\b(excecao|quando nao se aplica)\b/.test(normalized)) return 'EXCEPTION';
  return 'DEFINITION';
}
