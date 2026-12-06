import type { JobsOptions, Queue } from 'bullmq';
import { bullmqJobId, type EnqueueOptions, type QueueName, type TaskPayloads, type TaskQueue } from '../task-queue.js';

export type BullMqRegistration = { queue: Pick<Queue, 'add'>; jobName: string; jobOptions?: JobsOptions };

export class BullMqTaskQueue implements TaskQueue {
  constructor(private readonly resolve: (queue: QueueName) => BullMqRegistration | Promise<BullMqRegistration>) {}

  async enqueue<Q extends QueueName>(queue: Q, payload: TaskPayloads[Q], opts: EnqueueOptions): Promise<void> {
    const registration = await this.resolve(queue);
    await registration.queue.add(registration.jobName, payload, {
      ...registration.jobOptions,
      ...opts.bullmqJobOptions,
      jobId: bullmqJobId(opts.idempotencyKey),
      ...(opts.delaySeconds ? { delay: opts.delaySeconds * 1000 } : {}),
    });
  }
}
