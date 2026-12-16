import type { ChatGenerationInput } from '../models/chat-generation.model.js';

export type ChatGenerationResult = {
  content: string;
  /** Texto exato da última mensagem do aluno enviada ao modelo (RAG montado). Só texto; ausente em turno com imagem. Uso: extensão do prefixo (cache). */
  promptUserContent?: string;
};

export interface ChatGenerationPort {
  generate(input: ChatGenerationInput): Promise<ChatGenerationResult>;
}
