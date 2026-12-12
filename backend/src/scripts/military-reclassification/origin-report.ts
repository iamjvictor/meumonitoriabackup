import { z } from 'zod';
import type { OriginFields, OriginReason } from './origin.js';
import { readSemicolon } from './semicolon.js';
import type { SimulationRecord } from './simulation.js';

export type OriginReportEntry = {
  id: string;
  raw: OriginFields;
  origin: SimulationRecord['origin'];
  reason?: OriginReason;
};

const key = (raw: OriginFields) => JSON.stringify([
  raw.institution ?? '', raw.exam_name, raw.board ?? '', raw.exam_year?.toString() ?? '',
]);

export function countBy(values: string[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
}

export function reconcileOrigins(input: string, entries: OriginReportEntry[]) {
  const [header, ...rows] = readSemicolon(input);
  const columns = ['instituição', 'sigla atual', 'nº de questões', 'anos', 'observação', 'triagem por título, sem confirmação']
    .map((name) => header?.indexOf(name) ?? -1);
  if (columns.includes(-1)) throw new Error('Triagem sem colunas de origem');
  const pending = entries.filter(({ reason }) => reason);
  const byKey = new Map<string, OriginReportEntry[]>();
  for (const entry of entries) {
    const originKey = key(entry.raw);
    const items = byKey.get(originKey) ?? [];
    items.push(entry);
    byKey.set(originKey, items);
  }
  const matched = new Set<string>();
  const officerGroups = [];
  for (const row of rows) {
    const [institution, group, quantity, year, note, titleGroup] = columns.map((index) => row[index] ?? '');
    if (group !== 'EPCAR' || titleGroup !== 'Oficiais') continue;
    if (!/^\d+$/.test(quantity ?? '')) throw new Error('Contagem inválida na triagem de oficiais');
    const title = note?.match(/^Prova: (.*?) \| banca: ([^|]*?)(?: \||$)/);
    if (!title?.[1]) throw new Error('Triagem de oficiais sem título ou banca');
    const raw = { institution: institution ?? '', exam_name: title[1], board: title[2] ?? '', exam_year: year ? Number(year) : null };
    const groupKey = key(raw);
    if (matched.has(groupKey)) throw new Error('Grupo de oficiais repetido na triagem');
    matched.add(groupKey);
    const items = byKey.get(groupKey) ?? [];
    officerGroups.push({
      ...raw,
      triageCount: Number(quantity), exportCount: items.length, difference: items.length - Number(quantity),
      reasons: countBy(items.map(({ reason }) => reason ?? 'ORIGIN_ASSIGNED')),
    });
  }
  return {
    pending,
    summary: {
      noOrigin: entries.filter(({ origin }) => !origin).length,
      noOriginByReason: countBy(pending.filter(({ origin }) => !origin).map(({ reason }) => reason!)),
      incompleteOriginByReason: countBy(pending.filter(({ origin }) => origin).map(({ reason }) => reason!)),
      epcarOfficers: {
        triageCount: officerGroups.reduce((total, row) => total + row.triageCount, 0),
        exportCount: officerGroups.reduce((total, row) => total + row.exportCount, 0),
        differingGroups: officerGroups.filter(({ difference }) => difference !== 0).length,
        groups: officerGroups,
      },
    },
  };
}

export const bookletMatchSchema = z.object({
  id: z.uuid(), ano: z.number().int().positive(), docs: z.array(z.string().min(1)).min(1),
});

export function reconcileBooklets(matches: z.infer<typeof bookletMatchSchema>[], entries: OriginReportEntry[]) {
  const editionById = new Map(entries.map(({ id, raw }) => [id, raw.exam_year]));
  const seen = new Set<string>();
  for (const { id, ano, docs } of matches) {
    if (editionById.get(id) !== ano || seen.has(id) || new Set(docs).size !== docs.length) {
      throw new Error(`Confronto de caderno duplicado ou divergente do inventário: ${id}`);
    }
    seen.add(id);
  }
  return {
    ids: seen.size,
    matchedBookletsByRecordedYear: countBy(matches.flatMap(({ ano, docs }) => docs.map((doc) => `${ano} / ${doc}`))),
    multipleBooklets: matches.filter(({ docs }) => docs.length > 1).length,
    automaticScopeBindings: 0,
  };
}
