#!/usr/bin/env bash
set -euo pipefail

PROJECT="${PROJECT:-}"
LOCATION="${LOCATION:-southamerica-east1}"
VIDEO_JOB_SA="${VIDEO_JOB_SA:-}"
# SA da API (quem chama jobs.run com overrides de env a partir da rota interna).
API_SA="${API_SA:-}"
VIDEO_BUCKET="${VIDEO_BUCKET:-}"
# Mesma imagem do Dockerfile.cloudrun; o job sobrescreve o comando para dist/video-job.js.
VIDEO_PROCESSOR_IMAGE="${VIDEO_PROCESSOR_IMAGE:-southamerica-east1-docker.pkg.dev/example-project/video/video-processor:example}"
MODE="dry-run"

if [[ "${1:-}" == "--apply" && "$#" -eq 1 ]]; then MODE="apply"
elif [[ "$#" -gt 0 ]]; then echo "Uso: $0 [--apply] (padrão: dry-run)" >&2; exit 2; fi
if [[ -z "$PROJECT" || -z "$VIDEO_JOB_SA" || -z "$VIDEO_BUCKET" || -z "$API_SA" ]]; then echo "Defina PROJECT, VIDEO_JOB_SA, API_SA e VIDEO_BUCKET (sem padrão de projeto real)." >&2; exit 2; fi
command -v gcloud >/dev/null 2>&1 || { echo "gcloud não encontrado no PATH" >&2; exit 127; }

run() { printf 'gcloud'; printf ' %q' "$@"; printf '\n'; if [[ "$MODE" == apply ]]; then gcloud "$@"; fi; }
queue=video-processing
# Igual a TASK_QUEUE_RETRY_POLICY['video-processing'] em backend/src/core/tasks/task-queue.ts.
queue_args=(--max-attempts 5 --min-backoff 10s --max-backoff 300s --max-concurrent-dispatches 5)
describe=(tasks queues describe "$queue" --project "$PROJECT" --location "$LOCATION" --format='value(name)')
printf 'gcloud'; printf ' %q' "${describe[@]}"; printf '\n'
if [[ "$MODE" == apply ]]; then
  if gcloud "${describe[@]}" >/dev/null 2>&1; then run tasks queues update "$queue" --project "$PROJECT" --location "$LOCATION" "${queue_args[@]}"
  else run tasks queues create "$queue" --project "$PROJECT" --location "$LOCATION" "${queue_args[@]}"; fi
else
  printf '# Se a fila existir: update; caso contrário: create\n'
  run tasks queues create "$queue" --project "$PROJECT" --location "$LOCATION" "${queue_args[@]}"
  run tasks queues update "$queue" --project "$PROJECT" --location "$LOCATION" "${queue_args[@]}"
fi

job=(run jobs)
job_args=(video-processor --project "$PROJECT" --region "$LOCATION" --image "$VIDEO_PROCESSOR_IMAGE" --command node --args /app/backend/dist/video-job.js --cpu 4 --memory 8Gi --task-timeout 24h --max-retries 0 --service-account "$VIDEO_JOB_SA" --set-env-vars "COURSE_VIDEOS_GCS_BUCKET=$VIDEO_BUCKET,VIDEO_SOURCE_MOUNT_DIR=/mnt/videos")
# O bucket das fontes entra como pasta só de leitura: o ffmpeg lê dela e vídeos grandes não ocupam a memória do job.
# Só depois disso suba VIDEO_UPLOAD_MAX_BYTES na API. Se o job já tiver o volume, remova-o antes (--remove-volume=fonte).
job_args+=("--add-volume=name=fonte,type=cloud-storage,bucket=$VIDEO_BUCKET,readonly=true" "--add-volume-mount=volume=fonte,mount-path=/mnt/videos")
run "${job[@]}" create "${job_args[@]}"
run "${job[@]}" update "${job_args[@]}"
run services enable speech.googleapis.com --project "$PROJECT"
run projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$VIDEO_JOB_SA" --role roles/speech.client --condition=None
run storage buckets add-iam-policy-binding "gs://$VIDEO_BUCKET" --member "serviceAccount:$VIDEO_JOB_SA" --role roles/storage.objectAdmin
# A API dispara o job com overrides de env (VIDEO_ID etc.): exige run.jobs.runWithOverrides, só neste job.
run run jobs add-iam-policy-binding video-processor --project "$PROJECT" --region "$LOCATION" --member "serviceAccount:$API_SA" --role roles/run.jobsExecutorWithOverrides
