#!/usr/bin/env bash
# Métricas baseadas em log + painel do Cloud Monitoring para videoaulas. Padrão: dry-run (só imprime).
#   PROJECT=<projeto> [ACCOUNT=<conta gcloud>] cloudrun/observability/video/provision-video-observability.sh [--apply]
# Idempotente: métrica existente é atualizada; painel existente (mesmo displayName) é recriado.
# Fonte: eventos JSON video.* (backend/src/modules/video-courses/services/video-telemetry.ts e local-gcs-video-processor.ts).
set -euo pipefail

PROJECT="${PROJECT:-}"
ACCOUNT="${ACCOUNT:-}"
MODE="dry-run"
if [[ "${1:-}" == "--apply" && "$#" -eq 1 ]]; then MODE="apply"
elif [[ "$#" -gt 0 ]]; then echo "Uso: $0 [--apply] (padrão: dry-run)" >&2; exit 2; fi
[[ -n "$PROJECT" ]] || { echo "Defina PROJECT" >&2; exit 2; }
command -v gcloud >/dev/null 2>&1 || { echo "gcloud não encontrado" >&2; exit 127; }
DIR="$(cd "$(dirname "$0")" && pwd)"
common=(--project "$PROJECT"); [[ -n "$ACCOUNT" ]] && common+=(--account "$ACCOUNT")

run() { printf 'gcloud'; printf ' %q' "$@"; printf '\n'; if [[ "$MODE" == apply ]]; then gcloud "$@"; fi; }

for config in "$DIR"/metrics/*.yaml; do
  name="$(basename "$config" .yaml)"
  if [[ "$MODE" == apply ]] && gcloud logging metrics describe "$name" "${common[@]}" >/dev/null 2>&1; then
    run logging metrics update "$name" --config-from-file "$config" "${common[@]}"
  else
    run logging metrics create "$name" --config-from-file "$config" "${common[@]}"
  fi
done

dashboard="$DIR/dashboard.json"
title="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["displayName"])' "$dashboard")"
if [[ "$MODE" == apply ]]; then
  # O filtro do servidor não aceita displayName; compara no cliente.
  for existing in $(gcloud monitoring dashboards list "${common[@]}" --format 'value(name,displayName)' | awk -F'\t' -v t="$title" '$2==t {print $1}'); do
    run monitoring dashboards delete "$existing" --quiet "${common[@]}"
  done
fi
run monitoring dashboards create --config-from-file "$dashboard" "${common[@]}"
