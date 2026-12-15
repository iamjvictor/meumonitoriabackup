import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { env } from '../config/env.js';

/**
 * R10: quem está buscando. Documentos vindos de curso (monitor_documents.source_course_id) só aparecem para
 * o aluno com matrícula ativa no curso ou para o dono/sistema explicitamente. Sem viewer = nenhum trecho de curso.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: string) => UUID_PATTERN.test(value);

export type KnowledgeViewer = { kind: 'student'; studentId: string } | { kind: 'owner' } | { kind: 'system' };

export type KnowledgeSearchInput = {
  viewer?: KnowledgeViewer;
  teacherId: string;
  monitorId: string;
  subjectId: string;
  topicId?: string;
  documentId?: string;
  queryText?: string;
  queryEmbedding: number[] | null;
  limit?: number;
  sectionPath?: string[];
  blockTypes?: string[];
  excludeChunkIds?: string[];
  excludedBlockIds?: string[];
  supportOnly?: boolean;
  questionDocumentId?: string;
  questionBlockId?: string;
  questionNumber?: string;
};

export type KnowledgeSearchCandidate = {
  chunkId: string;
  documentId: string;
  blockId: string | null;
  parentBlockId: string | null;
  chunkIndex: number;
  blockType: string;
  similarity: number;
  lexicalScore: number;
  fusedScore: number;
  content: string;
  pageStart: number | null;
  pageEnd: number | null;
  pages?: number[];
  headings?: string[];
  engine?: string | null;
  sectionPath: unknown;
  isComplete: boolean;
  incompleteReason: string | null;
  reason: string | null;
  visualAssetIds?: string[];
  /** Curso de origem do trecho (R10); resultados com valor não devem ir para caches compartilhados. */
  sourceCourseId?: string | null;
  /** R3: trecho marcado na ingestão com padrão de prompt injection. */
  injectionSuspicious?: boolean;
};

/** Filtro de acesso a documentos de curso, aplicado na própria query (alias d = monitor_documents). */
export function courseSourceAccessFilter(viewer: KnowledgeViewer | undefined) {
  if (viewer?.kind === 'owner' || viewer?.kind === 'system') return Prisma.empty;
  if (viewer?.kind === 'student' && isUuid(viewer.studentId)) {
    return Prisma.sql`AND (d.source_course_id IS NULL OR EXISTS (
      SELECT 1 FROM video_course_enrollments e
      WHERE e.course_id = d.source_course_id AND e.student_id = ${viewer.studentId}::uuid
        AND e.status = 'ACTIVE' AND e.revoked_at IS NULL AND e.starts_at <= now()
        AND (e.ends_at IS NULL OR e.ends_at > now())))`;
  }
  return Prisma.sql`AND d.source_course_id IS NULL`;
}

export async function searchReadyKnowledgeChunks(input: KnowledgeSearchInput) {
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 50);
  const topicFilter = input.topicId
    ? Prisma.sql`AND EXISTS (
        SELECT 1
        FROM document_chunk_topics dct
        WHERE dct.chunk_id = dc.id
      AND dct.topic_id = ${input.topicId}::uuid
      )`
    : Prisma.empty;
  const documentFilter = input.documentId
    ? Prisma.sql`AND dc.document_id = ${input.documentId}::uuid`
    : Prisma.empty;
  const sectionFilter = input.sectionPath?.length
    ? Prisma.sql`AND COALESCE(db.section_path, dc.headings) @> ${JSON.stringify(input.sectionPath)}::jsonb`
    : Prisma.empty;
  const blockTypeFilter = input.blockTypes?.length
    ? Prisma.sql`AND db.type IN (${Prisma.join(input.blockTypes.map((type) => Prisma.sql`${type}`))})`
    : Prisma.empty;
  const queryText = input.queryText?.trim() ?? '';
  const lexicalOnly = input.queryEmbedding === null;
  const searchVector = Prisma.sql`to_tsvector('portuguese', coalesce(dc.embedding_content, dc.content))`;
  const searchQuery = lexicalOnly
    ? Prisma.sql`(
        SELECT string_agg(quote_literal(term), ' | ')::tsquery
        FROM unnest(tsvector_to_array(to_tsvector('portuguese', ${queryText}))) AS terms(term)
      )`
    : Prisma.sql`websearch_to_tsquery('portuguese', ${queryText})`;
  const lexicalScore = queryText ? Prisma.sql`ts_rank_cd(${searchVector}, ${searchQuery})` : Prisma.sql`0`;
  const similarity = lexicalOnly
    ? Prisma.sql`0::double precision`
    : Prisma.sql`1 - (
        dc.embedding::extensions.halfvec(2048)
        <=> ${JSON.stringify(input.queryEmbedding)}::extensions.halfvec(2048)
      )`;
  const lexicalMatch = lexicalOnly ? Prisma.sql`AND ${searchVector} @@ ${searchQuery}` : Prisma.empty;
  const visualAssetIds = env.DOCUMENT_VISUAL_ASSETS_ENABLED
    ? Prisma.sql`ARRAY(
        SELECT dca.visual_asset_id::text
        FROM document_chunk_visual_assets dca
        JOIN document_visual_assets linked_asset
          ON linked_asset.id = dca.visual_asset_id
         AND linked_asset.generation_id IS NOT DISTINCT FROM dc.generation_id
        WHERE dca.chunk_id = dc.id
        ORDER BY dca.created_at
      )`
    : Prisma.sql`ARRAY[]::text[]`;

  return prisma.$queryRaw<KnowledgeSearchCandidate[]>(Prisma.sql`
    SELECT
      dc.id AS "chunkId",
      dc.document_id AS "documentId",
      dc.block_id AS "blockId",
      db.parent_block_id AS "parentBlockId",
      dc.chunk_index AS "chunkIndex",
      COALESCE(db.type::text, dc.chunk_type, 'KNOWLEDGE') AS "blockType",
      ${similarity} AS similarity,
      ${lexicalScore} AS "lexicalScore",
      (
        (0.6 * ${similarity})
        + (0.4 * ${lexicalScore})
      ) AS "fusedScore",
      dc.content,
      dc.page_start AS "pageStart",
      dc.page_end AS "pageEnd",
      dc.pages AS pages,
      dc.headings AS headings,
      dc.engine AS engine,
      ${visualAssetIds} AS "visualAssetIds",
      COALESCE(db.section_path, dc.headings) AS "sectionPath",
      COALESCE(dc.status = 'READY'::"ChunkStatus" AND db.is_complete = true, dc.status = 'READY'::"ChunkStatus") AS "isComplete",
      db.incomplete_reason AS "incompleteReason",
      NULL::text AS reason,
      d.source_course_id::text AS "sourceCourseId",
      dc.injection_suspicious AS "injectionSuspicious"
    FROM document_chunks dc
    JOIN monitor_documents d ON d.id = dc.document_id
    LEFT JOIN document_blocks db ON db.id = dc.block_id
    WHERE dc.teacher_id = ${input.teacherId}::uuid
      AND dc.monitor_id = ${input.monitorId}::uuid
      AND dc.subject_id = ${input.subjectId}::uuid
      AND dc.status = 'READY'::"ChunkStatus"
      AND dc.embedding IS NOT NULL
      AND ((d.active_generation_id IS NULL AND dc.generation_id IS NULL) OR dc.generation_id = d.active_generation_id)
      AND (d.active_generation_id IS NULL OR dc.embedding_model = ${env.OPENROUTER_EMBEDDING_MODEL})
      ${courseSourceAccessFilter(input.viewer)}
      ${lexicalMatch}
      ${documentFilter}
      ${sectionFilter}
      ${blockTypeFilter}
      ${topicFilter}
    ORDER BY
      (
        (0.6 * ${similarity})
        + (0.4 * ${lexicalScore})
      ) DESC,
      ${similarity} DESC,
      dc.chunk_index ASC
    LIMIT ${limit}
  `);
}

export async function searchReadyVisualAssetIndexes(input: KnowledgeSearchInput & { queryEmbedding: number[] }): Promise<KnowledgeSearchCandidate[]> {
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 50);
  const queryText = input.queryText?.trim() ?? '';
  const lexicalScore = queryText
    ? Prisma.sql`ts_rank_cd(to_tsvector('portuguese', dvi.description), websearch_to_tsquery('portuguese', ${queryText}))`
    : Prisma.sql`0`;
  const similarity = Prisma.sql`1 - (dvi.embedding::extensions.halfvec(2048) <=> ${JSON.stringify(input.queryEmbedding)}::extensions.halfvec(2048))`;
  const documentFilter = input.documentId
    ? Prisma.sql`AND d.id = ${input.documentId}::uuid`
    : Prisma.empty;
  return prisma.$queryRaw<KnowledgeSearchCandidate[]>(Prisma.sql`
    SELECT
      dva.id AS "chunkId", d.id AS "documentId", NULL::uuid AS "blockId", NULL::uuid AS "parentBlockId",
      dva.page_number AS "chunkIndex", 'FIGURE'::text AS "blockType",
      ${similarity} AS similarity, ${lexicalScore} AS "lexicalScore",
      (0.6 * ${similarity} + 0.4 * ${lexicalScore}) AS "fusedScore",
      dvi.description AS content, dva.page_number AS "pageStart", dva.page_number AS "pageEnd",
      jsonb_build_array(dva.page_number) AS pages, NULL::jsonb AS headings, 'docling-visual'::text AS engine,
      '[]'::jsonb AS "sectionPath", true AS "isComplete", NULL::text AS "incompleteReason", NULL::text AS reason,
      ARRAY[dva.id::text] AS "visualAssetIds", d.source_course_id::text AS "sourceCourseId"
    FROM document_visual_asset_indexes dvi
    JOIN document_visual_assets dva ON dva.id = dvi.visual_asset_id
    JOIN monitor_documents d ON d.id = dva.document_id
    WHERE d.teacher_id = ${input.teacherId}::uuid
      AND d.monitor_id = ${input.monitorId}::uuid
      AND d.subject_id = ${input.subjectId}::uuid
      AND dvi.description_status = 'READY'
      AND dvi.embedding IS NOT NULL
      AND ((d.active_generation_id IS NULL AND dva.generation_id IS NULL) OR dva.generation_id = d.active_generation_id)
      AND (d.active_generation_id IS NULL OR dvi.embedding_model = ${env.OPENROUTER_EMBEDDING_MODEL})
      ${courseSourceAccessFilter(input.viewer)}
      ${documentFilter}
    ORDER BY (0.6 * ${similarity} + 0.4 * ${lexicalScore}) DESC
    LIMIT ${limit}
  `);
}

export async function loadKnowledgeContext(
  candidates: Array<{ blockId: string | null }>,
) {
  const blockIds = Array.from(
    new Set(candidates.map((candidate) => candidate.blockId).filter((id): id is string => Boolean(id))),
  );

  if (blockIds.length === 0) return [];

  return prisma.documentBlock.findMany({
    where: { id: { in: blockIds } },
    select: {
      id: true,
      documentId: true,
      parentBlockId: true,
      blockIndex: true,
      type: true,
      title: true,
      normalizedContent: true,
      sectionPath: true,
      pageStart: true,
      pageEnd: true,
      topicLinks: {
        where: { status: 'CLASSIFIED', topicId: { not: null } },
        select: {
          topicId: true,
          confidence: true,
          isPrimary: true,
          topic: { select: { name: true } },
        },
      },
      parent: {
        select: {
          id: true,
          title: true,
          type: true,
          normalizedContent: true,
          sectionPath: true,
          pageStart: true,
          pageEnd: true,
        },
      },
    },
  });
}
