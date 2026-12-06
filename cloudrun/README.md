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

Os quatro drivers usam `bullmq` por padrão. Configure cada fila separadamente para permitir migração e reversão graduais.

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
