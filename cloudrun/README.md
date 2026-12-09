# Cloud Tasks — configuração e rollout

Esta pasta documenta o provisionamento das quatro filas que substituem gradualmente as filas BullMQ. O provisionamento não altera serviços nem deploya código.

## Variáveis da API

Copie `api.env.example` para seu arquivo de ambiente seguro e substitua todos os exemplos. Não versione credenciais ou valores reais de produção.

| Variável | Uso |
| --- | --- |
| `CLOUD_TASKS_PROJECT` | Projeto onde as filas existem. Exemplo fictício: `example-project`. |
| `CLOUD_TASKS_LOCATION` | Região das filas. Exemplo: `southamerica-east1`. |
| `CLOUD_TASKS_INVOKER_SA` | Service account cuja identidade OIDC as tarefas usam para chamar a API. |
| `INTERNAL_TASKS_BASE_URL` | URL base da API que recebe as rotas `/internal/tasks/...`. |
| `CLOUD_TASKS_AUDIENCE` | Audience OIDC opcional; quando ausente, cada URL completa de rota é usada. |
| `TASK_QUEUE_DRIVER_PAYMENTS_WEBHOOKS` | Driver de `payments-webhooks`: `bullmq` ou `cloudtasks`. |
| `TASK_QUEUE_DRIVER_MONITOR_DOCUMENTS` | Driver de `monitor-documents`. |
| `TASK_QUEUE_DRIVER_MONITOR_QUESTION_BANK_MATERIALIZATION` | Driver de `monitor-question-bank-materialization`. |
| `TASK_QUEUE_DRIVER_MONITOR_WEEKLY_SIMULATIONS` | Driver de `monitor-weekly-simulations`. |
| `TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK` | Driver de `document-stage-check`: `bullmq` (padrão, legado: watchdog por polling no worker, nenhuma tarefa criada) ou `cloudtasks` (tarefa por etapa; o worker não registra o `setInterval`). |
| `WORKER_HEARTBEAT_REQUIRED` | `false` = modo sob demanda (sem worker contínuo): `/health/worker` responde 200 `{"worker":"on-demand"}` e o heartbeat do Redis não é publicado nem exigido. Padrão `true` (comportamento atual: 503 sem heartbeat). |

Os drivers usam `bullmq` por padrão. Configure cada fila separadamente para permitir migração e reversão graduais.

## Provisionamento

`provision-cloud-tasks.sh` exige `PROJECT`, `LOCATION`, `INVOKER_SA` e `CALLER_SA`. Sem argumento, executa **dry-run** e apenas imprime comandos. Para provisionar de fato, é necessário passar `--apply`; o script consulta cada fila e cria ou atualiza conforme exista. Ele também concede ao `CALLER_SA` `roles/cloudtasks.enqueuer` no projeto e `roles/iam.serviceAccountUser` na conta invocadora. Revise as identidades e comandos antes de aplicar. Este repositório não executa o script no GCP.

| Fila | Tentativas máximas | Concorrência | Backoff mínimo | Backoff máximo |
| --- | ---: | ---: | ---: | ---: |
| `payments-webhooks` | 10 | 5 | 5s | 600s |
| `monitor-documents` | 5 | 2 | 5s | 300s |
| `monitor-question-bank-materialization` | 5 | 2 | 5s | 300s |
| `monitor-weekly-simulations` | 5 | 2 | 5s | 300s |

## Rollout e rollback por fila

1. Confirme provisionamento, permissões e URL/Audience com a equipe responsável antes de habilitar qualquer driver.
2. Mantenha todas as variáveis `TASK_QUEUE_DRIVER_*` em `bullmq` durante a preparação.
3. Para migrar uma fila, altere somente a variável correspondente para `cloudtasks` no ambiente da API e aplique a atualização de configuração/deploy pelo fluxo operacional autorizado. Observe erros e retentativas dessa fila antes de prosseguir para outra.
4. Para reverter uma fila, troque sua variável de volta para `bullmq` e aplique a atualização pelo mesmo fluxo. As demais filas permanecem no driver atual.
5. Não remova filas ou permissões durante a janela de rollback. Faça a limpeza apenas em mudança operacional aprovada, após confirmar que nenhuma API ainda as usa.

Este documento não autoriza alteração de ambiente de produção, criação de filas/IAM, deploy ou mudança em serviços externos.

## Reconciliador de documentos

`POST /internal/tasks/reconcile-documents` (mesma autenticação OIDC das filas) marca como `FAILED`, com mensagem legível para o professor, documentos em `QUEUED`/`PROCESSING` sem atividade (documento, token de processamento ou etapas) por `DOCUMENT_RECONCILE_STALE_MINUTES` (padrão 180; mínimo validado a partir da política de tentativas). É idempotente e pode ser chamado por um Cloud Scheduler a cada 15 min; o Scheduler **não** é criado por este repositório.

## Rotinas agendadas

Cada `SCHEDULED_<ROTINA>_MODE` aceita `worker` ou `http` e assume `worker` quando omitida. Altere uma rotina por vez: em `worker`, a rotina segue iniciando no processo do worker; em `http`, o timer local é desativado para que Cloud Scheduler possa chamar a rota autenticada. Para rollback, retorne a variável daquela rotina a `worker`.

| Rota | Cron sugerido | Fuso |
| --- | --- | --- |
| `POST /internal/scheduled/email-outbox` | `*/15 * * * *` (15 min; só aplicar em prod depois da release e9c3d7d com `TASK_QUEUE_DRIVER_EMAIL_OUTBOX=cloudtasks`) | `America/Sao_Paulo` |
| `POST /internal/scheduled/payment-webhooks-recovery` | `*/5 * * * *` (5 min) | `America/Sao_Paulo` |
| `POST /internal/scheduled/payment-account-webhooks-sync` | `*/15 * * * *` (15 min) | `America/Sao_Paulo` |
| `POST /internal/scheduled/question-bank-recovery` | `*/10 * * * *` (10 min) | `America/Sao_Paulo` |
| `POST /internal/scheduled/chat-images-cleanup` | `0 * * * *` (1 h) | `America/Sao_Paulo` |
| `POST /internal/scheduled/daily-challenge` | `0 0 * * *` (conforme regra diária atual) | `America/Sao_Paulo` |
| `POST /internal/tasks/reconcile-documents` | `*/15 * * * *` (15 min) | `America/Sao_Paulo` |


Cadências sobrescrevíveis por variável ao rodar `provision-scheduler.sh`: `CRON_EMAIL_OUTBOX`, `CRON_PAYMENT_WEBHOOKS_RECOVERY`, `CRON_PAYMENT_ACCOUNT_WEBHOOKS_SYNC`, `CRON_QUESTION_BANK_RECOVERY`, `CRON_CHAT_IMAGES_CLEANUP`, `CRON_DAILY_CHALLENGE`, `CRON_RECONCILE_DOCUMENTS`. Recuperações são por estado (lease/nextAttemptAt/janela de 7 dias), não dependem do intervalo; só aumentam a latência máxima.
Configure `SCHEDULED_EMAIL_OUTBOX_MODE`, `SCHEDULED_PAYMENT_WEBHOOKS_RECOVERY_MODE`, `SCHEDULED_PAYMENT_ACCOUNT_WEBHOOKS_SYNC_MODE`, `SCHEDULED_QUESTION_BANK_RECOVERY_MODE`, `SCHEDULED_CHAT_IMAGES_CLEANUP_MODE` e `SCHEDULED_DAILY_CHALLENGE_MODE`. `provision-scheduler.sh` imprime os comandos de criação/atualização por padrão; `--apply` é explícito e não deve ser usado fora do fluxo operacional autorizado. O audience OIDC de cada job é a URL completa da rota.

## Ordem do rollout das filas no Cloud Tasks

- `monitor-documents` migra **por último** para `cloudtasks` (`TASK_QUEUE_DRIVER_MONITOR_DOCUMENTS`). Motivo: as gravações de questões e flashcards ainda não estão sob o fence do documento (`processing_token`). Só mudar essa fila depois que elas entrarem no fence.
- Antes dela, migrar uma por vez as outras filas (pagamentos, simulados, banco de questões), observando os logs `tasks.processed_task_renew_failed`, `documents.fence_renew_failed` e `scheduled.lease_renew_failed` (JSON estruturado).

## Verificação de etapas de documento por evento (`document-stage-check`)

Substitui o `setInterval` de 30 s do `DocumentProcessingStageWatchdog` (worker) para permitir escalar a API/worker a zero.

1. Crie a fila (`provision-cloud-tasks.sh` já inclui `document-stage-check`: 5 tentativas, concorrência 5, backoff 5s–300s).
2. Ao iniciar/avançar uma etapa (`updateDocumentProcessingStage`), com `TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK=cloudtasks`, é agendada uma tarefa com atraso `timeoutMs + 30 s` e chave `jobId:attempts:stage`.
3. `POST /internal/tasks/document-stage-check` (OIDC): se o job ainda está `PROCESSING` na mesma tentativa/etapa e passou do prazo, emite `document_stage.stalled` uma única vez (mesmo `claimStallEvent` do watchdog); se avançou/terminou, responde 2xx sem efeito; se a mesma etapa foi reiniciada e ainda não venceu, reagenda para o novo prazo.
4. Rollout: ligar `cloudtasks` só depois de `INVOKER_SA`/`INTERNAL_TASKS_BASE_URL` e a fila existirem. Reversão: voltar o driver para `bullmq` e reiniciar o worker (o watchdog por polling volta a rodar). Etapas em curso durante a troca não têm tarefa agendada; o watchdog legado ou o reconciliador (`reconcile-documents`) cobre esse intervalo.
   Troque o driver com o worker drenado ou aceite a perda do alerta dessas etapas (efeito só de alerta). Falha ao enfileirar é apenas logada (`document_stage.check_enqueue_failed`): crie métrica/alerta nesse evento, pois no `cloudtasks` não há polling de reserva (o `reconcile-documents` cobre o documento parado).
5. Sem worker contínuo, defina `WORKER_HEARTBEAT_REQUIRED=false` para o health check não depender do heartbeat.

## Reprocesso manual de documentos (`DOCUMENT_REPROCESS_LIMIT`)

- **Ordem de deploy:** aplique a migração `20261208000400_document_reprocess_count` (coluna `monitor_documents.reprocess_count`, CHECK `NOT VALID` + `VALIDATE`) **antes** do código novo; a listagem de documentos lê a coluna e quebra sem ela.
- `DOCUMENT_REPROCESS_LIMIT` (padrão 3; 0 desliga) limita os reprocessos MANUAIS por documento; `POST /api/v1/monitors/:monitorId/documents/:documentId/reprocess` devolve 409 `REPROCESS_LIMIT_REACHED` no limite e 409 `DOCUMENT_ALREADY_PROCESSING` se já está na fila/processando.
- Falha ao enfileirar: se a fila recusou comprovadamente (gRPC 3/5/7/9/16), a tentativa é devolvida e o documento volta a FAILED; em falha ambígua (timeout) a tentativa continua consumida e o documento fica QUEUED (o `reconcile-documents` resolve se a tarefa não existir).
