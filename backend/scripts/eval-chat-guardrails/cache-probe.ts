/**
 * Sonda de cache de prompt da geração do chat (DeepInfra via OpenRouter), com a montagem REAL do prompt (ChatPromptBuilder + ChatContextAssembler).
 * Mede prompt_tokens, cached_tokens e o fornecedor que atendeu, por cenário: mesmo pedido 2x, perguntas diferentes no mesmo monitor, datamarking off/on.
 *
 * Uso: OPENROUTER_ENV_FILE=<arquivo .env com OPENROUTER_API_KEY> npx tsx scripts/eval-chat-guardrails/cache-probe.ts [--model m] [--order a,b] [--fallbacks true|false] [--effort none|omit] [--max 1200] [--big true] [--gaps 5,5,30]
 * Resultado 15/12 (hmg 00070, d666137): system byte a byte fixo; DeepInfra cacheia 1 280 tokens (o system) a partir do 2º pedido, igual com datamarking off/on.
 * O acerto depende de a réplica do DeepInfra já ter visto o prefixo: system recém-alterado começa frio e esquenta com o tráfego.
 * A chave é lida só da linha OPENROUTER_API_KEY do arquivo e nunca é impressa. Não usa dados de alunos: trechos e perguntas são fictícios.
 */
import { readFileSync } from 'node:fs';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1] ?? '');
const MODEL = args.get('model') ?? 'deepseek/deepseek-v4-flash';
const ORDER = (args.get('order') ?? 'deepinfra/fp8,parasail').split(',').filter(Boolean);
const FALLBACKS = (args.get('fallbacks') ?? 'true') === 'true';
const EFFORT = args.get('effort') ?? 'none';
const ONLY = args.get('only')?.split(',') ?? null;

function apiKey() {
  const file = process.env.OPENROUTER_ENV_FILE;
  if (!file) throw new Error('Defina OPENROUTER_ENV_FILE.');
  const line = readFileSync(file, 'utf8').split('\n').find((item) => item.startsWith('OPENROUTER_API_KEY='));
  const key = line?.slice('OPENROUTER_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
  if (!key) throw new Error('OPENROUTER_API_KEY ausente no arquivo.');
  return key;
}

const CHUNKS = [
  'Segunda lei de Newton: a força resultante sobre um corpo é igual ao produto da massa pela aceleração, F = m · a. A unidade de força no SI é o newton (N), igual a kg · m/s². Exemplo: um carrinho de 2 kg sob força resultante de 10 N acelera a 5 m/s².',
  'Primeira lei de Newton (inércia): um corpo em repouso tende a permanecer em repouso e um corpo em movimento retilíneo uniforme tende a continuar assim, a menos que uma força resultante não nula atue sobre ele.',
  'Terceira lei de Newton (ação e reação): a toda ação corresponde uma reação de mesma intensidade, mesma direção e sentido oposto, aplicadas em corpos diferentes.',
];

async function main() {
  const key = apiKey();
  const { ChatPromptBuilder, buildSystemPrompt } = await import('../../src/modules/chat/services/chat-prompt.builder.js');
  const { ChatContextAssembler } = await import('../../src/modules/chat/rag/services/chat-context.assembler.js');
  const canary = 'mm-cacheprobe00000000000'; // fixo; o canário real também é fixo por deploy
  const builder = new ChatPromptBuilder(canary);
  const rag = (chunks: string[]) => ({
    used: true, retrievalQuery: 'q', context: chunks.join('\n\n'),
    citations: chunks.map((content, index) => ({ chunkId: `c${index}`, documentId: 'd1', blockId: null, pageStart: 12 + index, pageEnd: 12 + index, score: 0.8, content })),
    metrics: { candidateCount: chunks.length, selectedCount: chunks.length, durationMs: 1 },
  }) as never;
  const provider = { order: ORDER, ...(FALLBACKS ? { only: ONLY ?? ORDER } : {}), allow_fallbacks: FALLBACKS, data_collection: 'deny', zdr: true };

  async function call(label: string, messages: unknown) {
    const startedAt = Date.now();
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages, temperature: 0.2, max_tokens: Number(args.get('max') ?? 120), ...(EFFORT === 'omit' ? {} : { reasoning: { effort: EFFORT } }), provider, usage: { include: true } }),
    });
    const payload = await response.json() as any;
    const row = { label, status: response.status, provider: payload.provider ?? null, prompt: payload.usage?.prompt_tokens ?? null, cached: payload.usage?.prompt_tokens_details?.cached_tokens ?? null, ms: Date.now() - startedAt, error: payload.error?.message?.slice(0, 120) ?? null };
    console.log(JSON.stringify(row));
    await new Promise((resolve) => setTimeout(resolve, 800));
    return row;
  }

  // --big: trechos do tamanho dos de hmg (~6–7 mil caracteres no bloco do aluno, como nos logs da 00070).
  const chunks = args.get('big') === 'true' ? CHUNKS.flatMap((text, index) => [text, `${text} Revisão ${index}: ${text}`, `Exercício resolvido ${index}: ${text} ${text}`]) : CHUNKS;
  const ask = (assembler: InstanceType<typeof ChatContextAssembler>, message: string) => builder.build({
    message, history: [], questionContext: null,
    ragContext: assembler.assemble({ message, history: [], questionContext: null, rag: rag(chunks) }),
  } as never);

  const systemTokensHint = buildSystemPrompt(canary).length;
  console.log(JSON.stringify({ model: MODEL, provider, effort: EFFORT, systemChars: systemTokensHint }));
  const gaps = (args.get('gaps') ?? '').split(',').filter(Boolean).map(Number);
  if (gaps.length > 0) {
    // Tempo de vida do cache: perguntas diferentes (mesmo system) separadas por intervalos crescentes.
    const assembler = new ChatContextAssembler({ chunkMaxChars: 1_200, datamarking: true });
    const questions = ['O que é inércia?', 'Defina aceleração.', 'O que é força resultante?', 'Qual a unidade de força?', 'O que é ação e reação?', 'O que é peso?', 'O que é massa?'];
    await call('gap 0s', ask(assembler, questions[0]!));
    for (const [index, gap] of gaps.entries()) {
      await new Promise((resolve) => setTimeout(resolve, gap * 1000));
      await call(`gap ${gap}s`, ask(assembler, questions[(index + 1) % questions.length]!));
    }
    return;
  }
  for (const datamarking of [false, true]) {
    const assembler = new ChatContextAssembler({ chunkMaxChars: 1_200, datamarking });
    const tag = datamarking ? 'dm-on' : 'dm-off';
    const same = ask(assembler, 'O que diz a segunda lei de Newton?');
    await call(`${tag} mesmo-pedido #1`, same);
    await call(`${tag} mesmo-pedido #2 (bytes iguais)`, same);
    await call(`${tag} mesmo-pedido #3 (remontado)`, ask(assembler, 'O que diz a segunda lei de Newton?'));
    await call(`${tag} outra-pergunta A`, ask(assembler, 'Qual a diferença entre massa e peso?'));
    await call(`${tag} outra-pergunta B`, ask(assembler, 'Explique a terceira lei de Newton com um exemplo.'));
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
