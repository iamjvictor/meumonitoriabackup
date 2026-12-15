import { setTimeout as delay } from 'node:timers/promises';
import type { OpenRouterClient } from '../../../../worker/client/openrouter.client.js';
import { isTeacherPreviewStudentId } from '../../ports/chat-access.port.js';
import type { KnowledgeViewer } from '../../../../repositories/knowledge-retrieval.repository.js';
import type { KnowledgeSearchInput } from '../../../../repositories/knowledge-retrieval.repository.js';
import type { KnowledgeRetrievalService } from '../../../../services/knowledge-retrieval.service.js';
import type { ChatKnowledgePort } from '../ports/chat-knowledge.port.js';
import type { ChatRagInput, ChatRagResult } from '../models/chat-rag.model.js';
import { ChatQueryBuilder, MAX_QUERY_CHARS } from '../services/chat-query.builder.js';
import { sanitizeErrorForLog, withTransientRetry } from '../../transient-retry.js';

type EmbeddingPort = Pick<OpenRouterClient, 'createEmbeddings'>;
type RetrievalPort = Pick<KnowledgeRetrievalService, 'search'>;

const RETRIEVAL_LIMIT = 8;
const EMBEDDING_ATTEMPT_TIMEOUTS_MS = [6_000, 3_500, 2_500] as const;
const EMBEDDING_RETRY_DELAY_MS = 150;
const DEFAULT_SEARCH_TIMEOUT_MS = 8_000;

export type KnowledgeRetrievalChatOptions = {
  /** G6: teto da busca (por tentativa). Estourou = falha da busca → fail-open no ChatService. */
  searchTimeoutMs?: number;
  /** G6: relevância mínima do trecho (fusedScore/similaridade); null = sem corte. */
  minScore?: number | null;
  /** R3: 'exclude' descarta trechos marcados na ingestão; 'neutralize' (padrão) só repassa a flag. */
  suspiciousChunks?: 'neutralize' | 'exclude';
  /** Timeout por tentativa do embedding (padrão 6 s, 3,5 s, 2,5 s). A rota passa a 1ª pela env CHAT_RAG_EMBEDDING_TIMEOUT_MS. */
  embeddingTimeoutsMs?: readonly number[];
};

class RetrievalTimeoutError extends Error {
  constructor() { super('RETRIEVAL_TIMEOUT'); this.name = 'RETRIEVAL_TIMEOUT'; }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RetrievalTimeoutError()), timeoutMs); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function embeddingFailure(error: unknown) {
  if (error instanceof Error && error.name === 'EMBEDDING_TIMEOUT') return 'TIMEOUT';
  const status = error instanceof Error && 'status' in error ? error.status : undefined;
  if (status === 429 || (typeof status === 'number' && status >= 500)) return 'PROVIDER_UNAVAILABLE';
  if (error instanceof TypeError) return 'NETWORK_ERROR';
  return 'PROVIDER_REJECTED';
}

export class KnowledgeRetrievalChatProvider implements ChatKnowledgePort {
  constructor(
    private readonly embeddings: EmbeddingPort,
    private readonly retrieval: RetrievalPort,
    private readonly queryBuilder = new ChatQueryBuilder(),
    private readonly options: KnowledgeRetrievalChatOptions = {},
  ) {}

  async retrieve(input: ChatRagInput): Promise<ChatRagResult> {
    const startedAt = Date.now();
    const builtQuery = this.queryBuilder.build(input);
    const baseResult = {
      retrievalQuery: builtQuery.query,
      context: '',
      citations: [],
    };

    console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Recuperação iniciada', {
      event: 'chat.rag_started',
      requestId: input.requestId ?? null,
      historyCount: builtQuery.history.length,
    });
    console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Consulta construída', {
      event: 'chat.rag_query_built',
      requestId: input.requestId ?? null,
      queryChars: builtQuery.query.length,
      historyCount: builtQuery.history.length,
      hasQuestionContext: Boolean(input.questionContext),
    });
    const semantic = await this.embed(builtQuery.query, input.requestId);
    try {
      const retrievalInput: KnowledgeSearchInput = {
        viewer: knowledgeViewerForChat(input.studentId),
        teacherId: input.teacherId,
        monitorId: input.monitorId,
        subjectId: input.subjectId,
        // Search the full subject knowledge base; the question determines relevance.
        questionBlockId: input.questionBlockId ?? undefined,
        queryText: builtQuery.query,
        queryEmbedding: semantic.embedding,
        limit: RETRIEVAL_LIMIT,
      };
      // G6: o escopo (monitorId/subjectId/teacherId/viewer) vem SEMPRE do escopo autorizado no servidor; nada da busca é escolhido pelo modelo.
      const searchTimeoutMs = this.options.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
      const search = (searchInput: KnowledgeSearchInput) => withTransientRetry(() => withTimeout(this.retrieval.search(searchInput), searchTimeoutMs), {
        onRetry: (error) => console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Busca com falha transitória; tentando de novo', { event: 'chat.rag_retrieval_retry', requestId: input.requestId ?? null, ...sanitizeErrorForLog(error) }),
      });
      let retrievalResult = semantic.embedding ? await search(retrievalInput) : null;
      const mode = retrievalResult?.citations.length ? 'semantic' : 'lexical';
      if (mode === 'lexical') {
        console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Consultando material por termos', {
          event: 'chat.rag_lexical_fallback',
          requestId: input.requestId ?? null,
          reason: semantic.reason ?? 'NO_SEMANTIC_MATCH',
        });
        retrievalResult = await search({
          ...retrievalInput, queryEmbedding: null, queryText: input.message.trim().slice(0, MAX_QUERY_CHARS),
        });
      }
      if (!retrievalResult?.citations.length) {
        return this.fallback(baseResult, startedAt, 'NO_AUTHORIZED_MATCH', input.requestId);
      }
      const minScore = this.options.minScore ?? null;
      const seenContent = new Set<string>();
      const excludeSuspicious = this.options.suspiciousChunks === 'exclude';
      let suspiciousExcluded = 0;
      const relevant = retrievalResult.citations.filter((candidate) => {
        if (excludeSuspicious && candidate.injectionSuspicious) { suspiciousExcluded += 1; return false; }
        const score = candidate.fusedScore ?? candidate.similarity;
        if (minScore !== null && typeof score === 'number' && score < minScore) return false;
        const key = candidate.content.replace(/\s+/g, ' ').trim().toLowerCase();
        if (seenContent.has(key)) return false; // G6: deduplica trecho idêntico (mesmo texto em documentos/gerações diferentes)
        seenContent.add(key);
        return true;
      });
      if (suspiciousExcluded > 0) {
        console.log(JSON.stringify({ event: 'chat.guardrail', metric: 'chat_suspicious_chunk_excluded', requestId: input.requestId ?? null, count: suspiciousExcluded }));
      }
      if (!relevant.length) {
        return this.fallback(baseResult, startedAt, 'NO_AUTHORIZED_MATCH', input.requestId);
      }
      const citations = relevant.map((candidate) => ({
        chunkId: candidate.chunkId,
        documentId: candidate.documentId,
        blockId: candidate.blockId,
        pageStart: candidate.pageStart,
        pageEnd: candidate.pageEnd,
        pages: candidate.pages ?? (candidate.pageStart ? [candidate.pageStart, ...(candidate.pageEnd && candidate.pageEnd !== candidate.pageStart ? [candidate.pageEnd] : [])] : []),
        headings: candidate.headings ?? [],
        engine: candidate.engine ?? null,
        score: candidate.fusedScore ?? candidate.similarity,
        content: candidate.content,
        visualAssetIds: candidate.visualAssetIds ?? [],
        ...(candidate.injectionSuspicious ? { suspicious: true } : {}),
      }));
      const context = citations
        .map((citation, index) => [
          `Evidência ${index + 1}`,
          `Documento: ${citation.documentId}`,
          `Página: ${formatPageRange(citation.pageStart, citation.pageEnd)}`,
          ...(citation.headings.length ? [`Seção: ${citation.headings.join(' > ')}`] : []),
          citation.content,
        ].join('\n'))
        .join('\n\n---\n\n');
      const scores = citations.map((citation) => citation.score);

      console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Retrieval concluído', {
        event: 'chat.rag_retrieval_completed',
        requestId: input.requestId ?? null,
        mode,
        candidateCount: retrievalResult.candidates.length,
        selectedCount: citations.length,
        scoreAverage: average(scores),
        scoreMin: scores.length > 0 ? Math.min(...scores) : null,
        scoreMax: scores.length > 0 ? Math.max(...scores) : null,
        durationMs: Date.now() - startedAt,
      });

      return {
        used: citations.length > 0,
        retrievalQuery: builtQuery.query,
        context,
        citations,
        // R10: trecho de curso depende da matrícula do aluno; não pode ir para o cache compartilhado.
        restricted: relevant.some((candidate) => Boolean(candidate.sourceCourseId)),
        metrics: {
          candidateCount: retrievalResult.candidates.length,
          selectedCount: citations.length,
          durationMs: Date.now() - startedAt,
          scoreAverage: average(scores),
          scoreMin: scores.length > 0 ? Math.min(...scores) : null,
          scoreMax: scores.length > 0 ? Math.max(...scores) : null,
        },
      };
    } catch (error) {
      // Antes o catch era vazio e a causa real dos 503 ficava invisível. Só tipo, código e mensagem sanitizada: nada da pergunta do aluno.
      console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Busca de conhecimento falhou', {
        event: 'chat.rag_retrieval_error', requestId: input.requestId ?? null, queryChars: builtQuery.query.length, durationMs: Date.now() - startedAt, ...sanitizeErrorForLog(error),
      });
      return this.fallback(baseResult, startedAt, 'RETRIEVAL_UNAVAILABLE', input.requestId);
    }
  }

  private async embed(query: string, requestId?: string): Promise<{ embedding: number[] | null; reason?: string }> {
    const timeouts = this.options.embeddingTimeoutsMs?.length ? this.options.embeddingTimeoutsMs : EMBEDDING_ATTEMPT_TIMEOUTS_MS;
    for (const [index, timeoutMs] of timeouts.entries()) {
      const attempt = index + 1;
      const startedAt = Date.now();
      console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Embedding semântico iniciado', {
        event: 'chat.rag_embedding_started', requestId: requestId ?? null, attempt, timeoutMs,
      });
      try {
        const [embedding] = await this.embeddings.createEmbeddings([query], { timeoutMs });
        if (!embedding?.length) return { embedding: null, reason: 'EMPTY_EMBEDDING' };
        console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Embedding da consulta concluído', {
          event: 'chat.rag_embedding_completed', requestId: requestId ?? null, attempt,
          dimensions: embedding.length, durationMs: Date.now() - startedAt,
        });
        return { embedding };
      } catch (error) {
        const reason = embeddingFailure(error);
        const retry = reason !== 'PROVIDER_REJECTED' && attempt < timeouts.length;
        console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Embedding indisponível', {
          event: reason === 'TIMEOUT' ? 'chat.rag_embedding_timeout' : 'chat.rag_embedding_failed',
          requestId: requestId ?? null, attempt, reason, retry, timeoutMs, durationMs: Date.now() - startedAt,
        });
        if (!retry) return { embedding: null, reason };
        await delay(attempt * EMBEDDING_RETRY_DELAY_MS);
      }
    }
    return { embedding: null, reason: 'EMBEDDING_UNAVAILABLE' };
  }

  private fallback(
    result: Pick<ChatRagResult, 'retrievalQuery' | 'context' | 'citations'>,
    startedAt: number,
    reason: string,
    requestId?: string,
  ): ChatRagResult {
    console.log('[knowledge-retrieval-chat.provider.ts] [Chat RAG] Recuperação indisponível ou sem material correspondente', {
      event: 'chat.rag_failed_non_blocking',
      requestId: requestId ?? null,
      reason,
      durationMs: Date.now() - startedAt,
    });
    return {
      ...result,
      used: false,
      ...(reason === 'RETRIEVAL_UNAVAILABLE' ? { retrievalFailed: true } : {}),
      metrics: {
        candidateCount: 0,
        selectedCount: 0,
        durationMs: Date.now() - startedAt,
      },
    };
  }
}

function formatPageRange(start: number | null, end: number | null) {
  if (start === null && end === null) return 'não informada';
  if (start === end || end === null) return `${start}`;
  return `${start}-${end}`;
}

function average(values: number[]) {
  if (values.length === 0) return null;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

/**
 * O escopo do chat só usa o studentId sintético de pré-visualização depois de confirmar que o usuário é o
 * professor dono do monitor (PrismaChatAccessRepository), então ele enxerga o material como dono.
 */
export function knowledgeViewerForChat(studentId: string): KnowledgeViewer {
  return isTeacherPreviewStudentId(studentId) ? { kind: 'owner' } : { kind: 'student', studentId };
}
