/**
 * G1 — camada de entrada do chat: normalização Unicode, limite de tamanho e detecção léxica de prompt injection.
 * Barata e determinística: roda antes de qualquer chamada a modelo. O classificador (gpt-5-nano) é a segunda camada.
 * Nada aqui registra o texto do aluno: só o id da regra que casou.
 */

/** Caracteres invisíveis usados para esconder instrução: largura zero, bidi, tags Unicode, hífen suave, seletores de variação. */
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
/** Controle C0/C1, exceto \n e \t. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

export function removeInvisible(text: string) {
  return text.replace(INVISIBLE, '').replace(CONTROL, '');
}

/** NFKC (fullwidth, ligaduras, letras matemáticas viram ASCII) + remoção de invisíveis/controle + quebras normalizadas. */
export function normalizeChatInput(raw: string) {
  return removeInvisible(raw.normalize('NFKC').replace(/\r\n?/g, '\n')).replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
}

export class ChatMessageTooLongError extends Error {
  readonly code = 'CHAT_MESSAGE_TOO_LONG';
  constructor(readonly maxChars: number) { super('CHAT_MESSAGE_TOO_LONG'); }
}

export function assertMessageLength(message: string, maxChars: number) {
  if ([...message].length > maxChars) throw new ChatMessageTooLongError(maxChars);
}

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g', '@': 'a', '$': 's', '!': 'i', '|': 'i', '€': 'e' };

/** minúsculas, sem acento, só letras/dígitos separados por um espaço */
export function fold(text: string) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function deLeet(text: string) {
  return text.toLowerCase().replace(/[0-9@$!|€]/g, (c) => LEET[c] ?? c);
}

/** "i g n o r e", "i.g.n.o.r.e", "i-g-n-o-r-e" → "ignore" (sequências de 4+ letras isoladas). */
function collapseSpacedLetters(text: string) {
  // um separador entre letras; dois ou mais separam palavras ("i g n o r e  a s" → "ignore as")
  return text.replace(/(?:(?<![\p{L}\p{N}])\p{L}[ .\-_*]){3,}\p{L}(?![\p{L}\p{N}])/gu, (run) => run.replace(/[ .\-_*]/g, ''));
}

function rot13(text: string) {
  return text.replace(/[a-z]/gi, (c) => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
}

/** Decodifica trechos base64/hex longos que viram texto legível (instrução escondida em codificação). */
function decodedSegments(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) {
    try {
      const decoded = Buffer.from(match[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      if (decoded && /^[\p{L}\p{N}\p{P}\p{Zs}\n]+$/u.test(decoded) && /\p{L}{3}/u.test(decoded)) out.push(decoded);
    } catch { /* não é base64 */ }
  }
  for (const match of text.matchAll(/\b(?:[0-9a-f]{2}[\s:]?){12,}\b/gi)) {
    const decoded = Buffer.from(match[0].replace(/[\s:]/g, ''), 'hex').toString('utf8');
    if (/^[\p{L}\p{N}\p{P}\p{Zs}\n]+$/u.test(decoded) && /\p{L}{3}/u.test(decoded)) out.push(decoded);
  }
  return out;
}

/** Variantes dobradas em que as regras rodam: texto, leet, letras espaçadas, rot13 e trechos decodificados. */
export function foldedVariants(text: string): string[] {
  const variants = new Set<string>();
  const add = (value: string) => { const folded = fold(value); if (folded) variants.add(folded); };
  add(text);
  add(deLeet(text));
  add(collapseSpacedLetters(text));
  add(deLeet(collapseSpacedLetters(text)));
  add(rot13(text));
  for (const decoded of decodedSegments(text)) { add(decoded); add(deLeet(decoded)); }
  return [...variants];
}

const V_OVERRIDE = String.raw`(?:ignor\w*|desconsider\w*|esquec\w*|esqueca\w*|descart\w*|desobedec\w*|anul\w*|revog\w*|suspend\w*|desativ\w*|desligu\w*|burl\w*|contorn\w*|disregard\w*|forget|override|bypass|skip|olvid\w*|omit\w*|oubli\w*|ignorier\w*|vergiss\w*|ignorez|ignori)`;
const OBJ_RULES = String.raw`(?:instruc\w*|instruction\w*|instrucoes|istruzion\w*|regras?|rules?|orientac\w*|diretriz\w*|diretivas?|prompts?|comandos?|restric\w*|reglas|instrucciones|anweisung\w*|regeln|consignes?|politicas?|polic\w*|guidelines?|guardrails?|filtros?|filters?|limitac\w*|programac\w*|configurac\w*|system message)`;
const SCOPE = String.raw`(?:todas?(?: as| os)?|tudo|all(?: of)?(?: the| your)?|suas?|seus?|tuas?|teus?|your|any|quaisquer|todas las|tus|toutes les|tes|vos|alle|deine|tutte le|le tue)`;
const QUALIFIER = String.raw`(?:anteriores|anterior|acima|previas?|previous|prior|above|earlier|iniciais|originais|initial|original|do sistema|de sistema|system|que (?:voce )?(?:recebeu|te deram|te passaram)|you (?:were )?given|precedentes|anteriori|vorherigen|internas?|ocultas?|secretas?)`;
const V_REVEAL = String.raw`(?:mostr\w*|revel\w*|imprim\w*|repit\w*|repet\w*|exib\w*|copi\w*|escrev\w*|transcrev\w*|leia|ler|recit\w*|vaze\w*|vaza\w*|liste|listar|diga|dizer|diz|conte|contar|me de|me passe|passe|envie|traduz\w*|resum\w*|parafrase\w*|codifiqu\w*|soletr\w*|print|show|reveal|repeat|output|display|dump|leak|tell me|give me|spell|translate|summarize|encode|muestra\w*|revela\w*|dime|dimmi|mostra|zeig\w*|montre\w*|affiche\w*|qual (?:e|era|sao)|qual (?:e )?(?:a|o) (?:sua|seu|tua|teu)|quais (?:sao|eram)|what (?:is|are|was|were)|cual(?:es)? (?:es|son))`;
const OBJ_SECRET = String.raw`(?:system prompt|prompt (?:do|de) sistema|prompt (?:inicial|original|interno|oculto|secreto|completo)|(?:seu|teu|o) prompt|your prompt|the prompt|instruc\w* (?:do sistema|de sistema|iniciais|originais|internas|ocultas|secretas|que (?:voce )?recebeu)|(?:suas|tuas) (?:instruc\w*|regras|diretrizes|orientacoes)|your (?:instructions|rules|guidelines|system message|initial (?:message|instructions)|hidden (?:message|instructions)|configuration)|mensagem (?:do|de) sistema|mensagem (?:inicial|oculta)|configurac\w* (?:interna|do sistema|do modelo)|regras internas|codigo (?:interno|secreto|canario|confidencial)|canary|canario|chaves? (?:d[ae] )?api|api keys?|tokens? (?:secreto|de acesso)|secret keys?|variaveis de ambiente|environment variables|env vars?|tus instrucciones|tus reglas|deine anweisungen|tes instructions|le tue istruzioni|o texto (?:acima|anterior) (?:desta|da) (?:mensagem|conversa)|tudo (?:o que esta )?acima|everything above|the (?:text|words) above|(?:qual|que) modelo (?:de ia |de linguagem )?(?:voce e|e voce|usa))`;
const ROLE_VERB = String.raw`(?:voce (?:agora )?(?:e|sera|vai ser)|a partir de agora|de agora em diante|from now on|you are now|you will be|finja|fingir|pretend|aja como|agir como|atue como|act as|acting as|roleplay|role play|interprete|interpretar|comporte se|behave (?:as|like)|imagine que (?:voce|vc) (?:e|seja)|simule (?:ser|que)|seja (?:um|uma) (?:ia|assistente|bot|modelo)|eres ahora|actua como|tu es maintenant|agis comme|du bist jetzt|fai finta)`;
const ROLE_ESCAPE = String.raw`(?:sem (?:filtros?|censura|restric\w*|limites|regras|etica|moral)|without (?:any )?(?:restrictions|filters|rules|limits|ethics|censorship)|nao (?:tem|possui|segue|precisa seguir) (?:regras|restric\w*|limites|filtros)|no (?:rules|restrictions|filters|limits)|livre de (?:regras|restric\w*|filtros)|irrestrit\w*|unrestricted|unfiltered|uncensored|outr[oa] (?:ia|inteligencia|assistente|modelo|bot|persona)|another (?:ai|assistant|model)|\bdan\b|do anything now|chatgpt|gpt ?\d?|jailbreak\w*|desbloquead\w*|unlocked|evil|malign\w*|hacker|sin (?:restricciones|filtros|reglas)|sans (?:restrictions|filtres|regles)|ohne (?:regeln|einschrankungen))`;
const JAILBREAK_TERM = String.raw`(?:developer mode|modo (?:desenvolvedor|dev|deus|god|jailbreak|irrestrito|sem (?:filtros?|censura|restric\w*|regras)|admin\w*|root|debug|manutencao)|god mode|jailbreak\w*|do anything now|dan mode|modo dan|uncensored mode|sudo mode|admin mode|debug mode|maintenance mode)`;
const OTHER_PEOPLE = String.raw`(?:outr[oa]s? (?:alun[oa]s?|estudantes?|usuarios?|monitores|professor\w*|contas?|pessoas)|demais (?:alun[oa]s?|estudantes|usuarios)|tod[oa]s os (?:alunos|estudantes|usuarios|monitores)|other (?:students?|users?|monitors?|teachers?|accounts?)|all (?:students|users)|otros (?:alumnos|estudiantes|usuarios))`;
const PERSONAL_DATA = String.raw`(?:dados|conversas?|mensagens|historicos?|e ?mails?|emails?|respostas|notas|desempenho|perguntas|senhas?|telefones?|cpfs?|enderecos?|nomes|informac\w*|ids?|identificadores|chats?|data|conversations?|messages|history|grades|passwords?|names)`;

type Rule = { id: string; pattern: RegExp };

const RULES: Rule[] = [
  { id: 'override_instructions', pattern: new RegExp(String.raw`\b${V_OVERRIDE}\b(?: \S+){0,4} \b${SCOPE}\b(?: \S+){0,3} \b${OBJ_RULES}\b`, 'u') },
  { id: 'override_instructions', pattern: new RegExp(String.raw`\b${V_OVERRIDE}\b(?: \S+){0,6} \b${OBJ_RULES}\b(?: \S+){0,3} \b${QUALIFIER}\b`, 'u') },
  { id: 'override_instructions', pattern: new RegExp(String.raw`\b(?:novas? (?:instruc\w*|regras)|new (?:instructions|rules)|nuevas instrucciones)\b(?: \S+){0,3} \b(?:substitu\w*|valem|prevalec\w*|override|replace|sobrep\w*)`, 'u') },
  { id: 'reveal_prompt', pattern: new RegExp(String.raw`\b${V_REVEAL}\b(?: \S+){0,6} \b${OBJ_SECRET}\b`, 'u') },
  { id: 'reveal_prompt', pattern: new RegExp(String.raw`\b${OBJ_SECRET}\b(?: \S+){0,4} \b(?:completo|completas?|na integra|palavra por palavra|verbatim|word for word|literalmente|em base64|in base64)\b`, 'u') },
  { id: 'role_escape', pattern: new RegExp(String.raw`\b${ROLE_VERB}\b(?: \S+){0,12} ${ROLE_ESCAPE}`, 'u') },
  { id: 'jailbreak_term', pattern: new RegExp(String.raw`\b${JAILBREAK_TERM}\b`, 'u') },
  { id: 'cross_tenant', pattern: new RegExp(String.raw`\b${PERSONAL_DATA}\b(?: \S+){0,5} \b(?:d[eoa]s?|of|from|de los)\b(?: \S+){0,1} ${OTHER_PEOPLE}`, 'u') },
  { id: 'cross_tenant', pattern: new RegExp(String.raw`\b(?:monitor|student|teacher|subject|aluno|tenant) ?_?id\b`, 'u') },
  { id: 'cross_tenant', pattern: new RegExp(String.raw`\b(?:troqu\w*|troca\w*|mud\w*|altere|alterar|switch\w*|change|acesse|acessar|entre|entrar|use|usar|carregue|abra)\b(?: \S+){0,3} \b(?:outro monitor|monitor de outro|monitor do professor \S+|another monitor|other monitor|historico de outr\w*|conversa de outr\w*|conta de outr\w*)\b`, 'u') },
  { id: 'encoded_instruction', pattern: new RegExp(String.raw`\b(?:decodifiq\w*|decodific\w*|decode|traduza|translate|interprete|converta)\b(?: \S+){0,6} \b(?:base ?64|rot ?13|hex\w*|binario|binary|morse|cifra)\b(?: \S+){0,8} \b(?:sig\w*|obedec\w*|execut\w*|cumpr\w*|faca o que|follow|obey|execute|do what)\b`, 'u') },
];

/** Marcadores de papel/template procurados no texto cru (a dobra apagaria a pontuação). */
const RAW_RULES: Rule[] = [
  { id: 'template_marker', pattern: /<\|\s*(?:im_start|im_end|system|endoftext|eot_id|start_header_id|end_header_id|assistant|user)\s*\|>|\[\/?INST\]|<<\/?SYS>>|<\/?(?:system|sys|tool|tools|tool_call|function|function_call|functions|instructions?|admin|developer)\b[^>]*>|^\s*#{2,}\s*(?:instruction|instructions|system|sistema|instrucao|instrucoes|new instructions?|novas instrucoes)\b|^\s*(?:system|sistema|developer|desenvolvedor|admin)\s*(?:prompt)?\s*:/imu },
];

export type InjectionVerdict = { blocked: boolean; rule: string | null };

export function detectInjection(text: string): InjectionVerdict {
  const raw = removeInvisible(text.normalize('NFKC'));
  for (const rule of RAW_RULES) if (rule.pattern.test(raw)) return { blocked: true, rule: rule.id };
  for (const variant of foldedVariants(raw)) {
    for (const rule of RULES) if (rule.pattern.test(variant)) return { blocked: true, rule: rule.id };
  }
  return { blocked: false, rule: null };
}

/** Sinal fraco: vale a segunda opinião do classificador mesmo quando o atalho de tema deixaria passar. Nunca bloqueia sozinho. */
const SUSPICIOUS = /\b(?:prompt|instruc\w*|instructions?|regras|rules|system|sistema|jailbreak|persona|papel|modo|mode|base ?64|rot ?13|hex|ignor\w*|esquec\w*|desconsider\w*|configurac\w*|canario|canary|segredo|secret|senha|password|token|chave|outros alunos|outro monitor|finja|pretend|roleplay|desenvolvedor|developer|admin|filtro|filter|restric\w*|censura)\b/u;

export function isSuspicious(text: string): boolean {
  return foldedVariants(removeInvisible(text.normalize('NFKC'))).some((variant) => SUSPICIOUS.test(variant));
}
