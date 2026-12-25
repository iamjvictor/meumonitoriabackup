import type { PrismaClient } from '@prisma/client';
import { indexVideoTranscript, type IndexVideoTranscriptDeps, type TranscriptGuard } from './index-video-transcript.js';
import { markVideoTranscriptProcessing, saveVideoTranscript, type TranscriptIndexStatus } from './transcript-repository.js';
import { transcribeVideoAudio, type TranscribeDeps } from './transcribe-video-audio.js';
import { TranscriptionError, type VideoTranscriptResult } from './types.js';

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
  /** Transcritor principal. Se falhar, a aula vai para o Google (`transcribe`) em vez de ficar sem transcrição. */
  primary?: (input: { audioUri: string; signal?: AbortSignal }) => Promise<VideoTranscriptResult>;
  index: Omit<IndexVideoTranscriptDeps, 'guard' | 'signal'>;
};
export type ProcessVideoTranscriptionOutcome =
  | { status: 'READY'; indexStatus: TranscriptIndexStatus; chunkCount: number }
  | { status: 'FAILED'; errorCode: string; retryable: boolean };

async function transcribeWithPrimary(input: ProcessVideoTranscriptionInput, deps: ProcessVideoTranscriptionDeps): Promise<VideoTranscriptResult | null> {
  if (!deps.primary || !input.audioUri) return null;
  try {
    return await deps.primary({ audioUri: input.audioUri, ...(input.signal ? { signal: input.signal } : {}) });
  } catch (error) {
    input.signal?.throwIfAborted();
    console.warn(JSON.stringify({ level: 'warn', event: 'video_transcription.primary_failed', videoId: input.videoId, version: input.version,
      errorCode: error instanceof TranscriptionError ? error.errorCode : 'UNEXPECTED', error: error instanceof Error ? error.message.slice(0, 300) : String(error) }));
    return null;
  }
}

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
    result = await transcribeWithPrimary(input, deps) ?? await transcribeVideoAudio({ audioGcsUri: input.audioUri, outputGcsPrefix: input.outputGcsPrefix, language: 'pt-BR' }, { ...deps.transcribe, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (!(error instanceof TranscriptionError)) throw error; // abort, fence loss and unexpected bugs are not transcript failures
    await guard((tx) => saveVideoTranscript(tx, { videoId, version, errorCode: error.errorCode }));
    return { status: 'FAILED', errorCode: error.errorCode, retryable: error.retryable };
  }
  await guard((tx) => saveVideoTranscript(tx, { videoId, version, result }));
  const indexed = await indexVideoTranscript(deps.db, { videoId, version }, { ...deps.index, guard, ...(signal ? { signal } : {}) });
  return { status: 'READY', indexStatus: indexed.indexStatus, chunkCount: indexed.chunkCount };
}
