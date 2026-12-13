import type { Edition, Link, Prova } from './link.js';
import { specialtyKey } from './link.js';
import { editalSubjectKeys, fold, mapToEdital } from './subjects.js';

export type StructureRow = {
  escola: string; edicao: string; modalidade_especialidade: string; dia_fase: string;
  materia: string; n_objetivas: number | null; n_discursivas: number | null;
};
export type ProgramRow = { file: string; concurso: string; edicao: string; especialidade: string; disciplina: string };

export type CountState =
  | 'bate' | `faltam ${number}` | `sobram ${number}` | 'matéria fora do edital' | 'sem edital'
  | 'estrutura pendente' | 'edital não define quantidade' | 'lacuna de cadastro' | 'específica de especialidade';

/** Famílias cujo edital (IE) não fixa número de questões por disciplina. */
export const NO_QUANTITY_FAMILIES = new Set(['EAGS', 'CFS']);

// Inclui as modalidades antigas: Sargento (CFS-B), Estágio (EAGS-B) e Estágio (EAGS-ME-B).
const common = (value: string) => /^(COMUM|GERAL)|TODAS|^$|^SARGENTO CFS( B)?$|^ESTAGIO EAGS( ME)?( B)?$/.test(fold(value));

export function specialtyMatches(edital: string, prova: Prova) {
  if (common(edital)) return true;
  // CFS 2018+ (EEAR): Inglês "nível básico (candidatos às demais especialidades)" vale para toda prova que não é de BCT;
  // o "nível intermediário (somente … BCT)" só para BCT. Antes, as duas linhas caíam e o Inglês da EEAR ficava sem programa.
  const foldedSpec = fold(prova.specialty ?? '');
  const bct = /\bBCT\b|CONTROLE DE TRAFEGO AEREO/.test(foldedSpec);
  if (/DEMAIS ESPECIALIDADES/.test(fold(edital))) return !bct;
  if (/SOMENTE CANDIDATOS A ESPECIALIDADE/.test(fold(edital)) && /\bBCT\b/.test(fold(edital))) return bct;
  if (!prova.specialty) return false;
  const a = specialtyKey(edital);
  const b = specialtyKey(prova.specialty);
  if (a === b) return true;
  const foldedEdital = fold(edital);
  const area = fold(prova.specialty);
  return foldedEdital.includes(area) || (area === 'MUSICO' && /MUSIC/.test(foldedEdital))
    || (area === 'SAUDE' && /SAUDE|ENFERMAGEM/.test(foldedEdital));
}

function dayMatches(phase: string, prova: Prova) {
  const folded = fold(phase);
  if (/2 (A )?FASE/.test(folded)) return false; // 2ª fase do ITA é discursiva
  const day = folded.match(/^(\d)\s*O?\s*DIA/)?.[1];
  return !day || prova.day === null || Number(day) === prova.day;
}

const startsWith = (value: string, prefix: string) => !!prefix && value.trim().startsWith(prefix.trim());

/** Matérias do edital aplicáveis à prova: estrutura (com quantidade) ou, sem ela, programa (sem quantidade). */
export function editalSubjects(prova: Prova, edition: Edition, structure: StructureRow[], program: ProgramRow[]) {
  const scoped = structure.filter((row) => row.escola === edition.structureSchool
    && startsWith(row.edicao, edition.structureEdition) && dayMatches(row.dia_fase, prova));
  const matching = scoped.filter((row) => specialtyMatches(row.modalidade_especialidade, prova));
  // Quantidade de caderno oficial prevalece sobre a IE sem quantidade. Cada caderno (edicao) é uma prova:
  // só vale o caderno cujas linhas de especialidade são da área da prova; cadernos iguais contam uma vez.
  const booklets = new Map<string, StructureRow[]>();
  for (const row of scoped.filter((item) => item.n_objetivas !== null)) booklets.set(row.edicao, [...(booklets.get(row.edicao) ?? []), row]);
  const fitting = [...booklets.entries()].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, rows]) => {
    const own = rows.filter((row) => specialtyMatches(row.modalidade_especialidade, prova));
    const allCommon = rows.every((row) => common(row.modalidade_especialidade));
    // Caderno de outra especialidade traz só a parte comum compatível: não serve para esta prova.
    return own.length && (allCommon || own.some((row) => !common(row.modalidade_especialidade))) ? [own] : [];
  });
  const signature = (rows: StructureRow[]) => JSON.stringify(rows.map((row) => [row.materia, row.n_objetivas]).sort());
  const chosen = fitting.length && fitting.every((rows) => signature(rows) === signature(fitting[0]!)) ? fitting[0]! : null;
  const structured = chosen ?? matching.filter((row) => row.n_objetivas === null);
  const objective = new Map<string, { objective: number; discursive: number }>();
  const quantified = structured.length > 0 && structured.every((row) => row.n_objetivas !== null);
  for (const row of structured) {
    const current = objective.get(row.materia) ?? { objective: 0, discursive: 0 };
    objective.set(row.materia, {
      objective: current.objective + (row.n_objetivas ?? 0), discursive: current.discursive + (row.n_discursivas ?? 0),
    });
  }
  const programmed = program.filter((row) => row.file === edition.programFile && row.concurso === edition.programContest
    && startsWith(row.edicao, edition.programEdition) && specialtyMatches(row.especialidade, prova) && row.disciplina);
  return {
    source: structured.length ? 'estrutura' as const : programmed.length ? 'programa' as const : 'nenhum' as const,
    quantities: quantified ? objective : null,
    subjects: structured.length ? [...objective.keys()] : [...new Set(programmed.map((row) => row.disciplina))],
  };
}

export type CountRow = {
  school: string; family: string; board: string | null; examName: string; year: number; linkState: Link['state'];
  edition: string | null; bankSubject: string | null; editalSubject: string | null; normalizationRule: string;
  bank: number;
  /** Questões distintas na unidade vinculada (a mesma questão em mais de uma prova do banco conta uma vez); o estado usa este número. */
  distinct?: number;
  expected: number | null; discursive: number | null; state: CountState; source: string;
  parts: Array<{ subject: string; count: number; rule: string }>;
};

/** Matéria prevista sem nenhum item no banco é lacuna de cadastro, não divergência de contagem. */
export const quantityState = (bank: number, expected: number): CountState =>
  bank === 0 && expected > 0 ? 'lacuna de cadastro'
    : bank === expected ? 'bate' : bank < expected ? `faltam ${expected - bank}` : `sobram ${bank - expected}`;

/** Conferência por prova, ano e matéria. A soma de `bank` é exatamente o número de questões da prova. */
export function conferProva(
  prova: Prova, link: Link, bankSubjects: ReadonlyMap<string, number>,
  structure: StructureRow[], program: ProgramRow[],
): CountRow[] {
  const base = { school: prova.school, family: prova.family, board: prova.board, examName: prova.examName, year: prova.year,
    linkState: link.state, edition: link.edition?.edition ?? null };
  const sortedBank = [...bankSubjects].sort(([a], [b]) => a.localeCompare(b, 'pt-BR'));
  if (link.state !== 'vinculado' || !link.edition) {
    return sortedBank.map(([subject, bank]) => ({ ...base, bankSubject: subject, editalSubject: null,
      normalizationRule: 'sem edital vinculado', bank, expected: null, discursive: null, state: 'sem edital', source: 'nenhum',
      parts: [{ subject, count: bank, rule: 'sem edital vinculado' }] }));
  }
  const edital = editalSubjects(prova, link.edition, structure, program);
  if (edital.source === 'nenhum') {
    return sortedBank.map(([subject, bank]) => ({ ...base, bankSubject: subject, editalSubject: null,
      normalizationRule: 'edital vinculado sem programa nem estrutura extraídos', bank, expected: null, discursive: null,
      state: 'estrutura pendente', source: 'nenhum', parts: [{ subject, count: bank, rule: 'edital sem programa extraído' }] }));
  }
  const grouped = new Map<string, { bank: number; subjects: string[]; rules: string[]; parts: CountRow['parts'] }>();
  const rows: CountRow[] = [];
  for (const [subject, bank] of sortedBank) {
    const mapped = mapToEdital(subject, edital.subjects);
    if (!mapped.target) {
      rows.push({ ...base, bankSubject: subject, editalSubject: null, normalizationRule: mapped.rule, bank,
        expected: null, discursive: null, state: 'matéria fora do edital', source: edital.source,
        parts: [{ subject, count: bank, rule: mapped.rule }] });
      continue;
    }
    const entry = grouped.get(mapped.target) ?? { bank: 0, subjects: [], rules: [], parts: [] };
    entry.bank += bank; entry.subjects.push(subject); entry.rules.push(`${subject}: ${mapped.rule}`);
    entry.parts.push({ subject, count: bank, rule: mapped.rule });
    grouped.set(mapped.target, entry);
  }
  const noQuantity = NO_QUANTITY_FAMILIES.has(prova.family);
  for (const target of [...new Set([...grouped.keys(), ...edital.subjects])].sort((a, b) => a.localeCompare(b, 'pt-BR'))) {
    const entry = grouped.get(target);
    const quantity = edital.quantities?.get(target) ?? null;
    if (!entry && (!quantity || quantity.objective === 0)) continue; // matéria só discursiva ou sem quantidade, sem itens
    const bank = entry?.bank ?? 0;
    const specific = editalSubjectKeys(target).includes('*');
    const state: CountState = quantity ? quantityState(bank, quantity.objective)
      : specific ? 'específica de especialidade'
        : noQuantity ? 'edital não define quantidade' : 'estrutura pendente';
    rows.push({ ...base, bankSubject: entry ? entry.subjects.join(' + ') : null, editalSubject: target,
      normalizationRule: entry ? entry.rules.join(' | ') : 'matéria do edital sem itens no banco', bank,
      expected: quantity?.objective ?? null, discursive: quantity?.discursive ?? null, state, source: edital.source,
      parts: entry?.parts ?? [] });
  }
  return rows;
}
