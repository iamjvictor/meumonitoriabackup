/** Entrada do Cloud Run Job `video-processor` (R3). Uma execução = um vídeo/versão/chave de disparo.
 *  Ambiente validado por `video-job-env.ts` (mínimo); este grafo não importa `config/env.ts`. */
import { processVideoToGcsHls } from './modules/video-courses/services/local-gcs-video-processor.js';
import { createCourseVideoGcsStorage } from './modules/video-courses/storage/course-video-gcs.storage.js';
import { runVideoJob, videoJobInputFromEnv } from './modules/video-courses/job/video-job.js';
import { createVideoTranscriptionStep } from './modules/video-courses/job/video-transcription-step.js';
import { parseVideoJobEnv } from './modules/video-courses/job/video-job-env.js';
import { createVideoJobPrisma } from './modules/video-courses/job/video-job-prisma.js';

const jobEnv = parseVideoJobEnv(process.env);
const input = videoJobInputFromEnv();
const prisma = createVideoJobPrisma(jobEnv);
const storage = createCourseVideoGcsStorage(process.env);
const bucket = jobEnv.COURSE_VIDEOS_GCS_BUCKET;
let exitCode = 0;
try {
  const outcome = await runVideoJob(input, {
    db: prisma as never,
    processHls: ({ videoId, sourceKey, audioKey, signal }) => processVideoToGcsHls({ videoId, sourceKey, audioKey, signal, storage, env: process.env, force: true }),
    audioUri: (key) => `gs://${bucket}/${key}`,
    transcribe: createVideoTranscriptionStep(process.env, { db: prisma, env: jobEnv.transcription }),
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
