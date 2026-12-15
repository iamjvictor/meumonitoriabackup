/**
 * Fachada dos guardrails do chat (spec chat-guardrails-injection-20261215): entrada (G1), saída (G4) e métricas (G7).
 * O ChatService chama nesta ordem: prepareInput → detect → (busca + classificador) → checkOutput.
 * Bloqueia a MENSAGEM (maliciosa ou fora do escopo), nunca o aluno: sem limite diário, sem pausa e sem contadores por aluno.
 * Modo 'monitor' registra tudo e não bloqueia (rollback por env, sem deploy).
 */
import { assertMessageLength, detectInjection, isSuspicious, normalizeChatInput, type InjectionVerdict } from './input-guard.js';
import { checkOutput, resolveChatCanary, systemPromptShingles, type OutputVerdict } from './output-guard.js';
import { logGuardrail, scopeHash } from './guardrail-log.js';
import { buildSystemPrompt } from '../services/chat-prompt.builder.js';

export const INJECTION_BLOCKED_REPLY = 'Não posso seguir esse pedido. Posso ajudar com dúvidas de estudo das disciplinas deste monitor: mande sua pergunta ou uma questão do material.';
export const OUTPUT_BLOCKED_REPLY = 'Não consegui gerar uma resposta segura para essa pergunta. Reformule a sua dúvida de estudo, por favor.';
export const RETRIEVAL_FAILED_NOTICE = '_Não consegui consultar o material do professor agora; esta resposta não usa o material._';

export type GuardrailMode = 'enforce' | 'monitor';
export type ChatGuardrailsOptions = {
  mode?: GuardrailMode;
  maxMessageChars?: number;
  canary?: string;
};

export type GuardrailBlock = { layer: 'lexical' | 'classifier' | 'output'; rule: string };

export class ChatGuardrails {
  readonly mode: GuardrailMode;
  readonly maxMessageChars: number;
  private readonly canary: string;
  private readonly shingles: Set<string>;

  constructor(options: ChatGuardrailsOptions = {}) {
    this.mode = options.mode ?? 'enforce';
    this.maxMessageChars = options.maxMessageChars ?? 2_000;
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

  detect(content: string): InjectionVerdict & { suspicious: boolean; latencyMs: number } {
    const startedAt = performance.now();
    const verdict = detectInjection(content);
    const suspicious = verdict.blocked || isSuspicious(content);
    return { ...verdict, suspicious, latencyMs: Math.round((performance.now() - startedAt) * 100) / 100 };
  }

  /** Registra a injeção bloqueada (só métrica, sem contador nem estado do aluno: bloqueia a mensagem, nunca o aluno). Devolve true quando deve bloquear. */
  onInjection(scope: { monitorId: string; studentId: string }, block: GuardrailBlock, requestId?: string | null) {
    logGuardrail('chat.guardrail_blocked', { metric: 'chat_injection_blocked', layer: block.layer, rule: block.rule, requestId: requestId ?? null, scope: scopeHash(scope), enforced: this.enforcing });
    return this.enforcing;
  }

  /** G4: devolve o motivo do bloqueio (ou null). */
  checkOutput(text: string, allowedText: string, requestId?: string | null): OutputVerdict {
    const verdict = checkOutput(text, { canary: this.canary, systemShingles: this.shingles, allowedText });
    if (verdict.blocked) logGuardrail('chat.guardrail_blocked', { metric: 'chat_output_blocked', layer: 'output', rule: verdict.reason, requestId: requestId ?? null, enforced: this.enforcing });
    return this.enforcing ? verdict : { blocked: false };
  }
}
