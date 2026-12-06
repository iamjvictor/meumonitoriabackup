/** Entrada do Cloud Run Job `video-processor` (R3). Uma execução = um vídeo/versão/chave de disparo. */
import { prisma } from './lib/prisma.js';
import { processVideoToGcsHls } from './modules/video-courses/services/local-gcs-video-processor.js';
import { createCourseVideoGcsStorage } from './modules/video-courses/storage/course-video-gcs.storage.js';
import { runVideoJob, videoJobInputFromEnv } from './modules/video-courses/job/video-job.js';
import { createVideoTranscriptionStep } from './modules/video-courses/job/video-transcription-step.js';

const input = videoJobInputFromEnv();
const storage = createCourseVideoGcsStorage(process.env);
const bucket = process.env.COURSE_VIDEOS_GCS_BUCKET?.trim();
let exitCode = 0;
try {
  const outcome = await runVideoJob(input, {
    db: prisma as never,
    processHls: ({ videoId, sourceKey, audioKey }) => processVideoToGcsHls({ videoId, sourceKey, audioKey, storage, env: process.env, force: true }),
    audioUri: (key) => `gs://${bucket}/${key}`,
    transcribe: createVideoTranscriptionStep(process.env),
  });
  console.info(JSON.stringify({ level: 'info', event: 'video_job.finished', videoId: input.videoId, version: input.version, outcome }));
  if (outcome.status === 'FAILED') exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({ level: 'error', event: 'video_job.crashed', videoId: input.videoId, version: input.version, error: error instanceof Error ? { name: error.name, message: error.message } : String(error) }));
  exitCode = 1;
} finally {
  await prisma.$disconnect();
}
process.exit(exitCode);
