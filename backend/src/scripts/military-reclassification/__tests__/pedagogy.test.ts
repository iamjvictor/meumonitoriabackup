import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { classifyPedagogy } from '../pedagogy.js';
import type { MilitaryItem } from '../contracts.js';
import { simulate } from '../simulation.js';

const item = (statement: string): MilitaryItem => ({ id: 'synthetic-1', statement, alternatives: ['A', 'B'], rawOrigin: {}, current: { subject: 'Física', topic: null, subtopic: null }, manualFields: [], incomplete: false, figureDependent: false });

test('propõe caminho existente a partir de tarefa explícita e registra evidência por nível', () => {
  const result = classifyPedagogy(item('Um móvel percorre 100 metros. Calcule a velocidade média do móvel.'));
  assert.equal(result.candidates.topic?.value, 'Mecânica');
  assert.equal(result.candidates.subtopic?.value, 'Cinemática');
  assert.ok(result.candidates.subtopic?.evidence.length);
});
test('mera menção não determina a classificação', () => {
  assert.deepEqual(classifyPedagogy(item('A velocidade média é mencionada no texto. Qual o título do texto?')).candidates, {});
});
test('não sobrescreve manual, lacuna, figura, outro assunto nem caminho divergente', () => {
  const base = item('Calcule a velocidade média do móvel.');
  for (const changed of [{ manualFields: ['topic'] as MilitaryItem['manualFields'] }, { incomplete: true }, { figureDependent: true }, { current: { subject: 'Estatística', topic: null, subtopic: null } }, { current: { subject: 'Física', topic: 'Ondulatória', subtopic: null } }]) {
    assert.deepEqual(classifyPedagogy({ ...base, ...changed }).candidates, {});
  }
});

test('regras exigem uma tarefa explícita e mantêm Estatística e Raciocínio Lógico independentes', () => {
  const cases = [
    ['Matemática', 'Calcule a probabilidade de obter um número par.', 'Probabilidade'],
    ['Língua Portuguesa', 'Identifique a figura de linguagem usada na frase.', 'Figuras de linguagem'],
    ['Língua Portuguesa', 'Assinale o emprego do sinal indicativo de crase.', 'Emprego do sinal indicativo de crase'],
    ['Matemática', 'Determine o termo de uma progressão aritmética.', 'Progressão Aritmética - PA'],
    ['Matemática', 'Calcule a porcentagem de alunos presentes.', 'Porcentagem'],
    ['Química', 'Calcule a velocidade da reação química descrita.', 'Química Cinética'],
    ['Biologia', 'Identifique o genótipo dos descendentes.', 'Genética'],
    ['Geografia', 'Determine a escala do mapa apresentado.', 'Cartografia'],
  ];
  for (const [subject, statement, topic] of cases) {
    const base = item(statement!);
    base.current.subject = subject!;
    assert.equal(classifyPedagogy(base).candidates.topic?.value, topic);
    for (const independent of ['Estatística', 'Raciocínio Lógico']) {
      assert.deepEqual(classifyPedagogy({ ...base, current: { subject: independent, topic: null, subtopic: null } }).candidates, {});
    }
  }
});

test('histórico manual desconhecido produz candidato separado sem alterar resultado', () => {
  const original = { ...item('Calcule a velocidade média do móvel.'), manualFields: null, linkedCopies: 0 };
  const assessment = classifyPedagogy(original);
  const result = simulate(original, null, [], assessment, null);
  assert.equal(result.candidate.topic, 'Mecânica');
  assert.deepEqual(result.after, original.current);
  assert.equal(result.decision, 'revisar');
  assert.ok(result.blockers.includes('UNKNOWN_MANUAL_HISTORY'));
});
