import { z } from 'zod';
import { classificationSchema, findingSchema, levels, type ClassificationPath } from './contracts.js';
import { pathKey } from './coverage.js';
import { countBy } from './origin-report.js';
import type { SimulationRecord } from './simulation.js';

export const baselineRecordSchema = z.object({
  id: z.uuid(),
  before: classificationSchema,
  after: classificationSchema,
  findings: z.partialRecord(z.enum(levels), findingSchema(z.string().min(1))),
});
type BaselineRecord = z.infer<typeof baselineRecordSchema>;
type Level = typeof levels[number];

function changedFields(record: Pick<BaselineRecord, 'findings' | 'before'>) {
  return levels.filter((field) => record.findings[field] && record.findings[field].value !== record.before[field]);
}

function depth(record: SimulationRecord) {
  if (!record.before.topic) return 'LACUNA_TOPICO';
  if (record.before.subtopic) return 'SUBTOPICO_PREENCHIDO';
  if (record.findings.subtopic) return 'APROFUNDAMENTO_SUGERIDO';
  if (record.sufficientTopic) return 'TOPICO_ESPECIFICO_SUFICIENTE';
  return 'PROFUNDIDADE_INDETERMINADA';
}

export function buildSuggestionReport(records: SimulationRecord[], baseline?: BaselineRecord[]) {
  const previous = new Map((baseline ?? []).map((record) => [record.id, record]));
  if (baseline && (previous.size !== baseline.length || previous.size !== records.length
    || records.some(({ id, before }) => !previous.has(id) || pathKey(previous.get(id)!.before) !== pathKey(before)))) {
    throw new Error('Linha de base divergente em IDs ou taxonomia original');
  }

  const rows = records.flatMap((record) => {
    const finding = (field: Level) => record.findings[field];
    return levels.flatMap((field) => {
      const suggestion = finding(field);
      if (!suggestion) return [];
      const original = record.before[field];
      const action = suggestion.value === original ? 'confirmar' : original === null ? 'preencher' : 'corrigir';
      const oldFinding = previous.get(record.id)?.findings[field]?.value;
      const old = action !== 'confirmar' && oldFinding === original ? undefined : oldFinding;
      return [{
        id: record.id,
        field,
        subject: record.candidate.subject,
        original,
        suggested: suggestion.value,
        effective: record.after[field],
        action,
        depth: depth(record),
        reviewRequired: record.decision === 'revisar',
        blockers: record.blockers,
        documentary: record.documentary,
        finding: suggestion,
        baseline: baseline ? (old === suggestion.value ? 'igual' : old ? 'alterada' : 'nova') : null,
      }];
    });
  });
  const suggestions = rows.filter(({ action }) => action !== 'confirmar');
  const evidence = records.flatMap((record) => record.sufficientTopic ? [{
    id: record.id,
    topic: record.before.topic,
    evidence: record.sufficientTopic,
  }] : []);
  const missing = (scope: 'before' | 'after', field: keyof ClassificationPath) =>
    records.filter((record) => record[scope][field] === null).length;
  const baselineFields = (baseline ?? []).reduce((total, record) => total + changedFields(record).length, 0);
  const baselineRetained = suggestions.filter(({ baseline: value }) => value === 'igual' || value === 'alterada').length;

  return {
    rows,
    evidence,
    summary: {
      rows: rows.length,
      suggestedFields: suggestions.length,
      suggestedItems: new Set(suggestions.map(({ id }) => id)).size,
      confirmedFields: rows.length - suggestions.length,
      byAction: countBy(rows.map(({ action }) => action)),
      byRule: countBy(suggestions.map(({ finding: { rule } }) => rule)),
      byLevel: countBy(suggestions.map(({ field }) => field)),
      bySubject: countBy(suggestions.map(({ subject }) => subject ?? 'indeterminada')),
      bySubjectAndLevel: countBy(suggestions.map(({ subject, field }) => `${subject ?? 'indeterminada'} / ${field}`)),
      depth: countBy(records.map(depth)),
      fields: Object.fromEntries(levels.map((field) => [field, {
        missingBefore: missing('before', field),
        missingAfter: missing('after', field),
        fillSuggestions: suggestions.filter((row) => row.field === field && row.action === 'preencher').length,
        effectiveChanges: records.filter((record) => record.before[field] !== record.after[field]).length,
      }])),
      versusBaseline: baseline ? {
        baselineFields, baselineRetained,
        newlySuggestedFields: suggestions.length - baselineRetained,
        withdrawnFields: baselineFields - baselineRetained,
        netNewFields: suggestions.length - baselineFields,
        effectiveDifference: records.filter(({ id, after }) => pathKey(previous.get(id)!.after) !== pathKey(after)).length,
      } : null,
    },
  };
}
