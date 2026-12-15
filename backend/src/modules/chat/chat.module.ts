import { ChatAuthorizationService } from './services/chat-authorization.service.js';
import {
  ChatService,
  createPrismaMaterialPresence,
  type SendChatMessageInput,
  type SendChatMessageResult,
} from './services/chat.service.js';
import type { ChatAccessPort } from './ports/chat-access.port.js';
import type { ChatGenerationPort } from './ports/chat-generation.port.js';
import type { ChatHistoryPort } from './ports/chat-history.port.js';
import type { ChatKnowledgePort } from './rag/ports/chat-knowledge.port.js';
import type { ChatEvidenceCachePort } from './rag/ports/question-evidence.port.js';
import { ChatRagService } from './rag/services/chat-rag.service.js';
import { ChatContextAssembler } from './rag/services/chat-context.assembler.js';
import { createPrismaChatTheme } from './services/chat-theme.prisma.js';
import { OpenRouterTopicClassifier } from './services/chat-topic-classifier.js';
import { OpenRouterClient } from '../../worker/client/openrouter.client.js';
import { env } from '../../config/env.js';
import { zdrProviderPreferences } from '../../config/openrouter-provider.js';
import { ChatGuardrails } from './guardrails/chat-guardrails.js';
import { SafeChatHistory } from './guardrails/safe-history.js';

export type ChatModuleDependencies = {
  access: ChatAccessPort;
  history: ChatHistoryPort;
  generation: ChatGenerationPort;
  knowledge: ChatKnowledgePort;
  evidenceCache?: ChatEvidenceCachePort;
};

export type ChatModuleMessageInput = Omit<SendChatMessageInput, 'studentId' | 'teacherId'> & {
  userId: string;
};

export type ChatModuleHistoryInput = {
  userId: string;
  monitorId: string;
  subjectId: string;
};

/**
 * Composition root do domínio de chat dentro da API.
 *
 * O controller/adapter HTTP deve chamar esta fachada, em vez de instanciar
 * serviços internos. Quando o chat for extraído, esta interface poderá ser
 * substituída por um cliente HTTP sem alterar o contrato das rotas públicas.
 */
export class ChatModule {
  constructor(
    private readonly authorization: ChatAuthorizationService,
    private readonly chat: ChatService,
  ) {}

  async sendMessage(input: ChatModuleMessageInput): Promise<SendChatMessageResult> {
    const scope = await this.authorize({
      userId: input.userId,
      monitorId: input.monitorId,
      subjectId: input.subjectId,
    });

    return this.sendAuthorizedMessage(scope, input);
  }

  async listMessages(input: ChatModuleHistoryInput) {
    const scope = await this.authorize(input);
    return this.chat.listMessages(scope);
  }

  async clearMessages(input: ChatModuleHistoryInput) {
    const scope = await this.authorize(input);
    await this.chat.clearMessages(scope);
  }

  async authorize(input: {
    userId: string;
    monitorId: string;
    subjectId: string;
  }) {
    return this.authorization.authorize(input);
  }

  async sendAuthorizedMessage(
    scope: { studentId: string; teacherId: string; monitorId: string; subjectId: string },
    input: Omit<ChatModuleMessageInput, 'userId'>,
  ): Promise<SendChatMessageResult> {
    return this.chat.sendMessage({
      ...scope,
      requestId: input.requestId,
      contextAttachment: input.contextAttachment,
      imageAttachmentIds: input.imageAttachmentIds,
      questionEvidence: input.questionEvidence,
      flashcardEvidence: input.flashcardEvidence,
      message: input.message,
      questionContext: input.questionContext,
      historyLimit: input.historyLimit,
    });
  }
}

/** 'minimal' só para a família gpt-5 (que raciocina por padrão); nos demais o campo reasoning é omitido. */
export function classifierReasoningEffort(model: string, configured?: string) {
  if (configured) return configured === 'none' ? null : configured;
  return model.startsWith('openai/gpt-5') ? 'minimal' : null;
}

export function createChatModule(dependencies: ChatModuleDependencies) {
  return new ChatModule(
    new ChatAuthorizationService(dependencies.access),
    new ChatService(
      new SafeChatHistory(dependencies.history),
      dependencies.generation,
      new ChatRagService(dependencies.knowledge, new ChatContextAssembler({ chunkMaxChars: env.CHAT_GUARDRAIL_CHUNK_MAX_CHARS, datamarking: env.CHAT_GUARDRAIL_DATAMARKING === 'on' }), undefined, dependencies.evidenceCache),
      undefined,
      undefined,
      undefined,
      createPrismaMaterialPresence(),
      createPrismaChatTheme(),
      env.CHAT_OFF_TOPIC_POLICY,
      env.OPENROUTER_API_KEY
        ? new OpenRouterTopicClassifier(new OpenRouterClient(), { model: env.CHAT_TOPIC_CLASSIFIER_MODEL, timeoutMs: env.CHAT_TOPIC_CLASSIFIER_TIMEOUT_MS, maxTokens: env.CHAT_TOPIC_CLASSIFIER_MAX_TOKENS, priceInPerMillion: env.CHAT_TOPIC_CLASSIFIER_PRICE_IN_PER_M, priceOutPerMillion: env.CHAT_TOPIC_CLASSIFIER_PRICE_OUT_PER_M, reasoningEffort: classifierReasoningEffort(env.CHAT_TOPIC_CLASSIFIER_MODEL, env.CHAT_TOPIC_CLASSIFIER_REASONING_EFFORT), provider: zdrProviderPreferences({ order: env.CHAT_TOPIC_CLASSIFIER_PROVIDER_ORDER, allowFallbacks: env.CHAT_TOPIC_CLASSIFIER_PROVIDER_FALLBACKS }) })
        : null,
      new ChatGuardrails({
        mode: env.CHAT_GUARDRAIL_MODE,
        maxMessageChars: env.CHAT_MESSAGE_MAX_CHARS,
      }),
      env.CHAT_PROMPT_CACHE_EXTEND === 'on',
    ),
  );
}
