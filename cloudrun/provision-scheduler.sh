#!/usr/bin/env bash
set -euo pipefail

PROJECT="${PROJECT:-assitente-de-ia}"
LOCATION="${LOCATION:-southamerica-east1}"
INVOKER_SA="${INVOKER_SA:-}"
API_BASE_URL="${API_BASE_URL:-}"
MODE="dry-run"

if [[ "${1:-}" == "--apply" && "$#" -eq 1 ]]; then MODE="apply"
elif [[ "$#" -gt 0 ]]; then echo "Uso: $0 [--apply] (padrão: dry-run)" >&2; exit 2; fi
if [[ -z "$INVOKER_SA" || -z "$API_BASE_URL" ]]; then echo "Defina INVOKER_SA e API_BASE_URL." >&2; exit 2; fi
command -v gcloud >/dev/null 2>&1 || { echo "gcloud não encontrado no PATH" >&2; exit 127; }

run() { printf 'gcloud'; printf ' %q' "$@"; printf '\n'; if [[ "$MODE" == apply ]]; then gcloud "$@"; fi; }

declare -a names=(email-outbox payment-webhooks-recovery payment-account-webhooks-sync question-bank-recovery chat-images-cleanup daily-challenge reconcile-documents)
# Cadências configuráveis por variável (padrões = prod reduzida para cortar custo do Scheduler).
CRON_EMAIL_OUTBOX="${CRON_EMAIL_OUTBOX:-*/15 * * * *}"
CRON_PAYMENT_WEBHOOKS_RECOVERY="${CRON_PAYMENT_WEBHOOKS_RECOVERY:-*/5 * * * *}"
CRON_PAYMENT_ACCOUNT_WEBHOOKS_SYNC="${CRON_PAYMENT_ACCOUNT_WEBHOOKS_SYNC:-*/15 * * * *}"
CRON_QUESTION_BANK_RECOVERY="${CRON_QUESTION_BANK_RECOVERY:-*/10 * * * *}"
CRON_CHAT_IMAGES_CLEANUP="${CRON_CHAT_IMAGES_CLEANUP:-0 * * * *}"
CRON_DAILY_CHALLENGE="${CRON_DAILY_CHALLENGE:-0 0 * * *}"
CRON_RECONCILE_DOCUMENTS="${CRON_RECONCILE_DOCUMENTS:-*/15 * * * *}"
declare -a crons=("$CRON_EMAIL_OUTBOX" "$CRON_PAYMENT_WEBHOOKS_RECOVERY" "$CRON_PAYMENT_ACCOUNT_WEBHOOKS_SYNC" "$CRON_QUESTION_BANK_RECOVERY" "$CRON_CHAT_IMAGES_CLEANUP" "$CRON_DAILY_CHALLENGE" "$CRON_RECONCILE_DOCUMENTS")
declare -a routes=(/internal/scheduled/email-outbox /internal/scheduled/payment-webhooks-recovery /internal/scheduled/payment-account-webhooks-sync /internal/scheduled/question-bank-recovery /internal/scheduled/chat-images-cleanup /internal/scheduled/daily-challenge /internal/tasks/reconcile-documents)
for i in "${!names[@]}"; do
  name="${names[$i]}" cron="${crons[$i]}" url="${API_BASE_URL%/}${routes[$i]}"
  describe=(scheduler jobs describe "$name" --project "$PROJECT" --location "$LOCATION" --format='value(name)')
  printf 'gcloud'; printf ' %q' "${describe[@]}"; printf '\n'
  for action in create update; do
    # create usa --headers; update usa --update-headers. Sem Content-Type: application/json a API responde 500 (FST_ERR_CTP_INVALID_MEDIA_TYPE).
    headers_flag=headers; [[ "$action" == update ]] && headers_flag=update-headers
    run scheduler jobs "$action" http "$name" --project "$PROJECT" --location "$LOCATION" \
      --schedule "$cron" --time-zone America/Sao_Paulo --uri "$url" --http-method POST --message-body='{}' \
      "--${headers_flag}" 'Content-Type=application/json' \
      --oidc-service-account-email "$INVOKER_SA" --oidc-token-audience "$url"
  done
done
