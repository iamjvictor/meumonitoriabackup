export type TranscriptSegment = { startSec: number; endSec: number; text: string };

export type VideoTranscriptResult = {
  fullText: string;
  segments: TranscriptSegment[];
  durationSec: number;
  provider: 'google-stt-v2' | 'openrouter-whisper';
  model: string;
  costEstimate: number | null;
};

export type SpeechBatchRequest = { audioGcsUri: string; outputGcsPrefix: string; language: 'pt-BR'; model: string };

/** Subset of google.longrunning.Operation that the pipeline needs. */
export type SpeechOperation = {
  name: string;
  done: boolean;
  error?: { code?: number; message?: string };
  /** BatchRecognizeResponse.results, keyed by input URI. */
  results?: Record<string, { uri?: string; error?: { code?: number; message?: string } }>;
  totalBilledDurationSec?: number;
};

export interface SpeechBatchClient {
  /** Starts a batchRecognize long running operation (GCS in, GCS out). */
  start(request: SpeechBatchRequest, signal?: AbortSignal): Promise<SpeechOperation>;
  poll(operationName: string, signal?: AbortSignal): Promise<SpeechOperation>;
}

/** Reads the JSON file that batchRecognize wrote to GCS. */
export interface TranscriptOutputReader {
  readText(gcsUri: string, signal?: AbortSignal): Promise<string>;
}

export class TranscriptionError extends Error {
  constructor(readonly errorCode: string, message: string, readonly retryable = false) {
    super(message);
    this.name = 'TranscriptionError';
  }
}
