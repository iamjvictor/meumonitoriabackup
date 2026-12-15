export type ChatHistoryRole = 'student' | 'assistant' | 'system';

export type ChatHistoryContextAttachment = {
  type: 'QUESTION' | 'FLASHCARD';
  id: string;
  attemptId?: string | null;
  monitorId: string;
  subjectId: string;
};

export type ChatHistoryScope = {
  studentId: string;
  monitorId: string;
  subjectId: string;
};

export type ChatHistoryQuestionContext = {
  questionId: string;
  questionAttemptId?: string | null;
  monitorId: string;
  subjectId: string;
  topicId?: string | null;
  number?: number | null;
  selectedOption?: string | null;
};

export type ChatHistoryMessage = {
  id: string;
  role: ChatHistoryRole;
  content: string;
  createdAt: string;
  questionContext?: ChatHistoryQuestionContext | null;
  contextAttachment?: ChatHistoryContextAttachment | null;
  imageAttachmentIds?: string[];
  /** Turno redirecionado/bloqueado por guardrail: fica gravado (tela e métrica), mas NUNCA volta como contexto ao modelo nem ao classificador. */
  excludedFromContext?: boolean;
};
