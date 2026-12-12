/**
 * Confronto por item entre o enunciado do banco e o texto de cadernos/gabaritos oficiais.
 * Determinístico: sequências de 8 palavras normalizadas (sem acento, minúsculas). Um item casa com um
 * caderno quando pelo menos 60% das sequências do enunciado (mínimo 3) estão no caderno.
 * A saída só tem IDs e códigos de caderno; nenhum enunciado sai do Mac nem vai para o Git.
 */
import { fold } from './subjects.js';

export const SHINGLE = 8;
export const MIN_SHINGLES = 3;
export const MIN_SHARE = 0.6;

const words = (text: string) => fold(text).toLowerCase().split(/\s+/).filter(Boolean);

export function shingles(text: string) {
  const list = words(text);
  const result = new Set<string>();
  for (let index = 0; index + SHINGLE <= list.length; index++) result.add(list.slice(index, index + SHINGLE).join(' '));
  return result;
}

/** Edição pelo cabeçalho do próprio caderno (ex.: "CFS 2/2021", "EAGS 2022"). */
export function bookletEdition(text: string) {
  const head = text.slice(0, 1500).replace(/\s+/g, ' ');
  const cfs = head.match(/\bCFS\s*([12])\s*\/\s*(20\d\d)\b/);
  if (cfs) return `CFS ${cfs[1]}/${cfs[2]}`;
  const eags = head.match(/\bEAGS\s*(?:[-–]\s*)?(20\d\d)\b/);
  if (eags) return `EAGS ${eags[1]}`;
  return null;
}

export type Booklet = { name: string; edition: string; shingles: Set<string> };

export function matchItem(statement: string, booklets: Booklet[]) {
  const own = shingles(statement);
  if (own.size < MIN_SHINGLES) return { status: 'curto' as const, booklets: [] as string[] };
  const hits = booklets.filter((booklet) => {
    let found = 0;
    for (const value of own) if (booklet.shingles.has(value)) found++;
    return found / own.size >= MIN_SHARE;
  }).map((booklet) => booklet.name).sort();
  return { status: hits.length ? 'casado' as const : 'sem caderno' as const, booklets: hits };
}
