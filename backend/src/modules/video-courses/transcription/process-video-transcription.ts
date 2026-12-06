import type { PrismaClient } from '@prisma/client';
import { indexVideoTranscript, type IndexVideoTranscriptDeps, type TranscriptGuard } from './index-video-transcript.js';
import { markVideoTranscriptProcessing, saveVideoTranscript, type TranscriptIndexStatus } from './transcript-repository.js';
import { transcribeVideoAudio, type TranscribeDeps } from './transcribe-video-audio.js';
import { TranscriptionError } from './types.js';

export type ProcessVideoTranscriptionInput = {
  videoId: string; version: number;
  /** gs:// URI of the extracted audio, or null when the video has no audio track. */
  audioUri: string | null;
  /** Prefix for the batchRecognize JSON output. */
  outputGcsPrefix: string;
  signal?: AbortSignal;
  guard: TranscriptGuard;
};
export type ProcessVideoTranscriptionDeps = {
  db: PrismaClient;
  transcribe: Pick<TranscribeDeps, 'speech' | 'storage' | 'model' | 'pricePerMinute' | 'pollIntervalMs' | 'timeoutMs' | 'sleep' | 'now'>;
  index: Omit<IndexVideoTranscriptDeps, 'guard' | 'signal'>;
};
export type ProcessVideoTranscriptionOutcome =
  | { status: 'READY'; indexStatus: TranscriptIndexStatus; chunkCount: number }
  | { status: 'FAILED'; errorCode: string; retryable: boolean };

/**
 * Transcription step of the video job: never fails the video. Provider/audio problems are stored as a FAILED
 * transcript with a stable errorCode (NO_AUDIO_TRACK when there is no audio); retryable ones are flagged so the
 * caller may re-run. Abort and fence-loss errors propagate. Every write goes through the fence guard.
 */
export async function processVideoTranscription(input: ProcessVideoTranscriptionInput, deps: ProcessVideoTranscriptionDeps): Promise<ProcessVideoTranscriptionOutcome> {
  const { videoId, version, guard, signal } = input;
  if (input.audioUri === null) {
    await guard((tx) => saveVideoTranscript(tx, { videoId, version, errorCode: 'NO_AUDIO_TRACK' }));
    return { status: 'FAILED', errorCode: 'NO_AUDIO_TRACK', retryable: false };
  }
  await guard((tx) => markVideoTranscriptProcessing(tx, { videoId, version }));
  let result;
  try {
    result = await transcribeVideoAudio({ audioGcsUri: input.audioUri, outputGcsPrefix: input.outputGcsPrefix, language: 'pt-BR' }, { ...deps.transcribe, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (!(error instanceof TranscriptionError)) throw error; // abort, fence loss and unexpected bugs are not transcript failures
    await guard((tx) => saveVideoTranscript(tx, { videoId, version, errorCode: error.errorCode }));
    return { status: 'FAILED', errorCode: error.errorCode, retryable: error.retryable };
  }
  await guard((tx) => saveVideoTranscript(tx, { videoId, version, result }));
  const indexed = await indexVideoTranscript(deps.db, { videoId, version }, { ...deps.index, guard, ...(signal ? { signal } : {}) });
  return { status: 'READY', indexStatus: indexed.indexStatus, chunkCount: indexed.chunkCount };
}
