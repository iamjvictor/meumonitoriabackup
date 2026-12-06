/**
 * Composição R5–R8 dentro do job: Speech-to-Text v2 batch (ADC da SA do job, áudio e saída no GCS) →
 * video_course_transcripts → indexação restrita ao curso. Nunca derruba o vídeo (já READY).
 * Sem VIDEO_TRANSCRIPTION_ENABLED=true, o job processa só o vídeo.
 */
import type { PrismaClient } from '@prisma/client';
import type { VideoJobDeps } from './video-job.js';

export function createVideoTranscriptionStep(source: NodeJS.ProcessEnv = process.env): VideoJobDeps['transcribe'] {
  if (source.VIDEO_TRANSCRIPTION_ENABLED !== 'true') return undefined;
  const project = source.SPEECH_PROJECT_ID?.trim() || source.CLOUD_TASKS_PROJECT?.trim() || source.GOOGLE_CLOUD_PROJECT?.trim();
  const bucket = source.COURSE_VIDEOS_GCS_BUCKET?.trim();
  if (!project || !bucket) throw new Error('VIDEO_TRANSCRIPTION_ENABLED exige SPEECH_PROJECT_ID (ou CLOUD_TASKS_PROJECT) e COURSE_VIDEOS_GCS_BUCKET');
  let built: Promise<NonNullable<VideoJobDeps['transcribe']>> | undefined;
  const build = async (): Promise<NonNullable<VideoJobDeps['transcribe']>> => {
    const [{ prisma }, { GoogleAuth }, { Storage }, speech, { processVideoTranscription }, { VIDEO_TRANSCRIPT_CHUNKER_VERSION }, { resolveVideoKnowledgeScope }, { OpenRouterClient }, { env }] = await Promise.all([
      import('../../../lib/prisma.js'), import('google-auth-library'), import('@google-cloud/storage'),
      import('../transcription/google-speech-client.js'), import('../transcription/process-video-transcription.js'),
      import('../transcription/index-video-transcript.js'), import('../resolve-video-knowledge-scope.js'),
      import('../../../worker/client/openrouter.client.js'), import('../../../config/env.js'),
    ]);
    const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    const speechClient = speech.createGoogleSpeechBatchClient({
      projectId: project, location: source.SPEECH_LOCATION?.trim() || 'global',
      getAccessToken: async () => { const token = await (await auth.getClient()).getAccessToken(); if (!token.token) throw new Error('STT_UNAUTHENTICATED'); return token.token; },
    });
    const openRouter = new OpenRouterClient();
    const db = prisma as unknown as PrismaClient;
    return async ({ videoId, version, audioUri, signal, guard }) => processVideoTranscription(
      { videoId, version, audioUri, outputGcsPrefix: `gs://${bucket}/transcripts-output/${videoId}/v${version}/`, signal, guard },
      {
        db,
        transcribe: { speech: speechClient, storage: speech.createGcsTranscriptReader(new Storage() as never), model: source.SPEECH_MODEL?.trim() || 'long', pricePerMinute: Number(source.SPEECH_PRICE_PER_MINUTE_USD) || null },
        index: {
          embeddings: { createEmbeddings: (texts, s) => openRouter.createEmbeddings(texts, { signal: s }), model: env.OPENROUTER_EMBEDDING_MODEL, version: VIDEO_TRANSCRIPT_CHUNKER_VERSION },
          scope: (client, id) => resolveVideoKnowledgeScope(client, id),
        },
      },
    );
  };
  return async (input) => (await (built ??= build()))(input);
}
