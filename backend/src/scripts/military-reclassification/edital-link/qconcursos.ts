import { fold } from './subjects.js';
import type { Edition } from './link.js';

/**
 * Evidência secundária do QConcursos (terceiro): a mesma questão listada pelo QC em provas da EEAR com ano e nome.
 * Só serve para propor edição a questões ainda pendentes; nunca substitui vínculo por caderno oficial nem pelo ano.
 * Formato de entrada (uma linha por casamento QC→banco, sem enunciado):
 *   {"id": "<id do banco>", "q": "Q123", "score": 0.83, "provas": [{"ano": 2020, "prova": "Aeronáutica - 2020 - EEAR - ..."}]}
 */
export type QcEvidence = { id: string; q: string; score: number; provas: Array<{ ano: number; prova: string }> };
export type QcConvention = 'aplicacao' | 'titulo';

/** Casamento aceito por 5-gramas do início do enunciado (casar.py). */
export const QC_MIN_SCORE = 0.5;
/** Concordância mínima com os cadernos oficiais para usar o QC nas pendentes. */
export const QC_MIN_AGREEMENT = 0.95;
/** Mínimo de questões comparáveis (caderno oficial + QC com edição única) para medir a concordância. */
export const QC_MIN_COMPARED = 100;

const EAGS_AREAS = ['ADMINISTRACAO', 'ELETRICIDADE', 'ELETRONICA', 'ENFERMAGEM', 'INFORMATICA', 'LABORATORIO', 'OBRAS', 'PAVIMENTACAO',
  'RADIOLOGIA', 'TOPOGRAFIA'];

/**
 * Família, turma e ano a partir do nome da prova no QC. Especialidade do EAGS → EAGS; controle de tráfego,
 * aeronavegantes ou guarda e segurança → CFS; nome sem área (ex.: "Sargento da Aeronáutica") → família desconhecida.
 * "Turma N" é o número do CFS no ano (CFS N/AAAA).
 */
export function parseQcProva(ano: number, prova: string) {
  const folded = fold(prova);
  const tail = (folded.split(' - EEAR - ')[1] ?? folded).replace(/\s+/g, '');
  const turma = Number(folded.match(/TURMA\s*(\d)/)?.[1] ?? NaN);
  const family = /\bEAGS\b/.test(folded) || EAGS_AREAS.some((area) => tail.includes(area)) ? 'EAGS' as const
    : /TRAFEGO|AERONAVEGANTES|GUARDA|\bBCT\b|\bCFS\b/.test(folded) ? 'CFS' as const : null;
  return { year: ano, family, turma: Number.isInteger(turma) ? turma : null };
}

/** Edições do catálogo compatíveis com uma prova do QC na convenção de ano informada. */
export function qcProvaEditions(ano: number, prova: string, editions: Edition[], convention: QcConvention) {
  const parsed = parseQcProva(ano, prova);
  if (!parsed.family) return [];
  return editions.filter((edition) => {
    if (edition.family !== parsed.family) return false;
    const year = convention === 'aplicacao' ? edition.applicationYear : edition.titleYear;
    if (year !== parsed.year) return false;
    const number = edition.edition.match(/(\d)\/\d{4}$/)?.[1];
    return !(parsed.family === 'CFS' && parsed.turma !== null && number && Number(number) !== parsed.turma);
  }).map((edition) => edition.edition).sort();
}

/** Edições apontadas pelo QC para cada questão do banco (união das provas em que o QC lista a questão). */
export function qcEditionsById(evidence: QcEvidence[], editions: Edition[], convention: QcConvention) {
  const byId = new Map<string, Set<string>>();
  for (const row of evidence) {
    if (!(row.score >= QC_MIN_SCORE)) continue;
    const found = byId.get(row.id) ?? new Set<string>();
    for (const { ano, prova } of row.provas) for (const name of qcProvaEditions(ano, prova, editions, convention)) found.add(name);
    byId.set(row.id, found);
  }
  return new Map([...byId].map(([id, found]) => [id, [...found].sort()]));
}

/**
 * Concordância entre QC e cadernos oficiais nas questões que têm os dois: compara só quando o QC aponta uma edição
 * única; concorda quando ela está entre as edições do caderno da questão.
 */
export function qcAgreement(qc: ReadonlyMap<string, string[]>, caderno: ReadonlyMap<string, string[]>) {
  let agree = 0; let disagree = 0; let qcMultiple = 0; let qcNone = 0;
  for (const [id, cadernoEditions] of caderno) {
    if (!cadernoEditions.length || !qc.has(id)) continue;
    const found = qc.get(id)!;
    if (!found.length) qcNone += 1;
    else if (found.length > 1) qcMultiple += 1;
    else if (cadernoEditions.includes(found[0]!)) agree += 1;
    else disagree += 1;
  }
  const compared = agree + disagree;
  return { compared, agree, disagree, qcMultiple, qcNone, rate: compared ? agree / compared : 0 };
}

export type QcDecision = { usable: boolean; convention: QcConvention; byConvention: Record<QcConvention, ReturnType<typeof qcAgreement>>; reason: string };

/** Escolhe a convenção de ano do QC pela concordância e decide se a evidência pode ser usada. */
export function decideQc(evidence: QcEvidence[], editions: Edition[], caderno: ReadonlyMap<string, string[]>): QcDecision & { qc: Map<string, string[]> } {
  const byConvention = {
    aplicacao: qcAgreement(qcEditionsById(evidence, editions, 'aplicacao'), caderno),
    titulo: qcAgreement(qcEditionsById(evidence, editions, 'titulo'), caderno),
  };
  const convention: QcConvention = byConvention.aplicacao.rate >= byConvention.titulo.rate ? 'aplicacao' : 'titulo';
  const best = byConvention[convention];
  const usable = best.compared >= QC_MIN_COMPARED && best.rate >= QC_MIN_AGREEMENT;
  const reason = usable
    ? `concordância ${best.agree}/${best.compared} (${(best.rate * 100).toFixed(1)}%) com ano do QC = ano de ${convention === 'aplicacao' ? 'aplicação' : 'título'}`
    : `QC não usado: concordância ${best.agree}/${best.compared} abaixo do mínimo (${QC_MIN_AGREEMENT * 100}% em ${QC_MIN_COMPARED}+ questões)`;
  return { usable, convention, byConvention, reason, qc: qcEditionsById(evidence, editions, convention) };
}

export function parseQcEvidence(input: string): QcEvidence[] {
  return input.split('\n').filter(Boolean).map((line) => {
    const row = JSON.parse(line) as QcEvidence;
    if (!row.id || !row.q || typeof row.score !== 'number' || !Array.isArray(row.provas)
      || row.provas.some((prova) => !Number.isInteger(prova.ano) || !prova.prova)) throw new Error(`Evidência QC inválida: ${line.slice(0, 80)}`);
    if ('txt' in row || 'statement_text' in row) throw new Error('Evidência QC não pode trazer enunciado');
    return row;
  });
}
