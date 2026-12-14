import { readSemicolon } from '../semicolon.js';
import { conferProva, quantityState, type CountRow, type ProgramRow, type StructureRow } from './counts.js';
import { editalSubjectKeys } from './subjects.js';
import { linkProva, parseProva, specialtyKey, splitByItem, type Edition, type Link, type LinkOrigin, type LinkState, type Prova } from './link.js';
import { canonicalBankSubject, fold } from './subjects.js';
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
/** Reatribuição de escola registrada em origem-provas.csv (decisão do TL; reversível apagando a linha): só linhas
 *  decisao=reatribuir, com escola_destino, sem edicao_destino e aplicar_no_vinculo=sim. Muda a escola da prova na triagem em memória
 *  (nunca no banco); o vínculo escolhe a edição pelas regras normais. Devolve as provas reatribuídas. */
export function applyReassign(schools: Map<string, string>, rows: Array<Record<string, string>>) {
  const done: Array<{ prova: string; de: string; para: string }> = [];
  for (const row of rows.filter((r) => /^reatribu/i.test(r.decisao ?? '') && r.escola_destino && !r.edicao_destino && r.aplicar_no_vinculo === 'sim')) {
    const keys = [...schools.keys()].filter((key) => key.split('\u0000')[0] === row.prova!.trim());
    if (!keys.length) throw new Error(`Reatribuição de prova fora da triagem: ${row.prova}`);
    for (const key of keys) {
      if (schools.get(key) !== row.escola_catalogada) throw new Error(`Reatribuição: ${row.prova} está em ${schools.get(key)}, não em ${row.escola_catalogada}`);
      schools.set(key, row.escola_destino!);
    }
    done.push({ prova: row.prova!, de: row.escola_catalogada!, para: row.escola_destino! });
  }
  return done;
}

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
  /** Uma linha por prova×edição: a prova inteira ou, nas provas misturadas, cada parte do vínculo por item. */
  provas: Array<{ prova: Prova; link: Link; origin: LinkOrigin; items: number; cadernoItems: number; part: ProvaPart; unit: string; divergence: string | null }>;
  /** Vínculo por questão (id → edição), com o mesmo critério da linha da prova. */
  questions: Array<{ id: string; prova: Prova; link: Link; origin: LinkOrigin; cadernoEditions: string[]; bankSubject: string;
    editalSubject: string | null; subjectRule: string; countState: string }>;
  counts: CountRow[];
  /** Questões em que o QConcursos aponta edição diferente da que prevaleceu (caderno/ano) ou fora da família. */
  qcConflicts: QcConflict[];
};
export type QcConflict = { id: string; prova: Prova; state: LinkState; edition: string | null; caderno: string[]; qc: string; reason: string };

/** Famílias com prova diferente por especialidade/área; nas demais (ex.: CFS) a prova é comum e as partes se somam. */
const SPECIALTY_FAMILIES = new Set(['EAGS', 'CFGS']);
/** Famílias em que a parte comum (ex.: Português do EAGS) é a mesma prova para todas as especialidades da edição. */
const SHARED_COMMON_FAMILIES = new Set(['EAGS']);

/** Área que muda o caderno dentro da família: especialidade (EAGS/CFGS) ou BCT no CFS (inglês intermediário). */
const unitArea = (prova: Prova) => SPECIALTY_FAMILIES.has(prova.family) ? specialtyKey(prova.specialty)
  : prova.family === 'CFS' ? (/TRAFEGO|\bBCT\b/.test(fold(prova.examName)) ? 'BCT' : 'demais') : null;

/** Questões distintas de um conjunto de itens do banco (mesma questão cadastrada em mais de uma prova conta uma vez). */
const distinctOf = (list: BankItem[]) => distinctQuestions([...list].sort((a, b) => a.id.localeCompare(b.id))
  .map((item) => ({ statement: item.statement_text, alternatives: item.alternatives })));

const KNOWN_SCHOOLS = new Set(['EEAR', 'EPCAR', 'AFA', 'ESA', 'ITA', 'IME', 'CIAGA', 'CFN', 'EAM', 'CN', 'EsPCEx', 'Escola Naval']);

/** Divergência entre a escola citada no início do título e a escola da triagem (a triagem prevalece). */
export function titleSchoolDivergence(examName: string, school: string) {
  const head = examName.split(' - ')[0]?.trim() ?? '';
  return KNOWN_SCHOOLS.has(head) && head !== school ? `título começa com ${head}; triagem indica ${school}` : null;
}

export function build(
  items: BankItem[], schools: ReadonlyMap<string, string>, editions: Edition[],
  structure: StructureRow[], program: ProgramRow[], caderno: ReadonlyMap<string, string[]>,
  /** Edições apontadas pelo QConcursos por questão (já filtradas pela concordância); ausente = sem QC. */
  qc?: ReadonlyMap<string, string[]>,
): BuildResult {
  const groups = new Map<string, BankItem[]>();
  for (const item of items) {
    const key = JSON.stringify([item.exam_name, item.exam_year, item.board, item.institution]);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const subjectsOf = (group: BankItem[]) => {
    const subjects = new Map<string, number>();
    for (const item of group) subjects.set(item.subject, (subjects.get(item.subject) ?? 0) + 1);
    return subjects;
  };
  type Piece = { prova: Prova; link: Link; origin: LinkOrigin; group: BankItem[]; subjects: Map<string, number> };
  const qcConflicts: QcConflict[] = [];
  /**
   * QConcursos como evidência secundária, só em questões não vinculadas: edição única do QC, do catálogo da família da
   * prova, e compatível com o caderno da questão (se houver). Vínculo por caderno ou ano nunca é trocado; divergências
   * vão para qcConflicts.
   */
  const withQc = (piece: Piece): Piece[] => {
    // QC não cria edital nem resolve divergência de escola: "sem edital do ano" e escola divergente ficam como estão.
    if (!qc || piece.link.state === 'sem edital do ano' || piece.link.basis === 'escola') return [piece];
    const family = new Map(editions.filter((edition) => edition.family === piece.prova.family && edition.school === piece.prova.school)
      .map((edition) => [edition.edition, edition]));
    const parts = new Map<string, { link: Link; items: BankItem[] }>();
    for (const item of piece.group) {
      const found = qc.get(item.id) ?? [];
      const cadernoEditions = [...(caderno.get(item.id) ?? [])].sort();
      const conflict = (reason: string) => qcConflicts.push({ id: item.id, prova: piece.prova, state: piece.link.state,
        edition: piece.link.edition?.edition ?? null, caderno: cadernoEditions, qc: found.join(' | '), reason });
      let link = piece.link;
      if (found.length === 1) {
        const target = found[0]!;
        const edition = family.get(target);
        if (piece.link.state === 'vinculado') {
          if (piece.link.edition?.edition !== target) conflict(`vínculo por ${piece.link.basis === 'caderno' ? 'caderno oficial' : 'ano'} prevalece sobre o QC`);
        } else if (!edition) conflict(`QC aponta ${target}, fora das edições ${piece.prova.family} do catálogo`);
        else if (cadernoEditions.length && !cadernoEditions.includes(target)) conflict('caderno oficial prevalece: QC aponta edição fora das do caderno');
        else {
          link = { state: 'vinculado', edition, candidates: [target], basis: 'qconcursos',
            criterion: cadernoEditions.length
              ? `por item: QConcursos (terceiro), confiança média: escolhe ${target} entre as edições do caderno (${cadernoEditions.join(' | ')})`
              : `por item: QConcursos (terceiro), confiança média: questão sem caderno oficial; prova do QC aponta ${target}` };
        }
      }
      const key = JSON.stringify([link.state, link.edition?.edition ?? null, link.criterion]);
      const part = parts.get(key) ?? { link, items: [] };
      part.items.push(item);
      parts.set(key, part);
    }
    if (parts.size === 1 && [...parts.values()][0]!.link === piece.link) return [piece];
    return [...parts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, { link, items: part }]) =>
      ({ prova: piece.prova, link, origin: 'por item' as const, group: part, subjects: subjectsOf(part) }));
  };
  const linked = [...groups.keys()].sort().flatMap((key): Piece[] => {
    const group = groups.get(key)!;
    const first = group[0]!;
    const school = schools.get(`${first.exam_name.trim()}\u0000${(first.board ?? '').trim()}`);
    if (!school) throw new Error(`Prova sem escola na triagem: ${first.exam_name} (${first.board})`);
    const prova = parseProva({ examName: first.exam_name, year: first.exam_year, board: first.board, institution: first.institution, school });
    const itemEditions = group.map((item) => caderno.get(item.id) ?? []);
    const link = linkProva(prova, editions, itemEditions);
    // Prova sem edição dominante nos cadernos: vínculo por item (cada prova×edição vira uma parte).
    if (link.state === 'ambíguo' && link.basis === 'caderno') {
      return splitByItem(prova, editions, itemEditions).map(({ indexes, link: partLink }) => {
        const part = indexes.map((index) => group[index]!);
        return { prova, link: partLink, origin: 'por item' as const, group: part, subjects: subjectsOf(part) };
      }).flatMap(withQc);
    }
    return withQc({ prova, link, origin: 'prova inteira', group, subjects: subjectsOf(group) });
  });
  const questions: BuildResult['questions'] = linked.flatMap(({ prova, link, origin, group }) =>
    group.map((item) => ({ id: item.id, prova, link, origin, cadernoEditions: [...(caderno.get(item.id) ?? [])].sort(),
      bankSubject: item.subject, editalSubject: null, subjectRule: '', countState: '' })));
  const questionById = new Map(questions.map((question) => [question.id, question]));
  if (questions.length !== items.length || new Set(questions.map((question) => question.id)).size !== items.length) {
    throw new Error(`Vínculo por questão não reconcilia: ${questions.length} ≠ ${items.length}`);
  }

  // Partes do mesmo concurso e ano (dias, prova sem dia) são conferidas juntas por edição + área + matéria.
  const units = new Map<string, typeof linked>();
  for (const entry of linked) {
    const unit = entry.link.state === 'vinculado' && entry.link.edition
      ? JSON.stringify(['edição', entry.link.edition.family, entry.link.edition.edition,
        unitArea(entry.prova)])
      : JSON.stringify(['prova', entry.prova.examName, entry.prova.year, entry.prova.board, entry.prova.institution, entry.link.state, entry.link.criterion]);
    units.set(unit, [...(units.get(unit) ?? []), entry]);
  }
  const provas: BuildResult['provas'] = [];
  const counts: CountRow[] = [];
  const commonParts = new Map<string, { template: CountRow; bank: number; units: string[]; parts: CountRow['parts']; items: BankItem[] }>();
  for (const [unit, entries] of [...units].sort(([a], [b]) => a.localeCompare(b))) {
    const hasDays = entries.some(({ prova }) => prova.day !== null);
    const names = [...new Set(entries.map(({ prova }) => prova.examName))];
    const label = names.length > 1 ? names.join(' + ') : names[0]!;
    for (const { prova, link, origin, group } of entries) {
      const part: ProvaPart = prova.day !== null ? `dia ${prova.day}` : hasDays ? 'parte sem dia' : 'prova inteira';
      provas.push({ prova, link, origin, items: group.length, cadernoItems: group.filter((item) => caderno.has(item.id)).length,
        part, unit: label, divergence: titleSchoolDivergence(prova.examName, prova.school) });
    }
    const merged = new Map<string, number>();
    for (const { subjects } of entries) for (const [subject, n] of subjects) merged.set(subject, (merged.get(subject) ?? 0) + n);
    const first = entries[0]!;
    const representative = names.length > 1 ? { ...first.prova, examName: label, day: null } : first.prova;
    const itemsOf = (row: CountRow) => {
      const subjects = new Set(row.parts.map((part) => part.subject));
      return entries.flatMap(({ group }) => group.filter((item) => subjects.has(item.subject)));
    };
    // Unidade vinculada: o estado usa as questões distintas (a mesma questão em duas provas do banco conta uma vez).
    const rows = conferProva(representative, first.link, merged, structure, program).map((row) => {
      if (row.linkState !== 'vinculado' || !row.parts.length) return row;
      const distinct = distinctOf(itemsOf(row));
      if (distinct === row.bank) return { ...row, distinct };
      return { ...row, distinct, state: row.expected === null ? row.state : quantityState(distinct, row.expected),
        normalizationRule: `estado pelas ${distinct} questões distintas (${row.bank - distinct} repetidas) | ${row.normalizationRule}` };
    });
    // Matéria do edital por questão (mesma normalização da conferência).
    for (const row of rows) {
      const rules = new Map(row.parts.map((part) => [part.subject, part.rule]));
      for (const item of itemsOf(row)) {
        const question = questionById.get(item.id)!;
        question.editalSubject = row.editalSubject; question.subjectRule = rules.get(item.subject) ?? row.normalizationRule; question.countState = row.state;
      }
    }
    if (first.link.state === 'vinculado' && SHARED_COMMON_FAMILIES.has(first.prova.family)) {
      for (const row of rows) {
        if (row.editalSubject && !editalSubjectKeys(row.editalSubject).includes('*')) {
          const key = JSON.stringify([row.edition, row.editalSubject]);
          const shared = commonParts.get(key) ?? { template: row, bank: 0, units: [] as string[], parts: [] as CountRow['parts'], items: [] as BankItem[] };
          shared.bank += row.bank; shared.units.push(label); shared.parts.push(...row.parts);
          shared.items.push(...itemsOf(row));
          commonParts.set(key, shared);
        } else counts.push(row);
      }
    } else counts.push(...rows);
  }
  for (const [, shared] of [...commonParts].sort(([a], [b]) => a.localeCompare(b))) {
    const { template, bank, units: names, parts, items: commonItems } = shared;
    // A mesma questão comum costuma estar cadastrada em várias especialidades: confere-se o número de questões distintas.
    const distinct = distinctOf(commonItems);
    const state = template.expected === null ? template.state : quantityState(distinct, template.expected);
    counts.push({ ...template, examName: `parte comum a ${names.length} especialidade(s): ${names.join(' + ')}`, bank, distinct,
      bankSubject: [...new Set(parts.map((part) => part.subject))].join(' + ') || null,
      normalizationRule: `parte comum da edição somada entre especialidades; estado pelas ${distinct} questões distintas (${bank - distinct} repetidas entre especialidades) | ${template.normalizationRule}`,
      state, parts });
  }
  for (const question of questions) {
    if (question.link.state === 'vinculado' && question.link.edition!.school !== question.prova.school) {
      throw new Error(`Vínculo com edital de outra escola: ${question.id} (${question.prova.school} → ${question.link.edition!.edition} da ${question.link.edition!.school})`);
    }
  }
  const total = counts.reduce((sum, row) => sum + row.bank, 0);
  if (total !== items.length) throw new Error(`Conferência não reconcilia: ${total} ≠ ${items.length}`);
  const provaTotal = provas.reduce((sum, row) => sum + row.items, 0);
  if (provaTotal !== items.length) throw new Error(`Vínculo prova×edição não reconcilia: ${provaTotal} ≠ ${items.length}`);
  const order = (row: BuildResult['provas'][number]) => JSON.stringify([row.prova.examName, row.prova.year, row.prova.board, row.link.state, row.link.edition?.edition ?? '', row.link.criterion]);
  provas.sort((a, b) => order(a).localeCompare(order(b)));
  questions.sort((a, b) => a.id.localeCompare(b.id));
  qcConflicts.sort((a, b) => a.id.localeCompare(b.id) || a.qc.localeCompare(b.qc));
  return { provas, questions, counts, qcConflicts };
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
