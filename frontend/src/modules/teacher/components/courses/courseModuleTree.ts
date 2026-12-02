export type FolderNode = { id: string; parentId?: string | null };

export function orderedFolders<T extends FolderNode>(items: T[]): Array<T & { depth: number }> {
  const result: Array<T & { depth: number }> = [];
  const visited = new Set<string>();
  const visit = (parentId: string | null, depth: number) => {
    for (const item of items) {
      if ((item.parentId ?? null) !== parentId || visited.has(item.id)) continue;
      visited.add(item.id);
      result.push({ ...item, depth });
      visit(item.id, depth + 1);
    }
  };
  visit(null, 0);
  return result;
}

export function moveFolderInto<T extends FolderNode>(items: T[], id: string, parentId: string | null): T[] | null {
  const selected = items.find((item) => item.id === id);
  if (!selected || (parentId !== null && !items.some((item) => item.id === parentId))) return null;
  let ancestor = parentId;
  const seen = new Set<string>();
  while (ancestor !== null) {
    if (ancestor === id || seen.has(ancestor)) return null;
    seen.add(ancestor);
    ancestor = items.find((item) => item.id === ancestor)?.parentId ?? null;
  }
  const next = [...items.filter((item) => item.id !== id), { ...selected, parentId }];
  return orderedFolders(next).map(({ depth: _depth, ...folder }) => folder as unknown as T);
}

export function reorderFolder<T extends FolderNode>(items: T[], id: string, direction: -1 | 1): T[] | null {
  const item = items.find((folder) => folder.id === id);
  if (!item) return null;
  const siblings = items.filter((folder) => (folder.parentId ?? null) === (item.parentId ?? null));
  const index = siblings.findIndex((folder) => folder.id === id);
  const target = siblings[index + direction];
  if (!target) return null;
  const next = [...items];
  const from = next.findIndex((folder) => folder.id === id);
  const to = next.findIndex((folder) => folder.id === target.id);
  [next[from], next[to]] = [next[to]!, next[from]!];
  return orderedFolders(next).map(({ depth: _depth, ...folder }) => folder as unknown as T);
}
