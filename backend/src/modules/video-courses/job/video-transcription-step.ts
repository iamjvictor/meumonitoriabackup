/**
 * Composição R5–R8 dentro do job (transcrever → persistir → indexar). Liga os módulos do Pleno na integração.
 * Sem VIDEO_TRANSCRIPTION_ENABLED=true, o job processa só o vídeo.
 */
import type { VideoJobDeps } from './video-job.js';

export function createVideoTranscriptionStep(source: NodeJS.ProcessEnv = process.env): VideoJobDeps['transcribe'] {
  if (source.VIDEO_TRANSCRIPTION_ENABLED !== 'true') return undefined;
  return async () => { throw new Error('VIDEO_TRANSCRIPTION_NOT_WIRED'); };
}
