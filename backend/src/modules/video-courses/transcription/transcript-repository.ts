import { Prisma, type PrismaClient } from '@prisma/client';
import type { TranscriptSegment, VideoTranscriptResult } from './types.js';

/** Raw SQL only: the shared Prisma Client is not regenerated for the new table. */
export type TranscriptDb = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

export type TranscriptStatus = 'NONE' | 'PROCESSING' | 'READY' | 'FAILED';
export type TranscriptIndexStatus = 'PENDING' | 'INDEXED' | 'NOT_INDEXED_MISSING_SCOPE' | 'FAILED';
export type TranscriptStatusView = { status: TranscriptStatus; indexStatus: TranscriptIndexStatus | null; errorCode: string | null };

export const NO_TRANSCRIPT: TranscriptStatusView = { status: 'NONE', indexStatus: null, errorCode: null };

export type SaveVideoTranscriptInput =
  | { videoId: string; version: number; language?: string; result: VideoTranscriptResult; errorCode?: undefined }
  | { videoId: string; version: number; language?: string; errorCode: string; result?: undefined };

/**
 * Single row per (video_id, version). Rules:
 * - READY upsert replaces content; index_status returns to PENDING only when the text changed.
 * - FAILED never overwrites a READY transcript (a late failed retry must not erase a good result).
 */
export async function saveVideoTranscript(db: TranscriptDb, input: SaveVideoTranscriptInput): Promise<{ status: 'READY' | 'FAILED'; written: boolean }> {
  const language = input.language ?? 'pt-BR';
  if (input.result) {
    const { result } = input;
    await db.$executeRaw(Prisma.sql`
      INSERT INTO video_course_transcripts (id, video_id, version, language, status, index_status, provider, model, full_text, segments, duration_sec, cost_estimate, error_code, updated_at)
      VALUES (gen_random_uuid(), ${input.videoId}::uuid, ${input.version}, ${language}, 'READY', 'PENDING', ${result.provider}, ${result.model}, ${result.fullText}, ${JSON.stringify(result.segments)}::jsonb, ${result.durationSec}, ${result.costEstimate}, NULL, now())
      ON CONFLICT (video_id, version) DO UPDATE SET
        language = EXCLUDED.language, status = 'READY', provider = EXCLUDED.provider, model = EXCLUDED.model,
        index_status = CASE WHEN video_course_transcripts.status = 'READY' AND video_course_transcripts.full_text IS NOT DISTINCT FROM EXCLUDED.full_text AND video_course_transcripts.segments IS NOT DISTINCT FROM EXCLUDED.segments THEN video_course_transcripts.index_status ELSE 'PENDING' END,
        full_text = EXCLUDED.full_text, segments = EXCLUDED.segments, duration_sec = EXCLUDED.duration_sec,
        cost_estimate = EXCLUDED.cost_estimate, error_code = NULL, updated_at = (now() AT TIME ZONE 'UTC')`);
    return { status: 'READY', written: true };
  }
  const written = await db.$executeRaw(Prisma.sql`
    INSERT INTO video_course_transcripts (id, video_id, version, language, status, index_status, error_code, updated_at)
    VALUES (gen_random_uuid(), ${input.videoId}::uuid, ${input.version}, ${language}, 'FAILED', 'PENDING', ${input.errorCode}, now())
    ON CONFLICT (video_id, version) DO UPDATE SET status = 'FAILED', error_code = EXCLUDED.error_code, updated_at = (now() AT TIME ZONE 'UTC')
    WHERE video_course_transcripts.status <> 'READY'`);
  return { status: 'FAILED', written: written > 0 };
}

/** Marks the start of a transcription; an existing READY transcript stays READY until the new one lands. */
export async function markVideoTranscriptProcessing(db: TranscriptDb, input: { videoId: string; version: number; language?: string }): Promise<void> {
  await db.$executeRaw(Prisma.sql`
    INSERT INTO video_course_transcripts (id, video_id, version, language, status, index_status, updated_at)
    VALUES (gen_random_uuid(), ${input.videoId}::uuid, ${input.version}, ${input.language ?? 'pt-BR'}, 'PROCESSING', 'PENDING', now())
    ON CONFLICT (video_id, version) DO UPDATE SET status = 'PROCESSING', error_code = NULL, updated_at = (now() AT TIME ZONE 'UTC')
    WHERE video_course_transcripts.status <> 'READY'`);
}

export type StoredTranscript = { videoId: string; version: number; language: string; status: TranscriptStatus; indexStatus: TranscriptIndexStatus; fullText: string | null; segments: TranscriptSegment[]; durationSec: number | null; errorCode: string | null };

export async function loadVideoTranscript(db: TranscriptDb, input: { videoId: string; version: number }): Promise<StoredTranscript | null> {
  const rows = await db.$queryRaw<Array<{ video_id: string; version: number; language: string; status: TranscriptStatus; index_status: TranscriptIndexStatus; full_text: string | null; segments: TranscriptSegment[] | null; duration_sec: number | null; error_code: string | null }>>(Prisma.sql`
    SELECT video_id::text AS video_id, version, language, status, index_status, full_text, segments, duration_sec, error_code
    FROM video_course_transcripts WHERE video_id = ${input.videoId}::uuid AND version = ${input.version}`);
  const row = rows[0];
  return row ? { videoId: row.video_id, version: row.version, language: row.language, status: row.status, indexStatus: row.index_status, fullText: row.full_text, segments: row.segments ?? [], durationSec: row.duration_sec, errorCode: row.error_code } : null;
}

/**
 * Status per video for the teacher API (R7). Missing row = NONE. Only the version of the given video row is read,
 * so a newer upload never shows the previous version's transcript.
 */
export async function loadTranscriptStatuses(db: Partial<TranscriptDb>, videos: Array<{ id: string; version: number }>, onError: (error: unknown) => void = () => {}): Promise<Map<string, TranscriptStatusView>> {
  const result = new Map<string, TranscriptStatusView>();
  if (!videos.length || typeof db.$queryRaw !== 'function') return result;
  try {
    const rows = await db.$queryRaw<Array<{ video_id: string; version: number; status: TranscriptStatus; index_status: TranscriptIndexStatus; error_code: string | null }>>(Prisma.sql`
      SELECT video_id::text AS video_id, version, status, index_status, error_code FROM video_course_transcripts
      WHERE video_id IN (${Prisma.join(videos.map((video) => Prisma.sql`${video.id}::uuid`))})`);
    const versionById = new Map(videos.map((video) => [video.id, video.version]));
    for (const row of rows) if (versionById.get(row.video_id) === row.version) result.set(row.video_id, { status: row.status, indexStatus: row.index_status, errorCode: row.error_code });
  } catch (error) { onError(error); }
  return result;
}
