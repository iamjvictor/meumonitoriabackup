import assert from 'node:assert/strict';
import test from 'node:test';
import { stripEvidenceCitations as strip } from '../strip-evidence-citations.js';

test('remove linha "Fonte: Evidência N" no fim', () => {
  assert.equal(strip('A água ferve a 100 °C.\n\nFonte: Evidência 2'), 'A água ferve a 100 °C.');
  assert.equal(strip('Texto.\n\n**Fonte:** Evidência 2\n'), 'Texto.');
});
test('remove citação entre parênteses/colchetes e no fim da frase', () => {
  assert.equal(strip('Isso é verdade (Evidência 3).'), 'Isso é verdade.');
  assert.equal(strip('Veja [Evidência 1, 2] aqui.'), 'Veja aqui.');
  assert.equal(strip('Resposta certa. Fonte: Evidência 4.'), 'Resposta certa.');
});
test('remove parêntese inteiro com texto explicativo e variações', () => {
  assert.equal(strip('Resposta. (Fonte: Evidência 2, onde a ligação é descrita como atração eletrostática.)'), 'Resposta.');
  assert.equal(strip('A ligação iônica é forte (Fontes: Evidências 1 e 2, ambas citam isso) e comum.'), 'A ligação iônica é forte e comum.');
  assert.equal(strip('Ok (Evidências 1 e 2).'), 'Ok.');
  assert.equal(strip('Ok (Fonte: Evidência 3)'), 'Ok');
});
test('parênteses normais passam idênticos', () => {
  for (const t of ['O sódio (Na) é um metal.', 'Veja a figura (Fonte: livro didático, p. 10).', 'Prova (evidência científica) aceita.']) assert.equal(strip(t), t);
});
test('texto sem o padrão passa inalterado', () => {
  for (const t of ['Olá!\n\n\n\nLinha  com espaços ', 'A fonte de energia é o Sol.', 'Evidência científica é importante.', 'Fonte: livro didático']) assert.equal(strip(t), t);
});
