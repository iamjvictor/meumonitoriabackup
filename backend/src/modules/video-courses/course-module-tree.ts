export type ModuleTreeItem = { id: string; parentId: string | null };

export function validateCourseModuleTree(existing: ModuleTreeItem[], proposed: ModuleTreeItem[]): boolean {
  if (existing.length !== proposed.length) return false;
  const ids = new Set(existing.map((item) => item.id));
  const parents = new Map(proposed.map((item) => [item.id, item.parentId]));
  if (parents.size !== proposed.length || proposed.some((item) => !ids.has(item.id) || (item.parentId !== null && !ids.has(item.parentId)))) return false;
  for (const item of proposed) {
    const seen = new Set<string>();
    let id: string | null = item.id;
    while (id !== null) {
      if (seen.has(id)) return false;
      seen.add(id);
      id = parents.get(id) ?? null;
    }
  }
  const preorder: string[] = [];
  const visit = (parentId: string | null) => {
    for (const item of proposed) {
      if (item.parentId !== parentId) continue;
      preorder.push(item.id);
      visit(item.id);
    }
  };
  visit(null);
  return preorder.length === proposed.length && preorder.every((id, index) => proposed[index]?.id === id);
}
