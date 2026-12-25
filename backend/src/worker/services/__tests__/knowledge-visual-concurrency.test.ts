import assert from 'node:assert/strict';
import test from 'node:test';
import { indexVisualAssets } from '../knowledge-generation-materializer.service.js';
const ids = Array.from({ length: 40 }, (_, index) => `f${index}`);
const options = { concurrency: 6, totalAssets: 40, retryDelayMs: 1, secondPassDelayMs: 1 };

test('descreve em paralelo, sem passar do limite', async () => {
  let running = 0; let peak = 0; const done = new Set<string>();
  assert.deepEqual(await indexVisualAssets(ids, async (id) => { peak = Math.max(peak, ++running); await new Promise((r) => setTimeout(r, 2)); running -= 1; done.add(id); }, options), []);
  assert.equal(done.size, 40); assert.equal(peak, 6);
});
const refusal = () => Object.assign(new Error('OpenRouter falhou ao descrever figura (400).'), { status: 400, imageRefused: true });
test('falha passageira é repetida; figura recusada fica pendente sem segurar o livro', async () => {
  const tries = new Map<string, number>();
  const pending = await indexVisualAssets(ids, async (id) => { const n = (tries.get(id) ?? 0) + 1; tries.set(id, n); if (id === 'f3') throw refusal(); if (id === 'f5' && n === 1) throw new Error('x'); }, options);
  assert.deepEqual(pending, ['f3']);
});
test('serviço fora do ar interrompe a publicação, mesmo na última tentativa', async () => {
  const down = async () => { throw new Error('fora do ar'); };
  await assert.rejects(indexVisualAssets(ids, down, { ...options, finalAttempt: true }), /fora do ar/);
  await assert.rejects(indexVisualAssets(['a'], down, { ...options, totalAssets: 1, finalAttempt: true }), /fora do ar/);
});
test('única figura recusada pelo modelo não segura o texto do documento', async () => {
  assert.deepEqual(await indexVisualAssets(['logo'], async () => { throw new Error('A descrição visual está vazia.'); }, { ...options, totalAssets: 1 }), ['logo']);
});
test('falha do serviço nunca vira figura perdida em silêncio: segunda rodada, nova tarefa e só no fim a tolerância', async () => {
  const errors = [
    Object.assign(new Error('OpenRouter retornou erro de embeddings.'), { status: 429 }), new Error('OpenRouter retornou resposta inválida de embeddings.'),
    Object.assign(new Error('OpenRouter excedeu o timeout de descrição visual.'), { name: 'VISUAL_DESCRIPTION_TIMEOUT' }), new TypeError('terminated'),
    Object.assign(new Error('OpenRouter falhou ao descrever figura (403).'), { status: 403, imageRefused: false }),
  ];
  for (const error of errors) {
    const failing = (until: number) => { let tries = 0; return async (id: string) => { if (id === 'f7' && ++tries <= until) throw error; }; };
    assert.deepEqual(await indexVisualAssets(ids, failing(3), options), [], error.message);
    await assert.rejects(indexVisualAssets(ids, failing(99), options), error);
    assert.deepEqual(await indexVisualAssets(ids, failing(99), { ...options, finalAttempt: true }), ['f7']);
  }
});
test('todas recusadas com erro de pedido: suspeita do modelo e repete; só na última tentativa publica sem elas', async () => {
  const three = { ...options, totalAssets: 3 };
  await assert.rejects(indexVisualAssets(['a', 'b', 'c'], async () => { throw refusal(); }, three), /400/);
  assert.deepEqual((await indexVisualAssets(['a', 'b', 'c'], async () => { throw refusal(); }, { ...three, finalAttempt: true })).sort(), ['a', 'b', 'c']);
});
test('recusas acima de 5% não reprovam o livro; acima da metade, sim', async () => {
  const refuse = (count: number) => async (id: string) => { if (Number(id.slice(1)) < count) throw refusal(); };
  assert.equal((await indexVisualAssets(ids, refuse(10), options)).length, 10);
  await assert.rejects(indexVisualAssets(ids, refuse(30), options), /400/);
});
