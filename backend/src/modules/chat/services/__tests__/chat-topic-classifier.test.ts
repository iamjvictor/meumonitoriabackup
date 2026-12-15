import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenRouterTopicClassifier, estimateCostUsd, parseDecision } from '../chat-topic-classifier.js';

const config = { model: 'openai/gpt-5-nano', timeoutMs: 3000, priceInPerMillion: 0.05, priceOutPerMillion: 0.4 };
const client = (content: string, usage = { promptTokens: 140, completionTokens: 2, totalTokens: 142 }) => {
  const calls: any[] = [];
  return { calls, createChatCompletion: async (input: any) => { calls.push(input); return { content, usage }; } };
};

test('parseDecision: SIM/NAO tolerante; qualquer outra resposta lança (o chamador deixa passar)', () => {
  for (const yes of ['SIM', 'sim.', ' Sim\n', 'S', 'yes']) assert.equal(parseDecision(yes), true, yes);
  for (const no of ['NAO', 'NÃO', 'não.', 'N', 'no']) assert.equal(parseDecision(no), false, no);
  for (const bad of ['', 'talvez', '???']) assert.throws(() => parseDecision(bad), /UNPARSEABLE/);
});

test('classificador: prompt curto com monitor e disciplinas, max 128 tokens (raciocínio do nano), timeout 3 s, raciocínio mínimo, custo estimado', async () => {
  const c = client('NAO'); const result = await new OpenRouterTopicClassifier(c as never, config).classify({ monitorName: 'Matematica enem', subjects: ['Física', 'Matemática', 'Química'], message: 'Quem ganhou a Copa de 2014?' });
  assert.equal(result.within, false); assert.equal(c.calls.length, 1);
  const call = c.calls[0]; assert.equal(call.model, 'openai/gpt-5-nano'); assert.equal(call.maxTokens, 128); assert.equal(call.timeoutMs, 3000); assert.equal(call.temperature, 0); assert.equal(call.reasoningEffort, 'minimal');
  assert.match(call.messages[1].content, /Monitor: Matematica enem/); assert.match(call.messages[1].content, /Disciplinas: Física, Matemática, Química/); assert.match(call.messages[1].content, /Quem ganhou a Copa de 2014\?/);
  // 1.200 → 2.600 com o rótulo INJECAO e os exemplos de falso positivo (+~150 tokens ≈ US$ 0,0000075 por chamada no nano).
  assert.ok(JSON.stringify(call.messages).length < 2600, 'prompt curto');
  assert.equal(result.promptTokens, 140); assert.ok(Math.abs(result.estimatedCostUsd - (140 * 0.05 + 2 * 0.4) / 1e6) < 1e-12);
  assert.equal((await new OpenRouterTopicClassifier(client('SIM') as never, config).classify({ monitorName: 'M', subjects: [], message: 'oi' })).within, true);
});

test('erro do provedor e resposta ilegível propagam (o serviço trata como fail-open); custo estimado por 1.000 classificações', async () => {
  await assert.rejects(() => new OpenRouterTopicClassifier({ createChatCompletion: async () => { throw new Error('timeout'); } } as never, config).classify({ monitorName: 'M', subjects: [], message: 'x' }), /timeout/);
  await assert.rejects(() => new OpenRouterTopicClassifier(client('talvez') as never, config).classify({ monitorName: 'M', subjects: [], message: 'x' }), /UNPARSEABLE/);
  const per = estimateCostUsd(140, 2, config); assert.ok(per > 0 && per < 0.00001); assert.ok(per * 1000 < 0.01); // < US$ 0,01 por 1.000 classificações (gpt-5-nano)
});
