/** A structural hypothesis, independent of pedagogical classification or write permission. */
export type OriginalNode = { id: number; pai: number | null; nome: string; materia: boolean };
export type StructuralItem = { id: string; provider: string; subject: string | null; topic: string | null; subtopic: string | null; assuntos: OriginalNode[] };
export type StructuralHypothesis = { kind: 'structural_review'; provider: string; path: string[]; nodeIds: number[]; support: number[]; evidence: string[] };
type NodeEntry = { variants: Map<string, { node: OriginalNode; items: Set<string> }> };
type Catalog = Map<string, Map<number, NodeEntry>>;
const generic = /^(?:outros?|diversos?|geral|conhecimentos gerais|assuntos gerais|conhecimentos especificos(?: de um determinado cargo\/area)?|tecnico\/tecnologo\/tecnologista\/auxiliar\/assistente|nao classificados?|sem classificacao)$/i;
const normalized = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

export function buildStructuralCatalog(items: readonly StructuralItem[]): Catalog {
  const catalog: Catalog = new Map();
  for (const item of items) {
    if (!item.id || !item.provider) continue;
    let nodes = catalog.get(item.provider);
    if (!nodes) { nodes = new Map(); catalog.set(item.provider, nodes); }
    for (const node of item.assuntos) {
      if (!Number.isSafeInteger(node.id) || (node.pai !== null && !Number.isSafeInteger(node.pai)) || !node.nome?.trim() || typeof node.materia !== 'boolean') continue;
      let entry = nodes.get(node.id);
      if (!entry) { entry = { variants: new Map() }; nodes.set(node.id, entry); }
      const key = JSON.stringify([node.nome, node.pai, node.materia]);
      let variant = entry.variants.get(key);
      if (!variant) { variant = { node, items: new Set() }; entry.variants.set(key, variant); }
      variant.items.add(item.id);
    }
  }
  return catalog;
}

export function structuralHypothesis(item: StructuralItem, catalog: Catalog): StructuralHypothesis | null {
  if (!item.id || !item.provider || !item.subject || !item.topic || item.subtopic) return null;
  const nodes = catalog.get(item.provider);
  if (!nodes) return null;
  if (new Set(item.assuntos.map((node) => node.id)).size !== item.assuntos.length) return null;
  const leaves = item.assuntos.filter((node) => !node.materia);
  if (leaves.length !== 1 || leaves[0]?.nome !== item.topic) return null;
  const path: OriginalNode[] = []; const support: number[] = []; const seen = new Set<number>();
  let id: number | null = leaves[0].id;
  while (id !== null) {
    if (seen.has(id)) return null;
    seen.add(id);
    const entry = nodes.get(id);
    if (!entry || entry.variants.size !== 1) return null;
    const { node, items } = [...entry.variants.values()][0]!;
    const independent = [...items].filter((other) => other !== item.id).length;
    if (!independent || generic.test(normalized(node.nome))) return null;
    path.unshift(node); support.unshift(independent); id = node.pai;
  }
  if (path.length < 3 || path[0]?.nome !== item.subject || !path[0]?.materia) return null;
  if (path.slice(1).some((node) => node.materia)) return null;
  if (new Set(path.map((node) => normalized(node.nome).toLowerCase())).size !== path.length) return null;
  return { kind: 'structural_review', provider: item.provider, path: path.map((node) => node.nome), nodeIds: path.map((node) => node.id), support, evidence: ['Cadeia original id/pai, com confirmação por outros itens do mesmo provedor; exige revisão pedagógica.'] };
}
