import { parseDurationSeconds } from './speech-v2-parser.js';
import type { SpeechBatchClient, SpeechBatchRequest, SpeechOperation, TranscriptOutputReader } from './types.js';

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export type GoogleSpeechClientOptions = {
  projectId: string;
  /** "global" uses speech.googleapis.com; regional ids use <location>-speech.googleapis.com. */
  location?: string;
  /** Access token from the runtime service account (ADC). Never persisted or logged. */
  getAccessToken: () => Promise<string>;
  fetch?: FetchLike;
};

type RawOperation = { name?: string; done?: boolean; error?: { code?: number; message?: string }; response?: { results?: Record<string, { uri?: string; error?: { code?: number; message?: string } }>; totalBilledDuration?: string } };

class ProviderHttpError extends Error {
  constructor(readonly code: number, message: string) { super(message); this.name = 'ProviderHttpError'; }
}

/** Maps HTTP status to google.rpc.Code so mapProviderError can classify it. */
const rpcCodeForHttp = (status: number) => status === 400 ? 3 : status === 401 ? 16 : status === 403 ? 7 : status === 404 ? 5 : status === 429 ? 8 : status === 504 ? 4 : status === 503 ? 14 : 13;

function toOperation(raw: RawOperation): SpeechOperation {
  return {
    name: raw.name ?? '', done: raw.done === true, ...(raw.error ? { error: raw.error } : {}),
    ...(raw.response?.results ? { results: raw.response.results } : {}),
    ...(raw.response?.totalBilledDuration ? { totalBilledDurationSec: parseDurationSeconds(raw.response.totalBilledDuration) ?? undefined } : {}),
  };
}

/** Speech-to-Text v2 REST batchRecognize. No real call is made in tests; a fake fetch is injected. */
export function createGoogleSpeechBatchClient(options: GoogleSpeechClientOptions): SpeechBatchClient {
  const location = options.location ?? 'global';
  const host = location === 'global' ? 'speech.googleapis.com' : `${location}-speech.googleapis.com`;
  const doFetch: FetchLike = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  async function call(method: string, url: string, body: unknown, signal?: AbortSignal): Promise<RawOperation> {
    const token = await options.getAccessToken();
    const response = await doFetch(url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}) });
    if (!response.ok) throw new ProviderHttpError(rpcCodeForHttp(response.status), `Speech-to-Text HTTP ${response.status}`);
    return (await response.json()) as RawOperation;
  }
  return {
    async start(request: SpeechBatchRequest, signal) {
      const url = `https://${host}/v2/projects/${encodeURIComponent(options.projectId)}/locations/${encodeURIComponent(location)}/recognizers/_:batchRecognize`;
      return toOperation(await call('POST', url, {
        config: { autoDecodingConfig: {}, languageCodes: [request.language], model: request.model, features: { enableAutomaticPunctuation: true, enableWordTimeOffsets: true } },
        files: [{ uri: request.audioGcsUri }],
        recognitionOutputConfig: { gcsOutputConfig: { uri: request.outputGcsPrefix } },
        processingStrategy: 'DYNAMIC_BATCHING',
      }, signal));
    },
    async poll(operationName, signal) {
      return toOperation(await call('GET', `https://${host}/v2/${operationName}`, undefined, signal));
    },
  };
}

type StorageLike = { bucket(name: string): { file(name: string): { download(): Promise<[Buffer]> } } };

/** Reads batchRecognize output from GCS with the runtime service account. */
export function createGcsTranscriptReader(storage: StorageLike): TranscriptOutputReader {
  return {
    async readText(gcsUri) {
      const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(gcsUri);
      if (!match) throw new Error('INVALID_GCS_URI');
      const [contents] = await storage.bucket(match[1]!).file(match[2]!).download();
      return contents.toString('utf8');
    },
  };
}
