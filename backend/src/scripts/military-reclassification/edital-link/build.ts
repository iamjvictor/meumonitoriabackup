import { readSemicolon } from '../semicolon.js';
import { conferProva, type CountRow, type ProgramRow, type StructureRow } from './counts.js';
import { linkProva, parseProva, type Edition, type Link, type Prova } from './link.js';
import { canonicalBankSubject } from './subjects.js';

export type BankItem = { id: string; exam_name: string; exam_year: number; board: string | null; institution: string | null; subject: string };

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

export type BuildResult = {
  provas: Array<{ prova: Prova; link: Link; items: number; cadernoItems: number }>;
  counts: CountRow[];
};

export function build(
  items: BankItem[], schools: ReadonlyMap<string, string>, editions: Edition[],
  structure: StructureRow[], program: ProgramRow[], caderno: ReadonlyMap<string, string>,
): BuildResult {
  const groups = new Map<string, BankItem[]>();
  for (const item of items) {
    const key = JSON.stringify([item.exam_name, item.exam_year, item.board, item.institution]);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const provas: BuildResult['provas'] = [];
  const counts: CountRow[] = [];
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key)!;
    const first = group[0]!;
    const school = schools.get(`${first.exam_name.trim()}\u0000${(first.board ?? '').trim()}`);
    if (!school) throw new Error(`Prova sem escola na triagem: ${first.exam_name} (${first.board})`);
    const prova = parseProva({ examName: first.exam_name, year: first.exam_year, board: first.board, institution: first.institution, school });
    const cadernoEditions = group.flatMap((item) => caderno.get(item.id) ?? []);
    const link = linkProva(prova, editions, cadernoEditions);
    const subjects = new Map<string, number>();
    for (const item of group) subjects.set(item.subject, (subjects.get(item.subject) ?? 0) + 1);
    provas.push({ prova, link, items: group.length, cadernoItems: group.filter((item) => caderno.has(item.id)).length });
    counts.push(...conferProva(prova, link, subjects, structure, program));
  }
  const total = counts.reduce((sum, row) => sum + row.bank, 0);
  if (total !== items.length) throw new Error(`Conferência não reconcilia: ${total} ≠ ${items.length}`);
  return { provas, counts };
}

export function normalizationRows(result: BuildResult) {
  const family = new Map(result.provas.map(({ prova }) => [JSON.stringify([prova.examName, prova.year, prova.board]), prova.family]));
  const rows = new Map<string, { school: string; family: string; edition: string; bankSubject: string; key: string;
    editalSubject: string; rule: string; count: number }>();
  for (const row of result.counts) {
    for (const part of row.parts) {
      const record = {
        school: row.school, family: family.get(JSON.stringify([row.examName, row.year, row.board]))!,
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
