/**
 * Convenção de relógio: updated_at e demais colunas timestamp SEM fuso do módulo são gravadas em UTC; só processing_token_at
 * segue o relógio da sessão porque quem grava é o fence compartilhado (core/tasks/domain-fence.ts).
 * R4: vídeos presos em PROCESSING (modo cloudtasks) sem prova de vida do job além da janela → FAILED.
 * O job renova processing_token_at a cada minuto; a janela padrão (30 min) cobre falhas de renovação transitórias.
 */
type Raw = { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> };

export const VIDEO_RECONCILE_STALE_MINUTES = 30;
/** Vídeo QUEUED (enviado) sem disparo há mais que isto → FAILED VIDEO_DISPATCH_LOST, liberando o retry do professor. */
export const VIDEO_RECONCILE_QUEUED_MINUTES = 60;

export const VIDEO_QUEUED_ALERT_MINUTES = 60;
export type StuckQueuedVideo = { videoId: string; lessonId: string; queuedMinutes: number };

/** Somente leitura: vídeos enviados que seguem em QUEUED há mais que `minutes` (padrão 1 h). Alimenta o alerta e consultas manuais. */
export async function findStuckQueuedVideos(db: Raw, options: { minutes?: number; limit?: number } = {}): Promise<StuckQueuedVideo[]> {
  const minutes = Math.max(1, options.minutes ?? VIDEO_QUEUED_ALERT_MINUTES);
  // updated_at é timestamp SEM fuso, gravado em UTC: compara com o relógio em UTC, não com now() da sessão (que sofre o fuso do banco).
  const rows = await db.$queryRawUnsafe<Array<{ video_id: string; lesson_id: string; queued_minutes: number | string }>>(
    `SELECT id::text AS video_id, lesson_id::text AS lesson_id,
            floor(extract(epoch FROM ((now() AT TIME ZONE 'UTC') - updated_at)) / 60)::int AS queued_minutes
     FROM video_course_videos
     WHERE processing_status = 'QUEUED' AND upload_status = 'UPLOADED'
       AND updated_at < (now() AT TIME ZONE 'UTC') - make_interval(mins => $1::int)
     ORDER BY updated_at LIMIT $2`, minutes, options.limit ?? 100);
  return rows.map((row) => ({ videoId: row.video_id, lessonId: row.lesson_id, queuedMinutes: Number(row.queued_minutes) }));
}

/** Emite o alerta estruturado `video_job.queued_stuck` (uma linha por vídeo; vira métrica de log). Retorna os vídeos encontrados. */
export async function alertStuckQueuedVideos(db: Raw, options: { minutes?: number; log?: (line: string) => void } = {}) {
  const stuck = await findStuckQueuedVideos(db, { minutes: options.minutes });
  const log = options.log ?? ((line: string) => console.warn(line));
  for (const item of stuck) log(JSON.stringify({ level: 'warn', event: 'video_job.queued_stuck', ...item }));
  return stuck;
}

export async function reconcileStaleVideos(db: Raw, options: { staleMinutes?: number; queuedMinutes?: number; includeQueued?: boolean; limit?: number; videoIds?: string[] } = {}) {
  const staleMinutes = Math.max(5, options.staleMinutes ?? VIDEO_RECONCILE_STALE_MINUTES);
  const scope = options.videoIds?.length ? ' AND id::text = ANY($3::text[])' : '';
  const params: unknown[] = [staleMinutes, options.limit ?? 100];
  if (options.videoIds?.length) params.push(options.videoIds);
  const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(
    `WITH stale AS (
       SELECT id FROM video_course_videos
       WHERE processing_status = 'PROCESSING' AND processing_dispatch_key IS NOT NULL
         AND CASE WHEN processing_token_at IS NOT NULL
               THEN processing_token_at < now() - make_interval(mins => $1::int)
               ELSE updated_at < (now() AT TIME ZONE 'UTC') - make_interval(mins => $1::int) END${scope}
       ORDER BY updated_at LIMIT $2 FOR UPDATE SKIP LOCKED)
     UPDATE video_course_videos v SET processing_status = 'FAILED', error_code = 'VIDEO_PROCESSING_STALE',
       processing_token = NULL, processing_token_at = NULL, updated_at = (now() AT TIME ZONE 'UTC')
     FROM stale WHERE v.id = stale.id RETURNING v.id::text AS id`, ...params);
  let lostIds: string[] = [];
  if (options.includeQueued) {
    const queuedMinutes = Math.max(30, options.queuedMinutes ?? VIDEO_RECONCILE_QUEUED_MINUTES);
    const queued = await db.$queryRawUnsafe<Array<{ id: string }>>(
      `WITH lost AS (
         SELECT id FROM video_course_videos
         WHERE processing_status = 'QUEUED' AND upload_status = 'UPLOADED'
           AND updated_at < (now() AT TIME ZONE 'UTC') - make_interval(mins => $1::int)${scope}
         ORDER BY updated_at LIMIT $2 FOR UPDATE SKIP LOCKED)
       UPDATE video_course_videos v SET processing_status = 'FAILED', error_code = 'VIDEO_DISPATCH_LOST',
         processing_token = NULL, processing_token_at = NULL, updated_at = (now() AT TIME ZONE 'UTC')
       FROM lost WHERE v.id = lost.id RETURNING v.id::text AS id`, queuedMinutes, ...params.slice(1));
    if (queued.length) {
      await db.$queryRawUnsafe(`UPDATE video_course_processing_jobs SET status = 'FAILED', error_code = 'VIDEO_DISPATCH_LOST', locked_at = NULL, updated_at = (now() AT TIME ZONE 'UTC') WHERE video_id::text = ANY($1::text[]) AND status <> 'COMPLETED'`, queued.map((r) => r.id));
    }
    lostIds = queued.map((r) => r.id);
  }
  if (rows.length) {
    await db.$queryRawUnsafe(`UPDATE video_course_processing_jobs SET status = 'FAILED', error_code = 'VIDEO_PROCESSING_STALE', locked_at = NULL, updated_at = (now() AT TIME ZONE 'UTC') WHERE video_id::text = ANY($1::text[])`, rows.map((r) => r.id));
  }
  return { videos: [...rows.map((r) => r.id), ...lostIds] };
}
