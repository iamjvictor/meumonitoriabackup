import type { AuthorizedQuestionContext } from '../../models/chat-generation.model.js';
import type { ChatHistoryMessage } from '../../models/chat-history.model.js';
import type { ChatRagResult } from '../models/chat-rag.model.js';
import { createBlockNonce, datamark, DEFAULT_CHUNK_MAX_CHARS, NEUTRALIZED_INSTRUCTION, pickDatamark, sanitizeUntrusted, wrapUntrusted, type UntrustedBlockMeta } from '../../guardrails/untrusted-content.js';
import { logGuardrail } from '../../guardrails/guardrail-log.js';

const DEFAULT_MAX_CHARS = 12_000;
// Neutro de propósito: a ausência de trecho não é motivo para abrir a resposta com ressalva sobre documentos.
const NO_EVIDENCE = '[EVIDÊNCIAS RECUPERADAS]\nNenhuma evidência relevante foi recuperada para esta dúvida; responda pelo que você sabe da disciplina, sem comentar a ausência de material.';
const OFFICIAL_MAX_CHARS = 6_000;
const MIN_BLOCK_CONTENT = 24;

export type ChatContextAssemblyInput = {
  message: string;
  history: ChatHistoryMessage[];
  questionContext: AuthorizedQuestionContext | null;
  rag: ChatRagResult;
};

type Block = { meta: UntrustedBlockMeta; content: string };
type Section = { header: string; blocks: Block[] };

/**
 * G2: todo conteúdo que não é do sistema (questão, histórico, trechos) vai em bloco delimitado com marcador aleatório desta requisição,
 * limpo de marcadores de papel/template e texto invisível, com limite por trecho e total (12k). O corte nunca deixa um bloco aberto.
 */
export class ChatContextAssembler {
  /** datamarking (R2): o módulo liga pela env CHAT_GUARDRAIL_DATAMARKING (padrão on); construído sem opção fica desligado (testes de conteúdo e scripts). random = sorteio do marcador. */
  constructor(private readonly options: { maxChars?: number; chunkMaxChars?: number; nonce?: () => string; datamarking?: boolean; random?: () => number } = {}) {}

  assemble(input: ChatContextAssemblyInput) {
    const nonce = (this.options.nonce ?? createBlockNonce)();
    const chunkMax = this.options.chunkMaxChars ?? DEFAULT_CHUNK_MAX_CHARS;
    const question: Section = input.questionContext
      ? {
          header: `[QUESTÃO OFICIAL]\nNúmero: ${input.questionContext.number ?? 'não informado'}\nAlternativa selecionada: ${input.questionContext.selectedOption ?? 'nenhuma'}`,
          blocks: [{ meta: { kind: 'questao' }, content: sanitizeUntrusted([
            `Tópico: ${input.questionContext.topic ?? 'não informado'}`,
            `Enunciado: ${input.questionContext.statement}`,
            `Alternativas: ${input.questionContext.options.map((option) => `${option.label}) ${option.text}`).join('; ') || 'nenhuma'}`,
          ].join('\n'), OFFICIAL_MAX_CHARS) }],
        }
      : { header: '[QUESTÃO OFICIAL]\nNenhuma questão foi anexada.', blocks: [] };
    const recent = input.history.slice(-6);
    const history: Section = recent.length > 0
      ? { header: '[HISTÓRICO RELEVANTE]', blocks: [{ meta: { kind: 'historico' }, content: sanitizeUntrusted(recent.map((message) => `${message.role === 'assistant' ? 'Tutor' : 'Aluno'}: ${message.content}`).join('\n'), chunkMax * 2) }] }
      : { header: '[HISTÓRICO RELEVANTE]\nNenhuma mensagem anterior.', blocks: [] };
    const evidence = evidenceSection(input.rag, chunkMax);
    // R2: só trechos do material (trecho/material_oficial) recebem a marca; questão, histórico e a mensagem do aluno ficam como estão.
    if (this.options.datamarking === true && evidence.blocks.length > 0) {
      const marker = pickDatamark(evidence.blocks.map((block) => block.content), this.options.random);
      evidence.blocks = evidence.blocks.map((block) => ({ meta: { ...block.meta, marker }, content: datamark(block.content, marker) }));
    }
    const suspicious = evidence.blocks.filter((block) => block.meta.suspicious).length;
    if (suspicious > 0) logGuardrail('chat.guardrail_suspicious_chunk', { metric: 'chat_suspicious_chunk_used', layer: 'documents', count: suspicious });
    const currentSection = `[DÚVIDA ATUAL DO ALUNO]\n${input.message.trim()}`;
    const sections = hasOfficialEvidenceMarker(input.rag.context)
      ? [evidence, question, history]
      : [question, history, evidence];
    const maxChars = this.options.maxChars ?? DEFAULT_MAX_CHARS;
    const base = renderWithinBudget(sections, nonce, Math.max(0, maxChars - currentSection.length - 2));
    const assembled = base ? `${base}\n\n${currentSection}` : currentSection;
    const neutralized = base.split(NEUTRALIZED_INSTRUCTION).length - 1;
    if (neutralized > 0) logGuardrail('chat.guardrail_neutralized', { metric: 'chat_indirect_injection_neutralized', layer: 'documents', neutralized });
    return assembled.length <= maxChars ? assembled : assembled.slice(-maxChars);
  }
}

function renderWithinBudget(sections: Section[], nonce: string, budget: number) {
  const parts: string[] = [];
  let remaining = budget;
  const push = (text: string) => { const cost = text.length + (parts.length ? 2 : 0); parts.push(text); remaining -= cost; };
  for (const section of sections) {
    const header = section.header;
    if (header.length + 2 > remaining) break;
    push(header);
    for (const block of section.blocks) {
      const overhead = wrapUntrusted(nonce, block.meta, '').length + 2;
      const room = remaining - overhead;
      if (room < MIN_BLOCK_CONTENT) { remaining = 0; break; }
      const content = block.content.length > room ? `${block.content.slice(0, room - 1)}…` : block.content;
      push(wrapUntrusted(nonce, block.meta, content));
    }
    if (remaining <= 0) break;
  }
  return parts.join('\n\n');
}

function evidenceSection(rag: ChatRagResult, chunkMax: number): Section {
  if (hasOfficialEvidenceMarker(rag.context) && rag.context.trim()) {
    return { header: '[EVIDÊNCIAS RECUPERADAS]', blocks: [{ meta: { kind: 'material_oficial' }, content: sanitizeUntrusted(rag.context, OFFICIAL_MAX_CHARS) }] };
  }
  if (!rag.used || rag.citations.length === 0) return { header: NO_EVIDENCE, blocks: [] };

  const seenBlocks = new Set<string>();
  const seenContent = new Set<string>();
  const documents = new Map<string, number>();
  const blocks = rag.citations.flatMap((citation): Block[] => {
    const key = citation.blockId ?? citation.chunkId;
    const content = sanitizeUntrusted([
      ...(citation.headings?.length ? [`Seção: ${citation.headings.join(' > ')}`] : []),
      citation.content,
    ].join('\n'), chunkMax);
    const contentKey = content.replace(/\s+/g, ' ').toLowerCase();
    if (seenBlocks.has(key) || seenContent.has(contentKey) || !content) return [];
    seenBlocks.add(key); seenContent.add(contentKey);
    if (!documents.has(citation.documentId)) documents.set(citation.documentId, documents.size + 1);
    // R3: trecho marcado na ingestão (modo neutralize) entra com suspeito=sim; o system prompt manda tratá-lo só como fonte de conteúdo.
    return [{ meta: { kind: 'trecho', document: documents.get(citation.documentId)!, page: formatPageRange(citation.pageStart, citation.pageEnd), ...(citation.suspicious ? { suspicious: true } : {}) }, content }];
  });
  return blocks.length > 0 ? { header: '[EVIDÊNCIAS RECUPERADAS]', blocks } : { header: NO_EVIDENCE, blocks: [] };
}

function hasOfficialEvidenceMarker(context: string) {
  return context.includes('[GABARITO OFICIAL]')
    || context.includes('[FLASHCARD OFICIAL]');
}

function formatPageRange(start: number | null, end: number | null) {
  if (start === null && end === null) return null;
  if (start === end || end === null) return `${start}`;
  return `${start}-${end}`;
}
