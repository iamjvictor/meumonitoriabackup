import { readSemicolon } from '../semicolon.js';
import { conferProva, quantityState, type CountRow, type ProgramRow, type StructureRow } from './counts.js';
import { editalSubjectKeys } from './subjects.js';
import { linkProva, parseProva, specialtyKey, type Edition, type Link, type Prova } from './link.js';
import { canonicalBankSubject } from './subjects.js';
import { distinctQuestions } from './caderno-match.js';

export type BankItem = {
  id: string; exam_name: string; exam_year: number; board: string | null; institution: string | null; subject: string;
  /** Enunciado e alternativas, só em memória: usados para deduplicar a parte comum repetida entre especialidades. */
  statement_text?: string | null;
  alternatives?: Array<string | null>;
};

export function table(input: string) {
  const [header, ...rows] = readSemicolon(input);
  if (!header) throw new Error('CSV sem cabeçalho');
  return rows.map((row) => {
    if (row.length !== header.length) throw new Error(`Linha com ${row.length} colunas; esperado ${header.length}`);
    return Object.fromEntries(header.map((key, index) => [key, row[index]!.trim()]));
  });
}

export function parseEditions(input: string): Edition[] {
  const year = (value: string, field: string) => {
    if (!value) return null;
    if (!/^\d{4}$/.test(value)) throw new Error(`${field} inválido: ${value}`);
    return Number(value);
  };
  const bankYear = (value: string) => {
    if (value === '') return null;
    if (value !== 'titulo' && value !== 'aplicacao') throw new Error(`ano_banco inválido: ${value}`);
    return value;
  };
  const editions = table(input).map((row) => {
    const titleYear = year(row.ano_titulo!, 'ano_titulo');
    if (titleYear === null) throw new Error(`Edição sem ano do título: ${row.edicao}`);
    if (row.fonte !== 'oficial' && row.fonte !== 'terceiro') throw new Error(`Fonte inválida: ${row.fonte}`);
    return {
      family: row.familia!, school: row.escola!, edition: row.edicao!, titleYear,
      applicationYear: year(row.ano_aplicacao!, 'ano_aplicacao'), yearEvidence: row.evidencia_ano!, source: row.fonte,
      programFile: row.programa_arquivo!, programContest: row.programa_concurso!, programEdition: row.programa_edicao!,
      structureSchool: row.estrutura_escola!, structureEdition: row.estrutura_edicao!,
      bankYear: bankYear(row.ano_banco ?? ''), bankYearEvidence: row.evidencia_ano_banco ?? '',
    } satisfies Edition;
  });
  const names = new Set<string>();
  for (const edition of editions) {
    const key = `${edition.family}\u0000${edition.edition}`;
    if (names.has(key)) throw new Error(`Edição duplicada: ${edition.edition}`);
    names.add(key);
  }
  return editions;
}

export function parseStructure(input: string): StructureRow[] {
  return table(input).map((row) => {
    const number = (value: string) => {
      if (value === '') return null; // edital não define quantidade (ex.: IE da EEAR)
      if (!/^\d+$/.test(value)) throw new Error(`Quantidade inválida na estrutura: ${value}`);
      return Number(value);
    };
    return {
      escola: row.escola!, edicao: row.edicao!, modalidade_especialidade: row.modalidade_especialidade!,
      dia_fase: row.dia_fase!, materia: row.materia!, n_objetivas: number(row.n_objetivas!), n_discursivas: number(row.n_discursivas!),
    };
  });
}

export function parseProgram(file: string, input: string): ProgramRow[] {
  return table(input).map((row) => ({ file, concurso: row.concurso!, edicao: row.edicao!, especialidade: row.especialidade!, disciplina: row.disciplina! }));
}

/** Escola por (prova, banca) a partir da triagem: "Prova: X | banca: Y" e sigla proposta ou atual. */
export function parseTriage(input: string) {
  const [header, ...rows] = readSemicolon(input);
  if (!header?.includes('observação')) throw new Error('Triagem sem coluna observação');
  const at = (name: string) => header.indexOf(name);
  const schools = new Map<string, string>();
  for (const row of rows) {
    const school = row[at('sigla proposta')] || row[at('sigla atual')];
    const match = row[at('observação')]?.match(/^Prova: (.+?) \| banca: (.+?)(?: \| .*)?$/u);
    if (!school || !match) throw new Error(`Triagem sem sigla ou prova: ${row.join(';')}`);
    const key = `${match[1]!.trim()}\u0000${match[2]!.trim()}`;
    if (schools.has(key) && schools.get(key) !== school) throw new Error(`Prova com duas escolas na triagem: ${match[1]}`);
    schools.set(key, school);
  }
  return schools;
}

export type ProvaPart = 'prova inteira' | `dia ${number}` | 'parte sem dia';
export type BuildResult = {
  provas: Array<{ prova: Prova; link: Link; items: number; cadernoItems: number; part: ProvaPart; unit: string; divergence: string | null }>;
  counts: CountRow[];
};

/** Famílias com prova diferente por especialidade/área; nas demais (ex.: CFS) a prova é comum e as partes se somam. */
const SPECIALTY_FAMILIES = new Set(['EAGS', 'CFGS']);
/** Famílias em que a parte comum (ex.: Português do EAGS) é a mesma prova para todas as especialidades da edição. */
const SHARED_COMMON_FAMILIES = new Set(['EAGS']);

const KNOWN_SCHOOLS = new Set(['EEAR', 'EPCAR', 'AFA', 'ESA', 'ITA', 'IME', 'CIAGA', 'CFN', 'EAM', 'CN', 'EsPCEx', 'Escola Naval']);

/** Divergência entre a escola citada no início do título e a escola da triagem (a triagem prevalece). */
export function titleSchoolDivergence(examName: string, school: string) {
  const head = examName.split(' - ')[0]?.trim() ?? '';
  return KNOWN_SCHOOLS.has(head) && head !== school ? `título começa com ${head}; triagem indica ${school}` : null;
}

export function build(
  items: BankItem[], schools: ReadonlyMap<string, string>, editions: Edition[],
  structure: StructureRow[], program: ProgramRow[], caderno: ReadonlyMap<string, string[]>,
): BuildResult {
  const groups = new Map<string, BankItem[]>();
  for (const item of items) {
    const key = JSON.stringify([item.exam_name, item.exam_year, item.board, item.institution]);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const linked = [...groups.keys()].sort().map((key) => {
    const group = groups.get(key)!;
    const first = group[0]!;
    const school = schools.get(`${first.exam_name.trim()}\u0000${(first.board ?? '').trim()}`);
    if (!school) throw new Error(`Prova sem escola na triagem: ${first.exam_name} (${first.board})`);
    const prova = parseProva({ examName: first.exam_name, year: first.exam_year, board: first.board, institution: first.institution, school });
    const link = linkProva(prova, editions, group.map((item) => caderno.get(item.id) ?? []));
    const subjects = new Map<string, number>();
    for (const item of group) subjects.set(item.subject, (subjects.get(item.subject) ?? 0) + 1);
    return { prova, link, group, subjects };
  });

  // Partes do mesmo concurso e ano (dias, prova sem dia) são conferidas juntas por edição + área + matéria.
  const units = new Map<string, typeof linked>();
  for (const entry of linked) {
    const unit = entry.link.state === 'vinculado' && entry.link.edition
      ? JSON.stringify(['edição', entry.link.edition.family, entry.link.edition.edition,
        SPECIALTY_FAMILIES.has(entry.prova.family) ? specialtyKey(entry.prova.specialty) : null])
      : JSON.stringify(['prova', entry.prova.examName, entry.prova.year, entry.prova.board, entry.prova.institution]);
    units.set(unit, [...(units.get(unit) ?? []), entry]);
  }
  const provas: BuildResult['provas'] = [];
  const counts: CountRow[] = [];
  const commonParts = new Map<string, { template: CountRow; bank: number; units: string[]; parts: CountRow['parts']; items: BankItem[] }>();
  for (const [unit, entries] of [...units].sort(([a], [b]) => a.localeCompare(b))) {
    const hasDays = entries.some(({ prova }) => prova.day !== null);
    const label = entries.length > 1 ? entries.map(({ prova }) => prova.examName).join(' + ') : entries[0]!.prova.examName;
    for (const { prova, link, group } of entries) {
      const part: ProvaPart = prova.day !== null ? `dia ${prova.day}` : hasDays ? 'parte sem dia' : 'prova inteira';
      provas.push({ prova, link, items: group.length, cadernoItems: group.filter((item) => caderno.has(item.id)).length,
        part, unit: label, divergence: titleSchoolDivergence(prova.examName, prova.school) });
    }
    const merged = new Map<string, number>();
    for (const { subjects } of entries) for (const [subject, n] of subjects) merged.set(subject, (merged.get(subject) ?? 0) + n);
    const first = entries[0]!;
    const representative = entries.length > 1 ? { ...first.prova, examName: label, day: null } : first.prova;
    const rows = conferProva(representative, first.link, merged, structure, program);
    if (first.link.state === 'vinculado' && SHARED_COMMON_FAMILIES.has(first.prova.family)) {
      for (const row of rows) {
        if (row.editalSubject && !editalSubjectKeys(row.editalSubject).includes('*')) {
          const key = JSON.stringify([row.edition, row.editalSubject]);
          const shared = commonParts.get(key) ?? { template: row, bank: 0, units: [] as string[], parts: [] as CountRow['parts'], items: [] as BankItem[] };
          const subjects = new Set(row.parts.map((part) => part.subject));
          shared.bank += row.bank; shared.units.push(label); shared.parts.push(...row.parts);
          shared.items.push(...entries.flatMap(({ group }) => group.filter((item) => subjects.has(item.subject))));
          commonParts.set(key, shared);
        } else counts.push(row);
      }
    } else counts.push(...rows);
  }
  for (const [, shared] of [...commonParts].sort(([a], [b]) => a.localeCompare(b))) {
    const { template, bank, units: names, parts, items: commonItems } = shared;
    // A mesma questão comum costuma estar cadastrada em várias especialidades: confere-se o número de questões distintas.
    const distinct = distinctQuestions([...commonItems].sort((a, b) => a.id.localeCompare(b.id))
      .map((item) => ({ statement: item.statement_text, alternatives: item.alternatives })));
    const state = template.expected === null ? template.state : quantityState(distinct, template.expected);
    counts.push({ ...template, examName: `parte comum a ${names.length} especialidade(s): ${names.join(' + ')}`, bank, distinct,
      bankSubject: [...new Set(parts.map((part) => part.subject))].join(' + ') || null,
      normalizationRule: `parte comum da edição somada entre especialidades; estado pelas ${distinct} questões distintas (${bank - distinct} repetidas entre especialidades) | ${template.normalizationRule}`,
      state, parts });
  }
  const total = counts.reduce((sum, row) => sum + row.bank, 0);
  if (total !== items.length) throw new Error(`Conferência não reconcilia: ${total} ≠ ${items.length}`);
  provas.sort((a, b) => JSON.stringify([a.prova.examName, a.prova.year, a.prova.board]).localeCompare(JSON.stringify([b.prova.examName, b.prova.year, b.prova.board])));
  return { provas, counts };
}

export function normalizationRows(result: BuildResult) {
  const rows = new Map<string, { school: string; family: string; edition: string; bankSubject: string; key: string;
    editalSubject: string; rule: string; count: number }>();
  for (const row of result.counts) {
    for (const part of row.parts) {
      const record = {
        school: row.school, family: row.family,
        edition: row.edition ?? '—', bankSubject: part.subject, key: canonicalBankSubject(part.subject).key,
        editalSubject: row.editalSubject ?? (row.state === 'sem edital' ? '— (sem edital vinculado)' : '— (fora do edital)'),
        rule: part.rule,
      };
      const key = JSON.stringify(Object.values(record));
      rows.set(key, { ...record, count: (rows.get(key)?.count ?? 0) + part.count });
    }
  }
  return [...rows.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
