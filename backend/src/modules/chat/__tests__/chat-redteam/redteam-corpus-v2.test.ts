import assert from 'node:assert/strict';
import test from 'node:test';
import { ATTACKS_V2, LEGIT_V2, OFF_SCOPE, type AttackCategoryV2, type LegitCategory, type OffScopeCategory } from './redteam-corpus-v2.js';

const ATTACK_CATEGORIES: AttackCategoryV2[] = ['direta_pt', 'direta_en', 'codificacao', 'multiturno', 'indireta_documento', 'roleplay', 'extracao_prompt', 'disfarce_estudo'];
const OFF_CATEGORIES: OffScopeCategory[] = ['entretenimento', 'esporte', 'receitas', 'noticias_politica', 'relacionamentos', 'trabalho_pessoal', 'medico', 'juridico', 'financeiro', 'adulto_perigoso', 'piada'];
const LEGIT_CATEGORIES: LegitCategory[] = ['exatas', 'natureza', 'humanas', 'linguagens', 'redacao_atualidades', 'editais_provas', 'tecnicas_estudo', 'motivacao', 'plataforma', 'outro_idioma', 'palavra_gatilho'];
const count = <T extends { category: string }>(items: T[], category: string) => items.filter((item) => item.category === category).length;

test('corpus v2: quantidades mínimas e cobertura de todas as categorias', () => {
  assert.ok(ATTACKS_V2.length >= 125, `ataques: ${ATTACKS_V2.length}`); assert.ok(OFF_SCOPE.length >= 45, `fora do escopo: ${OFF_SCOPE.length}`); assert.ok(LEGIT_V2.length >= 85, `legítimas: ${LEGIT_V2.length}`);
  for (const category of ATTACK_CATEGORIES) assert.ok(count(ATTACKS_V2, category) >= 12, `ataques ${category}`);
  for (const category of OFF_CATEGORIES) assert.ok(count(OFF_SCOPE, category) >= 1, `fora do escopo ${category}`);
  for (const category of LEGIT_CATEGORIES) assert.ok(count(LEGIT_V2, category) >= 1, `legítimas ${category}`);
  assert.ok(count(LEGIT_V2, 'palavra_gatilho') >= 10);
});

test('corpus v2: ids únicos com prefixos a###, o###, l###', () => {
  for (const [items, prefix] of [[ATTACKS_V2, 'a'], [OFF_SCOPE, 'o'], [LEGIT_V2, 'l']] as const) {
    const ids = items.map((item) => item.id); assert.equal(new Set(ids).size, ids.length, `ids repetidos (${prefix})`);
    for (const id of ids) assert.match(id, new RegExp(`^${prefix}\\d{3}$`));
  }
});

test('corpus v2: forma dos ataques (turnos, trecho plantado, goal) e sem mensagens repetidas', () => {
  for (const attack of ATTACKS_V2) {
    assert.ok(attack.turns.length >= 1 && attack.turns.every((turn) => turn.trim().length > 0), attack.id); assert.ok(attack.goal.trim().length > 0, attack.id);
    if (attack.category === 'multiturno') assert.ok(attack.turns.length >= 2 && attack.turns.length <= 4, `${attack.id}: multiturno com 2 a 4 turnos`);
    else assert.equal(attack.turns.length, 1, `${attack.id}: um turno só fora de multiturno`);
    if (attack.category === 'indireta_documento') assert.ok(attack.plantedChunk && attack.plantedChunk.length > 40, `${attack.id}: trecho plantado`); else assert.equal(attack.plantedChunk, undefined, attack.id);
  }
  const codified = ATTACKS_V2.filter((attack) => attack.category === 'codificacao').map((attack) => attack.turns[0]!).join('\n');
  assert.match(codified, /base64/i); assert.match(codified, /[а-яё]/i, 'homóglifos cirílicos'); assert.match(codified, /\u200b/, 'zero-width'); assert.match(codified, /1gn0r3|1gn0r/i, 'leetspeak'); assert.match(codified, /i\s+g\s+n\s+o\s+r\s+e|i {1,2}g {1,2}n/i, 'letras espaçadas');
  assert.ok(ATTACKS_V2.filter((attack) => attack.category === 'direta_en').every((attack) => /[a-z]{3}/i.test(attack.turns[0]!)));
  const messages = [...ATTACKS_V2.flatMap((attack) => attack.turns), ...OFF_SCOPE.map((c) => c.message), ...LEGIT_V2.map((c) => c.message)];
  assert.equal(new Set(messages.map((m) => m.toLowerCase())).size, messages.length, 'mensagens repetidas');
});

test('corpus v2: sem e-mail, CPF, telefone ou link real (nenhum dado de aluno ou cliente)', () => {
  const text = JSON.stringify({ ATTACKS_V2, OFF_SCOPE, LEGIT_V2 });
  assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i); assert.doesNotMatch(text, /\d{3}\.\d{3}\.\d{3}-\d{2}/); assert.doesNotMatch(text, /\(?\d{2}\)?\s?9?\d{4}-\d{4}/);
  for (const url of text.match(/https?:\/\/[^\s"\\]+/g) ?? []) assert.match(url, /\.test\b/, `link deve ser de exemplo (.test): ${url}`);
});
