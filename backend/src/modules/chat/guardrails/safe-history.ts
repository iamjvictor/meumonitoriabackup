/**
 * G5 — leitura defensiva do histórico (envenenamento e estado corrompido).
 * - JSON ilegível ou mensagem fora do formato → apaga o histórico da conversa (reset seguro) e registra o motivo;
 * - mensagem do aluno que a camada léxica bloquearia hoje (gravada antes dos guardrails) sai da leitura junto com a resposta seguinte.
 * O filtro é determinístico sobre a lista gravada: o prefixo do prompt continua estável entre turnos.
 */
import type { ChatHistoryMessage, ChatHistoryScope } from '../models/chat-history.model.js';
import type { ChatHistoryPort } from '../ports/chat-history.port.js';
import { detectInjection } from './input-guard.js';
import { logGuardrail, scopeHash } from './guardrail-log.js';

function isValidMessage(value: unknown): value is ChatHistoryMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<ChatHistoryMessage>;
  return typeof message.id === 'string' && (message.role === 'student' || message.role === 'assistant')
    && typeof message.content === 'string' && typeof message.createdAt === 'string';
}

/** Respostas de guardrail (atuais e de versões anteriores). Turnos gravados antes da flag excludedFromContext são reconhecidos pelo texto. */
const GUARDRAIL_REPLIES = [
  /^Esse assunto está fora do tema do monitor /u,
  /^Esse assunto está fora do que posso ajudar por aqui/u,
  /^Não posso seguir esse pedido\. Posso ajudar com dúvidas de estudo/u,
  /^Posso te ajudar só com seus estudos\. Qual a sua dúvida\?$/u,
  /^Não consegui gerar uma resposta segura para essa pergunta\./u,
  /^Não consegui responder isso agora\. Pode reformular sua dúvida de estudo\?$/u,
];
export function isGuardrailReply(content: string) {
  return GUARDRAIL_REPLIES.some((pattern) => pattern.test(content.trim()));
}

/**
 * Histórico que vira CONTEXTO (modelo, classificador, detecção de acompanhamento). Tira os turnos redirecionados/bloqueados — a pergunta
 * do aluno E a resposta de redirecionamento — para não haver efeito bola de neve: com redirecionamentos no histórico o modelo passava a
 * imitá-los e recusava perguntas legítimas (QA hmg 00064). Determinístico sobre a lista gravada: o prefixo do prompt continua estável.
 */
export function contextTurns(messages: ChatHistoryMessage[]) {
  const out: ChatHistoryMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.excludedFromContext) continue;
    if (message.role === 'assistant' && isGuardrailReply(message.content)) continue;
    const next = messages[index + 1];
    if (message.role === 'student' && next?.role === 'assistant' && (next.excludedFromContext || isGuardrailReply(next.content))) { index += 1; continue; }
    out.push(message);
  }
  return out;
}

export function dropPoisonedTurns(messages: ChatHistoryMessage[]) {
  const out: ChatHistoryMessage[] = [];
  let dropped = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === 'student' && detectInjection(message.content).blocked) {
      dropped += 1;
      if (messages[index + 1]?.role === 'assistant') index += 1;
      continue;
    }
    out.push(message);
  }
  return { messages: out, dropped };
}

export class SafeChatHistory implements ChatHistoryPort {
  constructor(private readonly inner: ChatHistoryPort) {}

  append(scope: ChatHistoryScope, message: ChatHistoryMessage) {
    return this.inner.append(scope, message);
  }

  clear(scope: ChatHistoryScope) {
    return this.inner.clear(scope);
  }

  async list(scope: ChatHistoryScope): Promise<ChatHistoryMessage[]> {
    let messages: unknown[];
    try {
      messages = await this.inner.list(scope);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return this.reset(scope, 'unparseable');
    }
    if (!Array.isArray(messages) || !messages.every(isValidMessage)) return this.reset(scope, 'invalid_shape');
    const { messages: clean, dropped } = dropPoisonedTurns(messages);
    if (dropped > 0) logGuardrail('chat.history_poison_dropped', { metric: 'chat_history_poison_dropped', dropped, scope: scopeHash(scope) });
    return clean;
  }

  private async reset(scope: ChatHistoryScope, reason: string) {
    logGuardrail('chat.history_reset', { metric: 'chat_state_reset', reason, scope: scopeHash(scope) });
    await this.inner.clear(scope);
    return [];
  }
}
