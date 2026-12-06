import { parseSpeechV2BatchResult, SPEECH_V2_DEFAULT_MODEL } from './speech-v2-parser.js';
import { TranscriptionError, type SpeechBatchClient, type SpeechOperation, type TranscriptOutputReader, type VideoTranscriptResult } from './types.js';

export type TranscribeInput = { audioGcsUri: string; outputGcsPrefix: string; language: 'pt-BR' };
export type TranscribeDeps = {
  speech: SpeechBatchClient;
  storage: TranscriptOutputReader;
  signal?: AbortSignal;
  model?: string;
  pricePerMinute?: number | null;
  pollIntervalMs?: number;
  /** Upper bound for the long running operation; long lessons need hours, not minutes. */
  timeoutMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
};

const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException('Aborted', 'AbortError')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** google.rpc.Code → stable error code stored in video_course_transcripts.error_code. */
export function mapProviderError(error: { code?: number; message?: string }): TranscriptionError {
  const message = error.message ?? 'Speech-to-Text failed';
  switch (error.code) {
    case 3: return new TranscriptionError('STT_INVALID_AUDIO', message);
    case 5: return new TranscriptionError('STT_AUDIO_NOT_FOUND', message);
    case 7: return new TranscriptionError('STT_PERMISSION_DENIED', message);
    case 16: return new TranscriptionError('STT_UNAUTHENTICATED', message);
    case 8: return new TranscriptionError('STT_QUOTA_EXCEEDED', message, true);
    case 4: return new TranscriptionError('STT_PROVIDER_TIMEOUT', message, true);
    case 14: return new TranscriptionError('STT_UNAVAILABLE', message, true);
    default: return new TranscriptionError('STT_PROVIDER_ERROR', message, error.code === 13 || error.code === 10);
  }
}

function failIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

export async function transcribeVideoAudio(input: TranscribeInput, deps: TranscribeDeps): Promise<VideoTranscriptResult> {
  const { speech, storage, signal } = deps;
  const model = deps.model ?? SPEECH_V2_DEFAULT_MODEL;
  const sleep = deps.sleep ?? defaultSleep; const now = deps.now ?? Date.now;
  const pollIntervalMs = deps.pollIntervalMs ?? 15_000; const timeoutMs = deps.timeoutMs ?? 6 * 60 * 60_000;
  if (!/^gs:\/\/[^/]+\/.+/.test(input.audioGcsUri)) throw new TranscriptionError('STT_INVALID_INPUT', 'audioGcsUri must be a gs:// object');
  if (!/^gs:\/\/[^/]+\/.*/.test(input.outputGcsPrefix)) throw new TranscriptionError('STT_INVALID_INPUT', 'outputGcsPrefix must be a gs:// prefix');

  failIfAborted(signal);
  let operation: SpeechOperation;
  try { operation = await speech.start({ ...input, model }, signal); }
  catch (error) { throw toTranscriptionError(error); }

  const startedAt = now();
  while (!operation.done) {
    failIfAborted(signal);
    if (now() - startedAt >= timeoutMs) throw new TranscriptionError('STT_POLL_TIMEOUT', `Operation ${operation.name} did not finish in time`, true);
    await sleep(pollIntervalMs, signal);
    failIfAborted(signal);
    try { operation = await speech.poll(operation.name, signal); }
    catch (error) { throw toTranscriptionError(error); }
  }
  if (operation.error) throw mapProviderError(operation.error);
  const fileResult = operation.results?.[input.audioGcsUri] ?? Object.values(operation.results ?? {})[0];
  if (fileResult?.error) throw mapProviderError(fileResult.error);
  if (!fileResult?.uri) throw new TranscriptionError('STT_NO_OUTPUT', 'Operation finished without an output file');

  let text: string;
  try { text = await storage.readText(fileResult.uri, signal); }
  catch (error) { throw toTranscriptionError(error, 'STT_OUTPUT_READ_FAILED', true); }
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw new TranscriptionError('STT_INVALID_RESPONSE', 'Speech output is not valid JSON'); }
  const result = parseSpeechV2BatchResult(json, { model, pricePerMinute: deps.pricePerMinute ?? null });
  if (operation.totalBilledDurationSec !== undefined && operation.totalBilledDurationSec > result.durationSec) result.durationSec = operation.totalBilledDurationSec;
  return result;
}

function toTranscriptionError(error: unknown, code = 'STT_PROVIDER_ERROR', retryable = true): Error {
  if (error instanceof TranscriptionError) return error;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return error;
  const providerCode = typeof (error as { code?: unknown })?.code === 'number' ? (error as { code: number }).code : undefined;
  if (providerCode !== undefined) return mapProviderError({ code: providerCode, message: error instanceof Error ? error.message : String(error) });
  return new TranscriptionError(code, error instanceof Error ? error.message : String(error), retryable);
}
