import { z } from 'zod';
import { classificationSchema, levels, scopeSchema, type ClassificationPath, type Scope } from './contracts.js';
import type { SimulationRecord } from './simulation.js';

export const programSchema = z.object({
  scope: scopeSchema,
  path: classificationSchema.refine((path) => !!path.subject && (!!path.topic || !path.subtopic)),
  discipline: z.string().trim().min(1),
  url: z.url({ protocol: /^https?$/ }),
  locator: z.string().trim().min(1),
  primarySourceVerified: z.boolean(),
  exactEditionAndModality: z.boolean(),
  completeScopeVerified: z.boolean(),
  amendmentsChecked: z.boolean().default(false),
  amendments: z.array(z.object({
    url: z.url({ protocol: /^https?$/ }),
    locator: z.string().trim().min(1),
  })).default([]),
});

export type Program = z.infer<typeof programSchema>;
type Band = '0' | '1-4' | '5+' | null;
type Cell = { count: number; band: Band; status: 'observado' | 'ausente' | 'incompleto' | 'nao_classificado' };

export const pathKey = (path: ClassificationPath) => JSON.stringify(levels.map((key) => path[key]));
export const scopeKey = (scope: Scope | null) => scope ? JSON.stringify(scopeSchema.parse(scope)) : '';
const cellKey = (scope: Scope | null, path: ClassificationPath) => JSON.stringify([scopeKey(scope), pathKey(path)]);

function cell(count: number, absenceVerified: boolean): Cell {
  if (count > 0) return { count, band: count < 5 ? '1-4' : '5+', status: 'observado' };
  return absenceVerified ? { count, band: '0', status: 'ausente' } : { count, band: null, status: 'incompleto' };
}

export function prefixes(path: ClassificationPath): ClassificationPath[] {
  if (!path.subject) return [];
  return [
    { subject: path.subject, topic: null, subtopic: null },
    ...(path.topic ? [{ subject: path.subject, topic: path.topic, subtopic: null }] : []),
    ...(path.topic && path.subtopic ? [path] : []),
  ];
}

export function buildCoverage(records: SimulationRecord[], programs: Program[], verifyAbsences = true) {
  type Row = { scope: Scope | null; path: ClassificationPath; before: Set<string>; after: Set<string>; program: Program[] };
  const cells = new Map<string, Row>();
  const uncertainty = new Map<string, Set<string>>();
  const unclassified = new Map<string, {
    scope: Scope | null;
    level: typeof levels[number];
    before: number;
    after: number;
  }>();
  const locate = (scope: Scope | null, path: ClassificationPath) => {
    const key = cellKey(scope, path);
    const row = cells.get(key) ?? { scope, path, before: new Set<string>(), after: new Set<string>(), program: [] };
    cells.set(key, row);
    return row;
  };

  for (const program of programs) locate(program.scope, program.path).program.push(program);
  for (const record of records) {
    const scope = record.origin?.value ?? null;
    const key = scopeKey(scope);
    if (!scope || record.decision === 'revisar' || !record.after.topic || !record.after.subtopic) {
      const ids = uncertainty.get(key) ?? new Set<string>();
      ids.add(record.id);
      uncertainty.set(key, ids);
    }
    for (const side of ['before', 'after'] as const) {
      const path = record[side];
      for (const level of levels) {
        if (path[level]) continue;
        const missing = JSON.stringify([key, level]);
        const row = unclassified.get(missing) ?? { scope, level, before: 0, after: 0 };
        row[side]++;
        unclassified.set(missing, row);
      }
      const hasUnresolvedContent = record.blockers.includes('FIGURE_DEPENDENT') || record.blockers.includes('INCOMPLETE_TEXT');
      for (const prefix of prefixes(path)) {
        locate(scope, prefix)[side].add((hasUnresolvedContent ? null : record.duplicateKey) ?? record.id);
      }
    }
  }

  return {
    paths: [...cells.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => {
      const qualified = (program?: Program) => program?.primarySourceVerified && program.exactEditionAndModality
        && program.completeScopeVerified && program.scope.modality !== 'Indeterminada';
      const absenceVerified = verifyAbsences && row.program.some(qualified) && !uncertainty.has('') && !uncertainty.has(scopeKey(row.scope));
      return {
        scope: row.scope, path: row.path, before: cell(row.before.size, absenceVerified),
        after: cell(row.after.size, absenceVerified), programs: row.program,
      };
    }),
    unclassified: [...unclassified.values()].map((row) => ({ ...row, status: 'nao_classificado' as const })),
    uncertain: [...uncertainty.entries()].map(([key, ids]) => ({
      scope: key ? scopeSchema.parse(JSON.parse(key)) : null,
      pendingItems: ids.size, status: 'incompleto' as const,
    })),
  };
}
