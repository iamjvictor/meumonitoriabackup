import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildStructuralCatalog, structuralHypothesis, type StructuralItem } from '../structural-hierarchy.js';

const root = { id: 1, pai: null, nome: 'Língua Inglesa', materia: true };
const middle = { id: 2, pai: 1, nome: 'Gramática', materia: false };
const leaf = { id: 3, pai: 2, nome: 'Verbos', materia: false };
const target: StructuralItem = { id: 'sintetico-1', provider: 'P', subject: root.nome, topic: leaf.nome, subtopic: null, assuntos: [root, leaf] };
const witness: StructuralItem = { ...target, id: 'sintetico-2', assuntos: [root, middle, leaf] };
const recover = (items: StructuralItem[], item = target) => structuralHypothesis(item, buildStructuralCatalog(items));

test('recupera todos os níveis com suporte independente e sem tocar no item', () => {
  const before = structuredClone(target);
  assert.deepEqual(recover([target, witness])?.path, ['Língua Inglesa', 'Gramática', 'Verbos']);
  assert.deepEqual(target, before);
});
test('rejeita suporte ausente, outro provedor, folha diferente e subtema já existente', () => {
  assert.equal(recover([target]), null);
  assert.equal(recover([target, { ...witness, provider: 'Q' }]), null);
  assert.equal(recover([target, witness], { ...target, topic: 'Outra' }), null);
  assert.equal(recover([target, witness], { ...target, subtopic: 'Existente' }), null);
});
test('rejeita ids duplicados, ciclos, raiz divergente, rótulos genéricos e definições conflitantes', () => {
  assert.equal(recover([target, witness], { ...target, assuntos: [root, leaf, leaf] }), null);
  assert.equal(recover([target, witness], { ...target, subject: 'Matemática' }), null);
  assert.equal(recover([target, witness, { ...witness, id: 'sintetico-3', assuntos: [root, { ...middle, nome: 'Outro' }, leaf] }]), null);
  const cyclic = { ...witness, assuntos: [root, { ...middle, pai: 3 }, leaf] };
  assert.equal(recover([target, cyclic]), null);
  const generic = { ...witness, assuntos: [root, { ...middle, nome: 'Outros' }, leaf] };
  assert.equal(recover([target, generic]), null);
});
test('rejeita várias folhas para evitar seleção arbitrária', () => {
  assert.equal(recover([target, witness], { ...target, assuntos: [root, middle, leaf] }), null);
});
