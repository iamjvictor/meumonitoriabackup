import type { FlashcardKind } from './flashcard.types.js';

export type QuestionAnswerPair = { question: string; answer: string };

/**
 * Pares explícitos "Pergunta: … Resposta: …" (ou "P: … R: …") viram cartões diretamente: a pergunta é a frente e a resposta o verso.
 * O texto extraído do PDF pode vir em uma só linha, então o corte é pelos próprios rótulos.
 */
const PAIR = /(?:^|\s)(?:Pergunta|P)\s*[:.]\s*([\s\S]+?)\s+(?:Resposta|R)\s*[:.]\s*([\s\S]+?)(?=\s+(?:Pergunta|P)\s*[:.]\s|$)/giu;

export function extractQuestionAnswerPairs(content: string): QuestionAnswerPair[] {
  const pairs: QuestionAnswerPair[] = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(PAIR)) {
    const question = match[1]!.replace(/\s+/g, ' ').trim();
    const answer = match[2]!.replace(/\s+/g, ' ').trim();
    if (!question || !answer) continue;
    const key = `${question.toLowerCase()}\0${answer.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ question, answer });
  }
  return pairs;
}

export function inferKindFromQuestion(question: string): FlashcardKind {
  const normalized = question.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/\b(como se calcula|qual a formula|formula)\b/.test(normalized)) return 'FORMULA';
  if (/\b(quando se aplica|qual a regra|qual condicao)\b/.test(normalized)) return 'RULE';
  if (/\b(excecao|quando nao se aplica)\b/.test(normalized)) return 'EXCEPTION';
  return 'DEFINITION';
}
