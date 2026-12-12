import type { Blocker, OriginFinding } from './contracts.js';

type OriginFields = {
  institution: string | null;
  board: string | null;
  exam_name: string;
  exam_year: number | null;
};

const groups = [
  ['EEAR', 'Escola de Especialistas de Aeronáutica', /\b(eear|eags)\b|escola de especialistas de aeronautica/],
  ['ESA', 'Escola de Sargentos das Armas', /\besa\b|escola de sargentos das armas/],
  ['EPCAR', 'Escola Preparatória de Cadetes do Ar', /\b(epcar|cpcar)\b|cadetes do ar/],
  ['EN', 'Escola Naval', /escola naval|\bcpaen\b/],
  ['ITA', 'Instituto Tecnológico de Aeronáutica', /\bita\b|instituto tecnologico de aeronautica/],
  ['CN', 'Colégio Naval', /colegio naval/],
  ['CIAGA', 'Centro de Instrução Almirante Graça Aranha', /\bciaga\b|centro de instrucao almirante graca aranha/],
  ['EAM', 'Escola de Aprendizes Marinheiros', /aprendiz(?:es)? (?:de )?marinheiro|\beam(?:pe|ce|sc|es)?\b/],
  ['AFA', 'Academia da Força Aérea', /\bafa\b|academia da forca aerea/],
  ['CFN', 'Corpo de Fuzileiros Navais', /\bcfn\b|fuzileiros navais/],
  ['IME', 'Instituto Militar de Engenharia', /\bime\b|instituto militar de engenharia/],
  ['EsPCEx', 'Escola Preparatória de Cadetes do Exército', /\bespcex\b|escola preparatoria de cadetes do exercito/],
] as const;

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const collect = (value: string) => groups.filter(([, , signal]) => signal.test(fold(value)));

export function assessOrigin(raw: OriginFields): { origin: OriginFinding | null; blockers: Blocker[] } {
  // No formato importado, o primeiro segmento pode ser o organizador.
  const parts = raw.exam_name.split(/\s+-\s+/);
  const title = parts.length >= 3 ? parts.slice(1).join(' - ') : raw.exam_name;
  const institutionMatches = collect(raw.institution ?? '');
  const titleMatches = collect(title);
  const matches = new Set([...institutionMatches, ...titleMatches]);
  if (matches.size > 1) return { origin: null, blockers: ['CONFLICTING_EVIDENCE'] };
  const group = [...matches][0];
  if (!group || !raw.exam_year) return { origin: null, blockers: ['UNRESOLVED_ORIGIN'] };

  const normalized = fold(title);
  if (group[0] === 'EEAR' && /\beags\b/.test(normalized) && /\bcfs\b/.test(normalized)) {
    return { origin: null, blockers: ['CONFLICTING_EVIDENCE'] };
  }
  if (group[0] === 'EPCAR' && /\b(sargento|oficia(?:l|is))\b/.test(normalized)) {
    return { origin: null, blockers: ['CONFLICTING_EVIDENCE'] };
  }
  const specialty = title.match(/(?:especialidade|área)\s*:\s*([^|]+?)(?=\s+-\s+|$)/iu)?.[1]?.trim() ?? null;
  const phase = title.match(/\b(?:prova\s*\d+|dia\s*\d+|\d+\s*[°ºª]?\s*(?:dia|fase|etapa))\b/giu)
    ?.join(' / ') ?? null;
  const modality = (() => {
    switch (group[0]) {
      case 'EEAR': return /\beags\b/.test(normalized) ? 'EAGS' : /\bcfs\b/.test(normalized) ? 'CFS' : null;
      case 'EPCAR': return /\b(cpcar|cadetes do ar)\b/.test(normalized) ? 'CPCAR' : null;
      case 'ESA': return /musica|musico/.test(normalized) ? 'Música' : /saude|enfermagem/.test(normalized) ? 'Saúde' : /\bgeral\b/.test(normalized) ? 'Geral' : null;
      case 'EN': return /cpaen|aspirante da escola naval/.test(normalized) ? 'CPAEN' : null;
      case 'CIAGA': return /\befomm\b/.test(normalized) ? 'EFOMM' : /\basom\b/.test(normalized) ? 'ASOM' : /\baan\b/.test(normalized) ? 'AAN' : null;
      case 'IME': return /\bcfg\b/.test(normalized) ? 'CFG' : /graduad|\bcfrm\b/.test(normalized) ? 'Graduados' : null;
      case 'CFN': return /sargentos?\s+musicos?/.test(normalized) ? 'Sargento músico' : /soldados?\s+fuzileiros?/.test(normalized) ? 'Soldado fuzileiro' : null;
      default: return 'Não especificada no registro';
    }
  })();

  const application = normalized.match(/(?:aplicacao|aplicada em)\s*:?\s*((?:19|20)\d{2})/);
  const admission = normalized.match(/(?:ingresso|admissao)\s*:?\s*((?:19|20)\d{2})/);
  const unresolvedSpecialty = modality === 'EAGS' && !specialty;
  return {
    origin: {
      value: {
        group: group[0], institution: group[1], board: raw.board, contest: group[0] === 'EN' ? modality ?? 'Indeterminado' : group[0],
        modality: modality ?? 'Indeterminada', specialty, phase,
        applicationYear: application ? Number(application[1]) : null,
        admissionYear: admission ? Number(admission[1]) : null,
        edition: String(raw.exam_year), paper: raw.exam_name,
      },
      confidence: modality && !unresolvedSpecialty ? 'medium' : 'low',
      rule: 'institution_and_exam_title',
      evidence: [raw.institution ? `institution=${raw.institution}` : 'institution ausente', `exam_name=${raw.exam_name}`, `exam_year=${raw.exam_year}`],
    },
    blockers: modality && !unresolvedSpecialty ? [] : ['UNRESOLVED_ORIGIN'],
  };
}
