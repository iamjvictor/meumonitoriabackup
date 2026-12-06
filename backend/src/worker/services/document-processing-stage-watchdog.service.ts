import { resolveTaskQueueDriver } from '../../core/tasks/task-queue.js';

export type ProcessingStageJob = {
  id: string;
  documentId: string;
  attempts: number;
  inputSnapshot: unknown;
};

export type StageWatchdogDependencies = {
  listProcessingJobs: () => Promise<ProcessingStageJob[]>;
  claimStallEvent?: (job: ProcessingStageJob, key: string) => Promise<boolean>;
  emit: (event: Record<string, unknown>) => void;
  now?: () => number;
  graceMs?: number;
};

export class DocumentProcessingStageWatchdog {
  private readonly emitted = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly dependencies: StageWatchdogDependencies) {
    this.now = dependencies.now ?? Date.now;
  }

  async scan() {
    const jobs = await this.dependencies.listProcessingJobs();
    for (const job of jobs) await this.checkJob(job);
  }

  /**
   * Avalia um job: emite `document_stage.stalled` (uma única vez, via claimStallEvent) se a etapa atual passou do prazo.
   * Retorna o motivo para quem chama (rota da tarefa 'document-stage-check' reagenda quando ainda não venceu).
   */
  async checkJob(job: ProcessingStageJob, expected?: { attempts: number; stage: string }): Promise<'stalled' | 'already_emitted' | 'not_overdue' | 'advanced'> {
    {
      const snapshot = asRecord(job.inputSnapshot);
      const stage = snapshot?.currentStage;
      const requestId = snapshot?.requestId;
      const stageStartedAt = snapshot?.stageStartedAt;
      const timeoutMs = snapshot?.timeoutMs;
      if (typeof stage !== 'string' || typeof stageStartedAt !== 'string' || typeof timeoutMs !== 'number') return 'advanced';
      if (expected && (job.attempts !== expected.attempts || stage !== expected.stage)) return 'advanced';
      const elapsedMs = this.now() - Date.parse(stageStartedAt);
      if (!Number.isFinite(elapsedMs) || elapsedMs <= timeoutMs + (this.dependencies.graceMs ?? 30_000)) return 'not_overdue';
      const key = `${job.id}:${job.attempts}:${stage}`;
      if (this.emitted.has(key)) return 'already_emitted';
      if (this.dependencies.claimStallEvent && !(await this.dependencies.claimStallEvent(job, key))) {
        this.emitted.add(key);
        return 'already_emitted';
      }
      this.emitted.add(key);
      this.dependencies.emit({
        event: 'document_stage.stalled', timestamp: new Date(this.now()).toISOString(),
        service: 'worker', job_id: job.id, document_id: job.documentId,
        job_attempt: job.attempts, stage, request_id: typeof requestId === 'string' ? requestId : null,
        elapsed_ms: elapsedMs, timeout_ms: timeoutMs,
      });
      return 'stalled';
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Grace entre o prazo da etapa e o alerta (mesmo valor do watchdog). */
export const STAGE_CHECK_GRACE_MS = 30_000;

/** Watchdog por polling só roda no modo legado; com TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK=cloudtasks a verificação é por tarefa. */
export function startDocumentStageWatchdogPolling(
  watchdog: Pick<DocumentProcessingStageWatchdog, 'scan'>,
  env: NodeJS.ProcessEnv = process.env,
  timer: typeof setInterval = setInterval,
  onError: (error: unknown) => void = (error) => console.error('Falha no watchdog de etapas de documentos', { event: 'document_stage.watchdog_failed', error: error instanceof Error ? error.message : 'unknown' }),
): ReturnType<typeof setInterval> | null {
  if (resolveTaskQueueDriver('document-stage-check', env) === 'cloudtasks') return null;
  return timer(() => { void watchdog.scan().catch(onError); }, 30_000);
}
