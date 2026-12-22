#!/usr/bin/env bash
set -euo pipefail

PROJECT="${PROJECT:-assitente-de-ia}"
LOCATION="${LOCATION:-southamerica-east1}"
INVOKER_SA="${INVOKER_SA:-}"
CALLER_SA="${CALLER_SA:-}"
MODE="dry-run"

if [[ "${1:-}" == "--apply" && "$#" -eq 1 ]]; then
  MODE="apply"
elif [[ "$#" -gt 0 ]]; then
  echo "Uso: $0 [--apply] (padrão: dry-run)" >&2
  exit 2
fi

if [[ -z "$INVOKER_SA" || -z "$CALLER_SA" ]]; then
  echo "Defina INVOKER_SA e CALLER_SA (endereços de service account)." >&2
  exit 2
fi

command -v gcloud >/dev/null 2>&1 || { echo "gcloud não encontrado no PATH" >&2; exit 127; }
command -v node >/dev/null 2>&1 || { echo "node não encontrado no PATH" >&2; exit 127; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
POLICY_JSON="$(cd "$ROOT/backend" && node --import tsx src/scripts/print-task-queue-policy.ts)"

run() {
  printf 'gcloud'
  printf ' %q' "$@"
  printf '\n'
  if [[ "$MODE" == "apply" ]]; then gcloud "$@"; fi
}

queues=(payments-webhooks monitor-documents monitor-question-bank-materialization monitor-weekly-simulations document-stage-check document-reading-copy video-processing email-outbox)
for queue in "${queues[@]}"; do
  policy="$(node -e 'const p=JSON.parse(process.argv[1]);const q=p[process.argv[2]];if(!q)process.exit(2);process.stdout.write(`${q.maxAttempts} ${q.minBackoffSeconds}s ${q.maxBackoffSeconds}s ${q.maxConcurrentDispatches}`)' "$POLICY_JSON" "$queue")"
  read -r attempts min_backoff max_backoff concurrency <<< "$policy"
  describe=(tasks queues describe "$queue" --project "$PROJECT" --location "$LOCATION" --format='value(name)')
  printf 'gcloud'; printf ' %q' "${describe[@]}"; printf '\n'
  if [[ "$MODE" == "apply" ]]; then
    if gcloud "${describe[@]}" >/dev/null 2>&1; then
      run tasks queues update "$queue" --project "$PROJECT" --location "$LOCATION" \
        --max-attempts "$attempts" --min-backoff "$min_backoff" --max-backoff "$max_backoff" \
        --max-concurrent-dispatches "$concurrency"
    else
      run tasks queues create "$queue" --project "$PROJECT" --location "$LOCATION" \
        --max-attempts "$attempts" --min-backoff "$min_backoff" --max-backoff "$max_backoff" \
        --max-concurrent-dispatches "$concurrency"
    fi
  else
    printf '# Se a fila existir: update; caso contrário: create\n'
    run tasks queues create "$queue" --project "$PROJECT" --location "$LOCATION" \
      --max-attempts "$attempts" --min-backoff "$min_backoff" --max-backoff "$max_backoff" \
      --max-concurrent-dispatches "$concurrency"
    run tasks queues update "$queue" --project "$PROJECT" --location "$LOCATION" \
      --max-attempts "$attempts" --min-backoff "$min_backoff" --max-backoff "$max_backoff" \
      --max-concurrent-dispatches "$concurrency"
  fi
done

run projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$CALLER_SA" \
  --role roles/cloudtasks.enqueuer --condition=None
run iam service-accounts add-iam-policy-binding "$INVOKER_SA" \
  --project "$PROJECT" --member "serviceAccount:$CALLER_SA" \
  --role roles/iam.serviceAccountUser --condition=None
