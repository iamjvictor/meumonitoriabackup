/**
 * Mensagem amigável para documentos com falha: nunca expõe detalhes internos (URLs, stack, nomes de serviços).
 * errorCode = token técnico estável reconhecido no texto bruto (ou PROCESSING_FAILED).
 */
const GENERIC = 'Não foi possível processar o documento. Tente novamente.';
const SERVICE = 'O serviço de processamento está indisponível no momento. Tente novamente em alguns minutos.';
const TIMEOUT = 'O processamento demorou mais do que o esperado. Tente novamente.';
const BAD_FILE = 'O arquivo parece inválido ou não pôde ser lido. Verifique o PDF e envie novamente.';
const TOO_LARGE = 'O arquivo é grande demais para ser processado. Envie uma versão menor.';

const TOKEN = /\b(CLOUD_RUN_[A-Z0-9_]+|JOB_[A-Z_]+|INPUT_[A-Z_]+|OUTPUT_[A-Z_]+|INVALID_[A-Z_]+|FILE_REQUIRED|GOOGLE_ADC_[A-Z_]+)\b/;

export function mapDocumentError(rawMessage: string | null | undefined): { errorCode: string; errorMessage: string } {
  const raw = (rawMessage ?? '').trim();
  const code = raw.match(TOKEN)?.[1] ?? null;
  if (!code) return { errorCode: 'PROCESSING_FAILED', errorMessage: GENERIC };
  if (/^CLOUD_RUN_POLL_HTTP_(401|403)$/.test(code) || code.startsWith('GOOGLE_ADC_')) return { errorCode: code, errorMessage: SERVICE };
  if (/^CLOUD_RUN_POLL_HTTP_(5\d\d|429|408)$/.test(code) || code === 'JOB_TIMEOUT' || code === 'JOB_OUTPUT_TIMEOUT') return { errorCode: code, errorMessage: code.includes('TIMEOUT') ? TIMEOUT : SERVICE };
  if (code === 'INPUT_TOO_LARGE' || code === 'OUTPUT_TOO_LARGE_OR_INVALID') return { errorCode: code, errorMessage: TOO_LARGE };
  if (code === 'INVALID_PDF' || code === 'FILE_REQUIRED' || code === 'INPUT_HASH_MISMATCH') return { errorCode: code, errorMessage: BAD_FILE };
  if (code.startsWith('CLOUD_RUN_') || code.startsWith('JOB_') || code.startsWith('OUTPUT_') || code.startsWith('INPUT_')) return { errorCode: code, errorMessage: SERVICE };
  return { errorCode: code, errorMessage: GENERIC };
}
