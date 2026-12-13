/**
 * R2: handler da tarefa `video-processing`. Sob o fence do vídeo, dispara uma execução do Cloud Run Job
 * `video-processor` por chave de disparo (upload/retry). Reentrega com a mesma chave não dispara de novo.
 * O job recebe FENCE_TOKEN e faz handover do token ao iniciar (ver video-job-fence.ts): se duas execuções
 * existirem (crash entre disparo e registro), só a dona do token grava.
 */
import { acquireEntityFence, assertEntityFence, FenceLostError } from '../../../core/tasks/domain-fence.js';
import { PermanentTaskError, type TaskHandler } from '../../../core/tasks/task-queue.js';
import { CloudRunJobRunError, type CloudRunJobRunner } from './cloud-run-job-runner.js';

type Db = {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $transaction<T>(fn: (tx: { $queryRawUnsafe<R = unknown>(query: string, ...values: unknown[]): Promise<R> }) => Promise<T>): Promise<T>;
};

type VideoRow = { version: number; upload_status: string; processing_status: string; processing_dispatch_key: string | null; processing_execution: string | null };

export function createVideoProcessingHandler(deps: { db: Db; runner: CloudRunJobRunner; jobTimeoutSeconds?: number }): TaskHandler<'video-processing'> {
  return async ({ videoId, version, dispatchKey }, context) => {
    const token = context.fenceToken;
    if (!token) throw new Error('video-processing exige fenceToken (processed_tasks)');
    const [video] = await deps.db.$queryRawUnsafe<VideoRow[]>(
      `SELECT version, upload_status, processing_status, processing_dispatch_key, processing_execution FROM video_course_videos WHERE id::text = $1`, videoId);
    if (!video) throw new PermanentTaskError('VIDEO_NOT_FOUND');
    if (video.version !== version) throw new PermanentTaskError('VIDEO_VERSION_SUPERSEDED');
    if (video.upload_status !== 'UPLOADED') throw new PermanentTaskError('VIDEO_NOT_UPLOADED');
    if (video.processing_dispatch_key === dispatchKey && video.processing_execution) return { dispatched: false, executionName: video.processing_execution };
    if (video.processing_status === 'READY' && video.processing_dispatch_key === dispatchKey) return { dispatched: false };

    context.signal?.throwIfAborted();
    if (!(await acquireEntityFence(deps.db, 'video_course_videos', videoId, token))) throw new PermanentTaskError('VIDEO_NOT_FOUND');
    // Marca a chave antes do disparo, sob o fence: a execução nasce já associada a ela.
    await deps.db.$transaction(async (tx) => {
      await assertEntityFence(tx, 'video_course_videos', videoId, token);
      await tx.$queryRawUnsafe(`UPDATE video_course_videos SET processing_status = 'PROCESSING', processing_dispatch_key = $2, processing_execution = NULL, error_code = NULL, updated_at = (now() AT TIME ZONE 'UTC') WHERE id::text = $1`, videoId, dispatchKey);
    });

    context.signal?.throwIfAborted();
    let executionName: string;
    try {
      ({ executionName } = await deps.runner.run({
        env: { VIDEO_ID: videoId, VIDEO_VERSION: String(version), VIDEO_DISPATCH_KEY: dispatchKey, FENCE_TOKEN: token },
        timeoutSeconds: deps.jobTimeoutSeconds,
      }));
    } catch (error) {
      if (error instanceof CloudRunJobRunError && error.permanent) throw new PermanentTaskError(`VIDEO_JOB_RUN_REJECTED_${error.status}`);
      throw error;
    }
    try {
      await deps.db.$transaction(async (tx) => {
        await assertEntityFence(tx, 'video_course_videos', videoId, token);
        await tx.$queryRawUnsafe(`UPDATE video_course_videos SET processing_execution = $2, updated_at = (now() AT TIME ZONE 'UTC') WHERE id::text = $1 AND processing_dispatch_key = $3`, videoId, executionName, dispatchKey);
      });
    } catch (error) {
      // O job já fez handover do token (normal): a execução está registrada pelo próprio job.
      if (!(error instanceof FenceLostError)) throw error;
    }
    return { dispatched: true, executionName };
  };
}
