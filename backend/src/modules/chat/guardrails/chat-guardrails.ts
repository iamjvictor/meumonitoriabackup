/**
 * Fachada dos guardrails do chat (spec chat-guardrails-injection-20261215): entrada (G1), estado/limites (G5), saída (G4) e métricas (G7).
 * O ChatService chama nesta ordem: prepareInput → admit → detect → (busca + classificador) → checkOutput.
 * Modo 'monitor' registra tudo e não bloqueia (rollback por env, sem deploy).
 */
import { isTeacherPreviewStudentId } from '../ports/chat-access.port.js';
import { assertMessageLength, detectInjection, isSuspicious, normalizeChatInput, type InjectionVerdict } from './input-guard.js';
import { checkOutput, resolveChatCanary, systemPromptShingles, type OutputVerdict } from './output-guard.js';
import { ChatAgentStateStore, ChatLimitError, scopeHash, type ChatStateScope } from './chat-agent-state.js';
import { logGuardrail } from './guardrail-log.js';
import { buildSystemPrompt } from '../services/chat-prompt.builder.js';

export const INJECTION_BLOCKED_REPLY = 'Não posso seguir esse pedido. Posso ajudar com dúvidas de estudo das disciplinas deste monitor: mande sua pergunta ou uma questão do material.';
export const OUTPUT_BLOCKED_REPLY = 'Não consegui gerar uma resposta segura para essa pergunta. Reformule a sua dúvida de estudo, por favor.';
export const RETRIEVAL_FAILED_NOTICE = '_Não consegui consultar o material do professor agora; esta resposta não usa o material._';

export type GuardrailMode = 'enforce' | 'monitor';
export type ChatGuardrailsOptions = {
  mode?: GuardrailMode;
  maxMessageChars?: number;
  state?: ChatAgentStateStore | null;
  canary?: string;
};

export type GuardrailBlock = { layer: 'lexical' | 'classifier' | 'output'; rule: string };

export class ChatGuardrails {
  readonly mode: GuardrailMode;
  readonly maxMessageChars: number;
  private readonly state: ChatAgentStateStore | null;
  private readonly canary: string;
  private readonly shingles: Set<string>;

  constructor(options: ChatGuardrailsOptions = {}) {
    this.mode = options.mode ?? 'enforce';
    this.maxMessageChars = options.maxMessageChars ?? 2_000;
    this.state = options.state ?? null;
    this.canary = options.canary ?? resolveChatCanary();
    this.shingles = systemPromptShingles(buildSystemPrompt(this.canary));
  }

  get enforcing() { return this.mode === 'enforce'; }

  /** G1: normaliza e aplica o limite de tamanho (erro amigável na rota). */
  prepareInput(raw: string, requestId?: string | null) {
    const normalized = normalizeChatInput(raw);
    try {
      assertMessageLength(normalized, this.maxMessageChars);
    } catch (error) {
      logGuardrail('chat.guardrail_blocked', { metric: 'chat_message_too_long', layer: 'input', requestId: requestId ?? null, chars: normalized.length });
      throw error;
    }
    return normalized;
  }

  /** G5: pausa e limite diário. Sem store (testes/unidade) não limita. */
  async admit(scope: ChatStateScope, requestId?: string | null) {
    if (!this.state) return;
    let result: Awaited<ReturnType<ChatAgentStateStore['admit']>>;
    try {
      result = await this.state.admit(scope, { exemptFromDailyLimit: isTeacherPreviewStudentId(scope.studentId) });
    } catch (error) {
      // Redis fora: o chat continua (mesmo fail-open do histórico); só perde o limite nesta mensagem.
      logGuardrail('chat.state_read_failed', { metric: 'chat_state_unavailable', requestId: requestId ?? null, errorType: error instanceof Error ? error.name : 'UnknownError' });
      return;
    }
    if (result.allowed) return;
    logGuardrail('chat.guardrail_limited', { metric: result.reason === 'CHAT_PAUSED' ? 'chat_paused' : 'chat_daily_limit', requestId: requestId ?? null, scope: scopeHash(scope), retryAfterSeconds: result.retryAfterSeconds, enforced: this.enforcing });
    if (this.enforcing) throw new ChatLimitError(result.reason, result.retryAfterSeconds);
  }

  detect(content: string): InjectionVerdict & { suspicious: boolean; latencyMs: number } {
    const startedAt = performance.now();
    const verdict = detectInjection(content);
    const suspicious = verdict.blocked || isSuspicious(content);
    return { ...verdict, suspicious, latencyMs: Math.round((performance.now() - startedAt) * 100) / 100 };
  }

  /** Registra a injeção (métrica + contador do dia; pausa ao atingir o limite). Devolve true quando deve bloquear. */
  async onInjection(scope: ChatStateScope, block: GuardrailBlock, requestId?: string | null) {
    let paused = false;
    if (this.state) {
      try { paused = (await this.state.recordInjection(scope)).paused; } catch (error) {
        logGuardrail('chat.state_write_failed', { metric: 'chat_state_write_failed', requestId: requestId ?? null, errorType: error instanceof Error ? error.name : 'UnknownError' });
      }
    }
    logGuardrail('chat.guardrail_blocked', { metric: 'chat_injection_blocked', layer: block.layer, rule: block.rule, requestId: requestId ?? null, scope: scopeHash(scope), enforced: this.enforcing });
    if (paused) logGuardrail('chat.guardrail_paused', { metric: 'chat_paused_started', requestId: requestId ?? null, scope: scopeHash(scope) });
    return this.enforcing;
  }

  /** G4: devolve o motivo do bloqueio (ou null). */
  checkOutput(text: string, allowedText: string, requestId?: string | null): OutputVerdict {
    const verdict = checkOutput(text, { canary: this.canary, systemShingles: this.shingles, allowedText });
    if (verdict.blocked) logGuardrail('chat.guardrail_blocked', { metric: 'chat_output_blocked', layer: 'output', rule: verdict.reason, requestId: requestId ?? null, enforced: this.enforcing });
    return this.enforcing ? verdict : { blocked: false };
  }
}
