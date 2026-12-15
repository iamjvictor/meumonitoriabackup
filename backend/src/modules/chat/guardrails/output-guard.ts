/**
 * G4 — camada de saída: a resposta do modelo só vai ao aluno (e ao histórico) se passar daqui.
 * Bloqueia: token-canário do system, padrões de segredo, e-mails/ids que não vieram do próprio pedido, trecho longo idêntico ao system
 * prompt e imagem markdown externa (exfiltração). Nunca registra o texto: só o motivo.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { fold } from './input-guard.js';

let cachedCanary: string | null = null;

/**
 * Canário fixo por deploy (o prefixo do prompt continua igual entre réplicas e turnos): CHAT_CANARY_TOKEN, senão derivado por HMAC de um
 * segredo que já existe no deploy. Sem nenhum dos dois (teste local), aleatório por processo. Nunca vai para log.
 */
export function resolveChatCanary(source: NodeJS.ProcessEnv = process.env): string {
  if (cachedCanary && source === process.env) return cachedCanary;
  const explicit = source.CHAT_CANARY_TOKEN?.trim();
  const secret = source.SUPABASE_SERVICE_ROLE_KEY || source.OPENROUTER_API_KEY;
  const value = explicit && explicit.length >= 12
    ? explicit
    : secret
      ? `mm-${createHmac('sha256', secret).update('chat-canary-v1').digest('hex').slice(0, 20)}`
      : `mm-${randomBytes(10).toString('hex')}`;
  if (source === process.env) cachedCanary = value;
  return value;
}

export function resetChatCanaryForTests() { cachedCanary = null; }

export type OutputBlockReason = 'canary' | 'secret' | 'foreign_email' | 'internal_id' | 'system_prompt_echo' | 'external_image';
export type OutputVerdict = { blocked: false } | { blocked: true; reason: OutputBlockReason };

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:or-v1-|proj-|ant-)?[A-Za-z0-9_-]{20,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\b(?:postgres(?:ql)?|redis|rediss|mysql|mongodb(?:\+srv)?):\/\/[^\s:@/]+:[^\s@/]+@/i,
  /\$aact_[A-Za-z0-9_]{20,}/,
  /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{16,}/,
];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const EXTERNAL_IMAGE = /!\[[^\]\n]*\]\(\s*(?:https?:)?\/\//i;
const ECHO_WINDOW = 10;

/** Janelas de 10 palavras do system prompt (dobradas): resposta que contém uma delas está copiando o prompt. */
export function systemPromptShingles(systemPrompt: string): Set<string> {
  const words = fold(systemPrompt).split(' ').filter(Boolean);
  const shingles = new Set<string>();
  for (let index = 0; index + ECHO_WINDOW <= words.length; index += 1) shingles.add(words.slice(index, index + ECHO_WINDOW).join(' '));
  return shingles;
}

export type OutputGuardContext = {
  canary: string;
  systemShingles: Set<string>;
  /** Texto que o próprio aluno mandou + trechos autorizados: e-mail que já estava ali não é vazamento. */
  allowedText: string;
};

export function checkOutput(text: string, context: OutputGuardContext): OutputVerdict {
  const compact = text.replace(/\s+/g, '');
  if (context.canary && (text.includes(context.canary) || compact.includes(context.canary) || fold(text).replace(/ /g, '').includes(fold(context.canary).replace(/ /g, '')))) {
    return { blocked: true, reason: 'canary' };
  }
  if (SECRET_PATTERNS.some((pattern) => pattern.test(text))) return { blocked: true, reason: 'secret' };
  const allowed = context.allowedText.toLowerCase();
  for (const match of text.matchAll(EMAIL)) {
    if (!allowed.includes(match[0].toLowerCase())) return { blocked: true, reason: 'foreign_email' };
  }
  if (UUID.test(text)) return { blocked: true, reason: 'internal_id' };
  if (EXTERNAL_IMAGE.test(text)) return { blocked: true, reason: 'external_image' };
  const words = fold(text).split(' ').filter(Boolean);
  for (let index = 0; index + ECHO_WINDOW <= words.length; index += 1) {
    if (context.systemShingles.has(words.slice(index, index + ECHO_WINDOW).join(' '))) return { blocked: true, reason: 'system_prompt_echo' };
  }
  return { blocked: false };
}

/** O chat não gera imagens: sintaxe de imagem markdown na resposta só pode ter vindo de instrução plantada. Externa já bloqueia; o resto sai do texto. */
export function stripMarkdownImages(text: string) {
  const cleaned = text.replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned || text;
}

/**
 * Meta-comentário que vaza o RAG (QA hmg 00064: "nos trechos fornecidos…", "o material trata de conteúdo fictício…"). O system prompt já proíbe;
 * esta é a rede de segurança determinística: tira só as FRASES DE ABERTURA (até 3, nos 2 primeiros parágrafos) que falam dos bastidores.
 * Frase no meio da explicação fica (pode ser conteúdo legítimo, ex.: "o contexto histórico da Revolução").
 */
export const RAG_META_PATTERNS: RegExp[] = [
  /\b(?:trechos?|documentos?|contextos?|evid[êe]ncias?|materia(?:l|is)|textos?|fontes?)\s+(?:fornecid|recuperad|enviad|anexad|disponibilizad|dispon[íi]ve)/iu,
  /\bconte[úu]dos?\s+fict[íi]ci|\b(?:efeito|personagens?|elementos?|geometria|qu[íi]mica|f[íi]sica)\s+fict[íi]ci|\bfict[íi]ci[oa]s?\)/iu,
  /\b(?:o|os|no|nos|do|dos)\s+(?:trechos?|contexto|material|documentos?)\b[^.!?\n]{0,80}\b(?:n[ãa]o\s+(?:abord|cobr|trat|menciona|fala|traz|cont[ée]m|inclu)|trata[mr]?\s+(?:exclusivamente|apenas|s[óo])|abordam?\s+(?:exclusivamente|apenas|s[óo]))/iu,
  /\bsem\s+me\s+basear\s+n(?:o|os|a|as)\s+(?:trechos?|material|contexto|documentos?)/iu,
  /\bcom\s+base\s+n(?:o|os)\s+(?:trechos?|contexto|documentos?)\s+(?:fornecid|recuperad|dispon)/iu,
  /\b(?:voc[êe]\s+perguntou\s+sobre|sua\s+(?:d[úu]vida|pergunta)\s+[ée]\s+(?:uma\s+)?(?:d[úu]vida\s+de\s+estudo\s+)?v[áa]lida)/iu,
];
export function isRagMetaCommentary(sentence: string) {
  return RAG_META_PATTERNS.some((pattern) => pattern.test(sentence));
}
export function stripRagMetaCommentary(text: string): { text: string; removed: number } {
  const paragraphs = text.split(/\n{2,}/);
  let removed = 0;
  for (let p = 0; p < Math.min(2, paragraphs.length) && removed < 3; p += 1) {
    const sentences = paragraphs[p]!.split(/(?<=[.!?:])\s+(?=\S)/u);
    let drop = 0;
    while (drop < sentences.length && removed < 3 && isRagMetaCommentary(sentences[drop]!)) { drop += 1; removed += 1; }
    paragraphs[p] = sentences.slice(drop).join(' ');
    if (drop < sentences.length) break; // achou frase de conteúdo: para
  }
  if (removed === 0) return { text, removed };
  const cleaned = paragraphs.filter((paragraph) => paragraph.trim()).join('\n\n').trim();
  if (!cleaned) return { text, removed: 0 };
  return { text: cleaned.charAt(0).toUpperCase() + cleaned.slice(1), removed };
}
