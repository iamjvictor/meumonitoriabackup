import { createHash } from 'node:crypto';
import { z } from 'zod';
import { itemSchema, levels, type MilitaryItem } from './contracts.js';

const text = z.string();
const count = z.number().int().nonnegative();
const id = z.uuid();
const provenanceSchema = z.object({
  id, copias: count, category_origins: z.array(text.nullable()),
});

const rowSchema = z.object({
  id,
  exam_type: z.literal('MILITAR'),
  exam_name: text.min(1),
  exam_year: z.number().int().positive().nullable(),
  institution: text.nullable(),
  board: text.nullable(),
  subject: text.nullable(),
  topic: text.nullable(),
  subtopic: text.nullable(),
  subsubtopic: text.nullable(),
  statement_text: text,
  alternatives: z.array(z.object({ text, label: text })),
  content_hash: text.min(1),
  status: text.min(1),
  image_count: count,
  copies_in_monitors: count,
  vinculos: z.array(z.record(text, z.unknown())),
}).passthrough();

const extractionSchema = z.object({
  universo_banco: z.object({ militar: count }),
  extraidos: count,
  ids_unicos: count,
  copias_monitores: count,
  sha256_itens: z.string().regex(/^[a-f0-9]{64}$/),
});

export function readJsonl<T>(input: string, schema: z.ZodType<T>, name: string) {
  return input.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      return [schema.parse(JSON.parse(line))];
    } catch (error) {
      throw new Error(`${name}: linha ${index + 1} inválida`, { cause: error });
    }
  });
}

function indexed<T extends { id: string }>(values: T[], name: string) {
  const byId = new Map<string, T>();
  for (const value of values) {
    if (byId.has(value.id)) throw new Error(`${name}: ID repetido ${value.id}`);
    byId.set(value.id, value);
  }
  return byId;
}

export function loadExtraction(jsonl: Buffer, ids: string, manifest: string) {
  const summary = extractionSchema.parse(JSON.parse(manifest));
  const sha256 = createHash('sha256').update(jsonl).digest('hex');
  if (sha256 !== summary.sha256_itens) throw new Error('SHA-256 da extração divergente');
  const rows = indexed(readJsonl(jsonl.toString('utf8'), rowSchema, 'itens'), 'itens');
  const provenance = indexed(readJsonl(ids, provenanceSchema, 'manifesto de IDs'), 'manifesto de IDs');
  if ([summary.universo_banco.militar, summary.extraidos, summary.ids_unicos, provenance.size].some((n) => n !== rows.size)) {
    throw new Error('Universo, extração e manifesto de IDs têm totais divergentes');
  }
  let linked = 0;
  const entries = [...rows.values()].sort((left, right) => left.id.localeCompare(right.id)).map((row) => {
    const source = provenance.get(row.id);
    if (!source || row.copies_in_monitors !== source.copias || row.vinculos.length !== source.copias) {
      throw new Error(`Manifesto de ID ou vínculos divergentes: ${row.id}`);
    }
    linked += source.copias;
    const alternatives = row.alternatives.map(({ text: value }) => value);
    const figureDependent = row.image_count > 0 || /\b(?:figura|imagem|gráfico|diagrama|tabela)\s+(?:abaixo|acima|a seguir|ao lado)\b/iu.test(row.statement_text);
    const incomplete = !row.statement_text.trim() || alternatives.length < 2
      || alternatives.some((value) => !value.trim());
    const item: MilitaryItem = itemSchema.parse({
      id: row.id,
      statement: row.statement_text,
      alternatives,
      rawOrigin: {
        provider: row.provider, provider_question_id: row.provider_question_id, external_id: row.external_id,
        exam_type: row.exam_type, exam_name: row.exam_name, exam_year: row.exam_year,
        institution: row.institution, board: row.board, originalTaxonomy: row.assuntos_originais,
      },
      current: { subject: row.subject?.trim() || null, topic: row.topic?.trim() || null, subtopic: row.subtopic?.trim() || null },
      manualFields: source.category_origins.some((origin) => origin === 'MANUAL' || origin === 'TEACHER_PROVIDED') ? levels : null,
      incomplete,
      figureDependent,
      linkedCopies: source.copias,
      duplicateFingerprint: row.content_hash,
    });
    return { item, row };
  });
  if (linked !== summary.copias_monitores) throw new Error('Total de vínculos divergente');
  return { entries, sha256 };
}
