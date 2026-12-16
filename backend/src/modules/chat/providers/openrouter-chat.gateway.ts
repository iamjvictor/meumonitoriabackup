import { stripEvidenceCitations } from '../services/strip-evidence-citations.js';
import type { OpenRouterClient, ChatCompletionResult, ChatMessage } from '../../../worker/client/openrouter.client.js';
import type { ChatGenerationPort } from '../ports/chat-generation.port.js';
import type { ChatGenerationInput, ChatPromptMessage } from '../models/chat-generation.model.js';
import { ChatPromptBuilder } from '../services/chat-prompt.builder.js';
import { ChatVisualImageLoader } from '../rag/services/chat-visual-image-loader.service.js';
export { buildProviderPreferences } from './chat-provider-preferences.js';
import { buildProviderPreferences } from './chat-provider-preferences.js';
import { errorCode, isTransientError, withTransientRetry } from '../transient-retry.js';

/**
 * R1 — menor privilégio: o chat NÃO tem ferramentas. Nenhuma chamada do chat (geração, classificador, checagem de resposta) envia
 * tools, tool_choice, functions ou function_call, e o modelo não tem nenhuma ação com efeito (gravar, enviar, apagar, chamar URL).
 * Injeção que passar por todas as camadas só consegue produzir TEXTO, que ainda passa pelo filtro de saída.
 * Travado por teste (chat-guardrails-reforco.test.ts). Adicionar ferramenta exige revisão de segurança e nova spec.
 */
type ChatClient = Pick<OpenRouterClient, 'createChatCompletion'>;

export type OpenRouterChatGatewayConfig = {
  model: string;
  imageModel?: string;
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  /** Fornecedores do OpenRouter em ordem de preferência (vazio/ausente = sem ordem, mas sempre zdr + data_collection=deny). */
  providerOrder?: string[];
  /** allow_fallbacks; padrão false quando há providerOrder. */
  providerFallbacks?: boolean;
  /** Esforço de raciocínio só do chat; ausente = o global (AI_REASONING_EFFORT). */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
};

export class ChatGenerationError extends Error {
  constructor(
    readonly code: 'CHAT_GENERATION_FAILED' | 'CHAT_GENERATION_TIMEOUT' | 'CHAT_GENERATION_EMPTY',
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
  }
}

export class OpenRouterChatGateway implements ChatGenerationPort {
  constructor(
    private readonly client: ChatClient,
    private readonly promptBuilder = new ChatPromptBuilder(),
    private readonly config: OpenRouterChatGatewayConfig,
    private readonly visualImageLoader: Pick<ChatVisualImageLoader, 'load'> = new ChatVisualImageLoader(),
  ) {}

  async generate(input: ChatGenerationInput) {
    const messages: ChatMessage[] = this.promptBuilder.build(input).map((message) => ({ ...message }));
    const visualImages = input.visualContext?.images ?? [];
    let model = this.config.model;
    if (visualImages.length > 0) {
      if (!this.config.imageModel) throw new ChatGenerationError('CHAT_GENERATION_FAILED', 'O modelo visual do chat não está configurado.');
      model = this.config.imageModel;
      let loaded: Awaited<ReturnType<ChatVisualImageLoader['load']>>;
      try {
        loaded = await this.visualImageLoader.load(visualImages, {
          studentId: input.studentId,
          teacherId: input.teacherId,
          monitorId: input.monitorId,
          subjectId: input.subjectId,
        });
      } catch (error) {
        console.error('Falha ao carregar imagens autorizadas para o chat', {
          event: 'chat.visual_image_load_failed', requestId: input.requestId ?? null,
          imageCount: visualImages.length, errorType: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
        });
        loaded = { images: [], omittedCount: visualImages.length, totalBytes: 0 };
      }
      const lastMessage = messages.at(-1);
      if (lastMessage?.role !== 'user' || typeof lastMessage.content !== 'string') {
        throw new ChatGenerationError('CHAT_GENERATION_FAILED', 'Não foi possível preparar o contexto visual do chat.');
      }
      if (loaded.images.length > 0) {
        const text = `${lastMessage.content}\n\n[IMAGENS VISUAIS ANEXADAS]${loaded.omittedCount ? `\n${loaded.omittedCount} imagem(ns) não pôde(ram) ser anexada(s); não afirme que viu o que não recebeu.` : ''}`;
        lastMessage.content = [
          { type: 'text', text },
          ...loaded.images.map((image) => ({ type: 'image_url' as const, image_url: { url: image.dataUrl } })),
        ];
      } else {
        lastMessage.content = `${lastMessage.content}\n\n[Imagem não pôde ser anexada. Não afirme que a viu; explique essa limitação e peça o reenvio se necessário.]`;
      }
      console.log('Payload multimodal do chat preparado', {
        event: 'chat.multimodal_payload_prepared', requestId: input.requestId ?? null,
        requestedImageCount: visualImages.length, attachedImageCount: loaded.images.length,
        omittedImageCount: loaded.omittedCount, imageBytes: loaded.totalBytes,
        attachedAssets: loaded.images.map(({ assetId, sha256 }) => ({ assetId, sha256 })), model,
      });
    }

    const provider = buildProviderPreferences(this.config);
    const startedAt = Date.now();
    try {
      // Um retry curto (300 ms) só para erro transitório: rede, 5xx/429, resposta vazia ou truncada. Truncada = o raciocínio consumiu o max_tokens: a 2ª tentativa
      // dobra o limite (até 3.000) e baixa o esforço de raciocínio, em vez de repetir a mesma chamada que vai truncar de novo.
      const response = await withTransientRetry((previous) => {
        const truncated = previous !== null && errorCode(previous) === 'MODEL_OUTPUT_TRUNCATED';
        const reasoningEffort = truncated ? (this.config.reasoningEffort ?? 'low') : this.config.reasoningEffort;
        return this.client.createChatCompletion({
          messages,
          model,
          maxTokens: truncated ? Math.min(this.config.maxTokens * 2, 3_000) : this.config.maxTokens,
          temperature: this.config.temperature,
          timeoutMs: this.config.timeoutMs,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(provider ? { provider, usageInclude: true } : {}),
        });
      }, {
        onRetry: (error) => {
          console.log('Geração do chat com falha transitória; tentando de novo', {
            event: 'chat.generation_retry', requestId: input.requestId ?? null, code: errorCode(error), errorType: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
          });
          if (errorCode(error) === 'MODEL_OUTPUT_TRUNCATED') logTruncated(input.requestId, model, this.config.maxTokens, true);
        },
      });

      // Uma linha JSON por resposta, sem texto do aluno nem da resposta: custo e cache por modelo/fornecedor.
      console.log(JSON.stringify({
        event: 'chat.generation_usage', requestId: input.requestId ?? null, model, provider: response.usage.provider ?? null,
        promptTokens: response.usage.promptTokens, cachedTokens: response.usage.cachedTokens ?? null, completionTokens: response.usage.completionTokens,
        costUsd: response.usage.costUsd ?? null, latencyMs: Date.now() - startedAt,
      }));
      const last = messages.at(-1);
      return { content: normalizeResponse(response), ...(last?.role === 'user' && typeof last.content === 'string' ? { promptUserContent: last.content } : {}) };
    } catch (error) {
      if (errorCode(error) === 'MODEL_OUTPUT_TRUNCATED') logTruncated(input.requestId, model, this.config.maxTokens, false);
      if (error instanceof ChatGenerationError) throw error;
      if (isTimeoutError(error)) {
        throw new ChatGenerationError(
          'CHAT_GENERATION_TIMEOUT',
          'A geração da resposta excedeu o tempo limite.',
          error,
        );
      }
      if (isEmptyResponseError(error)) {
        throw new ChatGenerationError(
          'CHAT_GENERATION_EMPTY',
          'A IA não retornou uma resposta válida.',
          error,
        );
      }
      throw new ChatGenerationError(
        'CHAT_GENERATION_FAILED',
        'Não foi possível gerar a resposta do chat.',
        error,
      );
    }
  }
}

/** Resposta cortada pelo limite de tokens (finish_reason=length): métrica por log (willRetry = há 2ª tentativa com limite maior). */
function logTruncated(requestId: string | undefined, model: string, maxTokens: number, willRetry: boolean) {
  console.log(JSON.stringify({ event: 'chat.generation_truncated', metric: 'chat_generation_truncated', count: 1, requestId: requestId ?? null, model, finishReason: 'length', maxTokens, willRetry }));
}

function normalizeResponse(response: ChatCompletionResult) {
  const content = response.content.trim();
  if (!content) {
    throw new ChatGenerationError('CHAT_GENERATION_EMPTY', 'A IA não retornou uma resposta válida.');
  }
  const cleaned = stripEvidenceCitations(content);
  if (!cleaned) {
    throw new ChatGenerationError('CHAT_GENERATION_EMPTY', 'A IA não retornou uma resposta válida.');
  }
  return cleaned;
}

function isTimeoutError(error: unknown) {
  return isStructuredErrorWithCode(error, 'TIMEOUT');
}

function isEmptyResponseError(error: unknown) {
  return isStructuredErrorWithCode(error, 'EMPTY_RESPONSE');
}

function isStructuredErrorWithCode(error: unknown, code: string) {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === code);
}
