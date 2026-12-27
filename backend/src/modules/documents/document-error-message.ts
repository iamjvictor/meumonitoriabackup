/**
 * Mensagem amigável para documentos com falha: nunca expõe detalhes internos (URLs, stack, nomes de serviços).
 * errorCode = token técnico estável reconhecido no texto bruto (ou PROCESSING_FAILED).
 */
import { isPublicDocumentFailure } from '../../core/tasks/permanent-errors.js';

const GENERIC = 'Não foi possível processar o documento. Tente novamente.';
const SERVICE = 'O serviço de processamento está indisponível no momento. Tente novamente em alguns minutos.';
const TIMEOUT = 'O processamento demorou mais do que o esperado. Tente novamente.';
const BAD_FILE = 'O arquivo parece inválido ou não pôde ser lido. Verifique o PDF e envie novamente.';
const TOO_LARGE = 'O arquivo é grande demais para ser processado. Envie uma versão menor.';

const TOKEN = /\b(CLOUD_RUN_[A-Z0-9_]+|DOC_CHUNKER_[A-Z0-9_]+|JOB_[A-Z_]+|INPUT_[A-Z_]+|OUTPUT_[A-Z_]+|INVALID_[A-Z_]+|FILE_REQUIRED|GOOGLE_ADC_[A-Z_]+)\b/;

/** O worker grava textos públicos em português (não o token): reconhece-os e devolve o código técnico estável equivalente. */
const PUBLIC_TEXT_CODES: Array<[RegExp, string]> = [
  [/Doc-chunker recusou a solicitação/i, 'DOC_CHUNKER_HTTP_ERROR'],
  [/correlação da resposta do Doc-chunker/i, 'DOC_CHUNKER_REQUEST_ID_MISMATCH'],
  [/Doc-chunker retornou (JSON inválido|um tipo de conteúdo inesperado|um corpo vazio)/i, 'DOC_CHUNKER_INVALID_RESPONSE'],
];

export function mapDocumentError(rawMessage: string | null | undefined): { errorCode: string; errorMessage: string } {
  const raw = (rawMessage ?? '').trim();
  // O worker já gravou a explicação para o professor (senha, arquivo danificado, em branco): repetir como está.
  if (isPublicDocumentFailure(raw)) return { errorCode: 'FILE_NOT_USABLE', errorMessage: raw };
  const code = raw.match(TOKEN)?.[1] ?? PUBLIC_TEXT_CODES.find(([pattern]) => pattern.test(raw))?.[1] ?? null;
  if (!code) return { errorCode: 'PROCESSING_FAILED', errorMessage: GENERIC };
  if (/^CLOUD_RUN_POLL_HTTP_(401|403)$/.test(code) || code.startsWith('GOOGLE_ADC_')) return { errorCode: code, errorMessage: SERVICE };
  if (/^CLOUD_RUN_POLL_HTTP_(5\d\d|429|408)$/.test(code) || code === 'JOB_TIMEOUT' || code === 'JOB_OUTPUT_TIMEOUT') return { errorCode: code, errorMessage: code.includes('TIMEOUT') ? TIMEOUT : SERVICE };
  if (code === 'INPUT_TOO_LARGE' || code === 'OUTPUT_TOO_LARGE_OR_INVALID') return { errorCode: code, errorMessage: TOO_LARGE };
  if (code === 'INVALID_PDF' || code === 'FILE_REQUIRED' || code === 'INPUT_HASH_MISMATCH') return { errorCode: code, errorMessage: BAD_FILE };
  if (code.startsWith('DOC_CHUNKER_')) return { errorCode: code, errorMessage: SERVICE };
  if (code.startsWith('CLOUD_RUN_') || code.startsWith('JOB_') || code.startsWith('OUTPUT_') || code.startsWith('INPUT_')) return { errorCode: code, errorMessage: SERVICE };
  return { errorCode: code, errorMessage: GENERIC };
}

const WARNING_TEXT: Record<string, string> = {
  QUESTIONS_TEXT_COVERAGE_UNVERIFIED: 'Não foi possível confirmar que todas as questões do arquivo foram identificadas. Revise os resultados antes de publicar.',
  QUESTIONS_COVERAGE_REFERENCE_MISSING: 'Não foi possível confirmar que todas as questões do arquivo foram identificadas. Revise os resultados antes de publicar.',
  FLASHCARDS_EMPTY: 'Não encontramos conteúdo para gerar flashcards neste arquivo.',
};
const MAX_LISTED_RANGES = 40;
const PARTIAL_GENERIC = 'O documento foi processado parcialmente. Revise os resultados ou tente novamente.';

/** Texto bruto gravado pelo worker; listas longas são cortadas (o total continua exato). */
export function pagesWithoutTextWarning(pages: number[]): string {
  const ranges: string[] = [];
  for (let start = 0, end = 0; start < pages.length; start = end + 1) {
    end = start;
    while (pages[end + 1] === pages[end]! + 1) end += 1;
    ranges.push(start === end ? `${pages[start]}` : `${pages[start]}-${pages[end]}`);
  }
  const shown = ranges.slice(0, MAX_LISTED_RANGES).join(', ');
  return `KNOWLEDGE_PAGES_WITHOUT_TEXT(${pages.length}): ${shown}${ranges.length > MAX_LISTED_RANGES ? ', ...' : ''}`;
}

function friendlyPagesWithoutText(raw: string): string | null {
  const match = raw.match(/KNOWLEDGE_PAGES_WITHOUT_TEXT\((\d+)\): ([\d, -]*\d)(, \.\.\.)?/);
  if (!match) return null;
  const list = match[2]!.replace(/-/g, ' a ') + (match[3] ? ' e outras' : '');
  return Number(match[1]) === 1
    ? `Não conseguimos ler texto na página ${list}, que parece ter só imagem. O restante do documento já está disponível; confira essa página no arquivo original.`
    : `Não conseguimos ler texto em ${match[1]} páginas (${list}), que parecem ter só imagem. O restante do documento já está disponível; confira essas páginas no arquivo original.`;
}

/**
 * Aviso amigável para PARTIAL_SUCCESS/NEEDS_OCR. O texto bruto vem de "Operacoes pendentes: A, B; Avisos: W1, W2" (tokens técnicos):
 * nunca devolve esses tokens ao front.
 */
export function mapDocumentWarning(rawMessage: string | null | undefined): string | null {
  const raw = (rawMessage ?? '').trim();
  if (!raw) return null;
  const withoutText = friendlyPagesWithoutText(raw);
  const sentences: string[] = withoutText ? [withoutText] : [];
  for (const token of raw.match(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/g) ?? []) {
    const text = WARNING_TEXT[token];
    if (text && !sentences.includes(text)) sentences.push(text);
  }
  if (sentences.length) return sentences.join(' ');
  return PARTIAL_GENERIC;
}
