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
  const portuguese = { ...item('Identifique o pressuposto presente no texto.'), current: { subject: 'Língua Portuguesa', topic: 'Interpretação de Texto', subtopic: null } };
  assert.equal(classifyPedagogy(portuguese).candidates.subtopic?.value, 'Pressupostos e subentendidos');
  assert.deepEqual(classifyPedagogy({ ...portuguese, statement: 'O texto menciona que é possível inferir. Qual o nome do autor?' }).candidates, {});
});

test('não confunde afirmativas, referência textual ou juros com o pedido pedagógico', () => {
  const checks = [
    ['Língua Portuguesa', 'Interpretação de Texto', 'III. Da fala subentende-se que ele estava triste. IV. O texto é narrativo. Estão corretas'],
    ['Língua Portuguesa', 'Interpretação de Texto', 'Com base no texto, infere-se que o título resume o tema central.'],
    ['Língua Inglesa', 'Gramática - Língua Inglesa', 'Select the correct statement about the verb tense used by the author.'],
    ['Língua Inglesa', 'Gramática - Língua Inglesa', 'Choose the option that is correct about what the pronoun it refers to.'],
    ['Matemática', null, 'Calcule a porcentagem de acréscimo no pagamento a prazo com juros compostos.'],
  ] as const;
  for (const [subject, topic, statement] of checks) {
    const input = item(statement); input.current = { subject, topic, subtopic: null };
    assert.deepEqual(classifyPedagogy(input).candidates, {});
  }
});

test('exige alternativas compatíveis para a tarefa específica de completar verbo to be', () => {
  const base = { ...item('Complete the sentence with the correct form of the verb to be.'), current: { subject: 'Língua Inglesa', topic: 'Gramática - Língua Inglesa', subtopic: null }, alternatives: ['is', 'are', 'were'] };
  assert.equal(classifyPedagogy(base).candidates.subtopic?.value, 'Verbos | Verbs');
  assert.deepEqual(classifyPedagogy({ ...base, alternatives: ['happy', 'sad', 'tired'] }).candidates, {});
  assert.deepEqual(classifyPedagogy({ ...base, alternatives: ['is', 'is'] }).candidates, {});
});

test('reconhece leitura da perspectiva do autor sem propor subtópico', () => {
  const base = { ...item('A partir do texto depreende-se que o autor desaprova a decisão:'), current: { subject: 'Língua Portuguesa', topic: 'Interpretação de Texto', subtopic: null } };
  const result = classifyPedagogy(base);
  assert.deepEqual(result.candidates, {});
  assert.equal(result.sufficientTopic?.value, 'Interpretação de Texto');
});

test('distingue tema central de pressuposição explícita mesmo quando o autor é mencionado', () => {
  const base = { ...item(''), current: { subject: 'Língua Portuguesa', topic: 'Interpretação de Texto', subtopic: null } };
  const theme = classifyPedagogy({ ...base, statement: 'Infere-se que o título resume o tema central.' });
  assert.deepEqual(theme.candidates, {});
  assert.equal(theme.sufficientTopic?.value, 'Interpretação de Texto');
  const presupposition = classifyPedagogy({ ...base, statement: 'Depreende-se que o autor pressupõe um fato: identifique a pressuposição.' });
  assert.equal(presupposition.candidates.subtopic?.value, 'Pressupostos e subentendidos');
  assert.equal(presupposition.sufficientTopic, undefined);
});

test('recupera tarefa explícita antes de instrução genérica e preserva distinção de pressuposição', () => {
  const m = item('Calcule a probabilidade de sair cara. Assinale a opção correta.');
  m.current.subject = 'Matemática';
  assert.equal(classifyPedagogy(m).candidates.topic?.value, 'Probabilidade');
  const english = { ...item('Complete the fragment using the grammatically correct verb tense.'), current: { subject: 'Língua Inglesa', topic: 'Gramática - Língua Inglesa', subtopic: null } };
  assert.equal(classifyPedagogy(english).candidates.subtopic?.value, 'Verbos | Verbs');
  const portuguese = { ...item('Com elementos de pressuposição, depreende-se que o autor omite um fato.'), current: { subject: 'Língua Portuguesa', topic: 'Interpretação de Texto', subtopic: null } };
  const assessment = classifyPedagogy(portuguese);
  assert.equal(assessment.candidates.subtopic?.value, 'Pressupostos e subentendidos');
  assert.equal(assessment.sufficientTopic, undefined);
});

test('exige que a tarefa peça pressuposição, inclusive se houver instrução para justificar', () => {
  const base = { ...item(''), current: { subject: 'Língua Portuguesa', topic: 'Interpretação de Texto', subtopic: null } };
  for (const statement of [
    'Indique o autor que pressupõe a liberdade do narrador.',
    'Indique se o termo subentendido é usado como adjetivo.',
  ]) assert.deepEqual(classifyPedagogy({ ...base, statement }).candidates, {});
  const requested = classifyPedagogy({ ...base, statement: 'Assinale o pressuposto do texto. Justifique sua resposta.' });
  assert.equal(requested.candidates.subtopic?.value, 'Pressupostos e subentendidos');
});

test('abstém quando a tarefa referencia o tempo verbal da fonte ou uma premissa científica', () => {
  const english = { ...item('Complete the table with the correct verb tense used by the author.'), current: { subject: 'Língua Inglesa', topic: 'Gramática - Língua Inglesa', subtopic: null } };
  const portuguese = { ...item('Com base no pressuposto científico; depreende-se que o autor concorda.'), current: { subject: 'Língua Portuguesa', topic: 'Interpretação de Texto', subtopic: null } };
  assert.deepEqual(classifyPedagogy(english).candidates, {});
  assert.deepEqual(classifyPedagogy(portuguese).candidates, {});
});
