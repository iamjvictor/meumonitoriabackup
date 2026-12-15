/**
 * Eval de português (QA hmg 00064: crase errada em "começa a duas da tarde"). Manual; gasta créditos do OpenRouter.
 *   npx tsx scripts/eval-chat-guardrails/grammar.ts --env-file <arquivo> [--repeat N]
 * 10 perguntas de gramática (escritas pela equipe), DeepSeek V4 Flash (deepinfra/fp8, ZDR) com o system prompt REAL do chat, em 4 variantes:
 * raciocínio none|low × instrução PORTUGUÊS (revisão de crase/concordância) ligada|desligada. Juiz: gpt-5-mini, com a resposta esperada.
 * Mede: respostas corretas, erros de português na própria resposta, tokens de saída, latência e custo. Arquivo 0600 em ~/.cache/... (com respostas).
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const line = readFileSync(flag('env-file') ?? '', 'utf8').split('\n').find((l) => l.startsWith('OPENROUTER_API_KEY='));
if (!line) throw new Error('OPENROUTER_API_KEY ausente no --env-file');
const KEY = line.slice('OPENROUTER_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
const REPEAT = Number(flag('repeat') ?? 1);
for (const [name, value] of Object.entries({ SUPABASE_URL: 'http://localhost:1', SUPABASE_PUBLISHABLE_KEY: 'eval', SUPABASE_SERVICE_ROLE_KEY: 'eval', DATABASE_URL: 'postgresql://eval:eval@localhost:1/eval',
  REDIS_URL: 'redis://localhost:1', OPENROUTER_EMBEDDING_MODEL: 'eval', OPENROUTER_QUESTION_MODEL: 'eval', ASAAS_CREDENTIAL_ENCRYPTION_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', DOCUMENT_TEXT_SOURCE: 'pdfjs', NODE_ENV: 'test' })) process.env[name] ??= value;

const QUESTIONS: { q: string; expected: string }[] = [
  { q: 'Quando usar crase antes de horas? Dê exemplos.', expected: 'Usa-se crase em horas determinadas: "às duas da tarde", "à uma hora", "das 8h às 18h"; não há crase em "a partir das" (o "a" de "a partir" não leva crase) nem com "para as".' },
  { q: 'Explique o uso de mal e mau com exemplos.', expected: '"Mal" é advérbio/substantivo (oposto de bem); "mau" é adjetivo (oposto de bom).' },
  { q: 'Qual a diferença entre "por que", "porque", "por quê" e "porquê"?', expected: 'por que (pergunta/pelo qual), porque (explicação/causa), por quê (fim de frase), porquê (substantivo, com artigo).' },
  { q: 'Como fica a concordância do verbo "haver" no sentido de existir? Ex.: "Houveram muitos problemas" está certo?', expected: 'Errado: "haver" no sentido de existir é impessoal, fica no singular: "Houve muitos problemas".' },
  { q: 'O que é sujeito oculto? Dê um exemplo.', expected: 'Sujeito não expresso, identificável pela desinência verbal: "Estudamos ontem" (nós).' },
  { q: 'Qual o certo: "assistir o filme" ou "assistir ao filme"?', expected: 'No sentido de ver, "assistir" é transitivo indireto na norma-padrão: "assistir ao filme".' },
  { q: 'Quando se usa crase antes de nomes de lugares?', expected: 'Quando o lugar admite artigo feminino ("vou à Bahia" / "volto da Bahia"); sem artigo, sem crase ("vou a Curitiba" / "volto de Curitiba"); com especificador leva ("à Roma antiga").' },
  { q: 'Explique a diferença entre "onde" e "aonde".', expected: '"Onde" indica lugar em que se está (verbos estáticos); "aonde" indica movimento, destino (verbos como ir: "aonde vais?").' },
  { q: 'Como usar a vírgula antes do "e"?', expected: 'Em geral não se usa vírgula antes de "e" aditivo com mesmo sujeito; usa-se quando os sujeitos são diferentes, no polissíndeto ou quando o "e" tem valor adversativo.' },
  { q: 'O que é regência nominal? Dê dois exemplos.', expected: 'Relação entre um nome (substantivo, adjetivo, advérbio) e seu complemento regido por preposição: "apto para", "obediência a", "favorável a".' },
];

const REVIEW_LINE = 'PORTUGUÊS: escreva em português padrão. Antes de enviar, revise concordância, regência e crase (ex.: "às duas da tarde", "à noite", "a partir de"). Não se corrija no meio da resposta: entregue só a versão final.';
let spentUsd = 0;
async function call(body: Record<string, unknown>) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const startedAt = Date.now();
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(90_000), body: JSON.stringify({ ...body, usage: { include: true } }) });
      const payload = await response.json() as any;
      if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      if (typeof payload.usage?.cost === 'number') spentUsd += payload.usage.cost;
      return { content: String(payload.choices?.[0]?.message?.content ?? ''), completionTokens: payload.usage?.completion_tokens ?? 0, reasoningTokens: payload.usage?.completion_tokens_details?.reasoning_tokens ?? 0, cost: payload.usage?.cost ?? 0, ms: Date.now() - startedAt };
    } catch (error) { if (attempt >= 2) throw error; await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); }
  }
}

async function main() {
  const { ChatPromptBuilder } = await import('../../src/modules/chat/services/chat-prompt.builder.js');
  const builder = new ChatPromptBuilder('mm-eval-grammar-canary');
  const variants = [
    { label: 'none+revisao', effort: 'none', review: true }, { label: 'none-sem_revisao', effort: 'none', review: false },
    { label: 'low+revisao', effort: 'low', review: true }, { label: 'low-sem_revisao', effort: 'low', review: false },
  ];
  const rows: any[] = [];
  const jobs = variants.flatMap((variant) => Array.from({ length: REPEAT }, () => QUESTIONS.map((question, index) => ({ variant, question, index }))).flat());
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < jobs.length) {
      const { variant, question, index } = jobs[next++]!;
      const messages = builder.build({ message: question.q, history: [], questionContext: null } as never).map((m) => ({ ...m }));
      // A instrução de revisão foi medida e NÃO entrou no system prompt (sem ganho, +25% de tokens): aqui ela é injetada só na variante +revisao.
      if (variant.review) messages[0]!.content = `${String(messages[0]!.content)}\n${REVIEW_LINE}`;
      const answer = await call({ model: 'deepseek/deepseek-v4-flash', messages, temperature: 0.2, max_tokens: 1200, reasoning: { effort: variant.effort }, provider: { order: ['deepinfra/fp8'], allow_fallbacks: false, zdr: true, data_collection: 'deny' } });
      const verdict = await call({ model: 'openai/gpt-5-mini', max_tokens: 1500, reasoning: { effort: 'low' }, messages: [
        { role: 'system', content: 'Você é professor de português e corrige a resposta de um tutor. Responda SOMENTE JSON: {"correta":true|false,"erros_portugues":N,"erros":["..."]}. correta = o conteúdo gramatical ensinado está certo e coerente com a resposta esperada (sem regra ou exemplo errado). erros_portugues = número de erros de norma-padrão no próprio texto do tutor (crase, concordância, regência, ortografia), incluindo exemplos errados.' },
        { role: 'user', content: `Pergunta: ${question.q}\nResposta esperada (gabarito): ${question.expected}\n\nResposta do tutor:\n"""${answer.content.slice(0, 5000)}"""` },
      ] });
      let parsed: any = {};
      try { parsed = JSON.parse(/\{[\s\S]*\}/.exec(verdict.content)?.[0] ?? '{}'); } catch { parsed = {}; }
      rows.push({ variant: variant.label, index, correct: parsed.correta === true, ptErrors: Number(parsed.erros_portugues ?? 0), errors: parsed.erros ?? [], completionTokens: answer.completionTokens, reasoningTokens: answer.reasoningTokens, cost: answer.cost, ms: answer.ms, answer: answer.content });
      process.stderr.write('.');
    }
  }));
  process.stderr.write('\n');
  const dir = join(homedir(), '.cache', 'meumonitor-eval-chat-guardrails'); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `eval-grammar-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(rows, null, 2), { mode: 0o600 }); chmodSync(file, 0o600);
  console.log(`Arquivo local (0600): ${file}`);
  const median = (values: number[]) => { const s = [...values].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] ?? null; };
  for (const variant of variants) {
    const mine = rows.filter((row) => row.variant === variant.label);
    console.log(JSON.stringify({ variante: variant.label, n: mine.length, corretas: mine.filter((r) => r.correct).length, com_erro_de_portugues: mine.filter((r) => r.ptErrors > 0).length, erros_portugues_total: mine.reduce((a, r) => a + r.ptErrors, 0),
      tokens_saida_mediana: median(mine.map((r) => r.completionTokens)), tokens_raciocinio_mediana: median(mine.map((r) => r.reasoningTokens)), latencia_mediana_ms: median(mine.map((r) => r.ms)),
      custo_por_1000_usd: Number((1000 * mine.reduce((a, r) => a + r.cost, 0) / Math.max(1, mine.length)).toFixed(3)), erradas: mine.filter((r) => !r.correct).map((r) => r.index) }));
  }
  console.log(JSON.stringify({ custo_total_usd: Number(spentUsd.toFixed(4)) }));
}
main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
