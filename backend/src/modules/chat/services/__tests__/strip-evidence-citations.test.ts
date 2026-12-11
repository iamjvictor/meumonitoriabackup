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

test('remove menções soltas no corpo sem quebrar a frase', () => {
  assert.equal(strip('A Pizza Pilar tem 8 fatias (Evidência 1, Capítulo 2).'), 'A Pizza Pilar tem 8 fatias.');
  assert.equal(strip('A soma é 5/8, conforme a Evidência 1.'), 'A soma é 5/8.');
  assert.equal(strip('A soma é 5/8 conforme a Evidência 1, Capítulo 1.'), 'A soma é 5/8.');
  assert.equal(strip('Isso aparece na Evidência 2 e vale 30 reais.'), 'Isso aparece e vale 30 reais.');
  assert.equal(strip('Segundo a Evidência 3, o desconto é de 25%.'), 'O desconto é de 25%.');
  assert.equal(strip('O resultado é 24 m² (Evidências 1 e 2, Capítulo 3). Fim.'), 'O resultado é 24 m². Fim.');
});
test('textos normais com as mesmas palavras passam inalterados', () => {
  for (const t of [
    'No Capítulo 2 vemos porcentagem.', 'A evidência científica é importante.', 'Veja o Item 3 da lista (Capítulo 2).',
    'Na seção 2 há exemplos (página 10).', 'Essa evidência de 2 estudos é fraca.',
  ]) assert.equal(strip(t), t);
});
test('menção no começo de frase no meio do texto mantém maiúscula', () => {
  assert.equal(strip('Veja o cálculo. Conforme a Evidência 2, a área é 24 m².'), 'Veja o cálculo. A área é 24 m².');
});
test('negrito/itálico em volta da menção: remove menção e marcadores vazios', () => {
  assert.equal(strip('A área vale 24 m² na **Evidência 1**, no Capítulo 1.'), 'A área vale 24 m².');
  assert.equal(strip('Veja na *Evidência 1* o valor.'), 'Veja o valor.');
  assert.equal(strip('Veja na _Evidência 2_ o valor.'), 'Veja o valor.');
  assert.equal(strip('Conforme **Evidência 1**, o total é 5.'), 'O total é 5.');
  assert.ok(!strip('Texto **Evidência 1** fim.').includes('*'));
});
test('falso positivo: "evidência" minúscula + número é texto comum e não é removida', () => {
  for (const t of ['A evidência 3 do processo penal é relevante.', 'A evidência é clara.', 'Há evidência 2 vezes maior.']) assert.equal(strip(t), t);
});
test('regressão: marcadores de outras partes do texto são preservados', () => {
  assert.equal(strip('O valor é **R$ 30,00** e a **Pizza Pilar** custa mais (Evidência 1).'), 'O valor é **R$ 30,00** e a **Pizza Pilar** custa mais.');
  assert.equal(strip('Use __init__ e **negrito**. Fonte: Evidência 2'), 'Use __init__ e **negrito**.');
});
test('menores: capítulo em negrito e menção em crase', () => {
  assert.equal(strip('A área vale 24 m² na **Evidência 1**, no **Capítulo 2**.'), 'A área vale 24 m².');
  assert.equal(strip('A área vale 24 m² (`Evidência 3`).'), 'A área vale 24 m².');
  assert.equal(strip('Veja `Evidência 3` o valor.'), 'Veja o valor.');
});
