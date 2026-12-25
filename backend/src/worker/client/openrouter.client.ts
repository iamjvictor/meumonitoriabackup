import { env } from '../../config/env.js';
import { aiModels } from '../../config/ai-models.config.js';
import { zdrProviderPreferences } from '../../config/openrouter-provider.js';

const EMBEDDINGS_URL = 'https://openrouter.ai/api/v1/embeddings';

/** 404 "No endpoints found matching your data policy (Zero data retention)": o modelo/ordem configurado não tem endpoint ZDR. */
export function isDataPolicyRejection(payload: unknown) {
  const message = (payload as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof message === 'string' && /data policy|zero data retention/i.test(message);
}
function logZdrNoEndpoint(call: 'chat' | 'embedding', model: string, statusCode: number, provider: unknown) {
  console.error('[openrouter.client.ts] Nenhum fornecedor ZDR para o modelo configurado; a chamada falhou sem cair em fornecedor que guarda dados', {
    event: 'monitor.openrouter_zdr_no_endpoint', call, model, statusCode, provider,
    action: 'trocar o modelo/ordem por um com endpoint ZDR (https://openrouter.ai/api/v1/endpoints/zdr)',
  });
}

type EmbeddingResponse = {
  /** Fornecedor que atendeu (OpenRouter devolve no corpo). */
  provider?: string;
  data?: Array<{
    index: number;
    embedding: number[];
  }>;
  error?: {
    message?: string;
  };
  usage?: { prompt_tokens?: number; total_tokens?: number };
};

type ChatResponse = {
  choices?: Array<{
    finish_reason?: string | null;
    native_finish_reason?: string | null;
    message?: { content?: string | null };
    /** Falha do fornecedor no meio da resposta: chega com HTTP 200. */
    error?: { message?: string } | null;
  }>;
  error?: { message?: string };
  usage?: {
    prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; reasoning_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
    prompt_tokens_details?: { cached_tokens?: number | null } | null;
    /** custo em USD (só vem com usage.include=true) */
    cost?: number | null;
  };
  /** fornecedor que atendeu a chamada */
  provider?: string;
};

/** Uso de uma resposta de chat: tokens, tokens lidos do cache de prompt, custo em USD e fornecedor. Campos ausentes viram null (tolerante a resposta sem usage/cost). */
export function parseChatUsage(payload: Pick<ChatResponse, 'usage' | 'provider'> | null | undefined) {
  const usage = payload?.usage;
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    promptTokens: number(usage?.prompt_tokens) ?? 0,
    completionTokens: number(usage?.completion_tokens) ?? 0,
    totalTokens: number(usage?.total_tokens) ?? 0,
    cachedTokens: number(usage?.prompt_tokens_details?.cached_tokens),
    costUsd: number(usage?.cost),
    provider: typeof payload?.provider === 'string' ? payload.provider : null,
  };
}

export type StructuredRequestUsage = {
  model: string;
  schemaName: string;
  statusCode: number;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  finishReason?: string | null;
};

export type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
};

export type ChatCompletionResult = {
  content: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    /** tokens de entrada lidos do cache de prompt (usage.prompt_tokens_details.cached_tokens); null quando o fornecedor não informa */
    cachedTokens?: number | null;
    /** custo da chamada em USD (usage.cost; exige usage.include) */
    costUsd?: number | null;
    provider?: string | null;
  };
};

export class StructuredCompletionError extends Error {
  constructor(
    readonly code:
      | 'MODEL_OUTPUT_TRUNCATED'
      | 'EMPTY_RESPONSE'
      | 'INVALID_JSON'
      | 'INVALID_SCHEMA'
      | 'RATE_LIMITED'
      | 'PROVIDER_ERROR'
      | 'TIMEOUT',
    message: string,
    readonly details: {
      model: string;
      finishReason?: string | null;
      nativeFinishReason?: string | null;
      statusCode?: number;
      retryAfterMs?: number;
      validationError?: unknown;
      responseContent?: string | null;
      promptTokens?: number;
      completionTokens?: number;
      reasoningTokens?: number;
      totalTokens?: number;
      timeoutMs?: number;
    } = { model: '' },
  ) {
    super(message);
    this.name = 'StructuredCompletionError'; // antes saía 'Error' nos logs ('reason: Error') e escondia a causa
  }
}

export class OpenRouterClient {
  async describeVisualAsset(input: {
    imageBase64: string;
    mimeType: string;
    pageNumber: number;
    timeoutMs?: number;
  }): Promise<{ description: string; model: string; version: string }> {
    if (!env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY nao configurada para o worker.');
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(input.mimeType)) throw new Error('Formato de imagem não suportado para descrição visual.');
    const model = env.DOCUMENT_VISUAL_DESCRIPTION_MODEL;
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? env.OPENROUTER_STRUCTURED_TIMEOUT_MS);
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 700,
          // Descrição factual curta: o raciocínio consumiria o limite e cortaria o texto.
          reasoning: { effort: 'none' },
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: `Descreva apenas o que é visível nesta figura da página ${input.pageNumber}. Registre tipo de figura, título, rótulos, unidades, valores legíveis, relações visuais e incertezas. Preserve texto e valores exatamente quando legíveis. Não resolva questões, não infira respostas nem complete partes ilegíveis. Responda em português, como descrição factual concisa.` },
              { type: 'image_url', image_url: { url: `data:${input.mimeType};base64,${input.imageBase64}` } },
            ],
          }],
        }),
      });
      // Queda do serviço costuma vir com corpo HTML: o status vale antes de tentar ler o JSON.
      const payload = await response.json().catch((error: unknown) => { if (response.ok) throw error; return null; }) as ChatResponse | null;
      const description = payload?.choices?.[0]?.message?.content?.trim();
      if (!response.ok || !description) {
        // Só é recusa da imagem quando o modelo respondeu sobre ela; erro no corpo de um 200 é falha do serviço.
        const imageRefused = [400, 413, 422].includes(response.status) || (response.ok && !payload?.error && !payload?.choices?.[0]?.error && payload?.choices?.[0]?.finish_reason !== 'error');
        throw Object.assign(new Error(`OpenRouter falhou ao descrever figura (${response.status}).`), { status: response.status, imageRefused });
      }
      console.log('Descrição visual concluída', {
        event: 'monitor.document_visual_description_completed', model,
        durationMs: Date.now() - startedAt, descriptionChars: description.length,
      });
      return { description, model, version: 'visual-description-v1' };
    } catch (error) {
      if (controller.signal.aborted) {
        const timeoutError = new Error('OpenRouter excedeu o timeout de descrição visual.');
        timeoutError.name = 'VISUAL_DESCRIPTION_TIMEOUT';
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async createEmbeddings(input: string[], options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<number[][]> {
    console.log('Validando cliente do OpenRouter', {
      event: 'monitor.openrouter_client_validation_started',
      inputCount: input.length,
      hasApiKey: Boolean(env.OPENROUTER_API_KEY),
      model: env.OPENROUTER_EMBEDDING_MODEL,
      dimensions: env.OPENROUTER_EMBEDDING_DIMENSIONS,
    });

    if (!env.OPENROUTER_API_KEY) {
      console.log('OpenRouter rejeitado: chave ausente', {
        event: 'monitor.openrouter_client_validation_failed',
        reason: 'OPENROUTER_API_KEY ausente',
      });
      throw new Error('OPENROUTER_API_KEY nao configurada para o worker.');
    }

    if (input.length === 0) {
      console.log('Chamada ao OpenRouter ignorada: lote vazio', {
        event: 'monitor.openrouter_client_empty_input',
      });
      return [];
    }

    console.log('Solicitando embeddings ao OpenRouter', {
      event: 'monitor.embedding_request_started',
      model: env.OPENROUTER_EMBEDDING_MODEL,
      inputCount: input.length,
      inputChars: input.reduce((total, value) => total + value.length, 0),
    });

    const requestStartedAt = Date.now();
    const controller = new AbortController();
    const timeout = options.timeoutMs
      ? setTimeout(() => controller.abort(), options.timeoutMs)
      : undefined;
    options.signal?.addEventListener('abort', () => controller.abort(), { once: true });
    if (options.signal?.aborted) controller.abort();

    try {
      const response = await fetch(EMBEDDINGS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: env.OPENROUTER_EMBEDDING_MODEL,
          input,
          dimensions: env.OPENROUTER_EMBEDDING_DIMENSIONS,
          encoding_format: 'float',
          // Texto do aluno/documento: só fornecedores ZDR, sem coleta de dados; ordem e fallback por env.
          provider: zdrProviderPreferences({ order: env.OPENROUTER_EMBEDDING_PROVIDER_ORDER, allowFallbacks: env.OPENROUTER_EMBEDDING_PROVIDER_FALLBACKS }),
        }),
      });

      console.log('Resposta recebida do OpenRouter', {
        event: 'monitor.embedding_http_response_received',
        statusCode: response.status,
        providerOrder: env.OPENROUTER_EMBEDDING_PROVIDER_ORDER,
        ok: response.ok,
        durationMs: Date.now() - requestStartedAt,
      });

      if (!response.ok) {
        const errorPayload = await response.json().catch(() => null);
        if (isDataPolicyRejection(errorPayload)) logZdrNoEndpoint('embedding', env.OPENROUTER_EMBEDDING_MODEL, response.status, env.OPENROUTER_EMBEDDING_PROVIDER_ORDER);
        console.log('OpenRouter retornou erro de embeddings', {
          event: 'monitor.embedding_request_failed',
          statusCode: response.status,
        });
        throw Object.assign(new Error('OpenRouter retornou erro de embeddings.'), { status: response.status });
      }

      const payload = (await Promise.race([
        response.json(),
        new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
      ])) as EmbeddingResponse;
      if (!payload.data) throw new Error('OpenRouter retornou resposta inválida de embeddings.');

      const embeddings = [...payload.data]
        .sort((left, right) => left.index - right.index)
        .map((item) => item.embedding);

      if (
        embeddings.length !== input.length ||
        embeddings.some((embedding) => embedding.length !== env.OPENROUTER_EMBEDDING_DIMENSIONS)
      ) {
        throw new Error('OpenRouter retornou quantidade ou dimensao de embeddings inesperada.');
      }

      console.log('Embeddings recebidos do OpenRouter', {
        event: 'monitor.embedding_request_completed',
        model: env.OPENROUTER_EMBEDDING_MODEL,
        provider: typeof payload.provider === 'string' ? payload.provider : null,
        durationMs: Date.now() - requestStartedAt,
        embeddingCount: embeddings.length,
        dimensions: embeddings[0]?.length || 0,
        promptTokens: payload.usage?.prompt_tokens,
        totalTokens: payload.usage?.total_tokens,
      });

      return embeddings;
    } catch (error) {
      if (controller.signal.aborted) {
        console.log('Embedding interrompido por timeout', {
          event: 'monitor.embedding_request_timeout',
          model: env.OPENROUTER_EMBEDDING_MODEL,
          timeoutMs: options.timeoutMs,
          durationMs: Date.now() - requestStartedAt,
        });
        const timeoutError = new Error('OpenRouter embeddings excedeu o timeout configurado.');
        timeoutError.name = 'EMBEDDING_TIMEOUT';
        throw timeoutError;
      }
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async createChatCompletion(input: {
    messages: ChatMessage[];
    model?: string;
    maxTokens?: number;
    temperature?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Esforço de raciocínio; `null` omite o campo (classificadores curtos não podem gastar tokens pensando). Padrão: aiModels.reasoningEffort. */
    reasoningEffort?: string | null;
    /** Preferências de fornecedor do OpenRouter (provider.*). Ausente = campo omitido do body. */
    provider?: Record<string, unknown>;
    /** Pede usage.cost e detalhes de cache na resposta (usage: {include: true}). Ausente = campo omitido. */
    usageInclude?: boolean;
  }): Promise<ChatCompletionResult> {
    if (!env.OPENROUTER_API_KEY) {
      throw new Error('OPENROUTER_API_KEY nao configurada para o worker.');
    }

    const model = input.model ?? env.OPENROUTER_QUESTION_MODEL;
    const requestStartedAt = Date.now();
    console.log('[openrouter.client.ts] Solicitação de geração iniciada', {
      event: 'monitor.chat_generation_request_started',
      model,
      messageCount: input.messages.length,
      inputChars: input.messages.reduce((total, message) => total + message.content.length, 0),
      maxTokens: input.maxTokens ?? 600,
      temperature: input.temperature ?? 0.2,
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? env.OPENROUTER_STRUCTURED_TIMEOUT_MS);
    input.signal?.addEventListener('abort', () => controller.abort(), { once: true });
    if (input.signal?.aborted) controller.abort();

    let response: Response;
    try {
      response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: input.messages,
          temperature: input.temperature ?? 0.2,
          max_tokens: input.maxTokens ?? 600,
          ...(input.reasoningEffort === null ? {} : { reasoning: { effort: input.reasoningEffort ?? aiModels.reasoningEffort } }),
          ...(input.provider ? { provider: input.provider } : {}),
          ...(input.usageInclude ? { usage: { include: true } } : {}),
        }),
      });

      const payload = (await Promise.race([
        response.json(),
        new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
      ])) as ChatResponse;
      const content = payload.choices?.[0]?.message?.content?.trim();
      const finishReason = payload.choices?.[0]?.finish_reason;

      console.log('[openrouter.client.ts] Resposta HTTP da geração recebida', {
        event: 'monitor.chat_generation_http_response_received',
        model,
        statusCode: response.status,
        ok: response.ok,
        finishReason,
        durationMs: Date.now() - requestStartedAt,
      });

      if (!response.ok) {
        const code = response.status === 429 ? 'RATE_LIMITED' : 'PROVIDER_ERROR';
        if (isDataPolicyRejection(payload)) {
          logZdrNoEndpoint('chat', model, response.status, input.provider);
          throw new StructuredCompletionError('PROVIDER_ERROR', `Nenhum fornecedor com retenção zero (ZDR) disponível para ${model}; requisição não enviada a outro fornecedor.`, { model, statusCode: response.status, finishReason });
        }
        throw new StructuredCompletionError(
          code,
          `OpenRouter chat falhou (${response.status}).`,
          { model, statusCode: response.status, finishReason },
        );
      }
      const tokenDetails = {
        promptTokens: payload.usage?.prompt_tokens, completionTokens: payload.usage?.completion_tokens,
        reasoningTokens: payload.usage?.completion_tokens_details?.reasoning_tokens ?? payload.usage?.reasoning_tokens,
      };
      if (finishReason === 'length') {
        throw new StructuredCompletionError(
          'MODEL_OUTPUT_TRUNCATED',
          'A resposta do chat terminou por limite de tokens.',
          { model, finishReason, ...tokenDetails },
        );
      }
      if (!content) {
        throw new StructuredCompletionError(
          'EMPTY_RESPONSE',
          'OpenRouter nao retornou conteudo para o chat.',
          { model, finishReason, ...tokenDetails },
        );
      }

      console.log('[openrouter.client.ts] Geração concluída', {
        event: 'monitor.chat_generation_request_completed',
        model,
        finishReason,
        durationMs: Date.now() - requestStartedAt,
      promptTokens: payload.usage?.prompt_tokens,
      completionTokens: payload.usage?.completion_tokens,
      totalTokens: payload.usage?.total_tokens,
      responseChars: content.length,
      responsePreview: env.NODE_ENV === 'production' ? undefined : content.slice(0, 500),
    });

      return {
        content,
        usage: parseChatUsage(payload),
      };
    } catch (error) {
      const failure = error instanceof StructuredCompletionError ? error : null;
      console.log('[openrouter.client.ts] Geração falhou', {
        event: 'monitor.chat_generation_request_failed',
        model,
        durationMs: Date.now() - requestStartedAt,
        reason: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
        // motivo da rejeição (sem texto do aluno nem da resposta): código, finish_reason e consumo de tokens (raciocínio × saída)
        code: failure?.code ?? null, finishReason: failure?.details.finishReason ?? null, statusCode: failure?.details.statusCode ?? null,
        maxTokens: input.maxTokens ?? 600, promptTokens: failure?.details.promptTokens ?? null, completionTokens: failure?.details.completionTokens ?? null, reasoningTokens: failure?.details.reasoningTokens ?? null,
      });
      if (controller.signal.aborted) {
        throw new StructuredCompletionError('TIMEOUT', 'OpenRouter excedeu o timeout configurado.', { model });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async createStructuredChatCompletion<T>(input: {
    messages: ChatMessage[];
    schemaName: string;
    schema: Record<string, unknown>;
    maxTokens?: number | null;
    model?: string;
    temperature?: number;
    requireParameters?: boolean;
    validate?: (value: unknown) => T;
    onUsage?: (usage: StructuredRequestUsage) => void;
    timeoutMs?: number | null;
    reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
    signal?: AbortSignal;
  }): Promise<T> {
    if (!env.OPENROUTER_API_KEY) {
      throw new Error('OPENROUTER_API_KEY nao configurada para o worker.');
    }

    console.log('Solicitando analise estruturada ao OpenRouter', {
      event: 'monitor.llm_structured_request_started',
      model: input.model ?? env.OPENROUTER_QUESTION_MODEL,
      schemaName: input.schemaName,
      maxTokens: input.maxTokens === null ? 'provider_default' : input.maxTokens ?? 2048,
      timeoutMs: input.timeoutMs === null ? 'none' : input.timeoutMs ?? env.OPENROUTER_STRUCTURED_TIMEOUT_MS,
      temperature: input.temperature ?? 0,
      requireParameters: input.requireParameters ?? false,
      messageCount: input.messages.length,
      inputChars: input.messages.reduce((total, message) => total + message.content.length, 0),
    });

    const requestStartedAt = Date.now();
    const controller = new AbortController();
    const timeoutMs = input.timeoutMs === null ? undefined : input.timeoutMs ?? env.OPENROUTER_STRUCTURED_TIMEOUT_MS;
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs);
    input.signal?.addEventListener('abort', () => controller.abort(), { once: true });
    if (input.signal?.aborted) controller.abort();
    let response: Response;
    try {
      response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
      },
        signal: controller.signal,
      body: JSON.stringify({
        model: input.model ?? env.OPENROUTER_QUESTION_MODEL,
        messages: input.messages,
        temperature: input.temperature ?? 0,
        ...(input.maxTokens === null ? {} : { max_tokens: input.maxTokens ?? 2048 }),
        response_format: {
          type: 'json_schema',
          json_schema: { name: input.schemaName, strict: true, schema: input.schema },
        },
        reasoning: { effort: input.reasoningEffort ?? aiModels.reasoningEffort },
        ...(input.requireParameters ? { provider: { require_parameters: true } } : {}),
      }),
      });
      const payload = (await Promise.race([
        response.json(),
        new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
      ])) as ChatResponse;
      return await this.parseStructuredResponse(payload, response, input, requestStartedAt);
    } catch (error) {
      if (controller.signal.aborted) throw new StructuredCompletionError('TIMEOUT', 'OpenRouter excedeu o timeout configurado.', {
        model: input.model ?? env.OPENROUTER_QUESTION_MODEL,
        timeoutMs,
      });
      throw error;
    } finally { if (timeout) clearTimeout(timeout); }
  }

  private async parseStructuredResponse<T>(payload: ChatResponse, response: Response, input: {
    messages: ChatMessage[]; schemaName: string; schema: Record<string, unknown>; validate?: (value: unknown) => T;
    model?: string; onUsage?: (usage: StructuredRequestUsage) => void;
  }, requestStartedAt: number): Promise<T> {
    const content = payload.choices?.[0]?.message?.content;

    const durationMs = Date.now() - requestStartedAt;
    const usage: StructuredRequestUsage = {
      model: input.model ?? env.OPENROUTER_QUESTION_MODEL,
      schemaName: input.schemaName,
      statusCode: response.status,
      durationMs,
      promptTokens: payload.usage?.prompt_tokens ?? 0,
      completionTokens: payload.usage?.completion_tokens ?? 0,
      totalTokens: payload.usage?.total_tokens ?? 0,
      reasoningTokens: payload.usage?.completion_tokens_details?.reasoning_tokens ?? payload.usage?.reasoning_tokens ?? 0,
      finishReason: payload.choices?.[0]?.finish_reason,
    };
    input.onUsage?.(usage);

    console.log('Resposta da analise estruturada recebida', {
      event: 'monitor.llm_structured_response_received',
      statusCode: response.status,
      ok: response.ok,
      durationMs,
      responseChars: content?.length || 0,
      promptTokens: payload.usage?.prompt_tokens,
      completionTokens: payload.usage?.completion_tokens,
      totalTokens: payload.usage?.total_tokens,
      finishReason: payload.choices?.[0]?.finish_reason,
      nativeFinishReason: payload.choices?.[0]?.native_finish_reason,
      reasoningTokens: usage.reasoningTokens,
    });

    const model = input.model ?? env.OPENROUTER_QUESTION_MODEL;
    const finishReason = payload.choices?.[0]?.finish_reason;
    if (!response.ok) {
      const statusCode = response.status;
      if (statusCode === 429) {
        throw new StructuredCompletionError(
          'RATE_LIMITED',
          `OpenRouter chat falhou (${statusCode}): ${payload.error?.message || 'too many requests'}`,
          {
            model,
            finishReason,
            statusCode,
            retryAfterMs: parseRetryAfterMilliseconds(response.headers.get('retry-after')),
          },
        );
      }
      throw new StructuredCompletionError(
        'PROVIDER_ERROR',
        `OpenRouter chat falhou (${statusCode}): ${payload.error?.message || 'resposta vazia'}`,
        { model, finishReason, statusCode },
      );
    }

    if (finishReason === 'length') {
      throw new StructuredCompletionError(
        'MODEL_OUTPUT_TRUNCATED',
        'A resposta estruturada terminou por limite de tokens.',
        {
          model, finishReason, nativeFinishReason: payload.choices?.[0]?.native_finish_reason,
          promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
          reasoningTokens: usage.reasoningTokens, totalTokens: usage.totalTokens,
        },
      );
    }

    if (!content?.trim()) {
      throw new StructuredCompletionError(
        'EMPTY_RESPONSE',
        'OpenRouter nao retornou conteudo estruturado.',
        { model, finishReason },
      );
    }

    try {
      const parsed = JSON.parse(content) as unknown;
      if (!input.validate) {
        return parsed as T;
      }
      try {
        return input.validate(parsed);
      } catch (error) {
        const issues = describeValidationIssues(error, parsed);
        console.log('Resposta estruturada nao atende ao schema local', {
          event: 'monitor.llm_structured_schema_validation_failed',
          schemaName: input.schemaName,
          issues: JSON.stringify(issues),
        });
        throw new StructuredCompletionError(
          'INVALID_SCHEMA',
          'OpenRouter retornou uma resposta que nao atende ao schema local.',
          {
            model,
            finishReason,
            nativeFinishReason: payload.choices?.[0]?.native_finish_reason,
            validationError: { ...serializeValidationError(error), issueDetails: issues },
            responseContent: content?.slice(0, 4_000) ?? null,
          },
        );
      }
    } catch (error) {
      if (error instanceof StructuredCompletionError) {
        throw error;
      }
      console.log('Resposta estruturada nao era um JSON valido', {
        event: 'monitor.llm_structured_json_parse_failed',
        schemaName: input.schemaName,
        error,
      });
      throw new StructuredCompletionError(
        'INVALID_JSON',
        'OpenRouter retornou uma resposta que nao pode ser interpretada como JSON.',
        { model, finishReason },
      );
    }
  }
}

function serializeValidationError(error: unknown) {
  if (!error || typeof error !== 'object') return { message: String(error) };
  const candidate = error as { message?: unknown; issues?: unknown };
  return {
    message: typeof candidate.message === 'string' ? candidate.message : undefined,
    issues: Array.isArray(candidate.issues) ? candidate.issues.slice(0, 8) : undefined,
  };
}

function describeValidationIssues(error: unknown, value: unknown) {
  const issues = error && typeof error === 'object' && 'issues' in error && Array.isArray(error.issues)
    ? error.issues.slice(0, 8) : [];
  return issues.map((issue: unknown) => {
    if (!issue || typeof issue !== 'object') return { message: String(issue) };
    const item = issue as Record<string, unknown>;
    const path = Array.isArray(item.path) ? item.path : [];
    let field: unknown = value;
    for (const segment of path) {
      if (field === null || typeof field !== 'object') { field = undefined; break; }
      field = (field as Record<string | number, unknown>)[segment as string | number];
    }
    return {
      path: path.join('.'), code: item.code, message: item.message,
      actualLength: typeof field === 'string' || Array.isArray(field) ? field.length : undefined,
      limit: item.maximum ?? item.minimum,
    };
  });
}

function parseRetryAfterMilliseconds(value: string | null) {
  if (!value) return undefined;

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return undefined;

  return Math.max(0, timestamp - Date.now());
}
