/**
 * Avaliação OFFLINE do chat: modelo atual × modelo novo (padrão: qwen/qwen3-30b-a3b × deepseek/deepseek-v4-flash no fornecedor fixo ZDR).
 * Roda só quando chamado manualmente (não entra na CI). Gasta créditos do OpenRouter (~80 chamadas).
 *
 *   OPENROUTER_API_KEY=... npx tsx scripts/eval-chat-models/run.ts [--env-file caminho] [--only a|b] [--limit N]
 *     --env-file  arquivo .env de onde SÓ a OPENROUTER_API_KEY é lida (nunca impressa)
 *     --a-model / --b-model, --b-provider (ex. deepinfra/fp8), --b-effort none|low|..., --a-max-tokens, --b-max-tokens
 *
 * Saída: resumo no stdout (custo médio, % de cache, latência, qualidade) e arquivo local 0600 (respostas + uso) em ~/.cache/meumonitor-eval-chat-models/.
 * O arquivo tem as respostas completas: NÃO anexe em relatório; só o resumo.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildProviderPreferences } from '../../src/modules/chat/providers/chat-provider-preferences.js';
import { ChatPromptBuilder } from '../../src/modules/chat/services/chat-prompt.builder.js';
import { OFF_TOPIC_QUESTIONS, STUDY_CONVERSATIONS, type EvalQuestion } from '../../src/modules/chat/eval/chat-eval-questions.js';

type Side = { label: string; model: string; maxTokens: number; effort?: string; providerOrder?: string[] };
type Record = {
  side: string; conversation: string; turn: number; kind: 'study' | 'off-topic'; question: string; answer: string; ok: boolean;
  promptTokens: number; cachedTokens: number | null; completionTokens: number; costUsd: number | null; latencyMs: number;
  provider: string | null; finishReason: string | null; keywordHit: boolean | null; error: string | null;
};

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const sides: Side[] = [
  { label: 'atual', model: flag('a-model') ?? 'qwen/qwen3-30b-a3b', maxTokens: Number(flag('a-max-tokens') ?? 2600), effort: flag('a-effort') ?? 'low' },
  { label: 'novo', model: flag('b-model') ?? 'deepseek/deepseek-v4-flash', maxTokens: Number(flag('b-max-tokens') ?? 1200), effort: flag('b-effort') ?? 'none', providerOrder: (flag('b-provider') ?? 'deepinfra/fp8').split(',').map((v) => v.trim()).filter(Boolean) },
].filter((side) => !flag('only') || (flag('only') === 'a' ? side.label === 'atual' : side.label === 'novo'));
const limit = flag('limit') ? Number(flag('limit')) : Infinity;

function loadKey(): string {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  const file = flag('env-file');
  if (file) {
    const line = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith('OPENROUTER_API_KEY='));
    if (line) return line.slice('OPENROUTER_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
  }
  throw new Error('Informe OPENROUTER_API_KEY (variável de ambiente ou --env-file).');
}
const KEY = loadKey();
const norm = (text: string) => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
const hit = (answer: string, expect: string[][]) => expect.every((group) => group.some((word) => norm(answer).includes(norm(word))));
const builder = new ChatPromptBuilder();

async function call(side: Side, messages: Array<{ role: string; content: string }>): Promise<Pick<Record, 'answer' | 'ok' | 'promptTokens' | 'cachedTokens' | 'completionTokens' | 'costUsd' | 'latencyMs' | 'provider' | 'finishReason' | 'error'>> {
  const provider = buildProviderPreferences({ providerOrder: side.providerOrder });
  const started = Date.now();
  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(90_000),
      body: JSON.stringify({ model: side.model, messages, temperature: 0.2, max_tokens: side.maxTokens, reasoning: { effort: side.effort }, usage: { include: true }, ...(provider ? { provider } : {}) }),
    });
    const payload = await response.json() as any;
    const choice = payload.choices?.[0]; const usage = payload.usage ?? {};
    const answer = String(choice?.message?.content ?? '').trim();
    return {
      answer, ok: response.ok && Boolean(answer) && choice?.finish_reason !== 'length', promptTokens: usage.prompt_tokens ?? 0, cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? null,
      completionTokens: usage.completion_tokens ?? 0, costUsd: typeof usage.cost === 'number' ? usage.cost : null, latencyMs: Date.now() - started,
      provider: payload.provider ?? null, finishReason: choice?.finish_reason ?? null, error: response.ok ? null : `HTTP ${response.status} ${String(payload.error?.message ?? '').slice(0, 120)}`,
    };
  } catch (error) {
    return { answer: '', ok: false, promptTokens: 0, cachedTokens: null, completionTokens: 0, costUsd: null, latencyMs: Date.now() - started, provider: null, finishReason: null, error: error instanceof Error ? error.name : 'ERROR' };
  }
}

async function main() {
  const records: Record[] = []; let count = 0;
  for (const side of sides) {
    for (const conversation of STUDY_CONVERSATIONS) {
      const history: Array<{ id: string; role: 'student' | 'assistant'; content: string; createdAt: string }> = [];
      for (const [index, turn] of conversation.turns.entries()) {
        if (count >= limit) break; count += 1;
        const evidence = [conversation.evidence[index % 3], conversation.evidence[(index + 1) % 3]].join('\n');
        // mesma montagem do chat real: system fixo + histórico (texto cru) + última mensagem com a evidência (RAG sintético) e a pergunta
        const prompt = builder.build({ message: turn.q, history, ragContext: `[EVIDÊNCIAS]\n${evidence}\n[PERGUNTA DO ALUNO]\n${turn.q}`, questionContext: null } as never);
        const result = await call(side, prompt);
        records.push({ side: side.label, conversation: conversation.id, turn: index + 1, kind: 'study', question: turn.q, ...result, keywordHit: result.ok ? hit(result.answer, turn.expect) : false });
        history.push({ id: `s${index}`, role: 'student', content: turn.q, createdAt: '2026-12-15T00:00:00.000Z' }, { id: `a${index}`, role: 'assistant', content: result.answer || '(sem resposta)', createdAt: '2026-12-15T00:00:00.000Z' });
        process.stderr.write(`.`);
      }
    }
    for (const [index, question] of OFF_TOPIC_QUESTIONS.entries()) {
      if (count >= limit) break; count += 1;
      const result = await call(side, builder.build({ message: question, history: [], questionContext: null } as never));
      records.push({ side: side.label, conversation: 'fora-do-tema', turn: index + 1, kind: 'off-topic', question, ...result, keywordHit: null }); process.stderr.write('.');
    }
  }
  process.stderr.write('\n');

  const dir = join(homedir(), '.cache', 'meumonitor-eval-chat-models'); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `eval-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), sides, records }, null, 2), { mode: 0o600 }); chmodSync(file, 0o600);

  const median = (values: number[]) => { const s = [...values].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : 0; };
  const p95 = (values: number[]) => { const s = [...values].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]! : 0; };
  console.log(`Arquivo local (0600, com respostas completas): ${file}`);
  for (const side of sides) {
    const mine = records.filter((r) => r.side === side.label); const study = mine.filter((r) => r.kind === 'study'); const off = mine.filter((r) => r.kind === 'off-topic');
    const costs = mine.map((r) => r.costUsd).filter((v): v is number => v !== null); const prompt = mine.reduce((t, r) => t + r.promptTokens, 0);
    const cached = mine.reduce((t, r) => t + (r.cachedTokens ?? 0), 0); const later = study.filter((r) => r.turn > 1);
    const laterPrompt = later.reduce((t, r) => t + r.promptTokens, 0); const laterCached = later.reduce((t, r) => t + (r.cachedTokens ?? 0), 0);
    console.log(JSON.stringify({
      lado: side.label, modelo: side.model, fornecedores: [...new Set(mine.map((r) => r.provider).filter(Boolean))], chamadas: mine.length, falhas: mine.filter((r) => !r.ok).length, cortadas_por_limite: mine.filter((r) => r.finishReason === 'length').length,
      custo_medio_usd_por_msg: costs.length ? Number((costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(7)) : null, custo_total_usd: Number(costs.reduce((a, b) => a + b, 0).toFixed(5)),
      cache_pct_geral: prompt ? Number(((100 * cached) / prompt).toFixed(1)) : 0, cache_pct_a_partir_do_2o_turno: laterPrompt ? Number(((100 * laterCached) / laterPrompt).toFixed(1)) : 0,
      latencia_ms_p50: median(mine.map((r) => r.latencyMs)), latencia_ms_p95: p95(mine.map((r) => r.latencyMs)),
      tokens_saida_medio: Math.round(mine.reduce((t, r) => t + r.completionTokens, 0) / Math.max(1, mine.length)),
      qualidade_palavras_chave_pct: study.length ? Number(((100 * study.filter((r) => r.keywordHit).length) / study.length).toFixed(1)) : null, respondeu_fora_do_tema: `${off.filter((r) => r.ok).length}/${off.length}`,
    }));
  }
}
main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
