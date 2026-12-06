import { cloudTaskId, internalTaskPath, type EnqueueOptions, type QueueName, type TaskPayloads, type TaskQueue } from '../task-queue.js';

export type CloudTasksClientLike = {
  queuePath(project: string, location: string, queue: string): string;
  createTask(request: { parent: string; task: Record<string, unknown> }): Promise<unknown>;
};

export type CloudTasksConfig = {
  project: string;
  location: string;
  invokerServiceAccount: string;
  baseUrl: string;
  /** Audience fixa; padrão = URL completa da rota. */
  audience?: string;
};

const ALREADY_EXISTS = 6;

export class CloudTasksTaskQueue implements TaskQueue {
  constructor(private readonly client: CloudTasksClientLike, private readonly config: CloudTasksConfig) {}

  async enqueue<Q extends QueueName>(queue: Q, payload: TaskPayloads[Q], opts: EnqueueOptions): Promise<void> {
    const parent = this.client.queuePath(this.config.project, this.config.location, queue);
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}${internalTaskPath(queue)}`;
    const task: Record<string, unknown> = {
      name: `${parent}/tasks/${cloudTaskId(queue, opts.idempotencyKey)}`,
      httpRequest: {
        httpMethod: 'POST',
        url,
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify(payload)).toString('base64'),
        oidcToken: { serviceAccountEmail: this.config.invokerServiceAccount, audience: this.config.audience ?? url },
      },
    };
    if (opts.delaySeconds && opts.delaySeconds > 0) {
      task.scheduleTime = { seconds: Math.floor(Date.now() / 1000) + Math.ceil(opts.delaySeconds) };
    }
    try {
      await this.client.createTask({ parent, task });
    } catch (error) {
      // R7: nome repetido = tarefa já enfileirada (dedupe nativo). Não é falha.
      if ((error as { code?: number })?.code === ALREADY_EXISTS) {
        console.info('Tarefa já existente no Cloud Tasks', { event: 'tasks.enqueue_deduplicated', queue });
        return;
      }
      throw error;
    }
  }
}
