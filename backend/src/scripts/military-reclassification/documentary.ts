import { z } from 'zod';
import { classificationSchema, scopeSchema, type ClassificationPath } from './contracts.js';
import { buildCoverage, pathKey, scopeKey, type Program } from './coverage.js';
import type { OriginReportEntry } from './origin-report.js';
import type { SimulationRecord } from './simulation.js';

const label = z.string().trim().min(1);
const url = z.url({ protocol: /^https?$/ });
export const bindingSchema = z.object({
  id: z.uuid(),
  contentHash: label,
  scope: scopeSchema,
  path: classificationSchema,
  programUrl: url,
  programLocator: label,
  questionEvidence: z.object({ url, locator: label, verified: z.boolean() }),
});

type Binding = z.infer<typeof bindingSchema>;
type PendingReason =
  | 'NO_ITEM_BINDING'
  | 'CONFLICTING_ITEM_BINDINGS'
  | 'STALE_ITEM_BINDING'
  | 'UNVERIFIED_QUESTION_EVIDENCE'
  | 'NO_EXACT_VERIFIED_PROGRAM'
  | 'PATH_NOT_IN_BOUND_PROGRAM';
type VerifiedDocument = { status: 'confirmed'; program: Program; questionEvidence: Binding['questionEvidence'] };
export type DocumentaryDecision =
  | VerifiedDocument
  | { status: 'pending'; reason: PendingReason; program?: Program; questionEvidence?: Binding['questionEvidence'] };

const evidenceKey = (scope: Binding['scope'], path: ClassificationPath, urlValue: string, locator: string) =>
  JSON.stringify([scopeKey(scope), pathKey(path), urlValue, locator]);

export function isVerifiedProgram(program: Program) {
  const { scope, path } = program;
  const unspecified = /^(?:indeterminad[oa]|n[aã]o especificad[oa](?: no registro)?)$/iu;
  return program.primarySourceVerified && program.exactEditionAndModality && program.amendmentsChecked && !!path.subject && !!path.topic
    && !unspecified.test(scope.modality) && !unspecified.test(scope.edition)
    && (!scope.modality.replace(/[^\p{L}]/gu, '').toUpperCase().includes('EAGS') || (!!scope.specialty && !unspecified.test(scope.specialty)));
}

export function indexDocumentaryEvidence(
  programs: Program[],
  bindings: Binding[],
  inventory: ReadonlyMap<string, string>,
) {
  const sources = new Map<string, Program>();
  for (const program of programs.filter(isVerifiedProgram)) {
    const key = evidenceKey(program.scope, program.path, program.url, program.locator);
    if (sources.has(key)) throw new Error('Item duplicado no programa oficial validado');
    sources.set(key, program);
  }
  const evidence = new Map<string, Binding[]>();
  for (const binding of bindings) {
    if (!inventory.has(binding.id)) throw new Error(`Vínculo documental com ID fora da extração: ${binding.id}`);
    const references = evidence.get(binding.id) ?? [];
    references.push(binding);
    evidence.set(binding.id, references);
  }

  return (id: string, candidate: ClassificationPath): DocumentaryDecision => {
    const references = evidence.get(id);
    if (!references?.length) return { status: 'pending', reason: 'NO_ITEM_BINDING' };
    if (references.length !== 1) return { status: 'pending', reason: 'CONFLICTING_ITEM_BINDINGS' };
    const binding = references[0]!;
    if (inventory.get(id) !== binding.contentHash) return { status: 'pending', reason: 'STALE_ITEM_BINDING' };
    if (!binding.questionEvidence.verified) return { status: 'pending', reason: 'UNVERIFIED_QUESTION_EVIDENCE' };
    const program = sources.get(evidenceKey(binding.scope, binding.path, binding.programUrl, binding.programLocator));
    if (!program) return { status: 'pending', reason: 'NO_EXACT_VERIFIED_PROGRAM' };
    if (pathKey(candidate) !== pathKey(program.path)) {
      return { status: 'pending', reason: 'PATH_NOT_IN_BOUND_PROGRAM', program, questionEvidence: binding.questionEvidence };
    }
    return { status: 'confirmed', program, questionEvidence: binding.questionEvidence };
  };
}

export function buildDocumentaryCoverage(records: SimulationRecord[], programs: Program[]) {
  const verifiedPrograms = programs.filter(isVerifiedProgram);
  const documented = records.flatMap((record) => {
    if (record.documentary.status !== 'confirmed') return [];
    const { program, questionEvidence } = record.documentary;
    const matches = (path: ClassificationPath) => pathKey(path) === pathKey(program.path);
    const empty = { subject: null, topic: null, subtopic: null };
    return [{
      ...record,
      before: matches(record.before) ? record.before : empty,
      after: matches(record.after) ? record.after : empty,
      origin: {
        value: program.scope, confidence: 'high' as const, rule: 'vinculo_documental_por_id',
        evidence: [questionEvidence.url, questionEvidence.locator, program.url, program.locator],
      },
    }];
  });
  return buildCoverage(documented, verifiedPrograms, documented.length === records.length);
}


export function buildBankCounts(records: SimulationRecord[], origins: OriginReportEntry[]) {
  type Dimensions = { board: string | null; institution: string | null; contest: string | null;
    subject: string | null; topic: string | null };
  const imported = new Map<string, Dimensions & { count: number }>();
  const documented = new Map<string, Dimensions & { count: number }>();
  const raw = new Map(origins.map((entry) => [entry.id, entry.raw]));
  const add = (target: typeof imported, dimensions: Dimensions) => {
    const key = JSON.stringify(dimensions);
    const count = target.get(key)?.count ?? 0;
    target.set(key, { ...dimensions, count: count + 1 });
  };
  for (const record of records) {
    const source = raw.get(record.id);
    if (!source) throw new Error(`Registro sem metadados brutos na contagem por banca: ${record.id}`);
    add(imported, {
      board: source.board, institution: source.institution, contest: record.origin?.value.contest ?? null,
      subject: record.before.subject, topic: record.before.topic,
    });
    if (record.documentary.status === 'confirmed') {
      const { scope, path } = record.documentary.program;
      add(documented, { board: scope.board, institution: scope.institution, contest: scope.contest,
        subject: path.subject, topic: path.topic });
    }
  }
  const ordered = (counts: typeof imported) =>
    [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);
  return {
    importedWithInferredContest: ordered(imported),
    documented: ordered(documented),
  };
}
