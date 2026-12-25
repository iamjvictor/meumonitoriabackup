import { withInjectionScan } from '../../../worker/services/chunk-injection-scan.js';
import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { countTokens } from 'gpt-tokenizer';
import { loadVideoTranscript, type TranscriptIndexStatus } from './transcript-repository.js';
import type { TranscriptSegment } from './types.js';

export const VIDEO_TRANSCRIPT_CHUNKER_VERSION = 'video-time-window-v1';
const INSERT_ROWS = 40;

export type VideoKnowledgeScope =
  | { ok: true; teacherId: string; monitorId: string; subjectId: string; courseId: string; lessonId: string }
  | { ok: false; reason: 'MISSING_MONITOR' | 'MISSING_SUBJECT' };
export type ResolveVideoKnowledgeScope = (db: PrismaClient, videoId: string) => Promise<VideoKnowledgeScope>;

export interface TranscriptEmbeddings {
  /** Same contract as the document pipeline's OpenRouter client. */
  createEmbeddings(texts: string[], signal?: AbortSignal): Promise<number[][]>;
  model: string;
  version: string;
}

/** Runs a write inside a transaction with the video fence verified (provided by the job). */
export type TranscriptGuard = <T>(effect: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;

export type IndexVideoTranscriptDeps = {
  /** When set, every write runs through the job's fence guard instead of a plain transaction. */
  guard?: TranscriptGuard;
  embeddings: TranscriptEmbeddings;
  scope: ResolveVideoKnowledgeScope;
  windowSec?: number;
  maxChars?: number;
  batchSize?: number;
  signal?: AbortSignal;
  /** Postgres type used to cast vectors; production uses the Supabase extensions schema, like document-worker. */
  vectorType?: string;
};

export class TranscriptIndexError extends Error {
  constructor(readonly code: 'TRANSCRIPT_NOT_READY' | 'TRANSCRIPT_CHANGED' | 'EMBEDDING_COUNT_MISMATCH', message: string) { super(message); this.name = 'TranscriptIndexError'; }
}

export type TimeChunk = { text: string; startSec: number; endSec: number };

/** Groups consecutive segments into windows of at most windowSec or maxChars; a segment is never split. */
export function buildTimeWindows(segments: TranscriptSegment[], windowSec = 60, maxChars = 1800): TimeChunk[] {
  const chunks: TimeChunk[] = []; let current: TimeChunk | null = null;
  for (const segment of segments) {
    const text = segment.text.trim(); if (!text) continue;
    if (current && segment.endSec - current.startSec <= windowSec && current.text.length + 1 + text.length <= maxChars) {
      current.text += ` ${text}`; current.endSec = Math.max(current.endSec, segment.endSec);
    } else { if (current) chunks.push(current); current = { text, startSec: segment.startSec, endSec: segment.endSec }; }
  }
  if (current) chunks.push(current);
  return chunks;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const md5 = (value: string) => createHash('md5').update(value).digest('hex');

async function setIndexStatus(db: Pick<PrismaClient, '$executeRaw'>, videoId: string, version: number, status: TranscriptIndexStatus) {
  await db.$executeRaw(Prisma.sql`UPDATE video_course_transcripts SET index_status = ${status}, updated_at = (now() AT TIME ZONE 'UTC') WHERE video_id = ${videoId}::uuid AND version = ${version}`);
}

/**
 * One MonitorDocument (tag VIDEO_TRANSCRIPT) per video row, with time-window chunks and provenance.
 * Embeddings are computed before the transaction; the swap of document + chunks is atomic, so a failure keeps the
 * previous index intact. Uploading a newer version of the lesson replaces older versions' documents.
 * Deleting a video, lesson or course removes the documents and chunks through FK cascades.
 */
export async function indexVideoTranscript(db: PrismaClient, input: { videoId: string; version: number }, deps: IndexVideoTranscriptDeps): Promise<{ indexStatus: TranscriptIndexStatus; chunkCount: number; superseded?: boolean }> {
  const transcript = await loadVideoTranscript(db, input);
  if (!transcript || transcript.status !== 'READY' || transcript.fullText === null) throw new TranscriptIndexError('TRANSCRIPT_NOT_READY', 'Transcript must be READY before indexing');

  const fullText = transcript.fullText;
  const run: TranscriptGuard = (effect) => deps.guard ? deps.guard(effect) : db.$transaction(effect, { maxWait: 10_000, timeout: 60_000 });
  const scope = await deps.scope(db, input.videoId);
  if (!scope.ok) {
    // Without monitor/subject the transcript is kept but never searchable; remove anything a previous scope had indexed.
    await run(async (tx) => {
      await tx.$executeRaw(Prisma.sql`DELETE FROM monitor_documents WHERE source_video_id = ${input.videoId}::uuid AND tag = 'VIDEO_TRANSCRIPT'`);
      await setIndexStatus(tx, input.videoId, input.version, 'NOT_INDEXED_MISSING_SCOPE');
    });
    return { indexStatus: 'NOT_INDEXED_MISSING_SCOPE', chunkCount: 0 };
  }

  const newer = await db.$queryRaw<Array<{ one: number }>>(Prisma.sql`
    SELECT 1 AS one FROM video_course_videos mine JOIN video_course_videos other ON other.lesson_id = mine.lesson_id AND other.version > mine.version
    WHERE mine.id = ${input.videoId}::uuid LIMIT 1`);
  if (newer.length) return { indexStatus: transcript.indexStatus, chunkCount: 0, superseded: true };

  const windows = buildTimeWindows(transcript.segments, deps.windowSec, deps.maxChars);
  // A silent video is a valid READY transcript with no segments: no document and no chunks, index_status INDEXED with 0 chunks.
  if (!windows.length) {
    await run(async (tx) => {
      await tx.$executeRaw(Prisma.sql`
        DELETE FROM monitor_documents WHERE tag = 'VIDEO_TRANSCRIPT'::"DocumentTag" AND source_video_id IN (
          SELECT id FROM video_course_videos WHERE lesson_id = ${scope.lessonId}::uuid)`);
      await setIndexStatus(tx, input.videoId, input.version, 'INDEXED');
    });
    return { indexStatus: 'INDEXED', chunkCount: 0 };
  }
  const batchSize = deps.batchSize ?? 64; const vectors: number[][] = [];
  try {
    for (let start = 0; start < windows.length; start += batchSize) {
      deps.signal?.throwIfAborted();
      const batch = windows.slice(start, start + batchSize);
      const embedded = await deps.embeddings.createEmbeddings(batch.map((window) => window.text), deps.signal);
      if (embedded.length !== batch.length) throw new TranscriptIndexError('EMBEDDING_COUNT_MISMATCH', 'Embedding count differs from chunk count');
      vectors.push(...embedded);
    }
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError')) await setIndexStatus(db, input.videoId, input.version, 'FAILED');
    throw error;
  }

  const vectorType = Prisma.raw(deps.vectorType ?? 'extensions.vector');
  const textMd5 = md5(fullText); const docHash = sha256(fullText);
  try {
  return await run(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ text_md5: string | null }>>(Prisma.sql`SELECT md5(full_text) AS text_md5 FROM video_course_transcripts WHERE video_id = ${input.videoId}::uuid AND version = ${input.version} AND status = 'READY' FOR UPDATE`);
    if (!locked.length || locked[0]!.text_md5 !== textMd5) throw new TranscriptIndexError('TRANSCRIPT_CHANGED', 'Transcript changed while indexing; retry');
    // Recheca dentro da transação, com a aula travada: uma versão mais nova pode ter surgido durante os embeddings.
    await tx.$queryRaw(Prisma.sql`SELECT id FROM video_course_lessons WHERE id = ${scope.lessonId}::uuid FOR UPDATE`);
    const newerNow = await tx.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one FROM video_course_videos mine JOIN video_course_videos other ON other.lesson_id = mine.lesson_id AND other.version > mine.version
      WHERE mine.id = ${input.videoId}::uuid LIMIT 1`);
    if (newerNow.length) return { indexStatus: transcript.indexStatus, chunkCount: 0, superseded: true };
    const lesson = await tx.$queryRaw<Array<{ title: string }>>(Prisma.sql`SELECT title FROM video_course_lessons WHERE id = ${scope.lessonId}::uuid`);
    const originalName = `Transcrição — ${lesson[0]?.title ?? input.videoId}`.slice(0, 180);
    const storagePath = `video-transcripts/${input.videoId}/v${input.version}`;
    const documents = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, source_course_id, source_video_id, updated_at)
      VALUES (gen_random_uuid(), ${scope.teacherId}::uuid, ${scope.monitorId}::uuid, ${scope.subjectId}::uuid, 'VIDEO_TRANSCRIPT'::"DocumentTag", ${originalName}, ${storagePath}, 'text/plain', ${Buffer.byteLength(fullText)}, 'READY'::"DocumentStatus", ${scope.courseId}::uuid, ${input.videoId}::uuid, now())
      ON CONFLICT (source_video_id) DO UPDATE SET teacher_id = EXCLUDED.teacher_id, monitor_id = EXCLUDED.monitor_id, subject_id = EXCLUDED.subject_id, original_name = EXCLUDED.original_name,
        storage_path = EXCLUDED.storage_path, size_bytes = EXCLUDED.size_bytes, status = 'READY'::"DocumentStatus", error_message = NULL, source_course_id = EXCLUDED.source_course_id, updated_at = now()
      RETURNING id::text AS id`);
    const documentId = documents[0]!.id;
    await tx.$executeRaw(Prisma.sql`DELETE FROM document_chunks WHERE document_id = ${documentId}::uuid`);
    // Older versions of the same lesson are obsolete.
    await tx.$executeRaw(Prisma.sql`
      DELETE FROM monitor_documents WHERE tag = 'VIDEO_TRANSCRIPT'::"DocumentTag" AND source_video_id IN (
        SELECT id FROM video_course_videos WHERE lesson_id = ${scope.lessonId}::uuid AND id <> ${input.videoId}::uuid)`);
    const scans = withInjectionScan(documentId, windows.map((window) => ({ content: window.text })));
    const rows = windows.map((window, index) => {
      const provenance = { source: 'video_course', courseId: scope.courseId, lessonId: scope.lessonId, videoId: input.videoId, version: input.version, startSec: window.startSec, endSec: window.endSec };
      return Prisma.sql`(gen_random_uuid(), ${documentId}::uuid, ${scope.teacherId}::uuid, ${scope.monitorId}::uuid, ${scope.subjectId}::uuid, ${index}, ${window.text}, ${window.text}, ${sha256(window.text)}, ${window.text.length}, ${countTokens(window.text)},
          'video_transcript', 'video_transcript', ${VIDEO_TRANSCRIPT_CHUNKER_VERSION}, ${JSON.stringify(provenance)}::jsonb, ${docHash}, ${`${input.videoId}:v${input.version}:${index}`},
          ${deps.embeddings.model}, ${deps.embeddings.version}, now(), 'READY'::"ChunkStatus", ${scans[index]!.injectionSuspicious}, ${scans[index]!.injectionRule}, ${JSON.stringify(vectors[index])}::${vectorType}, now())`;
    });
    // Em blocos: uma ida ao banco por trecho estourava o prazo em aulas longas.
    for (let start = 0; start < rows.length; start += INSERT_ROWS) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO document_chunks (id, document_id, teacher_id, monitor_id, subject_id, chunk_index, content, embedding_content, content_hash, char_count, token_count, chunk_type, engine, chunker_version, provenance, doc_hash, source_key, embedding_model, embedding_version, embedded_at, status, injection_suspicious, injection_rule, embedding, updated_at)
        VALUES ${Prisma.join(rows.slice(start, start + INSERT_ROWS))}`);
    }
    await setIndexStatus(tx, input.videoId, input.version, 'INDEXED');
    return { indexStatus: 'INDEXED' as const, chunkCount: windows.length };
  });
  } catch (error) {
    // Sem isto a aula ficaria "aguardando" para sempre no painel.
    if (!(error instanceof TranscriptIndexError) && !deps.signal?.aborted) await run((tx) => setIndexStatus(tx, input.videoId, input.version, 'FAILED')).catch(() => undefined);
    throw error;
  }
}
