import { videoPollingWorkerEnabled } from './modules/video-courses/services/video-worker-mode.js';

// R4: com TASK_QUEUE_DRIVER_VIDEO_PROCESSING=cloudtasks o vídeo roda no Cloud Run Job; sai com 0 sem abrir conexão
// nem loop de polling (supervisord: autorestart=unexpected, exitcodes=0 não reinicia).
if (!videoPollingWorkerEnabled()) {
  console.info(JSON.stringify({ level: 'info', event: 'video_course.worker_disabled_cloudtasks' }));
  process.exit(0);
}
const { prisma } = await import('./lib/prisma.js');
const { VideoCourseProcessingWorker } = await import('./modules/video-courses/services/video-course-processing-worker.js');

const worker = new VideoCourseProcessingWorker();
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { stopping = true; });

console.info('Worker de cursos em vídeo iniciado', { event: 'video_course.worker_started' });
while (!stopping) {
  try {
    const claimed = await worker.runOnce();
    if (!claimed) await new Promise((resolve) => setTimeout(resolve, 1_000));
  } catch (error) {
    console.error('Falha no ciclo do worker de cursos em vídeo', {
      event: 'video_course.worker_loop_failed',
      errorType: error instanceof Error ? error.name : 'UnknownError',
      errorCode: error instanceof Error ? error.message : 'UNKNOWN_ERROR',
    });
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

await prisma.$disconnect();
console.info('Worker de cursos em vídeo encerrado', { event: 'video_course.worker_stopped' });
