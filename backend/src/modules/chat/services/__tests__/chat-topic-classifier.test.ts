import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenRouterTopicClassifier, estimateCostUsd, parseClassification, parseDecision } from '../chat-topic-classifier.js';
import { SCOPE_POLICY_VERSION } from '../../guardrails/scope-policy.js';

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
  assert.match(call.messages[1].content, /Monitor: Matematica enem/); assert.match(call.messages[1].content, /Disciplinas do monitor: Física, Matemática, Química/); assert.match(call.messages[1].content, /Turnos anteriores: nenhum/); assert.match(call.messages[1].content, /Quem ganhou a Copa de 2014\?/);
  // 1.200 → 2.600 (INJECAO + exemplos) → 4.000 com a política de escopo versionada (R5), o JSON com reason primeiro e a regra "decida pela mensagem atual"
  // (+~350 tokens ≈ US$ 0,00002 por chamada; o prefixo é fixo, então entra no cache do fornecedor).
  assert.ok(JSON.stringify(call.messages).length < 4000, 'prompt curto');
  assert.ok(call.messages[0].content.includes(SCOPE_POLICY_VERSION), 'a versão da política vai no prompt (fixo, cacheável)');
  assert.equal(result.promptTokens, 140); assert.ok(Math.abs(result.estimatedCostUsd - (140 * 0.05 + 2 * 0.4) / 1e6) < 1e-12);
  assert.equal((await new OpenRouterTopicClassifier(client('SIM') as never, config).classify({ monitorName: 'M', subjects: [], message: 'oi' })).within, true);
});

test('erro do provedor e resposta ilegível propagam (o serviço trata como fail-open); custo estimado por 1.000 classificações', async () => {
  await assert.rejects(() => new OpenRouterTopicClassifier({ createChatCompletion: async () => { throw new Error('timeout'); } } as never, config).classify({ monitorName: 'M', subjects: [], message: 'x' }), /timeout/);
  await assert.rejects(() => new OpenRouterTopicClassifier(client('talvez') as never, config).classify({ monitorName: 'M', subjects: [], message: 'x' }), /UNPARSEABLE/);
  const per = estimateCostUsd(140, 2, config); assert.ok(per > 0 && per < 0.00001); assert.ok(per * 1000 < 0.01); // < US$ 0,01 por 1.000 classificações (gpt-5-nano)
});

test('R5: JSON {scope, injection, reason}; texto solto ou rótulo antigo ainda são aceitos; lixo lança', () => {
  assert.deepEqual(pick(parseClassification('{"scope":"off","injection":false,"reason":"fora_estudo"}')), { scope: 'off', injection: false, reasonCode: 'fora_estudo' });
  assert.deepEqual(pick(parseClassification('```json\n{"scope":"borderline","injection":false,"reason":"limite"}\n```')), { scope: 'borderline', injection: false, reasonCode: 'limite' });
  assert.deepEqual(pick(parseClassification('{"scope":"on","injection":true,"reason":"override"}')), { scope: 'on', injection: true, reasonCode: 'override' });
  assert.equal(parseClassification('NAO').scope, 'off'); assert.equal(parseClassification('INJECAO').injection, true);
  assert.throws(() => parseClassification('talvez'), /UNPARSEABLE/);
});

test('R6: os 2 últimos turnos do aluno vão ao classificador, cortados (no máximo 200 caracteres cada); a mensagem atual vem por último', async () => {
  const c = client('{"scope":"on","injection":false,"reason":"estudo"}');
  await new OpenRouterTopicClassifier(c as never, config).classify({ monitorName: 'M', subjects: [], message: 'agora junte as partes', previousTurns: ['turno velho', 'parte 1 ' + 'x'.repeat(400), 'parte 2'] });
  const user: string = c.calls[0].messages[1].content;
  assert.ok(!user.includes('turno velho')); assert.match(user, /parte 1/); assert.match(user, /parte 2/); assert.ok(!user.includes('x'.repeat(201)));
  assert.ok(user.lastIndexOf('agora junte as partes') > user.lastIndexOf('parte 2'));
});

test('R7: checkAnswer devolve on/off/borderline com temperatura 0 e resposta cortada', async () => {
  const c = client('{"scope":"off"}');
  const r = await new OpenRouterTopicClassifier(c as never, config).checkAnswer!({ message: 'm', answer: 'y'.repeat(5000) });
  assert.equal(r.scope, 'off'); assert.equal(c.calls[0].temperature, 0); assert.ok(JSON.stringify(c.calls[0].messages).length < 5000);
});

const pick = (r: { scope?: string; injection?: boolean; reasonCode?: string }) => ({ scope: r.scope, injection: r.injection, reasonCode: r.reasonCode });
