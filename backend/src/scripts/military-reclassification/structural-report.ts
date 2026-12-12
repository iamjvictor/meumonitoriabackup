import { z } from 'zod';
import { countBy } from './origin-report.js';
import { buildStructuralCatalog, structuralHypothesis, type StructuralItem } from './structural-hierarchy.js';

const originalNodes = z.array(z.object({
  id: z.number().int().positive(),
  pai: z.number().int().nullable(),
  nome: z.string().trim().min(1),
  materia: z.boolean(),
}));

type StructuralSource = Omit<StructuralItem, 'assuntos' | 'provider'> & {
  provider: unknown;
  originalTaxonomy: unknown;
  originalPath: unknown;
  deepest: string | null;
};

export function buildStructuralReport(sources: StructuralSource[]) {
  const inputs = sources.flatMap((source) => {
    if (typeof source.provider !== 'string' || !source.provider) return [];
    const nodes = originalNodes.safeParse(source.originalTaxonomy);
    if (!nodes.success || !nodes.data.length) return [];
    return [{ source, item: { ...source, provider: source.provider, assuntos: nodes.data } }];
  });
  const catalog = buildStructuralCatalog(inputs.map(({ item }) => item));
  const rows = inputs.flatMap(({ source, item }) => {
    if (source.deepest) return [];
    const hypothesis = structuralHypothesis(item, catalog);
    if (!hypothesis) return [];
    return [{
      id: source.id,
      original: {
        subject: source.subject, topic: source.topic, subtopic: source.subtopic, subsubtopic: source.deepest,
        taxonomyPath: source.originalPath,
      },
      ...hypothesis,
    }];
  });
  return {
    rows,
    summary: {
      items: rows.length,
      paths: new Set(rows.map(({ provider, nodeIds }) => JSON.stringify([provider, nodeIds]))).size,
      byProvider: countBy(rows.map(({ provider }) => provider)),
      eligibleSourceItems: inputs.length,
      effectiveChanges: 0,
    },
  };
}
