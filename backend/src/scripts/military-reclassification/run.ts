import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { levels, type Blocker, type MilitaryItem, type PedagogicalAssessment } from './contracts.js';
import { buildCoverage, pathKey, prefixes, programSchema } from './coverage.js';
import { loadExtraction, readJsonl } from './input.js';
import { assessOrigin } from './origin.js';
import { bookletMatchSchema, countBy as count, reconcileBooklets, reconcileOrigins, type OriginReportEntry } from './origin-report.js';
import { auditOfficialPrograms, readSemicolon, reconcileTriage } from './semicolon.js';
import { simulate } from './simulation.js';
import { baselineRecordSchema, buildSuggestionReport } from './suggestions.js';
import { buildStructuralReport } from './structural-report.js';

const checksum = (input: string) => createHash('sha256').update(input).digest('hex');
const jsonlOutput = (values: unknown[]) => values.map((value) => JSON.stringify(value) + '\n').join('');

type Classifier = (item: MilitaryItem) => PedagogicalAssessment;

async function main() {
  const { values } = parseArgs({
    options: {
      entrada: { type: 'string' }, saida: { type: 'string' },
      classificador: { type: 'string' }, 'somente-origem': { type: 'boolean' },
      'programa-validado': { type: 'string' }, edital: { type: 'string', multiple: true },
      'evidencia-documental': { type: 'string', multiple: true }, 'linha-de-base': { type: 'string' },
      'confronto-cadernos': { type: 'string' },
    },
  });
  const { entrada, saida, classificador } = values;
  if (!entrada || !saida || Boolean(classificador) === Boolean(values['somente-origem'])) {
    throw new Error('Informe --entrada, --saida e exatamente um modo: --classificador ARQUIVO ou --somente-origem');
  }
  let classify: Classifier = () => ({ candidates: {} });
  if (classificador) {
    const module = await import(pathToFileURL(resolve(classificador)).href);
    if (typeof module.classifyPedagogy !== 'function') throw new Error('Classificador sem export classifyPedagogy');
    classify = module.classifyPedagogy;
  }
  const [jsonl, ids, manifest, triagem, programs, editais, documents, baseline, booklets] = await Promise.all([
    readFile(join(entrada, 'itens.jsonl')),
    readFile(join(entrada, 'manifesto-ids.jsonl'), 'utf8'),
    readFile(join(entrada, 'manifesto-extracao.json'), 'utf8'),
    readFile(join(entrada, 'triagem.csv'), 'utf8'),
    values['programa-validado'] ? readFile(values['programa-validado'], 'utf8') : '',
    Promise.all((values.edital ?? []).map(async (file) => {
      const content = await readFile(file, 'utf8');
      return { file: basename(file), sha256: checksum(content), ...auditOfficialPrograms(content) };
    })),
    Promise.all((values['evidencia-documental'] ?? []).map(async (file) => {
      const content = await readFile(file, 'utf8');
      return {
        file: basename(file), sha256: checksum(content),
        rows: file.endsWith('.csv') ? Math.max(0, readSemicolon(content).length - 1) : null,
      };
    })),
    values['linha-de-base'] ? readFile(values['linha-de-base'], 'utf8') : undefined,
    values['confronto-cadernos'] ? readFile(values['confronto-cadernos'], 'utf8') : undefined,
  ]);
  const { entries, sha256 } = loadExtraction(jsonl, ids, manifest);
  const triage = reconcileTriage(triagem, entries.length);
  const verifiedPrograms = readJsonl(programs, programSchema, 'programa validado');
  const knownPaths = new Set(entries.flatMap(({ item }) => prefixes(item.current).map(pathKey)));
  const fingerprintCounts = new Map<string, number>();
  for (const { item } of entries) {
    if (item.duplicateFingerprint) {
      fingerprintCounts.set(item.duplicateFingerprint, (fingerprintCounts.get(item.duplicateFingerprint) ?? 0) + 1);
    }
  }
  const originEntries: OriginReportEntry[] = [];
  const records = entries.map(({ item, row }) => {
    const { origin, blockers, reason } = assessOrigin(row);
    const { institution, board, exam_name, exam_year } = row;
    originEntries.push({ id: item.id, raw: { institution, board, exam_name, exam_year }, origin, reason });
    const assessment = classify(item);
    const duplicateKey = item.duplicateFingerprint && (fingerprintCounts.get(item.duplicateFingerprint) ?? 0) > 1
      ? item.duplicateFingerprint : null;
    const extra: Blocker[] = [];
    if (['DELETED', 'ARCHIVED'].includes(row.status)) extra.push('INACTIVE_ITEM');
    if (triage.difference) extra.push('UNRECONCILED_UNIVERSE');
    if (duplicateKey && (item.incomplete || item.figureDependent)) extra.push('UNRESOLVED_DUPLICATE');
    const candidatePath = { ...item.current };
    for (const level of levels) {
      const proposed = assessment.candidates[level];
      if (proposed) candidatePath[level] = proposed.value;
    }
    const candidateChanged = pathKey(candidatePath) !== pathKey(item.current);
    if (candidateChanged && !knownPaths.has(pathKey(candidatePath))) extra.push('UNVERIFIED_TAXONOMY');
    if (row.subsubtopic && Object.entries(assessment.candidates)
      .some(([level, finding]) => finding?.value !== item.current[level as keyof MilitaryItem['current']])) {
      extra.push('DEEPER_EXISTING_PATH');
    }
    return simulate(item, origin, blockers, assessment, duplicateKey, extra);
  });
  const coverage = buildCoverage(
    records.filter(({ blockers }) => !blockers.includes('INACTIVE_ITEM')),
    triage.difference ? [] : verifiedPrograms,
  );
  const origins = reconcileOrigins(triagem, originEntries);
  const bookletAudit = booklets === undefined ? null : {
    ...reconcileBooklets(readJsonl(booklets, bookletMatchSchema, 'confronto de cadernos'), originEntries),
    sha256: checksum(booklets),
  };
  const suggestions = buildSuggestionReport(records, baseline === undefined
    ? undefined : readJsonl(baseline, baselineRecordSchema, 'linha de base'));
  const structural = buildStructuralReport(entries.map(({ item, row }) => ({
    id: item.id, ...item.current, provider: row.provider, originalTaxonomy: row.assuntos_originais,
    originalPath: row.taxonomy_path, deepest: row.subsubtopic,
  })));
  const decisions = count(records.map((record) => record.decision));
  const summary = {
    mode: classificador ? 'pedagogia' : 'somente-origem',
    sha256, records: records.length, triage, decisions, editais, documents,
    originAudit: origins.summary, bookletAudit, suggestions: suggestions.summary, structural: structural.summary,
    baselineSha256: baseline === undefined ? null : checksum(baseline),
    blockers: count(records.flatMap((record) => record.blockers)),
    originGroups: count(records.map((record) => record.origin?.value.group ?? 'indeterminado')),
    probableDuplicateGroups: [...fingerprintCounts.values()].filter((size) => size > 1).length,
    probableDuplicateItems: records.filter((record) => record.duplicateKey).length,
    changes: records.filter((record) => record.decision === 'propor').length,
    candidateItems: records.filter((record) => Object.keys(record.findings).length).length,
    coverage: { paths: coverage.paths.length, unclassifiedScopeLevels: coverage.unclassified.length, uncertainScopes: coverage.uncertain.length },
  };
  await mkdir(saida, { mode: 0o700 });
  await Promise.all([
    writeFile(join(saida, 'simulacao.jsonl'), jsonlOutput(records), { mode: 0o600, flag: 'wx' }),
    writeFile(join(saida, 'sugestoes.jsonl'), jsonlOutput(suggestions.rows), { mode: 0o600, flag: 'wx' }),
    writeFile(join(saida, 'topicos-suficientes.jsonl'), jsonlOutput(suggestions.evidence), { mode: 0o600, flag: 'wx' }),
    writeFile(join(saida, 'hipoteses-estruturais.jsonl'), jsonlOutput(structural.rows), { mode: 0o600, flag: 'wx' }),
    writeFile(join(saida, 'pendencias-origem.jsonl'), jsonlOutput(origins.pending), { mode: 0o600, flag: 'wx' }),
    writeFile(join(saida, 'cobertura.json'), JSON.stringify(coverage, null, 2) + '\n', { mode: 0o600, flag: 'wx' }),
    writeFile(join(saida, 'resumo.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600, flag: 'wx' }),
  ]);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Falha na simulação');
  process.exitCode = 1;
});
