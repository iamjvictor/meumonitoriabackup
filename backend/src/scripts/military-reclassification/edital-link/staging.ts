/**
 * E4 → E1: questões novas das provas antigas (staging local, fora do banco) no mesmo fluxo da base reclassificada:
 * edição do catálogo v8, matéria do edital, tópico (assunto do QConcursos quando a questão casou com o QC) e decisão final.
 * Lê o staging (que tem enunciado) só para metadados; nada de enunciado sai daqui.
 */
import type { Edition } from './link.js';
import { isCommonSubject, mapQcToLines, programLines, type BaseRow, type ProgramLine } from './base-reclassificada.js';
import { mapToEdital } from './subjects.js';

export type StagingRecord = {
  id_staging: string; escola: string; concurso_edicao: string; ano_aplicacao: number; dia_codigo: string; materia: string; numero: number;
  gabarito: string | null; gabarito_status: string; qualidade: string[]; fonte: string; status_dedup?: string; versao_caderno?: string;
  modalidade?: string; dedup_qc?: { codigo: string; score: number } | null;
};
export type QcInfo = { disc: string; assuntos: string };

/** Escola do staging (pasta do inventário) → escola do catálogo de edições. */
export const STAGING_SCHOOL: Record<string, string> = {
  ita: 'ITA', espcex: 'EsPCEx', eear: 'EEAR', 'escola-naval': 'Escola Naval', ime: 'IME', epcar: 'EPCAR', efomm: 'CIAGA', 'colegio-naval': 'CN', esa: 'ESA',
};
const NEW = new Set(['nova', 'nova_com_qc']);
/** Flags de qualidade da extração que exigem olho humano antes de publicar (texto legível para o revisor). */
export const REVIEW_FLAGS: Record<string, string> = {
  ocr: 'texto lido por OCR', formula_linearizada: 'fórmula linearizada', alternativas_incompletas: 'alternativas incompletas',
  alternativa_vazia: 'alternativa vazia', cobertura_baixa: 'texto extraído incompleto', gabarito_pendente: 'gabarito oficial pendente',
  gabarito_conferir: 'gabarito sem rótulo de definitivo', gabarito_ausente: 'sem gabarito', texto_base_longo: 'texto-base longo', materia_ausente: 'matéria não identificada no caderno', ano_a_conferir: 'ano de aplicação sem evidência documental', alternativa_longa: 'alternativa com texto de fora (coluna/página vizinha)',
};
export const QC_ACCEPT_SCORE = 0.8;

/** Edição do catálogo: nome igual ao do caderno; senão a única edição da escola (e família, na EEAR) com o mesmo ano de aplicação. */
export function stagingEdition(record: Pick<StagingRecord, 'escola' | 'concurso_edicao' | 'ano_aplicacao'>, editions: Edition[]) {
  const school = STAGING_SCHOOL[record.escola];
  if (!school) throw new Error(`Escola do staging sem mapeamento: ${record.escola}`);
  const exact = editions.filter((e) => e.school === school && e.edition === record.concurso_edicao);
  if (exact.length === 1) return { school, edition: exact[0]!, criterio: 'nome da edição igual ao do caderno' };
  const family = school === 'EEAR' ? record.concurso_edicao.split(' ')[0] : null;
  const byYear = editions.filter((e) => e.school === school && (!family || e.family === family) && e.applicationYear === record.ano_aplicacao);
  if (byYear.length === 1) return { school, edition: byYear[0]!, criterio: `única edição ${school} aplicada em ${record.ano_aplicacao}` };
  if (byYear.length > 1) return { school, edition: null, criterio: `ambíguo: ${byYear.map((e) => e.edition).join(', ')}` };
  return { school, edition: null, criterio: `sem edital do ano (${school}, aplicação ${record.ano_aplicacao})` };
}

const specialtyOf = (record: StagingRecord) => (record.modalidade ?? '').replace(/^L[ÍI]NGUA PORTUGUESA E\s+/i, '').trim() || null;

export function stagingRows(input: {
  records: StagingRecord[]; editions: Edition[]; files: ReadonlyMap<string, Array<Record<string, string>>>; qc: ReadonlyMap<string, QcInfo>; versao: string;
}): BaseRow[] {
  const cache = new Map<string, ProgramLine[]>();
  const rows: BaseRow[] = [];
  for (const record of input.records) {
    if (!NEW.has(record.status_dedup ?? '') || record.versao_caderno === 'outro_codigo') continue;
    const link = stagingEdition(record, input.editions);
    const edition = link.edition;
    const qcCode = record.dedup_qc?.codigo ?? '';
    const base = {
      id: record.id_staging, escola: link.school, prova: `${record.concurso_edicao} – ${record.dia_codigo}`, ano: String(record.ano_aplicacao),
      edicao_edital: edition?.edition ?? '', confianca_vinculo: edition ? (edition.source === 'oficial' && record.fonte === 'oficial' ? 'alta' : 'média') : '',
      materia_atual: record.materia, topico_atual: '', qc_confirmado: 'nao', versao: input.versao,
    };
    const out = (decisao: BaseRow['decisao_topico'], motivo: string, extra: Partial<BaseRow> = {}): BaseRow => ({
      ...base, materia_proposta: '', regra_materia: '', topico_proposto: '', linha_edital_id: '', decisao_topico: decisao, fonte_topico: '', motivo, ...extra,
    });
    if (!edition) {
      rows.push(out(link.criterio.startsWith('ambíguo') ? 'revisao_humana' : 'sem_edital', link.criterio, { regra_materia: 'sem vínculo a edital' }));
      continue;
    }
    const key = `${edition.school}\u0000${edition.edition}\u0000${specialtyOf(record)}`;
    const lines = cache.get(key) ?? programLines(edition, { family: edition.family, specialty: specialtyOf(record), day: null } as never, input.files);
    cache.set(key, lines);
    const disciplines = [...new Set(lines.map((line) => line.discipline))];
    let mapped = mapToEdital(record.materia, disciplines);
    // EAGS: matéria da especialidade (Informática, Música…) → "Específica: <especialidade>", como no proposedSubject do banco
    const specific = disciplines.find((d) => d.startsWith('Específica: '));
    if (!mapped.target && edition.family === 'EAGS' && specific && record.materia && !isCommonSubject(record.materia)) {
      mapped = { ...mapped, target: specific, rule: 'EAGS: matéria da especialidade do caderno → específica da especialidade' };
    }
    const subject = { materia_proposta: mapped.target ?? '', regra_materia: mapped.target ? mapped.rule : 'matéria do caderno sem correspondente no edital' };
    // Tópico sugerido: assunto do QC (questão casou com o QC no dedup) numa única linha do programa da matéria.
    const qc = qcCode && record.status_dedup === 'nova_com_qc' ? input.qc.get(qcCode) : undefined; // QC só quando casou (≥60%)
    const topic = qc && lines.length ? mapQcToLines(qc.disc, qc.assuntos, lines) : null;
    const line = topic?.lines.length === 1 ? topic.lines[0]! : null;
    const suggestion = line ? { topico_proposto: [line.materia, line.topico].filter(Boolean).join(' > '), fonte_topico: 'qconcursos_staging' } : {};
    const flags = record.qualidade.filter((flag) => flag in REVIEW_FLAGS).map((flag) => REVIEW_FLAGS[flag]!);
    if (!lines.length) { rows.push(out('revisao_humana', `edição ${edition.edition} sem programa extraído`, subject)); continue; }
    if (!mapped.target) {
      const why = record.materia ? `matéria "${record.materia}" sem correspondente no edital ${edition.edition}` : REVIEW_FLAGS.materia_ausente!;
      rows.push(out('revisao_humana', [why, ...flags.filter((flag) => flag !== why)].join('; '), subject));
      continue;
    }
    if (record.qualidade.includes('figura')) {
      rows.push(out('imagem', ['questão com figura: conferir o recorte', ...flags].join('; '), { ...subject, ...suggestion }));
      continue;
    }
    if (flags.length) { rows.push(out('revisao_humana', `extração: ${flags.join(', ')}`, { ...subject, ...suggestion })); continue; }
    if (!qc) { rows.push(out('revisao_humana', 'sem assunto do QC: tópico a definir (híbrido ou revisor)', subject)); continue; }
    if (!line) { rows.push(out('revisao_humana', `QC ${qcCode}: ${topic?.reason || 'sem programa'}`, subject)); continue; }
    if ((record.dedup_qc?.score ?? 0) < QC_ACCEPT_SCORE) {
      rows.push(out('revisao_humana', `QC ${qcCode} casou com ${Math.round((record.dedup_qc?.score ?? 0) * 100)}% do texto (< ${QC_ACCEPT_SCORE * 100}%)`, { ...subject, ...suggestion }));
      continue;
    }
    rows.push(out('aceito', `assunto do QC ${qcCode} cabe numa única linha do edital`, { ...subject, ...suggestion, linha_edital_id: line.id }));
  }
  return rows;
}
