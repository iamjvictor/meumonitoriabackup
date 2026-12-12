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

export type LinkState = 'vinculado' | 'sem edital do ano' | 'ambíguo';
export type Link = {
  state: LinkState;
  edition: Edition | null;
  candidates: string[];
  criterion: string;
};

const EAGS_SPECIALTIES = [
  'ADMINISTRACAO', 'ELETRICIDADE', 'ELETRONICA', 'ENFERMAGEM', 'INFORMATICA', 'LABORATORIO',
  'OBRAS', 'PAVIMENTACAO', 'RADIOLOGIA', 'TOPOGRAFIA', 'MUSICA', 'SUPRIMENTO', 'SERVICOS',
];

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
  switch (school) {
    case 'EEAR': {
      const key = specialtyKey(base.specialty);
      if (/\bEAGS\b/.test(folded)) return { ...base, family: 'EAGS', modality: 'EAGS', familyRule: 'título cita EAGS' };
      if (key && EAGS_SPECIALTIES.includes(key)) {
        return { ...base, family: 'EAGS', modality: 'EAGS', familyRule: 'especialidade só existe no EAGS' };
      }
      return { ...base, family: 'CFS', modality: 'CFS', familyRule: 'sargento sem EAGS no título nem especialidade do EAGS' };
    }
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
export function linkProva(prova: Prova, editions: Edition[], cadernoEditions: string[] = []): Link {
  const family = editions.filter((edition) => edition.family === prova.family);
  const byName = new Map(family.map((edition) => [edition.edition, edition]));
  const confirmed = [...new Set(cadernoEditions)].sort();
  if (confirmed.length === 1) {
    const edition = byName.get(confirmed[0]!);
    if (edition) {
      return { state: 'vinculado', edition, candidates: confirmed, criterion: `caderno conferido por texto aponta só ${edition.edition}` };
    }
    return { state: 'ambíguo', edition: null, candidates: confirmed, criterion: `caderno aponta ${confirmed[0]}, fora das edições ${prova.family} obtidas` };
  }
  if (confirmed.length > 1) {
    return { state: 'ambíguo', edition: null, candidates: confirmed, criterion: `cadernos conferidos apontam edições diferentes: ${confirmed.join(', ')}` };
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
