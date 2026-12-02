import { describe, expect, it } from 'vitest';
import { moveFolderInto, orderedFolders, reorderFolder } from '../../src/modules/teacher/components/courses/courseModuleTree';
const folders = [
  { id: 'a', parentId: null, title: 'A' }, { id: 'b', parentId: 'a', title: 'B' },
  { id: 'c', parentId: 'b', title: 'C' }, { id: 'd', parentId: null, title: 'D' },
];
describe('course folder tree', () => {
  it('moves a subtree without losing descendants', () => {
    const result = moveFolderInto(folders, 'b', 'd');
    expect(result?.map((f) => [f.id, f.parentId])).toEqual([['a', null], ['d', null], ['b', 'd'], ['c', 'b']]);
  });
  it('rejects moving a folder into itself or its descendants', () => {
    expect(moveFolderInto(folders, 'a', 'c')).toBeNull();
    expect(moveFolderInto(folders, 'a', 'a')).toBeNull();
  });
  it('reorders siblings as complete subtrees and preserves all folders', () => {
    expect(reorderFolder(folders, 'a', 1)?.map((f) => f.id)).toEqual(['d','a','b','c']);
    expect(orderedFolders(folders).map((f) => f.depth)).toEqual([0,1,2,0]);
  });
});
