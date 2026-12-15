import type { AuthorizedQuestionContext } from '../../models/chat-generation.model.js';
import type { ChatHistoryMessage } from '../../models/chat-history.model.js';
import type { FlashcardEvidenceResult } from './flashcard-evidence.model.js';
import type { QuestionEvidenceResult } from './question-evidence.model.js';

export type ChatRagInput = {
  requestId?: string;
  message: string;
  history: ChatHistoryMessage[];
  questionContext: AuthorizedQuestionContext | null;
  studentId: string;
  teacherId: string;
  monitorId: string;
  subjectId: string;
  topicId: string | null;
  questionDocumentId?: string | null;
  questionBlockId?: string | null;
  questionId?: string | null;
  flashcardId?: string | null;
  questionEvidence?: QuestionEvidenceResult | null;
  flashcardEvidence?: FlashcardEvidenceResult | null;
  cachedRag?: ChatRagResult | null;
};

export type ChatRagCitation = {
  chunkId: string;
  documentId: string;
  blockId: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  pages?: number[];
  headings?: string[];
  engine?: string | null;
  score: number;
  content: string;
  visualAssetIds?: string[];
  /** R3: trecho marcado na ingestão; o assembler decide o tratamento no prompt. */
  suspicious?: boolean;
};

export type ChatRagResult = {
  used: boolean;
  /** Contém trechos de curso (acesso por matrícula): não gravar em cache compartilhado (R10). */
  restricted?: boolean;
  /** A busca FALHOU (erro/indisponível), diferente de 'sem trecho correspondente'. */
  retrievalFailed?: boolean;
  retrievalQuery: string;
  context: string;
  citations: ChatRagCitation[];
  metrics: {
    candidateCount: number;
    selectedCount: number;
    durationMs: number;
    scoreAverage?: number | null;
    scoreMin?: number | null;
    scoreMax?: number | null;
  };
};
