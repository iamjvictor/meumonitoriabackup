# Contrato TaskQueue (R1) — feat/cloud-tasks-20261206

- `src/core/tasks/task-queue.ts`: tipos `QueueName`, `TaskPayloads`, `TaskQueue.enqueue(queue, payload, { idempotencyKey, delaySeconds? })`,
  `resolveTaskQueueDriver`, `internalTaskPath`, `cloudTaskId`, `PermanentTaskError`, `TaskHandler`.
- `src/core/tasks/index.ts` (Sênior): `getTaskQueue()` singleton que roteia por fila conforme `TASK_QUEUE_DRIVER_<FILA>`.
- Handlers: cada fila exporta uma função `TaskHandler<Q>` reutilizada pelo `Worker` BullMQ e pela rota `POST /internal/tasks/<route>`.
  Lançar `PermanentTaskError` para payload inválido/permanente (2xx + log); qualquer outro erro → 5xx (retentativa).
- Idempotência (R6): `runIdempotent(queue, key, fn)` em `src/core/tasks/processed-tasks.ts` (Sênior).
