import { countTokens } from 'gpt-tokenizer';

const MAX_CHUNK_TOKENS = 450;
const HEADING_TYPES = new Set(['TITLE', 'SECTION_HEADER', 'HEADING', 'SUBTITLE']);
const SENTENCE_TYPES = new Set(['TEXT', 'LIST']);
/** Páginas vizinhas (para cada lado) onde se procura a repetição de um cabeçalho ou rodapé corrido. */
const RUNNING_TEXT_WINDOW = 10;
/** Diferença máxima de posição, em pontos do PDF. */
const RUNNING_TEXT_TOLERANCE = 10;
const RUNNING_TEXT_MAX_CHARS = 120;

export type KnowledgeLayoutElement = {
  externalIndex: number;
  level: number | null;
  type: string;
  text: string | null;
  bbox: unknown;
};

export type KnowledgeLayoutPage = { pageNumber: number; elements: KnowledgeLayoutElement[] };

export type AssembledKnowledgeChunk = {
  chunkIndex: number;
  content: string;
  charCount: number;
  tokenCount: number;
  pages: number[];
  headings: string[];
  chunkType: string;
  provenance: Array<{ page: number; externalIndex: number; batchKey: string; bbox: number[] | null }>;
};

type Piece = {
  /** Emenda entre lotes: este trecho continua o anterior e fica no mesmo chunk. */
  joinWithPrevious?: boolean;
  text: string;
  page: number;
  headings: string[];
  type: string;
  externalIndex: number;
  batchKey: string;
  bbox: number[] | null;
};

export type KnowledgeBatchSeam = { pageBefore: number; pageAfter: number; kind: 'TEXT' | 'TABLE' | 'FORMULA'; leftType: string; rightType: string };

/** Builds ordered document chunks from absolute-page layouts; batch-local Docling refs are never joined. */
export function assembleKnowledgeChunks(pages: Array<{ page: KnowledgeLayoutPage; batchKey: string }>): AssembledKnowledgeChunk[] {
  return assembleKnowledgeChunksWithDiagnostics(pages).chunks;
}

/**
 * Igual a assembleKnowledgeChunks, mas devolve as emendas entre lotes encontradas.
 * A emenda não bloqueia a publicação: texto/fórmula que continua fica no mesmo chunk e
 * a continuação de tabela recebe a linha de cabeçalho da parte anterior como contexto.
 */
export function assembleKnowledgeChunksWithDiagnostics(pages: Array<{ page: KnowledgeLayoutPage; batchKey: string }>): { chunks: AssembledKnowledgeChunk[]; seams: KnowledgeBatchSeam[] } {
  const boundary = findBoundarySeams(pages);
  const flow = [...pages].sort((a, b) => a.page.pageNumber - b.page.pageNumber)
    .flatMap(({ page, batchKey }) => readingOrder(page).map((element): FlowElement => ({ element, pageNumber: page.pageNumber, batchKey })));
  for (const seam of boundary) applySeam(flow, seam);
  const pieces: Piece[] = [];
  const headingStack: string[] = [];
  for (const { element, pageNumber, batchKey, joinWithPrevious, contextLine } of flow) {
    let text = typeof element.text === 'string' ? element.text : '';
    if (!text) continue;
    if (contextLine && !text.trimStart().startsWith(contextLine)) text = `${contextLine}\n${text}`;
    const type = element.type.toUpperCase();
    if (HEADING_TYPES.has(type) && text.trim()) {
      const depth = Number.isInteger(element.level) && element.level! >= 0 ? Math.min(element.level!, 8) : headingStack.length;
      headingStack.splice(depth);
      headingStack.push(text.trim());
    }
    for (const [partIndex, part] of splitAtTokenLimit(text, MAX_CHUNK_TOKENS).entries()) {
      pieces.push({
        ...(joinWithPrevious && partIndex === 0 ? { joinWithPrevious: true } : {}),
        text: part,
        page: pageNumber,
        headings: headingStack.slice(-8),
        type: type.toLowerCase(),
        externalIndex: element.externalIndex,
        batchKey,
        bbox: numericBbox(element.bbox),
      });
    }
  }

  const chunks: AssembledKnowledgeChunk[] = [];
  let current: Piece[] = [];
  const flush = () => {
    if (!current.length) return;
    const content = current.map((piece) => piece.text).join('\n');
    const labels = [...new Set(current.map((piece) => piece.type))];
    const headings = [...(current.at(-1)?.headings ?? [])];
    chunks.push({
      chunkIndex: chunks.length,
      content,
      charCount: content.length,
      tokenCount: countTokens(content),
      pages: [...new Set(current.map((piece) => piece.page))].sort((a, b) => a - b),
      headings,
      chunkType: labels.length === 1 ? labels[0]! : 'mixed',
      provenance: current.map((piece) => ({ page: piece.page, externalIndex: piece.externalIndex, batchKey: piece.batchKey, bbox: piece.bbox })),
    });
    current = [];
  };

  for (const piece of pieces) {
    const tentative = [...current, piece].map((part) => part.text).join('\n');
    if (current.length && countTokens(tentative) > MAX_CHUNK_TOKENS) {
      if (piece.joinWithPrevious) {
        // Mantém a parte anterior da emenda junto da continuação no próximo chunk.
        const carried = current.pop()!;
        flush();
        current = [carried];
      } else {
        flush();
      }
    }
    current.push(piece);
  }
  flush();
  return { chunks, seams: boundary.map(({ seam }) => seam) };
}

type FlowElement = { element: KnowledgeLayoutElement; pageNumber: number; batchKey: string; joinWithPrevious?: boolean; contextLine?: string };

type BoundarySeam = {
  seam: KnowledgeBatchSeam;
  left: KnowledgeLayoutElement;
  right: KnowledgeLayoutElement;
  /** Cabeçalhos/rodapés corridos entre as duas partes: continuam no texto, só não separam a emenda. */
  between: KnowledgeLayoutElement[];
};

/**
 * Junta a continuação à parte anterior. Cabeçalhos e rodapés corridos que ficaram no meio vão para depois da
 * continuação (nada é removido). Se houver conteúdo de verdade no meio, a tabela só recebe o cabeçalho como contexto.
 */
function applySeam(flow: FlowElement[], { seam, left, right, between }: BoundarySeam) {
  const leftIndex = flow.findIndex((entry) => entry.pageNumber === seam.pageBefore && entry.element === left);
  const rightIndex = flow.findIndex((entry) => entry.pageNumber === seam.pageAfter && entry.element === right);
  if (leftIndex < 0 || rightIndex <= leftIndex) return;
  const entry = flow[rightIndex]!;
  if (seam.kind === 'TABLE') entry.contextLine = tableContextLine(left);
  const skippable = flow.slice(leftIndex + 1, rightIndex).every(({ element }) => between.includes(element) || !element.text?.trim());
  if (!skippable) return;
  entry.joinWithPrevious = true;
  flow.splice(rightIndex, 1);
  flow.splice(leftIndex + 1, 0, entry);
}

function readingOrder(page: KnowledgeLayoutPage) {
  return [...page.elements].sort((a, b) => a.externalIndex - b.externalIndex);
}

/**
 * IDs locais do parser não provam se o fim de um lote continua no início do próximo.
 * Diagnóstico das emendas prováveis (frase, tabela ou fórmula atravessando a fronteira); nunca bloqueia.
 */
export function findBatchBoundarySeams(pages: Array<{ page: KnowledgeLayoutPage; batchKey: string }>): KnowledgeBatchSeam[] {
  return findBoundarySeams(pages).map(({ seam }) => seam);
}

function findBoundarySeams(pages: Array<{ page: KnowledgeLayoutPage; batchKey: string }>): BoundarySeam[] {
  const seams: BoundarySeam[] = [];
  const ordered = [...pages].sort((a, b) => a.page.pageNumber - b.page.pageNumber);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1]!;
    const current = ordered[index]!;
    if (previous.batchKey === current.batchKey || current.page.pageNumber !== previous.page.pageNumber + 1) continue;
    const nearby = ordered.slice(Math.max(0, index - 1 - RUNNING_TEXT_WINDOW), index + 1 + RUNNING_TEXT_WINDOW).map(({ page }) => page);
    const leftRunning = runningElements(previous.page, nearby, 'BOTTOM');
    const rightRunning = runningElements(current.page, nearby, 'TOP');
    const withText = (page: KnowledgeLayoutPage) => readingOrder(page).filter((element) => Boolean(element.text?.trim()));
    const leftContent = withText(previous.page).filter((element) => !leftRunning.has(element)).reverse();
    const rightContent = withText(current.page).filter((element) => !rightRunning.has(element));
    const [left, leftInner] = leftContent;
    const [right, rightInner] = rightContent;
    if (!left || !right) continue;
    const between = [...leftRunning, ...rightRunning];
    const add = (kind: KnowledgeBatchSeam['kind'], from: KnowledgeLayoutElement, to: KnowledgeLayoutElement) => seams.push({
      left: from, right: to, between,
      seam: {
        pageBefore: previous.page.pageNumber, pageAfter: current.page.pageNumber, kind,
        leftType: from.type.toUpperCase(), rightType: to.type.toUpperCase(),
      },
    });

    if (continuesTable(left, right)) { add('TABLE', left, right); continue; }
    if (left.type.toUpperCase() === 'FORMULA' && right.type.toUpperCase() === 'FORMULA') { add('FORMULA', left, right); continue; }
    // Pular um cabeçalho corrido exige prova dos dois lados: frase aberta à esquerda e continuação à direita.
    const skippedRunning = withText(previous.page).at(-1) !== left || withText(current.page)[0] !== right;
    if (!continuesSentence(left, right, skippedRunning)) continue;
    add('TEXT', left, right);
    // Tabela logo antes da frase interrompida e logo depois da continuação: só com estrutura igual dos dois lados.
    if (leftInner && rightInner && continuesSentence(left, right, true) && continuesTable(leftInner, rightInner, true)) add('TABLE', leftInner, rightInner);
  }
  return seams;
}

function continuesSentence(left: KnowledgeLayoutElement, right: KnowledgeLayoutElement, strict: boolean) {
  if (!SENTENCE_TYPES.has(left.type.toUpperCase()) || !SENTENCE_TYPES.has(right.type.toUpperCase())) return false;
  if (tableRows(left) || tableRows(right)) return false;
  const open = !/[.!?…:;]["'”’)]?$/u.test(left.text?.trim() ?? '');
  const continues = /^[\p{Ll},;:)]/u.test(right.text?.trim() ?? '');
  return strict ? open && continues : open || continues;
}

/** Docling às vezes classifica tabela escaneada como TEXT ou CODE: aí só a estrutura dos dois lados prova a continuação. */
function continuesTable(left: KnowledgeLayoutElement, right: KnowledgeLayoutElement, requireStructure = false) {
  const leftIsTable = left.type.toUpperCase() === 'TABLE';
  const rightIsTable = right.type.toUpperCase() === 'TABLE';
  if (leftIsTable && rightIsTable && !requireStructure) return true;
  const leftRows = tableRows(left);
  const rightRows = tableRows(right);
  if (!leftRows || !rightRows || leftRows.rows[0]!.length !== rightRows.rows[0]!.length) return false;
  // Legenda antes da primeira linha indica tabela nova.
  if (rightRows.caption) return false;
  const [firstRight, ...restRight] = rightRows.rows;
  const newHeader = isHeaderRow(firstRight!) && restRight.some((row) => !isHeaderRow(row));
  return !newHeader || sameRow(firstRight!, leftRows.rows[0]!);
}

/** Linhas `| a | b |` com o mesmo número de colunas; null quando não há prova de estrutura de tabela. */
function tableRows(element: KnowledgeLayoutElement): { caption: string; rows: string[][] } | null {
  const type = element.type.toUpperCase();
  if (!['TABLE', 'TEXT', 'CODE'].includes(type)) return null;
  const text = element.text?.trim() ?? '';
  const start = text.indexOf('|');
  if (start < 0 || !text.endsWith('|')) return null;
  // O OCR junta as linhas: "| a | b | | c | d |" separa em "| |".
  const lines = text.slice(start).split(/(?<=\|)\s*\n\s*(?=\|)|(?<=\|)[ \t]+(?=\|)/u);
  const rows = lines.map((line) => line.trim().replace(/^\||\|$/gu, '').split('|').map((cell) => cell.trim()))
    .filter((row) => !row.every((cell) => /^:?-{2,}:?$/u.test(cell)));
  const columns = rows[0]?.length ?? 0;
  if (columns < 2 || rows.some((row) => row.length !== columns)) return null;
  // Uma linha solta com barras pode ser fórmula ou código; fora de TABLE são exigidas duas.
  if (type !== 'TABLE' && rows.length < 2) return null;
  return { caption: text.slice(0, start).trim(), rows };
}

function isHeaderRow(row: string[]) {
  return row.every((cell) => !/\d/u.test(cell)) && row.some(Boolean);
}

function sameRow(a: string[], b: string[]) {
  return a.every((cell, index) => similarLetters(lettersOnly(cell), lettersOnly(b[index]!)));
}

function tableContextLine(left: KnowledgeLayoutElement): string | undefined {
  if (left.type.toUpperCase() === 'TABLE') return left.text?.trim().split('\n').find((line) => line.trim())?.trim();
  const header = tableRows(left)?.rows[0];
  // Sem cabeçalho reconhecível, repetir uma linha de dados seria duplicação.
  return header && isHeaderRow(header) ? `| ${header.join(' | ')} |` : undefined;
}

/**
 * Cabeçalho ou rodapé corrido: texto curto na borda da página que se repete, na mesma posição, em página próxima.
 * Números mudam de página para página e o OCR erra letras, por isso a comparação é aproximada.
 */
function runningElements(page: KnowledgeLayoutPage, nearby: KnowledgeLayoutPage[], edge: 'TOP' | 'BOTTOM'): Set<KnowledgeLayoutElement> {
  const others = nearby.filter((other) => other.pageNumber !== page.pageNumber).map((other) => edgeElements(other, edge));
  return new Set(edgeElements(page, edge).filter(({ box, text }) => others.some((candidates) => candidates.some((candidate) =>
    Math.abs(verticalCenter(box) - verticalCenter(candidate.box)) <= RUNNING_TEXT_TOLERANCE
    && (Math.abs(box[0]! - candidate.box[0]!) <= RUNNING_TEXT_TOLERANCE || Math.abs(box[2]! - candidate.box[2]!) <= RUNNING_TEXT_TOLERANCE)
    && similarRunningText(text, candidate.text)))).map(({ element }) => element));
}

function edgeElements(page: KnowledgeLayoutPage, edge: 'TOP' | 'BOTTOM') {
  const boxed = page.elements.flatMap((element) => {
    const box = numericBbox(element.bbox);
    const text = element.text?.trim();
    return box && text ? [{ element, box, text }] : [];
  });
  if (boxed.length < 2) return [];
  // Origem embaixo quando o topo da caixa é maior que a base (padrão do Docling).
  const up = boxed[0]!.box[1]! > boxed[0]!.box[3]! ? 1 : -1;
  const height = (box: number[]) => verticalCenter(box) * up * (edge === 'TOP' ? 1 : -1);
  const extreme = Math.max(...boxed.map(({ box }) => height(box)));
  return boxed.filter(({ box, text, element }) => extreme - height(box) <= RUNNING_TEXT_TOLERANCE
    && text.length <= RUNNING_TEXT_MAX_CHARS && !tableRows(element));
}

function verticalCenter(box: number[]) {
  return (box[1]! + box[3]!) / 2;
}

function similarRunningText(a: string, b: string) {
  const [left, right] = [lettersOnly(a), lettersOnly(b)];
  if (!left && !right) return /^\D{0,3}\d{1,4}\D{0,3}$/u.test(a) && /^\D{0,3}\d{1,4}\D{0,3}$/u.test(b);
  return similarLetters(left, right);
}

function lettersOnly(text: string) {
  return text.normalize('NFD').toLowerCase().replace(/[^\p{L}]/gu, '');
}

function similarLetters(a: string, b: string) {
  if (a === b) return true;
  const longest = Math.max(a.length, b.length);
  if (Math.min(a.length, b.length) < 4) return false;
  return editDistance(a, b) <= Math.floor(longest * 0.25);
}

function editDistance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length]!;
}

function splitAtTokenLimit(text: string, maxTokens: number): string[] {
  if (countTokens(text) <= maxTokens) return [text];
  const parts: string[] = [];
  let start = 0;
  while (start < text.length) {
    let low = start + 1;
    let high = text.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (countTokens(text.slice(start, middle)) <= maxTokens) low = middle;
      else high = middle - 1;
    }
    let end = low;
    const boundary = Math.max(text.lastIndexOf(' ', end - 1), text.lastIndexOf('\n', end - 1));
    if (boundary > start) end = boundary + 1;
    if (end <= start) throw new Error('Não foi possível separar o texto sem perda.');
    const part = text.slice(start, end);
    if (countTokens(part) > maxTokens) throw new Error('Um fragmento ultrapassa o limite de tokens.');
    parts.push(part);
    start = end;
  }
  return parts;
}

function numericBbox(value: unknown): number[] | null {
  return Array.isArray(value) && value.length === 4 && value.every((part) => typeof part === 'number' && Number.isFinite(part))
    ? value as number[]
    : null;
}
