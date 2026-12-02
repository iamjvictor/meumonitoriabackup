import { strict as assert } from 'node:assert';
import test from 'node:test';
import { validateCourseModuleTree } from '../course-module-tree.js';

test('aceita hierarquia completa mantendo os IDs existentes', () => {
  const rows = [{ id: 'a', parentId: null }, { id: 'b', parentId: null }, { id: 'c', parentId: null }];
  assert.equal(validateCourseModuleTree(rows, [{ id: 'a', parentId: null }, { id: 'b', parentId: 'a' }, { id: 'c', parentId: 'b' }]), true);
});
test('rejeita ciclo, pastas estranhas, duplicadas ou ausentes', () => {
  const rows = [{ id: 'a', parentId: null }, { id: 'b', parentId: null }];
  for (const tree of [[{ id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' }], [{ id: 'a', parentId: 'x' }, { id: 'b', parentId: null }], [{ id: 'a', parentId: null }, { id: 'a', parentId: null }], [{ id: 'a', parentId: null }]]) assert.equal(validateCourseModuleTree(rows, tree), false);
});

test('rejeita ordem em que uma subpasta antecede seu pai ou divide outra árvore', () => {
  const rows = [{ id: 'a', parentId: null }, { id: 'b', parentId: null }, { id: 'c', parentId: null }];
  assert.equal(validateCourseModuleTree(rows, [{ id: 'b', parentId: 'a' }, { id: 'a', parentId: null }, { id: 'c', parentId: null }]), false);
  assert.equal(validateCourseModuleTree(rows, [{ id: 'a', parentId: null }, { id: 'c', parentId: null }, { id: 'b', parentId: 'a' }]), false);
});
