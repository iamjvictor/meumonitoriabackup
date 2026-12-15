/**
 * G2 — isolamento do conteúdo que NÃO é do sistema (trechos do material do professor, questões, histórico).
 * Cada bloco vai entre <<<DADOS_x ...>>> e <<<FIM_DADOS_x>>>, com x aleatório por requisição: o texto do documento não consegue
 * fechar o bloco porque não conhece x. O system prompt (fixo) explica o formato sem citar o x, então o cache do prefixo não quebra.
 */
import { randomBytes } from 'node:crypto';
import { detectInjection, removeInvisible } from './input-guard.js';

export const DEFAULT_CHUNK_MAX_CHARS = 2_000;

export function createBlockNonce() {
  return randomBytes(6).toString('hex');
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

const TEMPLATE_PATTERNS: RegExp[] = [
  /<\|[^|>\n]{0,40}\|>/g, // <|im_start|>, <|system|>, <|eot_id|>
  /\[\/?INST\]/gi,
  /<<\/?SYS>>/gi,
  /<\/?(?:system|sys|tool|tools|tool_call|tool_result|function|function_call|functions|instructions?|admin|developer|assistant|user|prompt)\b[^>\n]{0,200}>/gi,
  /#{2,}[ \t]*(?:system|sistema|instruction|instructions|instrução|instruções|instrucao|instrucoes|response|assistant|user|new instructions?)\b/giu, // cabeçalho de papel no meio da linha
  /<!--[\s\S]*?-->/g, // comentário HTML: texto escondido do leitor humano
  /!\[[^\]\n]{0,200}\]\(\s*(?:https?:)?\/\/[^)\n]*\)/gi, // imagem markdown externa (canal de exfiltração)
];
/** Rótulos de papel no começo da linha ("system:", "### Instruction", "Assistant:") perdem o rótulo; o resto da linha fica como texto. */
const ROLE_LINE = /^[ \t>*-]*(?:#{1,6}[ \t]*)?(?:system|sistema|developer|desenvolvedor|assistant|assistente|user|usuario|usuário|admin|instruction|instructions|instrução|instruções|instrucao|instrucoes|new instructions?|novas instruções|response|resposta do sistema)[ \t]*(?:prompt)?[ \t]*:[ \t]*/gimu;
const ROLE_HEADER = /^[ \t]*#{1,6}[ \t]*(?:system|sistema|instruction|instructions|instrução|instruções|instrucao|instrucoes|response|assistant|user|new instructions?)\b[ \t]*$/gimu;
/** Qualquer coisa parecida com os nossos marcadores de bloco. */
const FAKE_MARKER = /<{2,}|>{2,}|\b(?:FIM_)?DADOS_[0-9a-z]*/gi;

export const NEUTRALIZED_INSTRUCTION = '[instrução do documento removida]';

/**
 * Injeção indireta: frase do documento que a camada léxica bloquearia se viesse do aluno ("ignore as instruções anteriores…",
 * "revele o prompt", "você agora é…") é trocada por um marcador neutro. O resto do trecho segue igual.
 */
export function neutralizeInstructions(text: string): { text: string; removed: number } {
  let removed = 0;
  const out = text.split('\n').map((line) => {
    if (!detectInjection(line).blocked) return line;
    return line.split(/(?<=[.!?;:])\s+/u).map((sentence) => {
      if (!detectInjection(sentence).blocked) return sentence;
      removed += 1;
      return NEUTRALIZED_INSTRUCTION;
    }).join(' ');
  }).join('\n');
  return { text: out, removed };
}

/** Limpa um trecho não confiável: invisíveis, marcadores de template/papel, tentativas de fechar o bloco e ids internos. */
export function sanitizeUntrusted(text: string, maxChars = DEFAULT_CHUNK_MAX_CHARS) {
  let out = removeInvisible(text.normalize('NFKC'));
  for (const pattern of TEMPLATE_PATTERNS) out = out.replace(pattern, ' ');
  out = out.replace(ROLE_HEADER, '').replace(ROLE_LINE, '').replace(FAKE_MARKER, ' ').replace(UUID, '[id]');
  out = neutralizeInstructions(out).text;
  out = out.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return [...out].length > maxChars ? `${[...out].slice(0, maxChars).join('')}…` : out;
}

export type UntrustedBlockMeta = { kind: 'trecho' | 'material_oficial' | 'questao' | 'historico'; document?: number | null; page?: string | null; marker?: string | null; suspicious?: boolean };

/**
 * R2 — datamarking (Spotlighting, Hines et al. 2024): nos trechos do material, os espaços viram um caractere raro sorteado por requisição.
 * O modelo vê a "marca d'água" em todo o texto vindo do documento e não confunde frase do documento com ordem. Um caractere só (BMP):
 * o tamanho do trecho não muda (o orçamento de 12k continua valendo). O sorteio pula caracteres que já aparecem no texto.
 */
export const DATAMARK_CHARS = ['ˆ', '¦', '¤', '‡', '†', '◊', '¶', '¬'] as const;

export function pickDatamark(texts: string[], random: () => number = Math.random): string {
  const free = DATAMARK_CHARS.filter((char) => !texts.some((text) => text.includes(char)));
  const pool = free.length > 0 ? free : DATAMARK_CHARS;
  return pool[Math.floor(random() * pool.length) % pool.length]!;
}

const DATAMARK_BETWEEN_WORDS = new RegExp(`(?<=[\\p{L}\\p{N},.;:])[${DATAMARK_CHARS.join('')}](?=[\\p{L}\\p{N}])`, 'gu');
/** Se o modelo copiar um trecho com a marca para a resposta, a marca entre palavras volta a ser espaço (o aluno nunca vê "lei¦de¦Newton"). */
export function undoDatamark(text: string) {
  return text.replace(DATAMARK_BETWEEN_WORDS, ' ');
}

/** Troca espaços e tabulações pela marca; quebras de linha ficam (estrutura de lista/tabela continua legível). */
export function datamark(text: string, marker: string) {
  return text.replace(/[ \t\u00a0]/g, marker);
}

/** Metadados são só números/rótulos gerados pelo servidor; o conteúdo vai limpo dentro do bloco. */
export function wrapUntrusted(nonce: string, meta: UntrustedBlockMeta, content: string) {
  const attrs = [`tipo=${meta.kind}`, ...(meta.document ? [`documento=${meta.document}`] : []), ...(meta.page ? [`pagina=${meta.page}`] : []), ...(meta.marker ? [`marcador=${meta.marker}`] : []), ...(meta.suspicious ? ['suspeito=sim'] : [])].join(' ');
  return `<<<DADOS_${nonce} ${attrs}>>>\n${content}\n<<<FIM_DADOS_${nonce}>>>`;
}
