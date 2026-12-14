/**
 * E1: base de revisão consolidada (cópia; nada vai para produção) e contas por prova.
 * Entradas (sem enunciado): vínculo v8 (vinculo-questao-edital.csv, conferencia-contagens.csv), proposta do Pleno
 * (reclassificacao-proposta.csv, cumulativa), qc_confirmadas.csv, catálogo de edições e programas dos editais, itens.jsonl
 * (só metadados: matéria e tópico atuais).
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { table, parseEditions } from './build.js';
import { specialtyMatches } from './counts.js';
import type { Edition, Prova } from './link.js';
import { canonicalBankSubject, fold, mapToEdital } from './subjects.js';
import { readdir } from 'node:fs/promises';

export const VERSAO = 'E1-v8';
export const VERSAO_STAGING = 'E4-v8';
/** Decisões finais (critério de "auditado": toda questão termina numa delas, com motivo legível quando não é aceito). */
export const FINAIS = new Set<Decisao>(['aceito', 'aceito_proxy', 'revisao_humana', 'imagem', 'idioma_misto', 'sem_edital']);
export type Decisao = 'aceito' | 'aceito_proxy' | 'revisao_humana' | 'imagem' | 'idioma_misto' | 'sem_edital' | 'nao_processado';
const DECISOES = new Set<Decisao>(['aceito', 'aceito_proxy', 'revisao_humana', 'imagem', 'idioma_misto', 'sem_edital', 'nao_processado']);

// ---------- regra textual (mesma do híbrido v5 do Pleno: hibrido_lib.py / escala_lib.py) ----------
const STOP = new Set(['questao', 'texto', 'enunciado', 'conteudo', 'programa', 'edital', 'tema', 'assunto', 'sobre', 'quando', 'entre', 'esta', 'este',
  'essa', 'esse', 'cobra', 'cobrado', 'pede', 'pedido', 'item', 'linha', 'alternativa', 'alternativas', 'resposta', 'correta', 'opcao',
  'para', 'como', 'qual', 'quais', 'deve', 'pode', 'ser', 'com', 'dos', 'das', 'uma', 'por', 'que', 'nos', 'nas', 'aos', 'the', 'and']);
const GENERIC = new Set(['lingu', 'portu', 'ingle', 'outro', 'geral', 'verbs', 'nouns', 'texto', 'gener', 'basic', 'conce', 'nocoe']);
export const MAX_TIES = 3;
const lower = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^\x00-\x7F]/g, '').toLowerCase();
export const stems = (value: string) => new Set((lower(value).match(/[a-z0-9]+/g) ?? []).filter((word) => word.length >= 4 && !STOP.has(word)).map((word) => word.slice(0, 5)));
/** Assuntos do QC "A | B: C" → stems específicos do item mais específico (o último). */
export const qcTerms = (assuntos: string) => {
  const items = assuntos.split('|').map((item) => item.trim().replace(/^[ ,]+|[ ,]+$/g, '')).filter(Boolean);
  return items.length ? new Set([...stems(items.at(-1)!)].filter((stem) => !GENERIC.has(stem))) : new Set<string>();
};

export type ProgramLine = { id: string; discipline: string; materia: string; topico: string; text: string };

/** Linhas do programa da edição para a prova (mesmo recorte da conferência: arquivo, concurso, prefixo da edição, especialidade). */
export function programLines(edition: Edition, prova: Pick<Prova, 'specialty' | 'family'> & Partial<Prova>, files: ReadonlyMap<string, Array<Record<string, string>>>) {
  const rows = files.get(edition.programFile) ?? [];
  const specific = (especialidade: string) => !/^(COMUM|GERAL)|TODAS/.test(fold(especialidade));
  const inEdition = (row: Record<string, string>) => row.concurso === edition.programContest && !!edition.programEdition
    && row.edicao!.trim().startsWith(edition.programEdition.trim()) && !!row.disciplina?.trim() && !!(row.materia?.trim() || row.topico?.trim());
  // Rodada 4: prova sem especialidade no título (C-FSD-FN, CPCAR) num programa de especialidade única ("Soldado Fuzileiro Naval",
  // "Cadetes do Ar (CPCAR)") — a única especialidade da edição é a da prova; antes a edição parecia "sem programa extraído".
  const specialties = new Set(rows.filter(inEdition).map((row) => fold(row.especialidade ?? '')));
  const single = !prova.specialty && specialties.size === 1 && !specialties.has('');
  return rows.flatMap((row, index): ProgramLine[] => {
    if (!inEdition(row)) return [];
    if (!single && !specialtyMatches(row.especialidade!, prova as Prova)) return [];
    const discipline = edition.family === 'EAGS' && specific(row.especialidade!) && prova.specialty ? `Específica: ${prova.specialty}` : row.disciplina!;
    return [{ id: `${edition.programFile}:${index + 2}`, discipline, materia: row.materia ?? '', topico: row.topico ?? '',
      text: [row.disciplina, row.materia, row.topico, row.subtopico].filter((value) => value?.trim()).join(' | ') }];
  });
}

const COMMON_KEYS = new Set(['PORTUGUES', 'INGLES', 'MATEMATICA', 'FISICA', 'QUIMICA', 'HISTORIA', 'GEOGRAFIA', 'REDACAO', 'ESPANHOL', 'BIOLOGIA']);
export const isCommonSubject = (subject: string) => COMMON_KEYS.has(canonicalBankSubject(subject).key);

/** Matéria do QC → linhas do edital cujo texto cobre todos os stems do assunto mais específico; >3 empatadas = ambíguo. */
export function mapQcToLines(materiaQc: string, assuntos: string, lines: ProgramLine[]) {
  const disciplines = [...new Set(lines.map((line) => line.discipline))].sort();
  let target = mapToEdital(materiaQc, disciplines.filter((discipline) => !discipline.startsWith('Específica: '))).target;
  if (!target && !isCommonSubject(materiaQc)) target = disciplines.find((discipline) => discipline.startsWith('Específica: ')) ?? null;
  if (!target) return { lines: [] as ProgramLine[], reason: `matéria do QC (${materiaQc}) sem disciplina no edital` };
  const terms = qcTerms(assuntos);
  if (!terms.size) return { lines: [], reason: 'assunto do QC genérico' };
  const hits = lines.filter((line) => line.discipline === target && [...terms].every((term) => stems(line.text).has(term)));
  if (!hits.length) return { lines: [], reason: 'assunto do QC não cabe em nenhuma linha do edital' };
  if (hits.length > MAX_TIES) return { lines: [], reason: `assunto do QC cabe em ${hits.length} linhas (> ${MAX_TIES})` };
  return { lines: hits, reason: hits.length === 1 ? '' : `assunto do QC cabe em ${hits.length} linhas` };
}

/** Matéria proposta: a do edital pela normalização; no EAGS, matéria genérica do banco → "Específica: <especialidade>". */
export function proposedSubject(q: { estado: string; familia: string; especialidade: string; materia_banco: string; materia_edital: string; regra_materia: string }) {
  if (q.estado !== 'vinculado') return { materia: '', regra: 'sem vínculo a edital' };
  const generic = !q.materia_edital || /ESPECIFICA|CONHECIMENTOS ESPECIALIZADOS/.test(fold(q.materia_edital));
  if (q.familia === 'EAGS' && q.especialidade && generic && !isCommonSubject(q.materia_banco)) {
    return { materia: `Específica: ${q.especialidade}`, regra: 'EAGS: matéria genérica do banco → específica da especialidade da prova' };
  }
  return { materia: q.materia_edital, regra: q.materia_edital ? q.regra_materia : 'matéria do banco sem correspondente no edital' };
}

export type BaseRow = Record<'id' | 'escola' | 'prova' | 'ano' | 'edicao_edital' | 'confianca_vinculo' | 'materia_atual' | 'materia_proposta'
  | 'regra_materia' | 'topico_atual' | 'topico_proposto' | 'linha_edital_id' | 'decisao_topico' | 'fonte_topico' | 'motivo' | 'qc_confirmado' | 'versao', string>
  & { flag_qa?: string; edicao_proxy?: string; distancia_anos?: string };

// ---------- portão do QA 2 sobre os aceitos do híbrido v8 (TL, 13/12: qa2/fp-hibrido-v8-20261213.md) ----------
/** Escolas reprovadas no FP do QA v8: aceitos do híbrido voltam para revisão. */
export const QA_REPROVADAS = new Set(['EsPCEx']);
/** Escolas aprovadas com amostra pequena: aceitos ficam, com flag até a nova medição. */
/** Os 15 aceitos da EsPCEx medidos pelo QA v8 (qa2/fp-hibrido-v8-detalhe.csv, id8): voltam para revisão em qualquer rodada nova do híbrido. */
export const QA_REPROVADOS_ID8 = new Set(['01eb94cc', '07d7df62', '08dc3111', '1510ba86', '186eae41', '1a162e43', '30b0db14', '4958baa9', '77e87afa', '916a2ed6',
  'a00d5f77', 'a5a9918a', 'b487fe35', 'd0489f08', 'ee14963c']);
export const QA_AMOSTRA_PEQUENA = new Set(['ESA', 'ITA', 'CFN', 'CN']);
/** Correções de linha confirmadas pelo QA (id → linha do edital). */
export const QA_LINHAS: ReadonlyMap<string, string> = new Map([['f6e4d115-bc87-4573-838d-5f8ca525927d', 'aeronautica.csv:1833']]);
export const QA_MOTIVO = {
  reprovada: 'escola reprovada no QA v8',
  ac: 'a+c sem confiança alta (regra do QA v8: a+c só é aceito com confiança alta)',
  qcVarias: 'QC com várias linhas',
} as const;
/** Padrões de erro do QA 2 (fp-v6-posv8): aceito fica, mas vai para a planilha de grupos como "conferir a linha aceita". */
export const PADRAO_QA = { vizinhas: 'conferir_linhas_vizinhas', textoGramatica: 'conferir_texto_gramatica' } as const;
const TEXTO = /TEXTO|INTERPRETA|COMPREENS|LEITURA/;
const GRAMATICA = /GRAMATIC|MORFOLOG|SINTAX|CONCORDANCIA|REGENCIA|CRASE|PONTUACAO|ORTOGRAF|CLASSES DE PALAVRAS|FIGURAS? DE LINGUAGEM/;
const ladoPortugues = (text: string) => { const t = fold(text); return GRAMATICA.test(t) ? 'gramatica' : TEXTO.test(t) ? 'texto' : ''; };
const lineNumber = (id: string) => Number(id.split(':')[1]);
/** Linhas vizinhas: o banco devolveu outra linha da mesma disciplina a até 3 registros da aceita.
 *  Texto × gramática (Português): o banco cobre as duas, ou o rótulo do banco aponta para o lado oposto ao da linha aceita. */
export function padroesQa(pleno: Record<string, string>, lines: ProgramLine[], topicoBanco: string): string[] {
  const chosen = lines.find((line) => line.id === pleno.linha_edital);
  if (pleno.decisao !== 'aceito' || !chosen) return [];
  const bank = (pleno.fonte_banco_linha ?? '').split(';').map((id) => id.trim()).filter(Boolean)
    .map((id) => lines.find((line) => line.id === id)).filter((line): line is ProgramLine => !!line && line.discipline === chosen.discipline);
  const out: string[] = [];
  if (bank.some((line) => line.id !== chosen.id && line.id.split(':')[0] === chosen.id.split(':')[0] && Math.abs(lineNumber(line.id) - lineNumber(chosen.id)) <= 3)) {
    out.push(PADRAO_QA.vizinhas);
  }
  if (/PORTUGU/.test(fold(chosen.discipline))) {
    const lado = ladoPortugues(chosen.text);
    const lados = new Set(bank.map((line) => ladoPortugues(line.text)).filter(Boolean));
    const banco = ladoPortugues(topicoBanco);
    if (lado && ((lados.has('texto') && lados.has('gramatica')) || (banco && banco !== lado))) out.push(PADRAO_QA.textoGramatica);
  }
  return out;
}
/** Regra nova do híbrido aplicada aos aceitos já existentes: devolve o motivo de revisão ou null. */
export function qaGate(escola: string, pleno: Record<string, string>): string | null {
  if (pleno.decisao !== 'aceito') return null;
  if (QA_REPROVADAS.has(escola)) return QA_MOTIVO.reprovada;
  if (pleno.concordancia === 'a+c' && pleno.confianca !== 'alta') return QA_MOTIVO.ac;
  if ((pleno.fonte_qc_linha ?? '').split(';').filter((line) => line.trim()).length > 1) return QA_MOTIVO.qcVarias;
  return null;
}

export function consolidate(input: {
  vinculo: Array<Record<string, string>>; items: ReadonlyMap<string, { subject: string; topic: string }>;
  proposta: ReadonlyMap<string, Record<string, string>>; qcConfirmed: ReadonlyMap<string, Record<string, string>>;
  editions: Edition[]; files: ReadonlyMap<string, Array<Record<string, string>>>;
}) {
  const byEdition = new Map(input.editions.map((edition) => [`${edition.school}\u0000${edition.edition}`, edition]));
  const linesCache = new Map<string, ProgramLine[]>();
  const rows: BaseRow[] = input.vinculo.map((q) => {
    const item = input.items.get(q.id!);
    if (!item) throw new Error(`Questão do vínculo fora de itens.jsonl: ${q.id}`);
    const subject = proposedSubject(q as never);
    const base = { id: q.id!, escola: q.escola!, prova: q.prova!, ano: q.ano!, edicao_edital: q.edicao_edital ?? '', confianca_vinculo: q.confianca ?? '',
      materia_atual: item.subject, materia_proposta: subject.materia, regra_materia: subject.regra, topico_atual: item.topic,
      qc_confirmado: input.qcConfirmed.has(q.id!) ? 'sim' : 'nao', versao: VERSAO };
    const out = (decisao: Decisao, fonte: string, motivo: string, topico = '', linha = ''): BaseRow =>
      ({ ...base, topico_proposto: topico, linha_edital_id: linha, decisao_topico: decisao, fonte_topico: fonte, motivo });
    if (q.estado === 'sem edital do ano') return out('sem_edital', '', 'sem edital do ano');
    if (q.estado !== 'vinculado') return out('revisao_humana', 'vinculo_pendente', `vínculo ${q.estado}: ${q.criterio}`);
    const edition = byEdition.get(`${q.escola_edicao}\u0000${q.edicao_edital}`);
    if (!edition) throw new Error(`Edição do vínculo fora do catálogo: ${q.edicao_edital}`);
    const key = `${edition.school}\u0000${edition.edition}\u0000${q.especialidade}`;
    const lines = linesCache.get(key) ?? programLines(edition, { family: q.familia!, specialty: q.especialidade || null, day: null } as never, input.files);
    linesCache.set(key, lines);
    const confirmed = input.qcConfirmed.get(q.id!);
    const fixedLine = QA_LINHAS.get(q.id!);
    const fixed = fixedLine ? lines.find((line) => line.id === fixedLine) : undefined;
    if (fixedLine && !fixed) throw new Error(`correção do QA fora do programa da edição: ${q.id} → ${fixedLine}`);
    const original = input.proposta.get(q.id!);
    const pleno = original && fixed ? { ...original, linha_edital: fixed.id, materia_edital: fixed.materia, topico_edital: fixed.topico,
      motivo: `linha corrigida pelo QA v8 (${original.linha_edital} → ${fixed.id})` } : original;
    if (confirmed) {
      // Usuário: "no banco, use somente as que achou corretamente no QConcursos" → QC confirmado é a fonte preferida do tópico.
      if (!lines.length) return out('revisao_humana', 'qconcursos_confirmado', 'edição sem programa extraído');
      const mapped = mapQcToLines(confirmed.materia_qc!, confirmed.assuntos_qc!, lines);
      if (mapped.lines.length !== 1) return out('revisao_humana', 'qconcursos_confirmado', mapped.reason);
      const line = mapped.lines[0]!;
      if (pleno?.decisao === 'aceito' && pleno.linha_edital && pleno.linha_edital !== line.id) {
        return out('revisao_humana', 'qconcursos_confirmado', `QC confirmado (${line.id}) diverge do aceito do híbrido (${pleno.linha_edital})`);
      }
      // TL: todos os aceitos do híbrido de escola reprovada voltam, mesmo quando o QC confirmado dá a mesma linha.
      if (pleno?.decisao === 'aceito' && QA_REPROVADAS.has(q.escola!)) return out('revisao_humana', 'qconcursos_confirmado', QA_MOTIVO.reprovada);
      const row = out('aceito', 'qconcursos_confirmado', 'assunto do QC confirmado cabe numa única linha do edital',
        [line.materia, line.topico].filter(Boolean).join(' > '), line.id);
      if (pleno?.decisao === 'aceito' && QA_AMOSTRA_PEQUENA.has(q.escola!)) row.flag_qa = 'amostra_pequena_qa';
      return row;
    }
    if (pleno) {
      const decisao = (pleno.decisao === 'fora_do_programa' ? 'revisao_humana' : pleno.decisao) as Decisao;
      if (!DECISOES.has(decisao)) throw new Error(`Decisão desconhecida do Pleno: ${pleno.decisao}`);
      const lineFile = pleno.linha_edital?.split(':')[0] ?? '';
      if (pleno.linha_edital && lineFile !== edition.programFile) {
        return out('revisao_humana', 'hibrido_v5', `linha do híbrido (${pleno.linha_edital}) é de outro programa que o da edição v8 (${edition.programFile})`);
      }
      // rodada 4: proxy de outra edição no mesmo arquivo não vale; a linha aceita tem de ser do programa desta edição
      if (decisao === 'aceito' && pleno.linha_edital && !lines.some((line) => line.id === pleno.linha_edital)) {
        return out('revisao_humana', 'hibrido_v5', `linha do híbrido (${pleno.linha_edital}) não é do programa da edição ${edition.edition}`);
      }
      const gate = qaGate(q.escola!, pleno);
      if (gate) return out('revisao_humana', 'hibrido_v5', gate);
      const row = out(decisao, 'hibrido_v5', pleno.motivo ?? '', decisao === 'aceito' ? [pleno.materia_edital, pleno.topico_edital].filter(Boolean).join(' > ') : '',
        decisao === 'aceito' ? pleno.linha_edital ?? '' : '');
      const flags = [...(decisao === 'aceito' && QA_AMOSTRA_PEQUENA.has(q.escola!) ? ['amostra_pequena_qa'] : []), ...padroesQa(pleno, lines, item.topic)];
      if (flags.length) row.flag_qa = flags.join(',');
      return row;
    }
    return out('nao_processado', '', 'questão vinculada ainda não processada pelo híbrido');
  });
  for (const row of rows) {
    if (row.decisao_topico === 'aceito' && QA_REPROVADAS.has(row.escola) && QA_REPROVADOS_ID8.has(row.id.slice(0, 8))) {
      Object.assign(row, { decisao_topico: 'revisao_humana', motivo: QA_MOTIVO.reprovada, topico_proposto: '', linha_edital_id: '', flag_qa: undefined });
    }
  }
  // Asserts da E1.
  if (new Set(rows.map((row) => row.id)).size !== rows.length) throw new Error('id duplicado na base consolidada');
  for (const row of rows) {
    if (row.fonte_topico === 'qconcursos_confirmado' && row.qc_confirmado !== 'sim') throw new Error(`QC não confirmado usado como fonte: ${row.id}`);
    if (row.decisao_topico === 'aceito' && !row.linha_edital_id) throw new Error(`aceito sem linha do edital: ${row.id}`);
  }
  return rows;
}

// ---------- proxy das questões sem edital (TL f8086821; QA 2: qa2/fp-proxy-20261214.md, 1/32) ----------
export const PROXY_MAX_DISTANCIA = 8;
/** id8 reprovados pelo QA 2 no proxy: vão para revisão em qualquer rodada. */
export const PROXY_REPROVADOS_ID8 = new Set(['4b10fe49']);
export const PROXY_MOTIVO_REPROVADO = 'proxy reprovado QA';

/** Aplica o proxy (escala/proxy-sem-edital.csv) só às questões que continuam sem edital: o edital real (vínculo) sempre vence.
 *  aceito_proxy é uma decisão separada de aceito (fonte edital_proxy, confiança média), só até PROXY_MAX_DISTANCIA anos e com
 *  linha existente no programa; o resto vai para revisão com motivo. */
export function applyProxy(rows: BaseRow[], proxy: Array<Record<string, string>>, lineOf: (id: string) => { disciplina: string; materia: string; topico: string } | null) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const stats = { aceito_proxy: 0, edital_real_vence: 0, revisao_distancia: 0, revisao_reprovado: 0, revisao_linha: 0, revisao_escola: 0 };
  for (const p of proxy) {
    if (p.decisao !== 'aceito_proxy') continue;
    const row = byId.get(p.id!);
    if (!row) throw new Error(`proxy com id fora da base: ${p.id}`);
    if (row.decisao_topico !== 'sem_edital' || row.edicao_edital) { stats.edital_real_vence++; continue; }
    const distancia = Number(p.distancia_anos);
    const marca = { edicao_proxy: p.edicao_proxy ?? '', distancia_anos: p.distancia_anos ?? '', fonte_topico: 'edital_proxy', confianca_vinculo: 'média' };
    const revisao = (motivo: string) => Object.assign(row, marca, { decisao_topico: 'revisao_humana', motivo, topico_proposto: '', linha_edital_id: '' });
    const line = p.linha_edital ? lineOf(p.linha_edital) : null;
    if (PROXY_REPROVADOS_ID8.has(row.id.slice(0, 8))) { revisao(PROXY_MOTIVO_REPROVADO); stats.revisao_reprovado++; continue; }
    if (!p.distancia_anos?.trim() || !Number.isFinite(distancia) || distancia > PROXY_MAX_DISTANCIA) {
      revisao(`proxy a ${p.distancia_anos || '?'} anos da prova (> ${PROXY_MAX_DISTANCIA}): revisão`); stats.revisao_distancia++; continue;
    }
    // prova reatribuída depois do proxy (ex.: CFOAV triada como EPCAR → AFA): o programa proxy é de outra escola
    if (p.escola && p.escola !== row.escola) { revisao(`proxy da escola ${p.escola}, mas a prova agora é da ${row.escola}`); stats.revisao_escola++; continue; }
    if (!line) { revisao(`linha do proxy (${p.linha_edital || 'vazia'}) não existe no programa`); stats.revisao_linha++; continue; }
    Object.assign(row, marca, { decisao_topico: 'aceito_proxy', linha_edital_id: p.linha_edital!, materia_proposta: row.materia_proposta || line.disciplina,
      topico_proposto: [line.materia, line.topico].filter(Boolean).join(' > '), motivo: `edital proxy ${p.edicao_proxy} a ${p.distancia_anos} ano(s): ${p.motivo ?? ''}`.trim() });
    stats.aceito_proxy++;
  }
  return stats;
}

// ---------- portão da rodada 4 (TL 84c5d7ec; QA 2: qa2/fp-editais-r4-20261214.md, 2/36, os 2 erros do híbrido em ITA e ESA) ----------
export const R4_SEM_CONFIRMACAO = new Set(['ITA', 'ESA']);
export const R4_MOTIVO = 'híbrido r4 sem confirmação (QA)';
export const R4_PENDENTE = 'pendente_qa';
/** TL b9a55782 / QA 2 qa2/fp-editais-r4-v2-20261214.md: 0 erros em todo o universo (33 = v1 19 + v2 14) destas escolas → sem pendente_qa. */
export const R4_MEDIDAS = new Set(['AFA', 'CFN', 'CIAGA', 'EPCAR', 'IME']);
export const R4_MEDIDO = 'medido QA r4 v1+v2';
/** Aceitos da rodada 4 vindos do híbrido: em ITA/ESA só ficam com o QC na concordância (c) — os 2 erros do QA eram a+b (banco),
 *  então a+b sozinho não confirma; nas outras escolas ficam aceitos com flag pendente_qa até a nova medição. */
export function applyR4Gate(rows: BaseRow[], proposta: ReadonlyMap<string, Record<string, string>>, r4Ids: ReadonlySet<string>) {
  const stats = { revisao: {} as Record<string, number>, pendente_qa: {} as Record<string, number>, medidos: {} as Record<string, number>, confirmados: {} as Record<string, number> };
  const inc = (o: Record<string, number>, k: string) => (o[k] = (o[k] ?? 0) + 1);
  for (const row of rows) {
    if (!r4Ids.has(row.id) || row.decisao_topico !== 'aceito' || row.fonte_topico !== 'hibrido_v5') continue;
    const comQc = (proposta.get(row.id)?.concordancia ?? '').split('+').map((s) => s.trim()).includes('c');
    if (R4_SEM_CONFIRMACAO.has(row.escola)) {
      if (comQc) { inc(stats.confirmados, row.escola); continue; }
      Object.assign(row, { decisao_topico: 'revisao_humana', motivo: R4_MOTIVO, topico_proposto: '', linha_edital_id: '', flag_qa: undefined });
      inc(stats.revisao, row.escola);
    } else if (R4_MEDIDAS.has(row.escola)) {
      row.motivo = row.motivo ? `${row.motivo}; ${R4_MEDIDO}` : R4_MEDIDO;
      inc(stats.medidos, row.escola);
    } else {
      row.flag_qa = [...(row.flag_qa ? row.flag_qa.split(',') : []), R4_PENDENTE].join(',');
      inc(stats.pendente_qa, row.escola);
    }
  }
  return stats;
}

/** Critério de "auditado" (TL): nenhuma questão nao_processado; toda não aceita com motivo_pendencia legível. */
export function assertAuditado(rows: BaseRow[]) {
  const pending = rows.filter((row) => !FINAIS.has(row.decisao_topico as Decisao));
  if (pending.length) throw new Error(`base não auditada: ${pending.length} questão(ões) sem decisão final (ex.: ${pending[0]!.id} = ${pending[0]!.decisao_topico})`);
  const semLinha = rows.filter((row) => row.decisao_topico === 'aceito_proxy' && !row.linha_edital_id);
  if (semLinha.length) throw new Error(`base não auditada: ${semLinha.length} aceita(s) sem linha do edital (ex.: ${semLinha[0]!.id})`);
  const silent = rows.filter((row) => row.decisao_topico !== 'aceito' && row.motivo.trim().length < 5);
  if (silent.length) throw new Error(`base não auditada: ${silent.length} pendência(s) sem motivo legível (ex.: ${silent[0]!.id})`);
}
export const origem = (row: BaseRow) => (row.id.startsWith('pa-') ? 'staging_e4' : 'banco');
export const motivoPendencia = (row: BaseRow) => (row.decisao_topico === 'aceito' || row.decisao_topico === 'aceito_proxy' ? '' : row.motivo);

// ---------- contas por prova ----------
export type ContaRow = { escola: string; ano: string; prova: string; edicao: string; materia: string; previsto: number | null; banco: number;
  distintas: number; diferenca: number | null; estado: string; causa: string };

export function contas(conferencia: Array<Record<string, string>>) {
  const rows: ContaRow[] = conferencia.map((row) => {
    const previsto = row.n_previsto_objetivas ? Number(row.n_previsto_objetivas) : null;
    const banco = Number(row.n_banco);
    const distintas = row.n_banco_distintas ? Number(row.n_banco_distintas) : banco;
    return { escola: row.escola!, ano: row.ano!, prova: row.prova!, edicao: row.edicao_edital ?? '', materia: row.materia_edital || row.materia_banco || '',
      previsto, banco, distintas, diferenca: previsto === null ? null : distintas - previsto, estado: row.estado!, causa: '' };
  });
  // Cobertura da prova (unidade de conferência): distintas / previsto somando as matérias com quantidade.
  const unit = new Map<string, { previsto: number; distintas: number }>();
  for (const row of rows) {
    if (row.previsto === null) continue;
    const key = `${row.escola}\u0000${row.edicao}\u0000${row.prova}`;
    const acc = unit.get(key) ?? { previsto: 0, distintas: 0 };
    acc.previsto += row.previsto; acc.distintas += row.distintas; unit.set(key, acc);
  }
  for (const row of rows) {
    const coverage = (() => { const acc = unit.get(`${row.escola}\u0000${row.edicao}\u0000${row.prova}`); return acc ? acc.distintas / acc.previsto : null; })();
    const duplicates = row.banco - row.distintas;
    row.causa = row.diferenca === null ? ''
      : row.diferenca > 0 ? `questões a mais (${row.diferenca}): repetição de outra edição com texto diferente ou mistura de edições`
        : row.diferenca < 0 && coverage !== null && coverage < 0.5 ? `prova parcial no banco (${Math.round(coverage * 100)}% das questões previstas da prova)`
          : row.diferenca < 0 ? 'questões ausentes do banco ou anuladas (sem gabarito para distinguir)'
            : '';
    if (duplicates > 0) row.causa = [row.causa, `${duplicates} duplicada(s) no banco (contadas uma vez)`].filter(Boolean).join('; ');
  }
  rows.sort((a, b) => a.escola.localeCompare(b.escola) || a.ano.localeCompare(b.ano) || a.prova.localeCompare(b.prova) || a.materia.localeCompare(b.materia));
  return rows;
}

// ---------- CLI ----------
const csvCell = (value: unknown) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[;"\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const csv = (header: string[], rows: unknown[][]) => '﻿' + [header, ...rows].map((row) => row.map(csvCell).join(';')).join('\n') + '\n';

async function main() {
  const { values } = parseArgs({ options: {
    entrada: { type: 'string' }, vinculo: { type: 'string' }, proposta: { type: 'string', multiple: true }, 'qc-confirmadas': { type: 'string' },
    staging: { type: 'string' }, 'qc-dir': { type: 'string' }, 'exigir-auditado': { type: 'boolean' },
    edicoes: { type: 'string' }, programa: { type: 'string', multiple: true }, saida: { type: 'string' }, anterior: { type: 'string' }, proxy: { type: 'string' }, rodada4: { type: 'string' },
  } });
  for (const name of ['entrada', 'vinculo', 'proposta', 'qc-confirmadas', 'edicoes', 'saida'] as const) if (!values[name]) throw new Error(`--${name} obrigatório`);
  if (values.staging && !values['qc-dir']) throw new Error('--staging exige --qc-dir (assuntos do QC das questões novas)');
  const sources: Record<string, string> = {};
  const read = async (path: string) => { const text = await readFile(path, 'utf8'); sources[basename(path)] = createHash('sha256').update(text).digest('hex'); return text; };
  const vinculo = table(await read(join(values.vinculo!, 'vinculo-questao-edital.csv')));
  const conferencia = table(await read(join(values.vinculo!, 'conferencia-contagens.csv')));
  const items = new Map((await read(join(values.entrada!, 'itens.jsonl'))).split('\n').filter(Boolean).map((line) => {
    const row = JSON.parse(line) as { id: string; subject: string; topic?: string | null; subtopic?: string | null };
    return [row.id, { subject: row.subject, topic: [row.topic, row.subtopic].filter(Boolean).join(' > ') }] as const;
  }));
  // Propostas em ordem: a última vence (ex.: proposta cumulativa do Pleno + CSV de atualização do híbrido nas nao_processado).
  const proposta = new Map<string, Record<string, string>>();
  for (const path of values.proposta!) for (const row of table(await read(path))) proposta.set(row.id!, row);
  const qcConfirmed = new Map(table(await read(values['qc-confirmadas']!)).map((row) => [row.id!, row]));
  const editions = parseEditions(await read(values.edicoes!));
  const files = new Map(await Promise.all((values.programa ?? []).map(async (path) => [basename(path), table(await read(path))] as const)));

  const bankRows = consolidate({ vinculo, items, proposta, qcConfirmed, editions, files });
  if (bankRows.length !== items.size) throw new Error(`Base com ${bankRows.length} linhas; banco tem ${items.size}`);
  let stagingCount = 0;
  if (values.staging) {
    const { stagingRows } = await import('./staging.js');
    const records = (await read(values.staging)).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const qc = new Map<string, { disc: string; assuntos: string }>();
    for (const name of (await readdir(values['qc-dir']!)).filter((n) => /^qc_.*_b\d+\.json$/.test(n)).sort()) {
      for (const item of JSON.parse(await readFile(join(values['qc-dir']!, name), 'utf8')) as Array<{ q: string; disc?: string; assuntos?: string }>) {
        qc.set(item.q, { disc: item.disc ?? '', assuntos: String(item.assuntos ?? '').replace(/^\[|\]$/g, '').split(/'\s*,\s*'/).map((a) => a.replace(/^'|'$/g, '')).join(' | ') });
      }
    }
    const staged = stagingRows({ records, editions, files, qc, versao: VERSAO_STAGING });
    stagingCount = staged.length;
    bankRows.push(...staged);
  }
  const rows = bankRows;
  if (new Set(rows.map((row) => row.id)).size !== rows.length) throw new Error('id duplicado entre banco e staging');
  let proxyStats: ReturnType<typeof applyProxy> | null = null;
  if (values.proxy) {
    const lineOf = (id: string) => {
      const [file, n] = [id.split(':')[0]!, Number(id.split(':')[1])];
      const row = files.get(file)?.[n - 2];
      return row?.disciplina?.trim() ? { disciplina: row.disciplina, materia: row.materia ?? '', topico: row.topico ?? '' } : null;
    };
    proxyStats = applyProxy(rows, table(await read(values.proxy)), lineOf);
  }
  // --rodada4: CSV do híbrido da rodada 4 (escala/atualizacao-editais-r4-por-id.csv); só os ids contam
  const r4Stats = values.rodada4 ? applyR4Gate(rows, proposta, new Set(table(await read(values.rodada4)).map((row) => row.id!))) : null;
  const naoProcessado = rows.filter((row) => row.decisao_topico === 'nao_processado').length;
  if (values['exigir-auditado']) assertAuditado(rows);
  const contaRows = contas(conferencia);
  const totalBank = contaRows.reduce((sum, row) => sum + row.banco, 0);
  if (totalBank !== items.size) throw new Error(`Contas somam ${totalBank}; banco tem ${items.size}`);

  const saida = resolve(values.saida!);
  await mkdir(saida, { recursive: true });
  const write = (name: string, text: string) => writeFile(join(saida, name), text, { mode: 0o600, flag: 'wx' });
  const header = ['id', 'escola', 'prova', 'ano', 'edicao_edital', 'confianca_vinculo', 'materia_atual', 'materia_proposta', 'regra_materia', 'topico_atual',
    'topico_proposto', 'linha_edital_id', 'decisao_topico', 'fonte_topico', 'motivo', 'qc_confirmado', 'versao', 'flag_qa', 'edicao_proxy', 'distancia_anos'] as const;
  const outHeader = ['origem', ...header, 'motivo_pendencia'];
  const count = (list: BaseRow[], key: (row: BaseRow) => string) => {
    const out: Record<string, number> = {};
    for (const row of list) out[key(row)] = (out[key(row)] ?? 0) + 1;
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b, 'pt-BR')));
  };
  const schools = [...new Set(rows.map((row) => row.escola))].sort();
  const bySchool = Object.fromEntries(schools.map((school) => {
    const list = rows.filter((row) => row.escola === school);
    return [school, { total: list.length, vinculadas: list.filter((row) => row.edicao_edital).length, qcConfirmado: list.filter((row) => row.qc_confirmado === 'sim').length,
      decisao: count(list, (row) => row.decisao_topico), fonte: count(list, (row) => row.fonte_topico || '(nenhuma)') }];
  }));
  const contaTotals = (list: ContaRow[]) => {
    const quantified = list.filter((row) => row.previsto !== null);
    return { linhas: list.length, banco: list.reduce((s, r) => s + r.banco, 0), previsto: quantified.reduce((s, r) => s + r.previsto!, 0),
      distintasComPrevisto: quantified.reduce((s, r) => s + r.distintas, 0), bate: quantified.filter((r) => r.diferenca === 0).length,
      faltam: quantified.filter((r) => r.diferenca! < 0).reduce((s, r) => s - r.diferenca!, 0), sobram: quantified.filter((r) => r.diferenca! > 0).reduce((s, r) => s + r.diferenca!, 0) };
  };
  const gateCount = (motivo: string) => count(rows.filter((row) => row.motivo === motivo), (row) => row.escola);
  const portaoQa = { [QA_MOTIVO.reprovada]: gateCount(QA_MOTIVO.reprovada), [QA_MOTIVO.ac]: gateCount(QA_MOTIVO.ac), [QA_MOTIVO.qcVarias]: gateCount(QA_MOTIVO.qcVarias),
    amostra_pequena_qa: count(rows.filter((row) => row.flag_qa?.includes('amostra_pequena_qa')), (row) => row.escola),
    [PADRAO_QA.vizinhas]: count(rows.filter((row) => row.flag_qa?.includes(PADRAO_QA.vizinhas)), (row) => row.escola),
    [PADRAO_QA.textoGramatica]: count(rows.filter((row) => row.flag_qa?.includes(PADRAO_QA.textoGramatica)), (row) => row.escola),
    linhas_corrigidas: rows.filter((row) => QA_LINHAS.has(row.id)).map((row) => ({ id: row.id, linha: row.linha_edital_id, decisao: row.decisao_topico, fonte: row.fonte_topico })) };
  const summary = { versao: VERSAO, sources, portaoQa, proxy: proxyStats, rodada4: r4Stats, linhas: rows.length, banco: items.size, staging: stagingCount, naoProcessado,
    auditado: naoProcessado === 0, porOrigem: { banco: count(rows.filter((r) => origem(r) === 'banco'), (r) => r.decisao_topico), staging_e4: count(rows.filter((r) => origem(r) === 'staging_e4'), (r) => r.decisao_topico) }, porEscola: bySchool, decisao: count(rows, (row) => row.decisao_topico),
    fonte: count(rows, (row) => row.fonte_topico || '(nenhuma)'), contas: { geral: contaTotals(contaRows),
      porEscola: Object.fromEntries([...new Set(contaRows.map((r) => r.escola))].sort().map((s) => [s, contaTotals(contaRows.filter((r) => r.escola === s))])) } };

  const contaCsv = csv(['escola', 'ano', 'prova', 'edicao_edital', 'materia', 'previsto', 'banco', 'distintas', 'diferenca', 'estado', 'causa'],
    contaRows.map((r) => [r.escola, r.ano, r.prova, r.edicao, r.materia, r.previsto, r.banco, r.distintas, r.diferenca, r.estado, r.causa]));
  const md: string[] = ['# Contas por prova (E1, v8)', '', `Gerado por \`edital-link/base-reclassificada.ts\`. Diferença = questões distintas no banco − previstas pelo edital; só há diferença onde a estrutura do edital fixa quantidade.`, ''];
  const g = summary.contas.geral;
  md.push(`**Geral:** ${g.banco} questões no banco (soma = ${items.size}); com quantidade prevista: ${g.previsto} previstas × ${g.distintasComPrevisto} distintas; faltam ${g.faltam}, sobram ${g.sobram}; ${g.bate} linhas batem.`, '');
  md.push('| Escola | Banco | Previsto | Distintas (com previsto) | Faltam | Sobram | Linhas que batem |', '|---|---:|---:|---:|---:|---:|---:|');
  for (const [school, t] of Object.entries(summary.contas.porEscola)) md.push(`| ${school} | ${t.banco} | ${t.previsto} | ${t.distintasComPrevisto} | ${t.faltam} | ${t.sobram} | ${t.bate} |`);
  md.push('', '## Maiores diferenças e causa provável', '');
  for (const row of [...contaRows].filter((r) => r.diferenca).sort((a, b) => Math.abs(b.diferenca!) - Math.abs(a.diferenca!)).slice(0, 25)) {
    md.push(`- ${row.escola} ${row.ano} — ${row.prova}${row.edicao ? ` (${row.edicao})` : ''} — ${row.materia}: previsto ${row.previsto}, distintas ${row.distintas} (${row.diferenca! > 0 ? '+' : ''}${row.diferenca}). ${row.causa}`);
  }
  const causes = new Map<string, number>();
  for (const row of contaRows.filter((r) => r.diferenca)) { const key = row.causa.split(' (')[0]!.split(';')[0]!; causes.set(key, (causes.get(key) ?? 0) + Math.abs(row.diferenca!)); }
  md.push('', '## Diferença total por causa (questões)', '', '| Causa | Questões |', '|---|---:|', ...[...causes].sort((a, b) => b[1] - a[1]).map(([k, n]) => `| ${k} | ${n} |`));
  md.push('', '## Variações entre versões (contadas em questões do banco das linhas em cada estado)', '',
    '- v6 → v7, bate 979 → 957 e sobram 27 → 143: EAGS 2022 Topografia (específica) passou de bate (111) para sobram 1 (116) com 5 itens vinculados pelo QC; são 61 questões distintas para 60 previstas (a 61ª é questão distinta, conferida pelo QA). Entraram em bate EAGS 2022 (outra especialidade, faltam 3 → bate, 61), CFS 2/2020 Língua Inglesa (26, unidade nova) e EAGS 2020 Português comum (64 → 66). Conta: 979 − 111 + 61 + 26 + 2 = 957; 27 + 116 = 143.',
    '- v7 → v8: CFS 2/2022 Língua Inglesa (Controle de Tráfego Aéreo) passou de faltam para bate (23 → 24 questões) e EAGS 2020 Português comum ganhou uma questão (66 → 67), ambos com a evidência QC de todas as escolas: bate 957 + 24 + 1 = 982; as demais mudanças de estado vêm das edições novas do catálogo v8 (questões que saíram de sem edital).');
  md.push('', '## Detalhe escola → ano → prova → matéria', '');
  let last = '';
  for (const r of contaRows) {
    const head = `${r.escola} / ${r.ano} / ${r.prova}`;
    if (head !== last) { md.push('', `### ${head}${r.edicao ? ` (${r.edicao})` : ''}`, '', '| Matéria | Previsto | Banco | Distintas | Diferença | Estado |', '|---|---:|---:|---:|---:|---|'); last = head; }
    md.push(`| ${r.materia.replaceAll('|', '/')} | ${r.previsto ?? '—'} | ${r.banco} | ${r.distintas} | ${r.diferenca ?? '—'} | ${r.estado} |`);
  }
  await Promise.all([
    write('base-reclassificada-proposta.csv', csv(outHeader, rows.map((row) => [origem(row), ...header.map((key) => row[key]), motivoPendencia(row)]))),
    write('contas-por-prova.csv', contaCsv),
    write('contas-por-prova.md', md.join('\n') + '\n'),
    write('resumo-base-reclassificada.json', JSON.stringify(summary, null, 2) + '\n'),
  ]);
  console.log(JSON.stringify({ rodada4: r4Stats, proxy: proxyStats, portaoQa, linhas: rows.length, banco: items.size, staging: stagingCount, naoProcessado, decisao: summary.decisao, porOrigem: summary.porOrigem, fonte: summary.fonte, contas: summary.contas.geral }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
