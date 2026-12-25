import { resolveTaskQueueDriver, type TaskQueue } from './task-queue.js';
import { questionBankMaterializationJobId } from '../../queues/question-bank-materialization.queue-options.js';

export function enqueueDocument(queue: TaskQueue, documentId: string, generation?: string, delaySeconds?: number) {
  return queue.enqueue('monitor-documents', { documentId }, { idempotencyKey: `${documentId}:process${generation ? `:${generation}` : ''}`, ...(delaySeconds && delaySeconds > 0 ? { delaySeconds } : {}), ...(generation ? { bullmqJobOptions: { attempts: 2, backoff: { type: 'exponential' as const, delay: 1000 } } } : {}) });
}
/** Uma cópia de leitura por documento: a chave não muda, então entrega em duplicidade não duplica a tarefa. */
export function enqueueDocumentReadingCopy(queue: TaskQueue, documentId: string) {
  return queue.enqueue('document-reading-copy', { documentId }, { idempotencyKey: `${documentId}:reading-copy` });
}
export function enqueueQuestionBank(queue: TaskQueue, runId: string, generation = 0) {
  return queue.enqueue('monitor-question-bank-materialization', { runId }, { idempotencyKey: questionBankMaterializationJobId(runId, generation) });
}
export function enqueueWeeklySimulation(queue: TaskQueue, simulationId: string) {
  return queue.enqueue('monitor-weekly-simulations', { simulationId }, { idempotencyKey: `weekly-simulation-${simulationId}` });
}

/** Chave de disparo do vídeo: muda a cada pedido de processamento (upload ou retry) da mesma versão. */
export function videoDispatchKey(videoId: string, version: number, requestId: string) {
  return `video:${videoId}:v${version}:${requestId}`;
}
/**
 * R1: só enfileira no modo cloudtasks. Em bullmq (legado) o worker de vídeo por polling processa
 * a linha de video_course_processing_jobs e não há fila para enfileirar. Retorna se enfileirou.
 */
export async function enqueueVideoProcessing(queue: TaskQueue, input: { videoId: string; version: number; requestId: string }, env: NodeJS.ProcessEnv = process.env) {
  if (resolveTaskQueueDriver('video-processing', env) !== 'cloudtasks') return false;
  const dispatchKey = videoDispatchKey(input.videoId, input.version, input.requestId);
  await queue.enqueue('video-processing', { videoId: input.videoId, version: input.version, dispatchKey }, { idempotencyKey: dispatchKey });
  return true;
}
