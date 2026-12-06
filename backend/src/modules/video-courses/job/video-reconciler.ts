/**
 * R4: vídeos presos em PROCESSING (modo cloudtasks) sem prova de vida do job além da janela → FAILED.
 * O job renova processing_token_at a cada minuto; a janela padrão (30 min) cobre falhas de renovação transitórias.
 */
type Raw = { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> };

export const VIDEO_RECONCILE_STALE_MINUTES = 30;
/** Vídeo QUEUED (enviado) sem disparo há mais que isto → FAILED VIDEO_DISPATCH_LOST, liberando o retry do professor. */
export const VIDEO_RECONCILE_QUEUED_MINUTES = 60;

export async function reconcileStaleVideos(db: Raw, options: { staleMinutes?: number; queuedMinutes?: number; includeQueued?: boolean; limit?: number; videoIds?: string[] } = {}) {
  const staleMinutes = Math.max(5, options.staleMinutes ?? VIDEO_RECONCILE_STALE_MINUTES);
  const scope = options.videoIds?.length ? ' AND id::text = ANY($3::text[])' : '';
  const params: unknown[] = [staleMinutes, options.limit ?? 100];
  if (options.videoIds?.length) params.push(options.videoIds);
  const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(
    `WITH stale AS (
       SELECT id FROM video_course_videos
       WHERE processing_status = 'PROCESSING' AND processing_dispatch_key IS NOT NULL
         AND COALESCE(processing_token_at, updated_at) < now() - make_interval(mins => $1::int)${scope}
       ORDER BY updated_at LIMIT $2 FOR UPDATE SKIP LOCKED)
     UPDATE video_course_videos v SET processing_status = 'FAILED', error_code = 'VIDEO_PROCESSING_STALE',
       processing_token = NULL, processing_token_at = NULL, updated_at = now()
     FROM stale WHERE v.id = stale.id RETURNING v.id::text AS id`, ...params);
  let lostIds: string[] = [];
  if (options.includeQueued) {
    const queuedMinutes = Math.max(30, options.queuedMinutes ?? VIDEO_RECONCILE_QUEUED_MINUTES);
    const queued = await db.$queryRawUnsafe<Array<{ id: string }>>(
      `WITH lost AS (
         SELECT id FROM video_course_videos
         WHERE processing_status = 'QUEUED' AND upload_status = 'UPLOADED'
           AND updated_at < now() - make_interval(mins => $1::int)${scope}
         ORDER BY updated_at LIMIT $2 FOR UPDATE SKIP LOCKED)
       UPDATE video_course_videos v SET processing_status = 'FAILED', error_code = 'VIDEO_DISPATCH_LOST',
         processing_token = NULL, processing_token_at = NULL, updated_at = now()
       FROM lost WHERE v.id = lost.id RETURNING v.id::text AS id`, queuedMinutes, ...params.slice(1));
    if (queued.length) {
      await db.$queryRawUnsafe(`UPDATE video_course_processing_jobs SET status = 'FAILED', error_code = 'VIDEO_DISPATCH_LOST', locked_at = NULL, updated_at = now() WHERE video_id::text = ANY($1::text[]) AND status <> 'COMPLETED'`, queued.map((r) => r.id));
    }
    lostIds = queued.map((r) => r.id);
  }
  if (rows.length) {
    await db.$queryRawUnsafe(`UPDATE video_course_processing_jobs SET status = 'FAILED', error_code = 'VIDEO_PROCESSING_STALE', locked_at = NULL, updated_at = now() WHERE video_id::text = ANY($1::text[])`, rows.map((r) => r.id));
  }
  return { videos: [...rows.map((r) => r.id), ...lostIds] };
}
