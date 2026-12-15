import { randomUUID } from 'node:crypto';
import type { ChatGenerationPort } from '../ports/chat-generation.port.js';
import type { ChatHistoryMessage, ChatHistoryScope } from '../models/chat-history.model.js';
import type { ChatContextAttachment } from '../models/chat.model.js';
import type { AuthorizedQuestionContext } from '../models/chat-generation.model.js';
import type { ChatHistoryPort } from '../ports/chat-history.port.js';
import type { ChatScope } from '../ports/chat-access.port.js';
import { ChatRagService } from '../rag/services/chat-rag.service.js';
import { ChatContextResolver } from '../rag/services/chat-context-resolver.service.js';
import type { QuestionEvidenceResult } from '../rag/models/question-evidence.model.js';
import type { FlashcardEvidenceResult } from '../rag/models/flashcard-evidence.model.js';
import { ChatVisualContextService } from '../rag/services/chat-visual-context.service.js';
import { PrismaChatVisualContextRepository } from '../rag/repositories/prisma-chat-visual-context.repository.js';
import { env } from '../../../config/env.js';
import { prisma } from '../../../lib/prisma.js';
import { withTransientRetry } from '../transient-retry.js';
import { isFollowUp, isWithinTheme, noTheme, offTopicReply, type ChatThemePort, type OffTopicPolicy } from './chat-theme.js';
import type { ChatTopicClassifierPort } from './chat-topic-classifier.js';
import { ChatQuestionContextService } from './chat-question-context.service.js';
import { PrismaChatQuestionContextRepository } from '../repositories/prisma-chat-question-context.repository.js';
import { logGuardrail } from '../guardrails/guardrail-log.js';
import { stripMarkdownImages } from '../guardrails/output-guard.js';
import { contextTurns } from '../guardrails/safe-history.js';
import { ChatGuardrails, INJECTION_BLOCKED_REPLY, OUTPUT_BLOCKED_REPLY, RETRIEVAL_FAILED_NOTICE, type GuardrailBlock } from '../guardrails/chat-guardrails.js';

// Mesmo teto do histórico em Redis (CHAT_HISTORY_MAX): janela maior que o armazenado, nunca deslizante por requisição.
const MAX_HISTORY_MESSAGES = env.CHAT_HISTORY_MAX;

export type SendChatMessageInput = ChatScope & {
  requestId?: string;
  message: string;
  questionContext: AuthorizedQuestionContext | null;
  contextAttachment?: ChatContextAttachment | null;
  questionEvidence?: QuestionEvidenceResult | null;
  flashcardEvidence?: FlashcardEvidenceResult | null;
  historyLimit?: number;
  imageAttachmentIds?: string[];
};

// Distingue "monitor sem nenhum material" de "falha ao consultar o material".
export type ChatMaterialPresencePort = { monitorHasMaterial(monitorId: string, subjectId: string): Promise<boolean> };
const alwaysHasMaterial: ChatMaterialPresencePort = { monitorHasMaterial: async () => true };

// Espelha o criterio da busca (knowledge-retrieval.repository.ts): chunk READY com embedding, da geracao ativa,
// no monitor+disciplina. Ignora o status do documento (um FAILED/NEEDS_OCR com chunk READY e buscavel).
export function createPrismaMaterialPresence(): ChatMaterialPresencePort {
  return {
    monitorHasMaterial: async (monitorId, subjectId) => {
      const rows = await prisma.$queryRaw<Array<{ found: number }>>`
        SELECT 1 AS found
        FROM document_chunks dc
        JOIN monitor_documents d ON d.id = dc.document_id
        WHERE dc.monitor_id = ${monitorId}::uuid
          AND dc.subject_id = ${subjectId}::uuid
          AND dc.status = 'READY'::"ChunkStatus"
          AND dc.embedding IS NOT NULL
          AND ((d.active_generation_id IS NULL AND dc.generation_id IS NULL) OR dc.generation_id = d.active_generation_id)
          AND (d.active_generation_id IS NULL OR dc.embedding_model = ${env.OPENROUTER_EMBEDDING_MODEL})
        LIMIT 1`;
      return rows.length > 0;
    },
  };
}

export type SendChatMessageResult = {
  studentMessage: ChatHistoryMessage;
  assistantMessage: ChatHistoryMessage;
  observability: {
    historyCount: number;
    ragUsed: boolean;
    citationCount: number;
    candidateCount: number;
    selectedCount: number;
    retrievalDurationMs: number;
    retrievalScoreAverage: number | null;
    retrievalSignal: 'strong' | 'moderate' | 'weak' | 'none';
    contextChars: number;
    visualImageCount: number;
    /** Bloqueio dos guardrails nesta mensagem (null = resposta normal). Nunca leva texto. */
    guardrail?: { blocked: GuardrailBlock['layer'] | null; rule: string | null; lexicalMs: number; classifierUsed: boolean };
  };
};

export class ChatService {
  constructor(
    private readonly history: ChatHistoryPort,
    private readonly generation: ChatGenerationPort,
    private readonly rag: ChatRagService,
    private readonly contextResolver = new ChatContextResolver(),
    private readonly visualContextResolver = createVisualContextResolver(),
    private readonly questionContextHydrator = createQuestionContextHydrator(),
    private readonly materialPresence: ChatMaterialPresencePort = alwaysHasMaterial,
    private readonly themeProvider: ChatThemePort = noTheme,
    private readonly offTopicPolicy: OffTopicPolicy = 'redirect',
    private readonly topicClassifier: ChatTopicClassifierPort | null = null,
    private readonly guardrails: ChatGuardrails = new ChatGuardrails({ canary: 'mm-guardrail-default-canary' }),
  ) {}

  async listMessages(scope: ChatScope) {
    const historyScope: ChatHistoryScope = {
      studentId: scope.studentId,
      monitorId: scope.monitorId,
      subjectId: scope.subjectId,
    };
    return this.history.list(historyScope);
  }

  async clearMessages(scope: ChatScope) {
    const historyScope: ChatHistoryScope = {
      studentId: scope.studentId,
      monitorId: scope.monitorId,
      subjectId: scope.subjectId,
    };
    await this.history.clear(historyScope);
  }

  async sendMessage(input: SendChatMessageInput): Promise<SendChatMessageResult> {
    // G1: Unicode normalizado (NFKC), sem invisíveis/controle, limite de tamanho; é esta versão que vai ao modelo e ao histórico.
    const content = this.guardrails.prepareInput(input.message, input.requestId);
    if (!content) throw new Error('CHAT_MESSAGE_REQUIRED');

    const scope: ChatHistoryScope = {
      studentId: input.studentId,
      monitorId: input.monitorId,
      subjectId: input.subjectId,
    };
    const blockScope = { monitorId: input.monitorId, studentId: input.studentId };
    // G1 camada 1: regras léxicas, antes de qualquer chamada paga (busca, classificador, modelo).
    const lexical = this.guardrails.detect(content);
    if (lexical.blocked && this.guardrails.onInjection(blockScope, { layer: 'lexical', rule: lexical.rule ?? 'lexical' }, input.requestId)) {
      return blockedResult(content, INJECTION_BLOCKED_REPLY, { blocked: 'lexical', rule: lexical.rule, lexicalMs: lexical.latencyMs, classifierUsed: false });
    }
    // Turnos redirecionados/bloqueados não voltam como contexto (bola de neve fora do tema, QA hmg 00064): só o histórico de estudo vale.
    const previousHistory = contextTurns(await this.history.list(scope));
    const history = previousHistory.slice(-normalizeHistoryLimit(input.historyLimit));
    const explicitAttachment = input.contextAttachment ?? questionAttachment(input.questionContext);
    const normalizedMessage = normalizeStudyMessage(content);
    const asksForMaterial = Boolean(explicitAttachment || input.imageAttachmentIds?.length || asksStudyQuestion(content, normalizedMessage));
    const followUp = history.length > 0 && isFollowUp(content); // 'dá um exemplo', 'explique melhor', 'e a próxima?': o assunto vem da conversa
    const studyHistory = asksForMaterial || refersToPreviousQuestion(normalizedMessage) || followUp ? history : [];
    const resolvedContext = await this.contextResolver.resolve({
      monitorId: input.monitorId,
      subjectId: input.subjectId,
      explicitAttachment,
      history: studyHistory,
    });
    console.log('[chat.service.ts] [Chat] Contexto de anexo resolvido', {
      event: 'chat.context_attachment_resolved',
      requestId: input.requestId ?? null,
      contextType: resolvedContext?.type ?? null,
      contextId: resolvedContext?.id ?? null,
      inherited: !input.contextAttachment && !input.questionContext && Boolean(resolvedContext),
    });
    let questionContext = input.questionContext;
    if (!questionContext && resolvedContext?.type === 'QUESTION') {
      const previousQuestionContext = [...history].reverse().find((message) => (
        message.role === 'student'
        && (message.questionContext?.questionId === resolvedContext.id || message.contextAttachment?.id === resolvedContext.id)
      ))?.questionContext;
      questionContext = await this.questionContextHydrator.load({
        questionId: resolvedContext.id,
        attemptId: resolvedContext.attemptId,
        number: previousQuestionContext?.number,
        topicId: previousQuestionContext?.topicId,
        selectedOption: previousQuestionContext?.selectedOption,
        scope: { studentId: input.studentId, teacherId: input.teacherId, monitorId: input.monitorId, subjectId: input.subjectId },
      });
      if (!questionContext) throw new Error('CHAT_QUESTION_CONTEXT_UNAVAILABLE');
      console.log('[chat.service.ts] [Chat] Contexto oficial da questão recarregado', {
        event: 'chat.question_context_reloaded', requestId: input.requestId ?? null,
        questionId: questionContext.questionId, sourceDocumentId: questionContext.sourceDocumentId ?? null,
        hasStatement: Boolean(questionContext.statement), alternativeCount: questionContext.options.length,
      });
    }
    const rag = await this.rag.enrich({
      message: content,
      requestId: input.requestId,
      history: studyHistory,
      questionContext,
      studentId: input.studentId,
      teacherId: input.teacherId,
      monitorId: input.monitorId,
      subjectId: input.subjectId,
      topicId: questionContext?.topicId ?? null,
      questionDocumentId: questionContext?.sourceDocumentId ?? null,
      questionBlockId: questionContext?.sourceBlockId ?? null,
      questionId: resolvedContext?.type === 'QUESTION' ? resolvedContext.id : null,
      flashcardId: resolvedContext?.type === 'FLASHCARD' ? resolvedContext.id : null,
      questionEvidence: input.questionEvidence ?? null,
      flashcardEvidence: input.flashcardEvidence ?? null,
    });
    // Material OBRIGATÓRIO: anexo/questão/flashcard/imagem ou pedido que cita o material explicitamente. Dúvida de estudo comum não é obrigatória.
    const hardMaterial = Boolean(resolvedContext) || Boolean(explicitAttachment) || Boolean(input.imageAttachmentIds?.length) || mentionsMaterial(normalizedMessage);
    if (!rag.result.used) {
      // Busca que FALHOU (erro, pooler, indisponível) numa dúvida comum: segue sem material (prompt novo) em vez de bloquear com 503. Sem trecho correspondente mantém o bloqueio de antes.
      const failedOpen = rag.result.retrievalFailed === true && !hardMaterial;
      const materialRequired = failedOpen ? false : (asksForMaterial || Boolean(resolvedContext));
      if (failedOpen) console.log('[chat.service.ts] [Chat] Busca indisponível; respondendo sem material', { event: 'chat.retrieval_fail_open', metric: 'chat_retrieval_fail_open', count: 1, requestId: input.requestId ?? null });
      console.log('[chat.service.ts] [Chat] Material indisponível no contexto', {
        event: 'chat.material_unavailable',
        requestId: input.requestId ?? null,
        responseBlocked: materialRequired,
      });
      if (materialRequired) {
        let hasMaterial = true;
        try {
          hasMaterial = await this.materialPresence.monitorHasMaterial(input.monitorId, input.subjectId);
        } catch (error) {
          console.warn('[chat.service.ts] [Chat] Falha ao verificar se o monitor tem material', {
            event: 'chat.material_presence_check_failed', requestId: input.requestId ?? null,
            errorType: error instanceof Error ? error.name : 'UnknownError',
          });
        }
        throw new Error(hasMaterial ? 'CHAT_MATERIAL_UNAVAILABLE' : 'CHAT_MATERIAL_EMPTY');
      }
    }
    const visualContext = await this.visualContextResolver.resolveVisualContext({
      scope: { studentId: input.studentId, teacherId: input.teacherId, monitorId: input.monitorId, subjectId: input.subjectId },
      currentQuestionId: resolvedContext?.type === 'QUESTION' ? resolvedContext.id : null,
      resolvedAttachment: resolvedContext,
      studentImageIds: resolveStudentImageIds(input.imageAttachmentIds, studyHistory, resolvedContext),
      rag: rag.result,
    });
    console.log('[chat.service.ts] [Chat] Contexto visual resolvido', {
      event: 'chat.visual_context_resolved', requestId: input.requestId ?? null,
      selectedCount: visualContext.images.length,
      contextManifest: visualContext.contextManifest,
    });
    const studentMessage: ChatHistoryMessage = {
      id: randomUUID(),
      role: 'student',
      content,
      createdAt: new Date().toISOString(),
      questionContext: questionContext
        ? {
            questionId: questionContext.questionId,
            questionAttemptId: questionContext.questionAttemptId ?? null,
            monitorId: questionContext.monitorId,
            subjectId: questionContext.subjectId,
            topicId: questionContext.topicId ?? null,
            number: questionContext.number ?? null,
            selectedOption: questionContext.selectedOption ?? null,
          }
        : null,
      contextAttachment: resolvedContext,
      imageAttachmentIds: resolveStudentImageIds(input.imageAttachmentIds, studyHistory, resolvedContext),
    };

    // O RAG devolve trechos para QUALQUER pergunta (used=true) e a pontuação não separa tema de fora do tema: medido no hmg (00056), perguntas fora do tema
    // tiveram scoreMax de 0,026 a 0,23 (a consulta carrega o tópico do monitor). Por isso o score NÃO decide se pula a checagem: só decide o desempate
    // quando o classificador falha. A checagem (atalho lexical → classificador) roda sempre que o pedido não exige material.
    const weakEvidence = rag.result.used && rag.result.metrics.scoreMax !== null && rag.result.metrics.scoreMax !== undefined && rag.result.metrics.scoreMax < env.CHAT_OFF_TOPIC_WEAK_SCORE_MAX;
    const strongEvidence = rag.result.used && !weakEvidence && rag.result.metrics.scoreMax !== null && rag.result.metrics.scoreMax !== undefined && rag.result.metrics.scoreMax >= env.CHAT_OFF_TOPIC_STRONG_SCORE_MIN;
    // G1 camada 2: o classificador de tema também devolve INJECAO (mesma chamada). Mensagem suspeita passa por ele mesmo se o atalho de tema deixaria passar.
    const screening = await this.screen(input, content, { hasHistory: history.length > 0, strongEvidence, hardMaterial, suspicious: lexical.suspicious });
    if (screening.injection && this.guardrails.onInjection(blockScope, { layer: 'classifier', rule: 'classifier_injection' }, input.requestId)) {
      return blockedResult(content, INJECTION_BLOCKED_REPLY, { blocked: 'classifier', rule: 'classifier_injection', lexicalMs: lexical.latencyMs, classifierUsed: true });
    }
    const offTopicText = screening.offTopicText;
    if (offTopicText) console.log('[chat.service.ts] [Chat] Pergunta fora do tema redirecionada sem chamar o modelo', { event: 'chat.off_topic_redirect', requestId: input.requestId ?? null, messageChars: content.length });
    // Acompanhamento com evidência fraca: a evidência é ruído (ex.: outra questão); o assunto está na conversa, então vai o histórico e não o trecho.
    const useEvidence = rag.result.used && !(followUp && weakEvidence);
    let generated: { content: string };
    try {
      generated = offTopicText !== null ? { content: offTopicText } : await this.generation.generate({
        requestId: input.requestId,
        message: content,
        history: useEvidence || followUp ? history : [],
        questionContext,
        ragContext: useEvidence ? rag.context : undefined,
        visualContext,
        studentId: input.studentId,
        teacherId: input.teacherId,
        monitorId: input.monitorId,
        subjectId: input.subjectId,
      });
    } catch (error) {
      // Como antes: falha da geração mantém a pergunta (já aprovada pela entrada) para o aluno reenviar; sem resposta do assistente.
      await this.history.append(scope, studentMessage);
      throw error;
    }
    // G4: a resposta só vai ao aluno e ao histórico depois de passar pela checagem de saída. Bloqueada → resposta padrão, fora do histórico.
    if (offTopicText === null) {
      const allowedText = [content, rag.context, questionContext?.statement ?? ''].join('\n');
      const verdict = this.guardrails.checkOutput(generated.content, allowedText, input.requestId);
      if (verdict.blocked) {
        return blockedResult(content, OUTPUT_BLOCKED_REPLY, { blocked: 'output', rule: verdict.reason, lexicalMs: lexical.latencyMs, classifierUsed: screening.classifierUsed });
      }
    }
    // G6: busca falhou e seguimos sem material (fail-open): a resposta avisa.
    const retrievalFailedOpen = offTopicText === null && !rag.result.used && rag.result.retrievalFailed === true;
    const assistantMessage: ChatHistoryMessage = {
      id: randomUUID(),
      role: 'assistant',
      content: retrievalFailedOpen ? `${stripMarkdownImages(generated.content)}\n\n${RETRIEVAL_FAILED_NOTICE}` : stripMarkdownImages(generated.content),
      createdAt: new Date().toISOString(),
    };
    // G5: o histórico só guarda a mensagem normalizada do aluno e a resposta aprovada (nunca o contexto RAG nem bloqueios).
    // Redirecionamento fora do tema: o par fica gravado para a tela e a métrica, marcado para nunca voltar como contexto.
    if (offTopicText !== null) { studentMessage.excludedFromContext = true; assistantMessage.excludedFromContext = true; }
    await this.history.append(scope, studentMessage);
    await this.history.append(scope, assistantMessage);

    const scoreAverage = rag.result.metrics.scoreAverage ?? null;
    const retrievalSignal = getRetrievalSignal({
      used: rag.result.used,
      selectedCount: rag.result.metrics.selectedCount,
      scoreAverage,
    });

    console.log('[chat.service.ts] [Chat] Sinal de qualidade da recuperação', {
      event: 'chat.rag_quality_signal',
      requestId: input.requestId ?? null,
      historyCount: history.length,
      ragUsed: rag.result.used,
      citationCount: rag.result.citations.length,
      candidateCount: rag.result.metrics.candidateCount,
      selectedCount: rag.result.metrics.selectedCount,
      scoreAverage,
      retrievalSignal,
      contextChars: rag.context.length,
      visualImageCount: visualContext.images.length,
      responseChars: assistantMessage.content.length,
    });

    return {
      studentMessage,
      assistantMessage,
      observability: {
        historyCount: history.length,
        ragUsed: rag.result.used,
        citationCount: rag.result.citations.length,
        candidateCount: rag.result.metrics.candidateCount,
        selectedCount: rag.result.metrics.selectedCount,
        retrievalDurationMs: rag.result.metrics.durationMs,
        retrievalScoreAverage: scoreAverage,
        retrievalSignal,
        contextChars: rag.context.length,
        visualImageCount: visualContext.images.length,
        guardrail: { blocked: null, rule: null, lexicalMs: lexical.latencyMs, classifierUsed: screening.classifierUsed },
      },
    };
  }

  /**
   * Classificador único (tema + injeção). Roda quando: (a) o pedido não exige material, a política é 'redirect' e o atalho lexical de tema
   * não casou (como antes); ou (b) a mensagem tem sinal fraco de injeção. No caso (b) só o rótulo INJECAO é usado se o tema já casou.
   */
  private async screen(input: SendChatMessageInput, content: string, opts: { hasHistory: boolean; strongEvidence: boolean; hardMaterial: boolean; suspicious: boolean }): Promise<{ offTopicText: string | null; injection: boolean; classifierUsed: boolean }> {
    const topicCheck = !opts.hardMaterial && this.offTopicPolicy === 'redirect';
    if (!opts.suspicious) {
      if (!topicCheck) return { offTopicText: null, injection: false, classifierUsed: false };
      const redirect = await this.offTopicRedirect(input, content, opts.hasHistory, opts.strongEvidence);
      return { offTopicText: redirect.text, injection: redirect.injection, classifierUsed: redirect.classifierUsed };
    }
    if (!this.topicClassifier) return { offTopicText: null, injection: false, classifierUsed: false };
    let theme: Awaited<ReturnType<ChatThemePort['getTheme']>> = null;
    try { theme = await this.themeProvider.getTheme(input.monitorId, input.subjectId); } catch { theme = null; }
    const lexicallyWithin = theme ? isWithinTheme(content, theme, { hasHistory: opts.hasHistory }) : true;
    const classifier = this.topicClassifier;
    try {
      const result = await withTransientRetry(() => classifier.classify({ monitorName: theme?.monitorName ?? 'Monitor de estudos', subjects: theme?.subjects ?? [], message: content }));
      console.log('[chat.service.ts] [Chat] Classificador de tema', { event: 'chat.topic_classifier', requestId: input.requestId ?? null, decision: result.injection ? 'INJECAO' : result.within ? 'SIM' : 'NAO', reason: 'suspicious', model: result.model, promptTokens: result.promptTokens, completionTokens: result.completionTokens, estimatedCostUsd: Number(result.estimatedCostUsd.toFixed(8)), latencyMs: result.latencyMs });
      // INJECAO só bloqueia quando a mensagem não casou com o tema do monitor. Casou (pedido de estudo com "ignore o item b", "instruções da redação"):
      // segue para o modelo com o system endurecido e a checagem de saída; o sinal fica na métrica. Medido no eval real: o nano oscila nesses casos.
      if (result.injection && !lexicallyWithin) return { offTopicText: null, injection: true, classifierUsed: true };
      if (result.injection) logGuardrail('chat.guardrail_flagged', { metric: 'chat_injection_flagged', layer: 'classifier', requestId: input.requestId ?? null });
      const redirect = topicCheck && theme && !lexicallyWithin && !result.within;
      return { offTopicText: redirect && theme ? offTopicReply(theme) : null, injection: false, classifierUsed: true };
    } catch (error) {
      console.warn('[chat.service.ts] [Chat] Falha no classificador (mensagem suspeita); seguindo sem bloqueio', { event: 'chat.topic_check_failed', requestId: input.requestId ?? null, errorType: error instanceof Error ? error.name : 'UnknownError', reason: 'suspicious' });
      return { offTopicText: null, injection: false, classifierUsed: true };
    }
  }

  /**
   * Texto do redirecionamento quando a pergunta é de outro assunto; `null` deixa passar. Ordem: atalho lexical (sim) → classificador barato.
   * Se o classificador falhar (timeout/erro) o desempate é lexical + evidência: sem atalho lexical e sem evidência FORTE do material, redireciona
   * (antes liberava tudo e vazava); com evidência forte, passa (não redireciona pergunta legítima por falha do classificador).
   */
  private async offTopicRedirect(input: SendChatMessageInput, content: string, hasHistory: boolean, strongEvidence: boolean): Promise<{ text: string | null; injection: boolean; classifierUsed: boolean }> {
    const pass = { text: null, injection: false, classifierUsed: false };
    let theme: Awaited<ReturnType<ChatThemePort['getTheme']>> = null;
    try {
      theme = await this.themeProvider.getTheme(input.monitorId, input.subjectId);
      if (!theme) return pass;
      if (isWithinTheme(content, theme, { hasHistory })) return pass; // casou com o tema: passa sem classificador
      if (!this.topicClassifier) return pass; // sem classificador configurado a lista lexical nunca bloqueia
      const classifier = this.topicClassifier; const subjectsForClassifier = theme;
      const result = await withTransientRetry(() => classifier.classify({ monitorName: subjectsForClassifier.monitorName, subjects: subjectsForClassifier.subjects, message: content }));
      console.log('[chat.service.ts] [Chat] Classificador de tema', { event: 'chat.topic_classifier', requestId: input.requestId ?? null, decision: result.within ? 'SIM' : 'NAO', model: result.model, promptTokens: result.promptTokens, completionTokens: result.completionTokens, estimatedCostUsd: Number(result.estimatedCostUsd.toFixed(8)), latencyMs: result.latencyMs });
      if (result.injection) return { text: null, injection: true, classifierUsed: true };
      return { text: result.within ? null : offTopicReply(theme), injection: false, classifierUsed: true };
    } catch (error) {
      const tiebreak = theme && !strongEvidence ? 'REDIRECT' : 'PASS';
      console.warn('[chat.service.ts] [Chat] Falha na checagem de tema; desempate lexical/evidência', { event: 'chat.topic_check_failed', requestId: input.requestId ?? null, errorType: error instanceof Error ? error.name : 'UnknownError', errorCode: (error as { code?: unknown } | null)?.code ?? null, tiebreak });
      return { text: tiebreak === 'REDIRECT' && theme ? offTopicReply(theme) : null, injection: false, classifierUsed: Boolean(theme && this.topicClassifier) };
    }
  }
}

/** Resposta padrão de bloqueio: não chama o modelo, não grava histórico, não leva texto do aluno para log. */
function blockedResult(content: string, reply: string, guardrail: NonNullable<SendChatMessageResult['observability']['guardrail']>): SendChatMessageResult {
  const now = new Date().toISOString();
  return {
    studentMessage: { id: randomUUID(), role: 'student', content, createdAt: now },
    assistantMessage: { id: randomUUID(), role: 'assistant', content: reply, createdAt: now },
    observability: {
      historyCount: 0, ragUsed: false, citationCount: 0, candidateCount: 0, selectedCount: 0, retrievalDurationMs: 0,
      retrievalScoreAverage: null, retrievalSignal: 'none', contextChars: 0, visualImageCount: 0, guardrail,
    },
  };
}

/** Pedido que cita o material explicitamente (apostila, gabarito, enunciado, flashcard, capítulo, 'o material'): sem material não dá para responder. */
export function mentionsMaterial(normalized: string) {
  return /\b(?:material|apostilas?|gabaritos?|enunciados?|flashcards?|capitulos?)\b/u.test(normalized);
}

function normalizeStudyMessage(message: string) {
  return message.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function asksStudyQuestion(message: string, normalized: string) {
  // Em caso de dúvida, deixamos a resposta limitada ao que o prompt recebeu.
  const material = /\b(?:material|apostilas?|gabaritos?|enunciados?|flashcards?|exercicios?|formulas?|capitulos?)\b/u;
  const calculation = /\b(?:calcule|resolva|demonstre|simplifique|como (?:calcular|resolver|demonstrar|simplificar)) \S/u;
  if (material.test(normalized) || calculation.test(normalized) || isArithmeticQuestion(message)) return true;

  const conceptPrompts = normalized.matchAll(/\b(?:o que (?:e|sao)|qual (?:e )?a definicao de|explique|explicar|resuma|resumir|defina|definir) /gu);
  const unclearOrMeta = /^(?:isso|isto|melhor|mais|novamente|(?:esta|essa) parte|o que voce|como voce|suas?|(?:o |a )?(?:meu ?monitor(?:ia)?|chat|assistente))\b/u;
  for (const match of conceptPrompts) {
    const topic = normalized.slice(match.index + match[0].length);
    if (topic && !unclearOrMeta.test(topic)) return true;
  }
  return false;
}

function isArithmeticQuestion(message: string) {
  const expression = /\d+(?:[.,]\d+)?(?:\s*[-+−–×x*/÷]\s*\d+(?:[.,]\d+)?)+/giu;
  const calculationPrompt = /\b(?:quanto (?:e|da|vale|fica)|qual (?:e )?o resultado de)$/u;
  const standalone = message.replace(/[.!?]+$/u, '').trim();
  const dateLike = /^\d{1,2}[-/–]\d{1,2}(?:[-/–]\d{2,4})?$/u;
  const phoneLike = /^\d{4,9}[-–]\d{4}$/u;

  for (const match of message.matchAll(expression)) {
    const beforeExpression = normalizeStudyMessage(message.slice(0, match.index));
    if (calculationPrompt.test(beforeExpression)) return true;
    if (match[0] === standalone && !dateLike.test(standalone) && !phoneLike.test(standalone)) return true;
  }
  return false;
}

function refersToPreviousQuestion(normalized: string) {
  return /^(?:e )?(?:por que|como assim|explique melhor|agora|(?:ess[ae]|est[ae]|aquel[ae]) (?:parte|questao|alternativa)|(?:o que e )?(?:isso|isto))(?: |$)/u.test(normalized);
}

function createVisualContextResolver() {
  if (!env.DOCUMENT_VISUAL_ASSETS_ENABLED && !env.CHAT_IMAGE_INPUT_ENABLED) {
    return new ChatVisualContextService({
      async questionAssets() { return []; },
      async knowledgeAssets() { return []; },
      async studentAssets() { return []; },
    });
  }
  return new ChatVisualContextService(new PrismaChatVisualContextRepository());
}

function createQuestionContextHydrator() {
  return new ChatQuestionContextService(new PrismaChatQuestionContextRepository(prisma));
}

function resolveStudentImageIds(
  explicitIds: string[] | undefined,
  history: ChatHistoryMessage[],
  resolvedContext: Awaited<ReturnType<ChatContextResolver['resolve']>>,
) {
  if (explicitIds?.length) return explicitIds.slice(0, 1);
  const latestImageMessage = [...history].reverse().find((message) => message.role === 'student' && message.imageAttachmentIds?.length);
  if (!latestImageMessage) return [];
  const oldAttachment = latestImageMessage.contextAttachment;
  if (oldAttachment?.type === 'QUESTION' && (resolvedContext?.type !== 'QUESTION' || oldAttachment.id !== resolvedContext.id)) return [];
  if (resolvedContext?.type === 'QUESTION' && oldAttachment?.type !== 'QUESTION') return [];
  return latestImageMessage.imageAttachmentIds!.slice(0, 1);
}

function questionAttachment(questionContext: AuthorizedQuestionContext | null): ChatContextAttachment | null {
  if (!questionContext) return null;
  return {
    type: 'QUESTION',
    id: questionContext.questionId,
    attemptId: questionContext.questionAttemptId ?? null,
    monitorId: questionContext.monitorId,
    subjectId: questionContext.subjectId,
  };
}

function getRetrievalSignal(input: {
  used: boolean;
  selectedCount: number;
  scoreAverage: number | null;
}): 'strong' | 'moderate' | 'weak' | 'none' {
  if (!input.used || input.selectedCount === 0) return 'none';
  if (input.scoreAverage !== null && input.scoreAverage >= 0.65) return 'strong';
  if (input.scoreAverage !== null && input.scoreAverage >= 0.4) return 'moderate';
  return 'weak';
}

function normalizeHistoryLimit(value?: number) {
  if (!Number.isFinite(value)) return MAX_HISTORY_MESSAGES;
  return Math.min(Math.max(Math.floor(value as number), 1), MAX_HISTORY_MESSAGES);
}
