import type { KnowledgeLayoutElement, KnowledgeLayoutPage } from './knowledge-document.assembler.js';

export type ContentRecoveryDiagnosticCode =
  | 'TABLE_NOT_FOUND_IN_DOCUMENT'
  | 'TABLE_MATCH_AMBIGUOUS'
  | 'TABLE_CONTENT_IRRECOVERABLE'
  | 'FORMULA_NOT_FOUND_IN_DOCUMENT'
  | 'FORMULA_MATCH_AMBIGUOUS'
  | 'FORMULA_TEXT_UNRECOVERABLE'
  | 'COORDINATE_ORIGIN_INCOMPATIBLE'
  | 'DOCUMENT_JSON_UNREADABLE';

export type ContentRecoveryDiagnostic = {
  code: ContentRecoveryDiagnosticCode;
  pageNumber: number;
  externalIndex: number;
  elementType: 'TABLE' | 'FORMULA';
  message: string;
};

/** Blocking diagnostics keep the publication pending: staging stays invisible and the run can be retried. */
export class ContentRecoveryDiagnosticError extends Error {
  constructor(readonly diagnostics: ContentRecoveryDiagnostic[]) {
    const summary = diagnostics
      .map((diagnostic) => `página ${diagnostic.pageNumber} elemento ${diagnostic.externalIndex} (${diagnostic.elementType}): ${diagnostic.message}`)
      .join('; ');
    super(`Conteúdo não pôde ser recuperado de forma verificável; a publicação permanece pendente de correção — ${summary}`);
    this.name = 'ContentRecoveryDiagnosticError';
  }
}

/** Lido pelo professor: uma falha espalhada (não um trecho isolado) recusa o arquivo sem expor detalhes internos. */
export const TOO_MUCH_UNREADABLE_CONTENT_MESSAGE = 'Não conseguimos ler boa parte das fórmulas ou tabelas deste arquivo. Envie uma versão com melhor qualidade ou tente novamente mais tarde.';
export const UNREADABLE_FORMULA_TEXT = '[Fórmula não reconhecida: consulte o arquivo original]';
export const UNREADABLE_TABLE_TEXT = '[Tabela não reconhecida: consulte o arquivo original]';
/** Um elemento ilegível sempre pode ficar para revisão; além dele, no máximo 5% das fórmulas e tabelas do documento. */
const MAX_UNREADABLE_RATIO = 0.05;

/**
 * Separa o trecho ilegível isolado (o livro é publicado e só aquele trecho espera revisão) da falha que impede confiar
 * no pacote inteiro. Checkpoint corrompido sempre bloqueia.
 */
export function canPublishWithUnreadableContent(diagnostics: ContentRecoveryDiagnostic[], totalFormulasAndTables: number): boolean {
  if (diagnostics.some(({ code }) => code === 'DOCUMENT_JSON_UNREADABLE')) return false;
  return diagnostics.length <= Math.max(1, Math.floor(totalFormulasAndTables * MAX_UNREADABLE_RATIO));
}

type DoclingCell = {
  text: string | null;
  rowSpan: number;
  colSpan: number;
  startRow: number;
  startCol: number;
  columnHeader: boolean;
};

type DoclingItem = {
  pageNumber: number;
  bbox: number[] | null;
  coordOrigin: string | null;
  text: string | null;
  cells: DoclingCell[] | null;
  numRows: number | null;
  numCols: number | null;
};

/**
 * All same-type items on a page must share one explicit coord_origin before any coordinate
 * comparison; missing or mixed origins make the reference frame unverifiable (fail closed).
 */
function singleFrameOrigin(items: DoclingItem[]): { origin: string | null; compatible: boolean } {
  if (items.length === 0) return { origin: null, compatible: false };
  const origins = new Set(items.map((item) => item.coordOrigin));
  if (origins.size !== 1 || !items.every((item) => typeof item.coordOrigin === 'string' && item.coordOrigin.trim())) {
    return { origin: null, compatible: false };
  }
  return { origin: items[0]!.coordOrigin, compatible: true };
}

/**
 * Recovers consultable text for layout TABLE/FORMULA elements whose normalized text is empty,
 * using the raw Docling document.json export as the verifiable source. Identity is established by
 * page plus the ordered position among same-type items on that page (both derived from the same
 * document reading order), strengthened by exact bbox equality whenever both sides carry a bbox.
 * Proximity or presumed global position is never used. The original checkpoint package is never
 * rewritten: recovery happens in memory for assembly only.
 */
export function recoverMissingElementText(pages: KnowledgeLayoutPage[], documentJson: unknown): ContentRecoveryDiagnostic[] {
  const diagnostics: ContentRecoveryDiagnostic[] = [];
  for (const page of pages) {
    const tableElements = page.elements
      .filter((element) => element.type.toUpperCase() === 'TABLE')
      .sort((left, right) => left.externalIndex - right.externalIndex);
    const formulaElements = page.elements
      .filter((element) => element.type.toUpperCase() === 'FORMULA')
      .sort((left, right) => left.externalIndex - right.externalIndex);

    const needsTable = tableElements.some((element) => !element.text?.trim());
    const needsFormula = formulaElements.some((element) => !element.text?.trim());
    if (!needsTable && !needsFormula) continue;

    if (!isDoclingDocumentExport(documentJson)) {
      for (const element of [...tableElements, ...formulaElements]) {
        if (element.text?.trim()) continue;
        diagnostics.push({
          code: 'DOCUMENT_JSON_UNREADABLE',
          pageNumber: page.pageNumber,
          externalIndex: element.externalIndex,
          elementType: element.type.toUpperCase() === 'TABLE' ? 'TABLE' : 'FORMULA',
          message: 'document.json do checkpoint não é um export DoclingDocument válido.',
        });
      }
      continue;
    }

    if (needsTable) {
      const pageTables = doclingTableItems(documentJson, page.pageNumber);
      const frame = singleFrameOrigin(pageTables);
      for (const element of tableElements) {
        if (element.text?.trim()) continue;
        if (pageTables.length > 0 && !frame.compatible) {
          diagnostics.push({
            code: 'COORDINATE_ORIGIN_INCOMPATIBLE', pageNumber: page.pageNumber, externalIndex: element.externalIndex, elementType: 'TABLE',
            message: 'Referencial de coordenadas incompatível: as tabelas do document.json na página não compartilham um único coord_origin verificável.',
          });
          continue;
        }
        const match = matchDoclingItem(element, pageTables, 'TABLE_NOT_FOUND_IN_DOCUMENT', 'TABLE_MATCH_AMBIGUOUS');
        if (match.code) {
          diagnostics.push({
            code: match.code as ContentRecoveryDiagnosticCode, pageNumber: page.pageNumber, externalIndex: element.externalIndex,
            elementType: 'TABLE', message: match.detail,
          });
          continue;
        }
        const rendered = renderDoclingTableText(match.item!);
        if (rendered === null) {
          diagnostics.push({
            code: 'TABLE_CONTENT_IRRECOVERABLE', pageNumber: page.pageNumber, externalIndex: element.externalIndex, elementType: 'TABLE',
            message: 'Tabela localizada no document.json, mas as células não possuem conteúdo recuperável.',
          });
          continue;
        }
        element.text = rendered;
      }
    }

    if (needsFormula) {
      const pageFormulas = indexDoclingFormulaItems(documentJson, page.pageNumber);
      const frame = singleFrameOrigin(pageFormulas);
      for (const element of formulaElements) {
        if (element.text?.trim()) continue;
        if (pageFormulas.length > 0 && !frame.compatible) {
          diagnostics.push({
            code: 'COORDINATE_ORIGIN_INCOMPATIBLE', pageNumber: page.pageNumber, externalIndex: element.externalIndex, elementType: 'FORMULA',
            message: 'Referencial de coordenadas incompatível: as fórmulas do document.json na página não compartilham um único coord_origin verificável.',
          });
          continue;
        }
        const match = matchDoclingItem(element, pageFormulas, 'FORMULA_NOT_FOUND_IN_DOCUMENT', 'FORMULA_MATCH_AMBIGUOUS');
        if (match.code) {
          diagnostics.push({
            code: match.code === 'TABLE_NOT_FOUND_IN_DOCUMENT' ? 'FORMULA_NOT_FOUND_IN_DOCUMENT' : 'FORMULA_MATCH_AMBIGUOUS',
            pageNumber: page.pageNumber, externalIndex: element.externalIndex, elementType: 'FORMULA', message: match.detail,
          });
          continue;
        }
        const text = match.item!.text?.trim();
        if (!text) {
          diagnostics.push({
            code: 'FORMULA_TEXT_UNRECOVERABLE', pageNumber: page.pageNumber, externalIndex: element.externalIndex, elementType: 'FORMULA',
            message: 'Fórmula localizada no document.json, mas sem representação textual recuperável.',
          });
          continue;
        }
        element.text = text;
      }
    }
  }
  return diagnostics;
}

export function isDoclingDocumentExport(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (value as Record<string, unknown>).schema_name === 'DoclingDocument');
}

function indexDoclingFormulaItems(document: Record<string, unknown>, pageNumber: number): DoclingItem[] {
  const raw = document.texts;
  if (!Array.isArray(raw)) return [];
  const items: DoclingItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (String(record.label ?? '').toLowerCase() !== 'formula') continue;
    const prov = Array.isArray(record.prov) ? record.prov[0] : null;
    const provRecord = prov && typeof prov === 'object' && !Array.isArray(prov) ? prov as Record<string, unknown> : null;
    if (!provRecord || provRecord.page_no !== pageNumber) continue;
    const frame = doclingProvFrame(provRecord);
    items.push({
      pageNumber,
      bbox: frame.bbox,
      coordOrigin: frame.coordOrigin,
      text: typeof record.text === 'string' ? record.text : null,
      cells: null, numRows: null, numCols: null,
    });
  }
  return items;
}

function doclingTableItems(document: Record<string, unknown>, pageNumber: number): DoclingItem[] {
  const raw = document.tables;
  if (!Array.isArray(raw)) return [];
  const items: DoclingItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const prov = Array.isArray(record.prov) ? record.prov[0] : null;
    const provRecord = prov && typeof prov === 'object' && !Array.isArray(prov) ? prov as Record<string, unknown> : null;
    if (!provRecord || provRecord.page_no !== pageNumber) continue;
    const data = record.data && typeof record.data === 'object' && !Array.isArray(record.data) ? record.data as Record<string, unknown> : {};
    const rawCells = Array.isArray(data.table_cells) ? data.table_cells : [];
    const cells: DoclingCell[] = [];
    for (const rawCell of rawCells) {
      if (!rawCell || typeof rawCell !== 'object' || Array.isArray(rawCell)) continue;
      const cell = rawCell as Record<string, unknown>;
      const startRow = cell.start_row_offset_idx;
      const startCol = cell.start_col_offset_idx;
      const rowSpan = cell.row_span ?? (Number.isInteger(cell.end_row_offset_idx) && Number.isInteger(startRow) ? Number(cell.end_row_offset_idx) - Number(startRow) : 1);
      const colSpan = cell.col_span ?? (Number.isInteger(cell.end_col_offset_idx) && Number.isInteger(startCol) ? Number(cell.end_col_offset_idx) - Number(startCol) : 1);
      if (!Number.isInteger(startRow) || !Number.isInteger(startCol) || Number(startRow) < 0 || Number(startCol) < 0) continue;
      cells.push({
        text: typeof cell.text === 'string' ? cell.text : null,
        rowSpan: Number.isInteger(rowSpan) && Number(rowSpan) >= 1 ? Number(rowSpan) : 1,
        colSpan: Number.isInteger(colSpan) && Number(colSpan) >= 1 ? Number(colSpan) : 1,
        startRow: Number(startRow), startCol: Number(startCol),
        columnHeader: cell.column_header === true,
      });
    }
    const frame = doclingProvFrame(provRecord);
    items.push({
      pageNumber,
      bbox: frame.bbox,
      coordOrigin: frame.coordOrigin,
      text: typeof record.text === 'string' ? record.text : null,
      cells,
      numRows: Number.isInteger(data.num_rows) ? Number(data.num_rows) : null,
      numCols: Number.isInteger(data.num_cols) ? Number(data.num_cols) : null,
    });
  }
  return items;
}

type MatchResult = { code: null; item: DoclingItem | null } | { code: string; item: null; detail: string };

function matchDoclingItem(
  element: KnowledgeLayoutElement,
  items: DoclingItem[],
  emptyCode: string,
  ambiguousCode: string,
): MatchResult {
  if (items.length === 0) {
    return { code: emptyCode, item: null, detail: 'Nenhum item correspondente no document.json da página informada.' };
  }
  // Falha fechada: a identidade exige exatamente um candidato na página com bbox exatamente igual ao do elemento
  // do layout. Ordem, proximidade ou posição global presumida nunca estabelecem a associação.
  const elementBbox = numericBbox(element.bbox);
  if (!elementBbox) {
    return { code: ambiguousCode, item: null, detail: 'Identidade não verificável: o elemento do layout não possui bbox comparável.' };
  }
  const matches = items.filter((item) => item.bbox && bboxEquals(elementBbox, item.bbox));
  if (matches.length === 1) return { code: null, item: matches[0] ?? null };
  return {
    code: ambiguousCode, item: null,
    detail: matches.length === 0
      ? 'Identidade ambígua: nenhum candidato no document.json possui bbox exatamente igual ao elemento do layout na página informada.'
      : 'Identidade ambígua: mais de um candidato no document.json compartilha o bbox do elemento do layout.',
  };
}

/** Renders cells in row/column order, preserving headers, empty columns and merged cells without repeating content. */
export function renderDoclingTableText(item: DoclingItem): string | null {
  if (!item.cells?.length || !Number.isInteger(item.numRows) || !Number.isInteger(item.numCols)
    || item.numRows! < 1 || item.numCols! < 1 || item.numRows! > 200 || item.numCols! > 100) return null;
  const grid: Array<Array<string>> = Array.from({ length: item.numRows! }, () => Array.from({ length: item.numCols! }, () => ''));
  let headerRowEnd = 0;
  let anyContent = false;
  for (const cell of item.cells) {
    if (cell.startRow >= item.numRows! || cell.startCol >= item.numCols!) continue;
    if (cell.columnHeader && cell.startRow === 0) headerRowEnd = Math.max(headerRowEnd, cell.startRow + cell.rowSpan);
    const current = grid[cell.startRow]![cell.startCol]!;
    if (current) continue; // merged cells never repeat their anchor content
    const text = cell.text?.trim() ?? '';
    if (text) anyContent = true;
    grid[cell.startRow]![cell.startCol] = text;
  }
  if (!anyContent) return null;
  const rows = grid.map((row) => `| ${row.join(' | ')} |`);
  if (headerRowEnd > 0) rows.splice(headerRowEnd, 0, `|${Array.from({ length: item.numCols! }, () => ' --- |').join('')}`);
  return rows.join('\n');
}

function doclingProvFrame(provRecord: Record<string, unknown>): { bbox: number[] | null; coordOrigin: string | null } {
  // Docling já emitiu coord_origin no nível do prov e, em outras versões, dentro do próprio bbox.
  const origin = typeof provRecord.coord_origin === 'string'
    ? provRecord.coord_origin
    : (isRecord(provRecord.bbox) && typeof provRecord.bbox.coord_origin === 'string' ? provRecord.bbox.coord_origin : null);
  return { bbox: doclingBbox(provRecord.bbox), coordOrigin: origin };
}

function doclingBbox(value: unknown): number[] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const left = record.l, top = record.t, right = record.r, bottom = record.b;
  if (![left, top, right, bottom].every((part) => typeof part === 'number' && Number.isFinite(part))) return null;
  return [left, top, right, bottom] as number[];
}

function numericBbox(value: unknown): number[] | null {
  return Array.isArray(value) && value.length === 4 && value.every((part) => typeof part === 'number' && Number.isFinite(part))
    ? value as number[]
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)); }

function bboxEquals(left: number[], right: number[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}
