#!/usr/bin/env bash
# CA2: roda o teste de FFmpeg real do job de vídeo num contêiner com node + ffmpeg (a máquina pode não ter ffmpeg).
# Empacota o teste com esbuild no host (node_modules do host são nativos de outra plataforma) e executa no contêiner.
# Uso: IMAGE=<imagem com node 22 + ffmpeg> scripts/test-video-ffmpeg-docker.sh   (padrão: mmia-cursos-e2e-ffmpeg:latest)
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE="${IMAGE:-mmia-cursos-e2e-ffmpeg:latest}"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
npx esbuild src/modules/video-courses/job/__tests__/video-job-ffmpeg.test.ts --bundle --platform=node --format=esm --target=node22 \
  --banner:js="import { createRequire } from 'module'; const require = createRequire(import.meta.url);" \
  --outfile="$OUT/video-job-ffmpeg.test.mjs" --log-level=warning
docker run --rm --entrypoint node -v "$OUT:/t:ro" -w /t "$IMAGE" --test /t/video-job-ffmpeg.test.mjs
