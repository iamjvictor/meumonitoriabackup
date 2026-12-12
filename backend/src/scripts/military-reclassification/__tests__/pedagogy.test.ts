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
test('sugestões para itens inseguros continuam auditáveis mas são bloqueadas na simulação', () => {
  const base = item('Calcule a velocidade média do móvel.');
  for (const changed of [{ manualFields: ['topic'] as MilitaryItem['manualFields'] }, { incomplete: true }, { figureDependent: true }]) {
    const input = { ...base, ...changed };
    const result = simulate(input, null, [], classifyPedagogy(input), null);
    assert.equal(result.candidate.topic, 'Mecânica');
    assert.equal(result.decision, 'revisar');
    assert.deepEqual(result.after, input.current);
  }
  for (const subject of ['Estatística', 'Raciocínio Lógico']) {
    assert.deepEqual(classifyPedagogy({ ...base, current: { subject, topic: null, subtopic: null } }).candidates, {});
  }
  assert.deepEqual(classifyPedagogy({ ...base, current: { subject: 'Física', topic: 'Ondulatória', subtopic: null } }).candidates, {});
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

test('aprofunda apenas com tarefa e caminho compatível, sem inferir pela palavra isolada', () => {
  const english = { ...item('Choose the correct verb tense for the sentence.'), current: { subject: 'Língua Inglesa', topic: 'Gramática - Língua Inglesa', subtopic: null } };
  assert.equal(classifyPedagogy(english).candidates.subtopic?.value, 'Verbos | Verbs');
  assert.deepEqual(classifyPedagogy({ ...english, statement: 'The verb tense appears in the passage. What is its theme?' }).candidates, {});
  assert.deepEqual(classifyPedagogy({ ...english, current: { subject: 'Língua Inglesa', topic: 'Verbos | Verbs', subtopic: null } }).candidates, {});
  const portuguese = { ...item('Com base no texto pode-se inferir qual ideia?'), current: { subject: 'Língua Portuguesa', topic: 'Interpretação de Texto', subtopic: null } };
  assert.equal(classifyPedagogy(portuguese).candidates.subtopic?.value, 'Pressupostos e subentendidos');
  assert.deepEqual(classifyPedagogy({ ...portuguese, statement: 'O texto menciona que é possível inferir. Qual o nome do autor?' }).candidates, {});
});

test('ignora inferência em afirmativa numerada e reconhece leitura da perspectiva do autor', () => {
  const base = { ...item(''), current: { subject: 'Língua Portuguesa', topic: 'Interpretação de Texto', subtopic: null } };
  const numbered = classifyPedagogy({
    ...base, statement: 'I. Subentende-se que a personagem veio a pé. II. O título é curto. Assinale as afirmações corretas.',
  });
  assert.deepEqual(numbered.candidates, {});
  const perspective = classifyPedagogy({ ...base, statement: 'A partir do texto depreende-se que o autor desaprova a decisão:' });
  assert.deepEqual(perspective.candidates, {});
  assert.equal(perspective.sufficientTopic?.value, 'Interpretação de Texto');
});
