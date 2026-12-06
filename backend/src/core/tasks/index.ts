import type { JobsOptions, Queue } from 'bullmq';
import { BullMqTaskQueue, type BullMqRegistration } from './drivers/bullmq-task-queue.js';
import { CloudTasksTaskQueue, type CloudTasksClientLike } from './drivers/cloud-tasks-task-queue.js';
import { resolveTaskQueueDriver, type EnqueueOptions, type QueueName, type TaskPayloads, type TaskQueue } from './task-queue.js';

export * from './task-queue.js';

const bullRegistry = new Map<QueueName, () => BullMqRegistration | Promise<BullMqRegistration>>();

/** Registro preguiçoso: a conexão Redis só é criada quando a fila realmente usa bullmq. */
export function registerBullMqQueue(queue: QueueName, factory: () => BullMqRegistration | Promise<BullMqRegistration>) {
  bullRegistry.set(queue, factory);
}
export type { BullMqRegistration, JobsOptions, Queue };

export class RoutingTaskQueue implements TaskQueue {
  private bull?: BullMqTaskQueue;
  private cloud?: TaskQueue;
  constructor(
    private readonly deps: { env?: NodeJS.ProcessEnv; createCloud?: () => TaskQueue; resolveBull?: (queue: QueueName) => BullMqRegistration | Promise<BullMqRegistration> } = {},
  ) {}

  async enqueue<Q extends QueueName>(queue: Q, payload: TaskPayloads[Q], opts: EnqueueOptions): Promise<void> {
    const driver = resolveTaskQueueDriver(queue, this.deps.env ?? process.env);
    if (driver === 'cloudtasks') {
      this.cloud ??= (this.deps.createCloud ?? createCloudTasksFromEnv)();
      return this.cloud.enqueue(queue, payload, opts);
    }
    this.bull ??= new BullMqTaskQueue(this.deps.resolveBull ?? ((name) => {
      const factory = bullRegistry.get(name);
      if (!factory) throw new Error(`Fila BullMQ não registrada: ${name}`);
      return factory();
    }));
    return this.bull.enqueue(queue, payload, opts);
  }
}

function required(name: string, source: NodeJS.ProcessEnv): string {
  const value = source[name]?.trim();
  if (!value) throw new Error(`${name} obrigatório para TASK_QUEUE_DRIVER_*=cloudtasks`);
  return value;
}

export function createCloudTasksFromEnv(source: NodeJS.ProcessEnv = process.env, client?: CloudTasksClientLike): TaskQueue {
  const config = {
    project: required('CLOUD_TASKS_PROJECT', source),
    location: required('CLOUD_TASKS_LOCATION', source),
    invokerServiceAccount: required('CLOUD_TASKS_INVOKER_SA', source),
    baseUrl: required('INTERNAL_TASKS_BASE_URL', source),
    audience: source.CLOUD_TASKS_AUDIENCE?.trim() || undefined,
  };
  if (client) return new CloudTasksTaskQueue(client, config);
  let real: Promise<TaskQueue> | undefined;
  return {
    async enqueue(queue, payload, opts) {
      real ??= import('@google-cloud/tasks').then(({ CloudTasksClient }) => new CloudTasksTaskQueue(new CloudTasksClient() as unknown as CloudTasksClientLike, config));
      return (await real).enqueue(queue, payload, opts);
    },
  };
}

let singleton: TaskQueue | undefined;
export function getTaskQueue(): TaskQueue {
  singleton ??= new RoutingTaskQueue();
  return singleton;
}
/** Somente testes. */
export function setTaskQueueForTests(queue: TaskQueue | undefined) { singleton = queue; }
