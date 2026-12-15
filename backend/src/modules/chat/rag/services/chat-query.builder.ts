import type { ChatRagInput } from '../models/chat-rag.model.js';

export const MAX_HISTORY_FOR_QUERY = 2;
/** Teto da consulta de busca. Antes 2.000 caracteres do histórico (consulta cara na busca híbrida e suspeita dos 503); agora a dúvida atual + um resumo curto. */
export const MAX_QUERY_CHARS = 500;
const MAX_CONTEXT_MESSAGE_CHARS = 110;

export type ChatRetrievalQuery = {
  query: string;
  history: ChatRagInput['history'];
};

export class ChatQueryBuilder {
  build(input: ChatRagInput): ChatRetrievalQuery {
    const history = input.history.slice(-MAX_HISTORY_FOR_QUERY);
    const topic = input.questionContext?.topic?.trim() || input.topicId || 'não informado';
    const clip = (text: string) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > MAX_CONTEXT_MESSAGE_CHARS ? `${flat.slice(0, MAX_CONTEXT_MESSAGE_CHARS)}…` : flat; };
    const current = `[DÚVIDA ATUAL]\n${input.message.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_CHARS - 40)}`;
    const context = [
      `[TÓPICO ATUAL] ${topic}`,
      ...(history.length > 0 ? ['[CONTEXTO RECENTE]', ...history.map((message) => `${message.role === 'assistant' ? 'Tutor' : 'Aluno'}: ${clip(message.content)}`)] : []),
    ].join('\n');
    const room = Math.max(0, MAX_QUERY_CHARS - current.length - 2);
    return { query: room > 0 ? `${context.slice(0, room)}\n\n${current}` : current, history };
  }
}
