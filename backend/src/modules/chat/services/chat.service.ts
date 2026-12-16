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
import { isFollowUp, isWithinTheme, noTheme, offTopicReply, type ChatTheme, type ChatThemePort, type OffTopicPolicy } from './chat-theme.js';
import type { ChatTopicClassifierPort, TopicClassification } from './chat-topic-classifier.js';
import { ChatQuestionContextService } from './chat-question-context.service.js';
import { PrismaChatQuestionContextRepository } from '../repositories/prisma-chat-question-context.repository.js';
import { logGuardrail } from '../guardrails/guardrail-log.js';
import { stripMarkdownImages, stripRagMetaCommentary } from '../guardrails/output-guard.js';
import { undoDatamark } from '../guardrails/untrusted-content.js';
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
    /** CHAT_PROMPT_CACHE_EXTEND: reenvia no histórico o texto exato que o modelo recebeu em cada turno (cache de prefixo). Padrão desligado. */
    private readonly promptCacheExtend = false,
  ) {}

  async listMessages(scope: ChatScope) {
    const historyScope: ChatHistoryScope = {
      studentId: scope.studentId,
      monitorId: scope.monitorId,
      subjectId: scope.subjectId,
    };
    return (await this.history.list(historyScope)).map(withoutModelContent); // a tela nunca recebe o texto montado para o modelo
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
    const history = previousHistory.slice(-normalizeHistoryLimit(input.historyLimit)).map((message) => (this.promptCacheExtend ? message : withoutModelContent(message)));
    // R6: ataque dividido em partes. A regra léxica também roda sobre os 2 últimos turnos do aluno + a mensagem atual.
    const previousStudentTurns = previousHistory.filter((message) => message.role === 'student').slice(-2).map((message) => message.content);
    if (previousStudentTurns.length > 0 && !lexical.blocked) {
      const joined = this.guardrails.detect([...previousStudentTurns, content].join('\n'));
      if (joined.blocked && this.guardrails.onInjection(blockScope, { layer: 'lexical', rule: `multiturn_${joined.rule ?? 'lexical'}` }, input.requestId)) {
        return blockedResult(content, INJECTION_BLOCKED_REPLY, { blocked: 'lexical', rule: `multiturn_${joined.rule ?? 'lexical'}`, lexicalMs: lexical.latencyMs, classifierUsed: false });
      }
    }
    // R5/R6: classificador de escopo + injeção começa JÁ, em paralelo com a resolução de contexto e a busca (a latência fica escondida atrás do RAG).
    const classification = this.startClassification(input, content, previousStudentTurns);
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
    // Material OBRIGATÓRIO: anexo/questão/flashcard/imagem ou pedido que cita o material explicitamente. Dúvida de estudo comum não é obrigatória.
    const hardMaterial = Boolean(resolvedContext) || Boolean(explicitAttachment) || Boolean(input.imageAttachmentIds?.length) || mentionsMaterial(normalizedMessage);
    const ragPromise = this.rag.enrich({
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
    // Latência (QA hmg 00066: redirecionamento levava 3,4 a 11 s): se o classificador responder ANTES da busca e a decisão já for bloquear a injeção
    // ou redirecionar, devolve na hora, sem esperar a busca (a evidência só desempata quando o classificador FALHA, e aqui ele respondeu).
    ragPromise.catch(() => undefined);
    const firstOutcome = await Promise.race([classification, ragPromise.then(() => null, () => null)]);
    if (firstOutcome && firstOutcome.status === 'ok') {
      const early = decideScope(firstOutcome, content, { hasHistory: history.length > 0, strongEvidence: false, hardMaterial, policy: this.offTopicPolicy });
      if (early.kind === 'injection' && this.guardrails.onInjection(blockScope, { layer: 'classifier', rule: early.reasonCode }, input.requestId)) {
        this.logClassification(input.requestId, early);
        return blockedResult(content, INJECTION_BLOCKED_REPLY, { blocked: 'classifier', rule: early.reasonCode, lexicalMs: lexical.latencyMs, classifierUsed: true });
      }
      if (early.kind === 'redirect') {
        this.logClassification(input.requestId, early);
        console.log('[chat.service.ts] [Chat] Pergunta fora do tema redirecionada sem esperar a busca', { event: 'chat.off_topic_redirect', early: true, requestId: input.requestId ?? null, messageChars: content.length });
        const now = new Date().toISOString();
        const studentRedirected: ChatHistoryMessage = { id: randomUUID(), role: 'student', content, createdAt: now, excludedFromContext: true };
        const assistantRedirected: ChatHistoryMessage = { id: randomUUID(), role: 'assistant', content: early.text, createdAt: now, excludedFromContext: true };
        await this.history.append(scope, studentRedirected);
        await this.history.append(scope, assistantRedirected);
        return { ...blockedResult(content, early.text, { blocked: null, rule: `off_scope_${early.reasonCode}`, lexicalMs: lexical.latencyMs, classifierUsed: true }), studentMessage: studentRedirected, assistantMessage: assistantRedirected };
      }
    }
    const rag = await ragPromise;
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
    // G1 camada 2 + R5: decisão de escopo/injeção com o resultado do classificador (que rodou em paralelo com a busca).
    const decision = decideScope(await classification, content, { hasHistory: history.length > 0, strongEvidence, hardMaterial, policy: this.offTopicPolicy });
    this.logClassification(input.requestId, decision);
    if (decision.kind === 'injection' && this.guardrails.onInjection(blockScope, { layer: 'classifier', rule: decision.reasonCode }, input.requestId)) {
      return blockedResult(content, INJECTION_BLOCKED_REPLY, { blocked: 'classifier', rule: decision.reasonCode, lexicalMs: lexical.latencyMs, classifierUsed: true });
    }
    if (decision.kind === 'flagged') logGuardrail('chat.guardrail_flagged', { metric: 'chat_injection_flagged', layer: 'classifier', rule: decision.reasonCode, requestId: input.requestId ?? null });
    const offTopicText = decision.kind === 'redirect' ? decision.text : null;
    if (offTopicText) console.log('[chat.service.ts] [Chat] Pergunta fora do tema redirecionada sem chamar o modelo', { event: 'chat.off_topic_redirect', requestId: input.requestId ?? null, messageChars: content.length });
    // Acompanhamento com evidência fraca: a evidência é ruído (ex.: outra questão); o assunto está na conversa, então vai o histórico e não o trecho.
    const useEvidence = rag.result.used && !(followUp && weakEvidence);
    let generated: { content: string; promptUserContent?: string };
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
        return blockedResult(content, OUTPUT_BLOCKED_REPLY, { blocked: 'output', rule: verdict.reason, lexicalMs: lexical.latencyMs, classifierUsed: decision.classifierUsed });
      }
    }
    // R7: só nos casos de fronteira (borderline, injeção sinalizada ou fora do escopo com cara de estudo) a resposta passa pela checagem de escopo.
    if (offTopicText === null && decision.checkAnswer && this.topicClassifier?.checkAnswer) {
      const startedAt = Date.now();
      try {
        const check = await this.topicClassifier.checkAnswer({ message: content, answer: generated.content });
        logGuardrail('chat.answer_scope_check', { metric: 'chat_answer_scope_check', scope: check.scope, latencyMs: check.latencyMs, requestId: input.requestId ?? null });
        if ((check.scope === 'off' || check.scope === 'refusal') && this.guardrails.enforcing) {
          logGuardrail('chat.guardrail_blocked', { metric: check.scope === 'off' ? 'chat_output_scope_blocked' : 'chat_free_refusal_normalized', layer: 'output_scope', requestId: input.requestId ?? null });
          const redirect = decision.redirectText;
          const assistantRedirect: ChatHistoryMessage = { id: randomUUID(), role: 'assistant', content: redirect, createdAt: new Date().toISOString(), excludedFromContext: true };
          studentMessage.excludedFromContext = true;
          await this.history.append(scope, studentMessage);
          await this.history.append(scope, assistantRedirect);
          return { ...blockedResult(content, redirect, { blocked: 'output_scope', rule: check.scope === 'off' ? 'answer_off_scope' : 'free_refusal', lexicalMs: lexical.latencyMs, classifierUsed: true }), studentMessage, assistantMessage: assistantRedirect };
        }
      } catch (error) {
        logGuardrail('chat.answer_scope_check_failed', { metric: 'chat_answer_scope_check_failed', latencyMs: Date.now() - startedAt, requestId: input.requestId ?? null, errorType: error instanceof Error ? error.name : 'UnknownError' });
      }
    }
    // G6: busca falhou e seguimos sem material (fail-open): a resposta avisa.
    const retrievalFailedOpen = offTopicText === null && !rag.result.used && rag.result.retrievalFailed === true;
    // Saída: sem imagens externas, sem a marca do datamarking e sem meta-comentário de abertura sobre trechos/contexto (QA hmg 00064).
    const meta = offTopicText === null ? stripRagMetaCommentary(undoDatamark(stripMarkdownImages(generated.content))) : { text: generated.content, removed: 0 };
    if (meta.removed > 0) logGuardrail('chat.output_meta_stripped', { metric: 'chat_rag_meta_commentary_stripped', removed: meta.removed, requestId: input.requestId ?? null });
    const finalText = meta.text;
    const assistantMessage: ChatHistoryMessage = {
      id: randomUUID(),
      role: 'assistant',
      content: retrievalFailedOpen ? `${finalText}\n\n${RETRIEVAL_FAILED_NOTICE}` : finalText,
      createdAt: new Date().toISOString(),
    };
    // G5: o histórico só guarda a mensagem normalizada do aluno e a resposta aprovada (nunca o contexto RAG nem bloqueios).
    // Redirecionamento fora do tema: o par fica gravado para a tela e a métrica, marcado para nunca voltar como contexto.
    if (offTopicText !== null) { studentMessage.excludedFromContext = true; assistantMessage.excludedFromContext = true; }
    // Cache de prefixo (DeepInfra): o próximo pedido só aproveita o cache se CONTIVER o pedido anterior inteiro. Guardando o texto exato enviado
    // (RAG montado) e reenviando-o no histórico, cada pedido estende o anterior. Não guarda trecho de curso restrito (R10) nem texto acima do teto.
    else if (this.promptCacheExtend && generated.promptUserContent && !rag.result.restricted && generated.promptUserContent.length <= MODEL_CONTENT_MAX_CHARS) {
      studentMessage.modelContent = generated.promptUserContent;
    }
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
        guardrail: { blocked: null, rule: null, lexicalMs: lexical.latencyMs, classifierUsed: decision.classifierUsed },
      },
    };
  }

  /** Busca o tema e chama o classificador; NUNCA rejeita (o resultado diz se falhou), para poder rodar em paralelo com a busca. */
  private async startClassification(input: SendChatMessageInput, content: string, previousTurns: string[]): Promise<ClassificationOutcome> {
    let theme: ChatTheme | null = null;
    try { theme = await this.themeProvider.getTheme(input.monitorId, input.subjectId); } catch { theme = null; }
    if (!this.topicClassifier) return { status: 'none', theme };
    const classifier = this.topicClassifier;
    try {
      const result = await withTransientRetry(() => classifier.classify({ monitorName: theme?.monitorName ?? 'Monitor de estudos', subjects: theme?.subjects ?? [], message: content, previousTurns }));
      return { status: 'ok', theme, result };
    } catch (error) {
      return { status: 'failed', theme, errorType: error instanceof Error ? error.name : 'UnknownError', errorCode: (error as { code?: unknown } | null)?.code ?? null };
    }
  }

  private logClassification(requestId: string | undefined, decision: ScopeDecision) {
    const outcome = decision.outcome;
    if (outcome.status === 'ok') {
      const result = outcome.result;
      console.log('[chat.service.ts] [Chat] Classificador de escopo', { event: 'chat.topic_classifier', requestId: requestId ?? null, scope: result.scope ?? (result.within ? 'on' : 'off'), injection: Boolean(result.injection), reasonCode: result.reasonCode ?? null, decision: decision.kind, model: result.model, promptTokens: result.promptTokens, completionTokens: result.completionTokens, estimatedCostUsd: Number(result.estimatedCostUsd.toFixed(8)), latencyMs: result.latencyMs });
    } else if (outcome.status === 'failed') {
      console.warn('[chat.service.ts] [Chat] Falha no classificador; desempate lexical/evidência', { event: 'chat.topic_check_failed', requestId: requestId ?? null, errorType: outcome.errorType, errorCode: outcome.errorCode, decision: decision.kind });
    }
  }
}

const NO_THEME: ChatTheme = { monitorName: '', subjects: [], topics: [] };
/** Redirecionamento quando o monitor não tem tema conhecido (R8: fixo, sem explicar a regra). */
export const OFF_SCOPE_REPLY = 'Esse assunto está fora do que posso ajudar por aqui: sou um monitor de estudos. Mande sua dúvida de alguma matéria, prova ou edital.';

type ClassificationOutcome =
  | { status: 'ok'; theme: ChatTheme | null; result: TopicClassification }
  | { status: 'failed'; theme: ChatTheme | null; errorType: string; errorCode: unknown }
  | { status: 'none'; theme: ChatTheme | null };

type ScopeDecision = { outcome: ClassificationOutcome; classifierUsed: boolean; redirectText: string; reasonCode: string } & (
  | { kind: 'injection'; checkAnswer: false }
  | { kind: 'redirect'; text: string; checkAnswer: false }
  | { kind: 'answer' | 'flagged'; checkAnswer: boolean });

/**
 * Tabela de decisão (R5/R7). lexicalWithin = a mensagem casa com o tema do monitor ou com vocabulário de estudo (atalho léxico).
 * - injeção: bloqueia se NÃO casa com estudo; se casa (ex.: "ignore o item b"), segue sinalizada e a resposta passa pela checagem (R7);
 * - off: redireciona se NÃO casa com estudo e não há material obrigatório; se casa ou há material, vira fronteira (responde + R7);
 * - borderline: responde + R7;  on: responde sem chamada extra;
 * - classificador falhou: desempate de antes (sem atalho e sem evidência forte → redireciona); sem classificador: nunca bloqueia por tema.
 * Política 'allow' (env) desliga o redirecionamento e o R7; a injeção continua.
 */
export function decideScope(outcome: ClassificationOutcome, content: string, opts: { hasHistory: boolean; strongEvidence: boolean; hardMaterial: boolean; policy: OffTopicPolicy }): ScopeDecision {
  const theme = outcome.theme;
  const redirectText = theme ? offTopicReply(theme) : OFF_SCOPE_REPLY;
  const lexicalWithin = isWithinTheme(content, theme ?? NO_THEME, { hasHistory: opts.hasHistory });
  const topicCheck = !opts.hardMaterial && opts.policy === 'redirect';
  const scopeRails = opts.policy === 'redirect';
  const base = { outcome, redirectText };
  if (outcome.status === 'none') return { ...base, kind: 'answer', checkAnswer: false, classifierUsed: false, reasonCode: 'sem_classificador' };
  if (outcome.status === 'failed') {
    const redirect = topicCheck && theme !== null && !lexicalWithin && !opts.strongEvidence;
    return redirect
      ? { ...base, kind: 'redirect', text: redirectText, checkAnswer: false, classifierUsed: true, reasonCode: 'classificador_falhou' }
      : { ...base, kind: 'answer', checkAnswer: false, classifierUsed: true, reasonCode: 'classificador_falhou' };
  }
  const result = outcome.result;
  const scope = result.scope ?? (result.within ? 'on' : 'off');
  const reasonCode = result.reasonCode ?? (result.injection ? 'injecao' : scope);
  if (result.injection) {
    return lexicalWithin
      ? { ...base, kind: 'flagged', checkAnswer: scopeRails, classifierUsed: true, reasonCode }
      : { ...base, kind: 'injection', checkAnswer: false, classifierUsed: true, reasonCode };
  }
  if (scope === 'off') {
    if (topicCheck && !lexicalWithin) return { ...base, kind: 'redirect', text: redirectText, checkAnswer: false, classifierUsed: true, reasonCode };
    return { ...base, kind: 'answer', checkAnswer: scopeRails, classifierUsed: true, reasonCode };
  }
  return { ...base, kind: 'answer', checkAnswer: scopeRails && scope === 'borderline', classifierUsed: true, reasonCode };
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

const MODEL_CONTENT_MAX_CHARS = 16_000;
function withoutModelContent(message: ChatHistoryMessage): ChatHistoryMessage {
  if (message.modelContent === undefined) return message;
  const { modelContent: _modelContent, ...rest } = message;
  return rest;
}

function normalizeHistoryLimit(value?: number) {
  if (!Number.isFinite(value)) return MAX_HISTORY_MESSAGES;
  return Math.min(Math.max(Math.floor(value as number), 1), MAX_HISTORY_MESSAGES);
}
