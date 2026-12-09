/**
 * Sinal de "falha terminal repetida": o job do parser foi reexecutado e terminou de novo com a MESMA falha terminal
 * registrada no ledger na execução anterior (ex.: PDF só de imagem com OCR desligado). A 1ª falha pode ser de infra
 * (OOM, instabilidade) e merece nova tentativa; a repetição idêntica indica erro determinístico do arquivo.
 * O sinal atravessa a fronteira HTTP (fetch em processo) por este cabeçalho.
 */
export const REPEATED_FAILURE_HEADER = 'X-Parser-Failure-Repeated';

export function isRepeatedFailureResponse(response: Pick<Response, 'ok' | 'headers'>): boolean {
  return !response.ok && response.headers.get(REPEATED_FAILURE_HEADER) === 'true';
}

/** Marca o erro do cliente como falha terminal repetida (lida por isPermanentDocumentError). */
export function markRepeatedFailure<T extends Error>(error: T, response: Pick<Response, 'ok' | 'headers'>): T {
  if (isRepeatedFailureResponse(response)) Object.assign(error, { repeatedTerminalFailure: true });
  return error;
}
