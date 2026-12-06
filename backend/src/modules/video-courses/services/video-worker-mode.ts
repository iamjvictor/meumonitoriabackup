import { resolveTaskQueueDriver } from '../../../core/tasks/task-queue.js';

/** R4/CA6: o worker de vídeo por polling só roda no modo legado (driver da fila video-processing = bullmq). */
export function videoPollingWorkerEnabled(env: NodeJS.ProcessEnv = process.env) {
  return resolveTaskQueueDriver('video-processing', env) === 'bullmq';
}
