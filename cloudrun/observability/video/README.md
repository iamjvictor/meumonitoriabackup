# Observabilidade das videoaulas

## Eventos (JSON no stdout → `jsonPayload` no Cloud Logging)

| Evento | Origem | Campos |
|---|---|---|
| `video.hls_encoded` | job `video-processor` | `videoId`, `durationSeconds`, `source`, `renditions[{name, bytes, kbps}]`, `files`, `delivery`, `encodeMs` |
| `video.playback_manifest` | API (aluno e prévia do professor) | `audience`, `studentId`, `courseId`, `lessonId`, `videoId`, `playlist`, `segments`, `delivery` |
| `video.proxy_segment` | API, só sem R2 | `audience`, `videoId`, `bytes` |
| `video.watch_heartbeat` | API, enviado pelo player | `studentId`, `courseId`, `lessonId`, `videoId`, `delivery`, `positionSeconds`, `watchedSeconds`, `level`, `bufferingMs` |
| `video_job.queued_stuck` | reconciliador (`/internal/tasks`, a cada rodada) | `videoId`, `lessonId`, `queuedMinutes` (> 60) — vira a métrica `video_queued_stuck`; alerte quando > 0 |


Nenhum evento registra URL assinada, token ou e-mail.

## Provisionar métricas e painel

```bash
PROJECT=<projeto> ACCOUNT=<conta> cloudrun/observability/video/provision-video-observability.sh          # dry-run
PROJECT=<projeto> ACCOUNT=<conta> cloudrun/observability/video/provision-video-observability.sh --apply  # cria/atualiza
```

Métricas baseadas em log (`logging.googleapis.com/user/...`): `video_watch_seconds`, `video_buffering_ms`,
`video_playback_manifests`, `video_proxy_bytes`, `video_encoded_seconds`, `video_encode_ms`, `video_queued_stuck`. Painel: `dashboard.json`.

## Uso por aluno (Log Analytics ou BigQuery com sink de logs)

```sql
SELECT
  JSON_VALUE(json_payload.studentId) AS student_id,
  ROUND(SUM(CAST(JSON_VALUE(json_payload.watchedSeconds) AS FLOAT64)) / 3600, 2) AS horas,
  COUNTIF(JSON_VALUE(json_payload.level) = '360p') / COUNT(*) AS fracao_360p
FROM `<projeto>.global._Default._AllLogs`
WHERE JSON_VALUE(json_payload.event) = 'video.watch_heartbeat'
  AND timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 30 DAY)
GROUP BY student_id
ORDER BY horas DESC
LIMIT 100;
```

## Custo do R2

```bash
CLOUDFLARE_API_TOKEN=... R2_ACCOUNT_ID=... node --import tsx backend/src/scripts/video-r2/r2-usage-report.ts --days 30
```

Mostra armazenamento por bucket e custo estimado do mês. Leituras (Classe B) e egress exigem a permissão
"Account Analytics: Read" no token; sem ela o relatório avisa e mostra só armazenamento.

## Estimativa de custo de entrega (720p ≈ 0,8 GB/h no teto; 360p ≈ 0,3 GB/h)

- Proxy GCS (antes): egress de internet do GCP, cerca de US$ 0,12–0,19/GB (sem verificação na fatura).
- R2 (depois): egress US$ 0; leituras US$ 0,36/milhão após 10 M/mês (1 h de aula = ~600 segmentos de 6 s ≈ US$ 0,0002);
  armazenamento US$ 0,015/GB-mês após 10 GB. Fonte: https://developers.cloudflare.com/r2/pricing/
