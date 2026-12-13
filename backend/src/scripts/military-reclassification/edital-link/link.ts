import { fold } from './subjects.js';

export type Edition = {
  family: string;
  school: string;
  edition: string;
  titleYear: number;
  applicationYear: number | null;
  yearEvidence: string;
  source: 'oficial' | 'terceiro';
  programFile: string;
  programContest: string;
  programEdition: string;
  structureSchool: string;
  structureEdition: string;
  /** Convenção documentada do ano do banco para a família; null = indeterminada (usa as duas leituras). */
  bankYear: 'titulo' | 'aplicacao' | null;
  bankYearEvidence: string;
};

export type Prova = {
  examName: string;
  year: number;
  board: string | null;
  institution: string | null;
  school: string;
  family: string;
  modality: string;
  specialty: string | null;
  day: number | null;
  familyRule: string;
};

export type LinkState = 'vinculado' | 'sem edital do ano' | 'ambíguo' | 'ambíguo por item' | 'pendente: sem caderno';
export type Link = {
  state: LinkState;
  edition: Edition | null;
  candidates: string[];
  criterion: string;
  /** Base do vínculo: cadernos oficiais conferidos por texto, leitura do ano ou QConcursos (terceiro, confiança média). */
  basis?: 'caderno' | 'ano' | 'qconcursos' | 'escola';
};
export type LinkOrigin = 'prova inteira' | 'por item';

const EAGS_SPECIALTIES = [
  'ADMINISTRACAO', 'ELETRICIDADE', 'ELETRONICA', 'ENFERMAGEM', 'INFORMATICA', 'LABORATORIO',
  'OBRAS', 'PAVIMENTACAO', 'RADIOLOGIA', 'TOPOGRAFIA', 'MUSICA',
]; // Suprimento (BSP) é do CFS: IE CFS 2/2019

const specialtyOf = (name: string) =>
  name.match(/(?:Especialidade|Área|Area)\s*:?\s*(.+?)\s+-\s+\d{4}\s*$/u)?.[1]?.trim() ?? null;

/** Primeira palavra significativa, sem acento e sem espaços quebrados (ex.: "PA VIMENTAÇÃO"). */
export const specialtyKey = (value: string | null) => {
  if (!value) return null;
  const compact = fold(value).replace(/\s+/g, '');
  return EAGS_SPECIALTIES.find((key) => compact.startsWith(key)) ?? fold(value);
};

function dayOf(name: string): number | null {
  const match = name.match(/(?:Dia\s*(\d)|(\d)\s*[º°]\s*Dia|Prova\s+(\d))/iu);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value ? Number(value) : null;
}

const esaArea = (name: string) => {
  const folded = fold(name);
  if (/MUSIC/.test(folded)) return 'Músico';
  if (/SAUDE|ENFERMAGEM/.test(folded)) return 'Saúde';
  return 'Geral';
};

/** Família de concurso, modalidade, especialidade e dia a partir do título e da escola da triagem. */
export function parseProva(input: {
  examName: string; year: number; board: string | null; institution: string | null; school: string;
}): Prova {
  const { examName, school } = input;
  const folded = fold(examName);
  const base = { ...input, day: dayOf(examName), specialty: specialtyOf(examName) };
  const sergeant = (prefix: string): Prova => {
    const key = specialtyKey(base.specialty);
    if (/\bEAGS\b/.test(folded)) return { ...base, family: 'EAGS', modality: 'EAGS', familyRule: `${prefix}título cita EAGS` };
    if (key && EAGS_SPECIALTIES.includes(key)) {
      return { ...base, family: 'EAGS', modality: 'EAGS', familyRule: `${prefix}especialidade só existe no EAGS` };
    }
    return { ...base, family: 'CFS', modality: 'CFS', familyRule: `${prefix}sargento sem EAGS no título nem especialidade do EAGS` };
  };
  // Prova de sargento da Aeronáutica cadastrada sob EPCAR/AFA: o título prevalece sobre a escola na família.
  if ((school === 'EPCAR' || school === 'AFA') && /\bSARGENTO/.test(folded)) return sergeant(`título cita sargento (escola ${school}); `);
  switch (school) {
    case 'EEAR': return sergeant('');
    case 'EPCAR':
      return /CADETES/.test(folded)
        ? { ...base, family: 'CPCAR', modality: 'Cadetes do Ar', specialty: null, familyRule: 'título cita Cadetes do Ar' }
        : { ...base, family: 'CFOAV', modality: 'Oficiais', familyRule: 'título cita oficiais' };
    case 'AFA': return { ...base, family: 'CFOAV', modality: 'Oficiais', familyRule: 'escola AFA' };
    case 'ITA': return { ...base, family: 'ITA', modality: 'Vestibular', familyRule: 'escola ITA' };
    case 'IME': return { ...base, family: 'IME', modality: 'Concurso de admissão', familyRule: 'escola IME' };
    case 'ESA': return { ...base, family: 'CFGS', modality: 'CFGS', specialty: esaArea(examName), familyRule: 'escola ESA' };
    case 'EsPCEx': return { ...base, family: 'ESPCEX', modality: 'Concurso de admissão', familyRule: 'escola EsPCEx' };
    case 'CN': return { ...base, family: 'CPACN', modality: 'Comum', specialty: null, familyRule: 'escola CN' };
    case 'Escola Naval': return { ...base, family: 'CPAEN', modality: 'Comum', specialty: null, familyRule: 'escola Escola Naval' };
    case 'EAM': return { ...base, family: 'CPAEAM', modality: 'Comum', specialty: null, familyRule: 'escola EAM' };
    case 'CIAGA': return { ...base, family: 'EFOMM', modality: 'Comum', specialty: null, familyRule: 'escola CIAGA' };
    case 'CFN':
      return /SOLDADO/.test(folded)
        ? { ...base, family: 'CFSDFN', modality: 'Soldado', specialty: null, familyRule: 'título cita soldados' }
        : { ...base, family: 'CFN-MUSICO', modality: 'Sargento músico', familyRule: 'título cita sargentos músicos' };
    default: throw new Error(`Escola sem regra de família: ${school}`);
  }
}

export type CadernoEvidence = ReadonlyMap<string, string[]>;

/**
 * Vínculo determinístico. O ano do banco pode ser o ano do título do edital ou o ano de aplicação;
 * só há vínculo quando as duas leituras levam à mesma edição, ou quando cadernos conferidos por texto
 * apontam uma única edição para os itens da prova.
 */
export const CADERNO_MIN_ITEMS = 3;
export const CADERNO_MIN_SHARE = 0.9;
/** Fração mínima dos itens da prova casados com caderno; abaixo disso a prova pode misturar edições. */
export const CADERNO_MIN_COVERAGE = 0.5;

/** Edição dominante entre os itens conferidos por caderno (cada item pode casar com mais de uma edição). */
export function dominantEdition(itemEditions: string[][]) {
  const matched = itemEditions.filter((editions) => editions.length);
  const counts = new Map<string, number>();
  for (const editions of matched) for (const edition of new Set(editions)) counts.set(edition, (counts.get(edition) ?? 0) + 1);
  const ranked = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  const [top, count] = ranked[0] ?? [null, 0];
  const coverage = itemEditions.length ? matched.length / itemEditions.length : 0;
  const concentrated = !!top && count / matched.length >= CADERNO_MIN_SHARE;
  const reason = !concentrated ? 'mistura de edições' as const
    : count < CADERNO_MIN_ITEMS ? 'poucos itens casados' as const
      : coverage < CADERNO_MIN_COVERAGE ? 'cobertura baixa' as const : null;
  return { matched: matched.length, total: itemEditions.length, coverage, editions: ranked.map(([name]) => name).sort(), top, count,
    reason, dominant: reason === null };
}

export function linkProva(prova: Prova, editions: Edition[], itemEditions: string[][] = []): Link {
  // v8: a edição tem de ser da mesma escola da questão (triagem). Ex.: prova de sargento cadastrada sob EPCAR não vira CFS (EEAR).
  const sameFamily = editions.filter((edition) => edition.family === prova.family);
  const family = sameFamily.filter((edition) => edition.school === prova.school);
  if (sameFamily.length && !family.length) {
    // Sem edição da escola da questão: só é divergência se a família (em outra escola) teria edição para a prova.
    const other = linkProva({ ...prova, school: sameFamily[0]!.school }, sameFamily.filter((edition) => edition.school === sameFamily[0]!.school), itemEditions);
    if (other.state === 'sem edital do ano') return other;
    const schools = [...new Set(sameFamily.map((edition) => edition.school))].sort().join(' | ');
    return { state: 'ambíguo', edition: null, candidates: other.candidates, basis: 'escola',
      criterion: `escola divergente: a prova levaria a ${other.edition?.edition ?? other.candidates.join(' | ')} (escola ${schools}), mas a triagem indica ${prova.school}; revisar a triagem (não vincula a edital de outra escola)` };
  }
  const byName = new Map(family.map((edition) => [edition.edition, edition]));
  const booklet = dominantEdition(itemEditions);
  if (booklet.matched) {
    const confirmed = booklet.editions;
    const edition = booklet.top ? byName.get(booklet.top) : undefined;
    if (booklet.dominant && edition) {
      const others = booklet.matched - booklet.count;
      return { state: 'vinculado', edition, candidates: confirmed, basis: 'caderno',
        criterion: `caderno conferido por texto: ${booklet.count} de ${booklet.matched} itens casados em ${edition.edition} (${booklet.matched} de ${booklet.total} itens da prova)`
          + (others ? `; ${others} repetidos de outras edições` : '') };
    }
    const detail = `${booklet.count} de ${booklet.matched} itens casados em ${booklet.top}; ${booklet.matched} de ${booklet.total} itens da prova com caderno; mínimos: ${CADERNO_MIN_ITEMS} itens, ${CADERNO_MIN_SHARE * 100}% na edição e ${CADERNO_MIN_COVERAGE * 100}% da prova`;
    return { state: 'ambíguo', edition: null, candidates: confirmed, basis: 'caderno',
      criterion: booklet.dominant ? `caderno aponta ${booklet.top}, fora das edições ${prova.family} obtidas`
        : booklet.reason === 'cobertura baixa' ? `cobertura baixa: casados concentrados em ${booklet.top}, mas a maior parte da prova não tem caderno (${detail})`
          : `${booklet.reason} (${detail})` };
  }

  const conventions = [...new Set(family.map((edition) => edition.bankYear).filter(Boolean))];
  if (conventions.length > 1) throw new Error(`Família ${prova.family} com convenções de ano do banco divergentes`);
  const convention = conventions[0] ?? null;
  const useTitle = convention !== 'aplicacao';
  const useApplication = convention !== 'titulo';
  const byTitle = useTitle ? family.filter((edition) => edition.titleYear === prova.year) : [];
  const byApplication = useApplication ? family.filter((edition) => edition.applicationYear === prova.year) : [];
  const sameYearFamily = family.length > 0 && family.every((edition) => edition.applicationYear === edition.titleYear);
  const candidates = new Map<string, Edition | null>();
  for (const edition of [...byTitle, ...byApplication]) candidates.set(edition.edition, edition);
  if (useTitle && !byTitle.length) candidates.set(`${prova.family} ${prova.year} pelo título (não obtida)`, null);
  if (useApplication && (convention === 'aplicacao' || !sameYearFamily) && !byApplication.length) {
    candidates.set(`${prova.family} aplicada em ${prova.year} (não obtida)`, null);
  }

  const names = [...candidates.keys()].sort();
  const real = [...candidates.values()].filter((edition): edition is Edition => !!edition);
  if (!real.length) {
    return { state: 'sem edital do ano', edition: null, candidates: names, criterion: 'nenhuma edição obtida para o ano pelo título nem pela aplicação' };
  }
  if (candidates.size === 1) {
    const edition = real[0]!;
    const how = convention === 'aplicacao' ? `ano do banco = ano de aplicação (${edition.bankYearEvidence})`
      : convention === 'titulo' ? `ano do banco = ano do título (${edition.bankYearEvidence})`
        : sameYearFamily ? 'ano do título = ano de aplicação no edital' : 'ano coincide com título e aplicação';
    return { state: 'vinculado', edition, candidates: names, criterion: `${how} (${edition.yearEvidence})` };
  }
  return {
    state: 'ambíguo', edition: null, candidates: names,
    criterion: 'ano do banco leva a edições diferentes conforme seja ano do título ou de aplicação',
  };
}

/**
 * Vínculo por item numa prova sem edição dominante nos cadernos (ex.: o banco junta EAGS 2021 e EAGS 2022 sob
 * um só título). Cada item vai para a edição do caderno em que casou, se for uma só e estiver no catálogo da
 * família; casado com várias edições (ou edição fora do catálogo) fica "ambíguo por item"; sem caderno, "pendente".
 * Devolve as partes em ordem determinística, com os índices dos itens de cada uma.
 */
export function splitByItem(prova: Prova, editions: Edition[], itemEditions: string[][]) {
  const byName = new Map(editions.filter((edition) => edition.family === prova.family && edition.school === prova.school).map((edition) => [edition.edition, edition]));
  const parts = new Map<string, { indexes: number[]; link: Link }>();
  itemEditions.forEach((found, index) => {
    const unique = [...new Set(found)].sort();
    const edition = unique.length === 1 ? byName.get(unique[0]!) : undefined;
    const link: Link = edition
      ? { state: 'vinculado', edition, candidates: unique, basis: 'caderno', criterion: `por item: questões casadas só com caderno de ${edition.edition}` }
      : !unique.length
        ? { state: 'pendente: sem caderno', edition: null, candidates: [], basis: 'caderno', criterion: 'por item: questão sem caderno oficial casado' }
        : { state: 'ambíguo por item', edition: null, candidates: unique, basis: 'caderno',
          criterion: unique.length > 1 ? `por item: questão casada com mais de uma edição (${unique.join(' | ')})`
            : `por item: caderno de ${unique[0]} fora das edições ${prova.family} do catálogo` };
    const key = JSON.stringify([link.state, link.edition?.edition ?? null, link.criterion]);
    const part = parts.get(key) ?? { indexes: [], link };
    part.indexes.push(index);
    parts.set(key, part);
  });
  return [...parts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, part]) => part);
}
