/**
 * Fila de revisão humana em grupos para aprovação em lote (sem enunciado): escola + matéria do edital + tópico do banco
 * (ou assunto do QC sugerido, nas questões novas do E4). Cada grupo traz a decisão sugerida e quantas questões ela resolve.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { table } from './build.js';

export type QueueRow = { id: string; origem: string; escola: string; prova: string; materia_proposta: string; materia_atual: string; topico_atual: string;
  topico_proposto: string; decisao_topico: string; motivo: string; candidata: string; flag_qa?: string;
  /** Árvore E5: aceito com tópico canônico aceito e subtópico pendente → pendência de subtópico na planilha. */
  subtopico_pendente?: { materia: string; topico: string; sugerido: string } | undefined };
export const FILA = new Set(['revisao_humana', 'imagem', 'idioma_misto']);
/** Padrões de erro do QA 2: aceitos que continuam aceitos, mas entram na planilha para conferir a linha. */
export const CONFERIR: Record<string, string> = {
  conferir_linhas_vizinhas: 'linha vizinha na disciplina certa',
  conferir_texto_gramatica: 'Português: texto × gramática',
};
export const conferir = (row: Pick<QueueRow, 'decisao_topico' | 'flag_qa'>) =>
  row.decisao_topico === 'aceito' ? (row.flag_qa ?? '').split(',').filter((flag) => flag in CONFERIR) : [];
export const naPlanilha = (row: Pick<QueueRow, 'decisao_topico' | 'flag_qa' | 'subtopico_pendente'>) =>
  FILA.has(row.decisao_topico) || conferir(row).length > 0 || !!row.subtopico_pendente;
export const SUBTOPICO = 'subtópico (árvore E5)';

/** Tipo de pendência pelo motivo (o que o revisor precisa decidir). */
export function pendencia(row: Pick<QueueRow, 'decisao_topico' | 'motivo'> & Partial<Pick<QueueRow, 'flag_qa' | 'subtopico_pendente'>>) {
  const m = row.motivo;
  if (row.decisao_topico === 'aceito') return conferir({ decisao_topico: 'aceito', flag_qa: row.flag_qa }).length || !row.subtopico_pendente ? 'aceito a conferir (padrão do QA)' : SUBTOPICO;
  if (row.decisao_topico === 'imagem') return 'figura';
  if (row.decisao_topico === 'idioma_misto') return 'idioma';
  if (/^vínculo|ambíguo|sem edital do ano/.test(m)) return 'vínculo da prova';
  if (/^extração|gabarito/.test(m)) return 'extração (OCR/gabarito/fórmula)';
  if (/sem programa extraído|sem correspondente no edital|sem disciplina no edital/.test(m)) return 'matéria/programa do edital';
  return 'tópico';
}

const SUGESTAO: Record<string, string> = {
  figura: 'conferir figura/recorte em lote e manter o tópico sugerido',
  idioma: 'confirmar a matéria pelo idioma do enunciado em lote',
  'vínculo da prova': 'decidir a edição da prova uma vez (vale para o grupo)',
  'extração (OCR/gabarito/fórmula)': 'conferir extração contra o PDF (gabarito oficial pendente não publica)',
  'matéria/programa do edital': 'completar o programa/matéria do edital (uma decisão para o grupo)',
};
export const MAJORITY = 0.7;
/** TL (medição v2 do QA 2): listas de candidatos incompletas nessas escolas × matérias → alerta no grupo. */
export const REVISAR_CANDIDATOS: ReadonlyArray<{ escola: string; materia: RegExp }> = [
  { escola: 'CIAGA', materia: /F[IÍ]SICA|MATEM[AÁ]TICA/i }, { escola: 'EAM', materia: /F[IÍ]SICA|MATEM[AÁ]TICA/i }];
export const ALERTA_CANDIDATOS = 'revisar lista de candidatos (QA 2 v2: candidatos faltando ou vizinhos)';
export const alertaGrupo = (escola: string, materia: string) => (REVISAR_CANDIDATOS.some((r) => r.escola === escola && r.materia.test(materia)) ? ALERTA_CANDIDATOS : '');

export type Group = { grupo: string; escola: string; materia: string; topico: string; n: number; banco: number; staging: number; pendencia: string;
  pendencias: string; candidata: string; candidataShare: number; decisao: string; resolve: number; ids: string[]; alerta: string };

export function groups(rows: QueueRow[]): Group[] {
  const by = new Map<string, QueueRow[]>();
  for (const row of rows) {
    if (!naPlanilha(row)) continue;
    const padroes = conferir(row);
    const sub = !padroes.length && row.decisao_topico === 'aceito' ? row.subtopico_pendente : undefined;
    const materia = sub ? sub.materia : row.materia_proposta || row.materia_atual || '(sem matéria)';
    const topico = sub ? `subtópico de: ${sub.topico}` : padroes.length ? `conferir aceito: ${padroes.map((flag) => CONFERIR[flag]).join(' + ')}`
      : row.origem === 'staging_e4' ? (row.topico_proposto || '(sem assunto QC)') : (row.topico_atual || '(sem tópico no banco)');
    const key = [row.escola, materia, topico].join('\u0000');
    (by.get(key) ?? by.set(key, []).get(key)!).push(row);
  }
  const out: Group[] = [];
  for (const [key, list] of by) {
    const [escola, materia, topico] = key.split('\u0000') as [string, string, string];
    const tally = (values: string[]) => [...values.reduce((m, v) => m.set(v, (m.get(v) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const kinds = tally(list.map((row) => pendencia(row)));
    const main = kinds[0]![0];
    const cands = tally(list.map((row) => (main === SUBTOPICO ? row.subtopico_pendente?.sugerido ?? '' : row.candidata)).filter(Boolean));
    const [candidata, candN] = cands[0] ?? ['', 0];
    const share = candN / list.length;
    let decisao: string, resolve: number;
    if (main === SUBTOPICO) {
      if (candidata && share >= MAJORITY) { decisao = `aceitar o subtópico "${candidata}" para o grupo`; resolve = candN; }
      else { decisao = 'escolher o subtópico (sem sugestão majoritária; candidatos na árvore E5)'; resolve = 0; }
    } else if (main === 'aceito a conferir (padrão do QA)') {
      decisao = 'conferir a linha aceita contra a vizinha/o outro lado (texto × gramática); manter ou trocar uma a uma'; resolve = 0;
    } else if (main === 'tópico') {
      if (candidata && share >= MAJORITY) { decisao = `aceitar a linha ${candidata} para o grupo`; resolve = candN; }
      else { decisao = 'revisar individualmente (sem linha majoritária)'; resolve = 0; }
    } else { decisao = SUGESTAO[main]!; resolve = kinds[0]![1]; }
    out.push({ grupo: '', escola, materia, topico, n: list.length, banco: list.filter((r) => r.origem === 'banco').length,
      staging: list.filter((r) => r.origem === 'staging_e4').length, pendencia: main, pendencias: kinds.map(([k, n]) => `${k} ${n}`).join('; '),
      candidata, candidataShare: Math.round(share * 100) / 100, decisao, resolve, ids: list.map((r) => r.id).sort(), alerta: alertaGrupo(escola, materia) });
  }
  out.sort((a, b) => b.n - a.n || a.escola.localeCompare(b.escola) || a.materia.localeCompare(b.materia) || a.topico.localeCompare(b.topico));
  out.forEach((group, index) => { group.grupo = `G${String(index + 1).padStart(4, '0')}`; });
  return out;
}

/** Quantos grupos (maiores primeiro) cobrem a fração da fila. */
export function groupsToCover(list: Group[], fraction: number) {
  const total = list.reduce((s, g) => s + g.n, 0);
  let acc = 0;
  for (let i = 0; i < list.length; i++) { acc += list[i]!.n; if (acc >= fraction * total) return i + 1; }
  return list.length;
}

const cell = (v: unknown) => { const t = v === null || v === undefined ? '' : String(v); return /[;"\n\r]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t; };
const csv = (header: string[], rows: unknown[][]) => '﻿' + [header, ...rows].map((r) => r.map(cell).join(';')).join('\n') + '\n';

async function main() {
  const { values } = parseArgs({ options: { base: { type: 'string' }, fila: { type: 'string' }, programa: { type: 'string', multiple: true }, saida: { type: 'string' },
    subtopicos: { type: 'string', multiple: true } } });
  if (!values.base || !values.fila || !values.saida) throw new Error('Uso: --base base-reclassificada-proposta.csv --fila reclassificacao-fila-revisao.csv --programa CSV... --saida DIR_NOVO');
  const base = table(await readFile(values.base, 'utf8'));
  const fila = new Map(table(await readFile(values.fila, 'utf8')).map((r) => [r.id!, r]));
  const lineText = new Map<string, string>();
  for (const path of values.programa ?? []) {
    table(await readFile(path, 'utf8')).forEach((r, i) => lineText.set(`${basename(path)}:${i + 2}`, [r.materia, r.topico].filter((v) => v?.trim()).join(' > ')));
  }
  // --subtopicos: mapeamento-<escola>.csv da árvore E5; aceitos com tópico aceito e subtópico pendente entram como pendência de subtópico
  const subPending = new Map<string, { materia: string; topico: string; sugerido: string }>();
  for (const path of values.subtopicos ?? []) {
    for (const m of table(await readFile(path, 'utf8'))) {
      // pendente ou sugerido (voto isolado do modelo fora da regra do QA 2): o revisor decide; a sugestão vai junto
      if (m.estado_topico === 'aceito' && (m.estado_subtopico === 'pendente' || m.estado_subtopico === 'sugerido')) {
        subPending.set(m.id!, { materia: m.materia!, topico: m.topico!, sugerido: m.subtopico ?? '' });
      }
    }
  }
  const rows: QueueRow[] = base.map((r) => ({
    subtopico_pendente: r.decisao_topico === 'aceito' ? subPending.get(r.id!) : undefined,
    id: r.id!, origem: r.origem!, escola: r.escola!, prova: r.prova!, materia_proposta: r.materia_proposta!, materia_atual: r.materia_atual!,
    topico_atual: r.topico_atual!, topico_proposto: r.topico_proposto!, decisao_topico: r.decisao_topico!, motivo: r.motivo!, flag_qa: r.flag_qa ?? '',
    // candidata: 1ª linha do híbrido (fila do Pleno) no banco; linha do assunto QC nas novas
    candidata: r.decisao_topico === 'aceito' ? r.linha_edital_id! : r.origem === 'staging_e4' ? (r.topico_proposto ? r.topico_proposto : '') : (fila.get(r.id!)?.candidatas_ordenadas?.split(';')[0]?.trim() ?? ''),
  }));
  const list = groups(rows);
  const total = list.reduce((s, g) => s + g.n, 0);
  const queue = rows.filter((r) => naPlanilha(r)).length;
  if (total !== queue) throw new Error(`grupos somam ${total}; fila tem ${queue}`);
  const ids = list.flatMap((g) => g.ids);
  if (new Set(ids).size !== ids.length) throw new Error('questão em mais de um grupo');
  const g80 = groupsToCover(list, 0.8);
  const byId = new Map(rows.map((r) => [r.id, r]));
  // Leitura mais grossa (escola + matéria do edital + tipo de pendência), para comparar o tamanho do trabalho em lote
  const coarse = new Map<string, number>();
  for (const r of rows.filter((x) => naPlanilha(x))) {
    const k = [r.escola, r.materia_proposta || r.materia_atual || '(sem matéria)', pendencia(r)].join('|');
    coarse.set(k, (coarse.get(k) ?? 0) + 1);
  }
  const coarseSizes = [...coarse.values()].sort((a, b) => b - a);
  let cacc = 0; const coarse80 = coarseSizes.findIndex((n) => (cacc += n) >= 0.8 * queue) + 1;
  const resolves = list.reduce((s, g) => s + g.resolve, 0);
  const saida = resolve(values.saida);
  await mkdir(saida, { recursive: true });
  const write = (name: string, text: string) => writeFile(join(saida, name), text, { mode: 0o600, flag: 'wx' });
  let acc = 0;
  await Promise.all([
    write('planilha-revisao-grupos.csv', csv(['grupo', 'escola', 'materia_edital', 'topico_banco_ou_assunto_qc', 'questoes', 'banco', 'novas_e4', 'cobertura_acumulada',
      'pendencia_principal', 'pendencias', 'linha_sugerida', 'texto_linha_sugerida', 'parcela_linha', 'decisao_sugerida', 'questoes_resolvidas', 'alerta', 'aprovar (sim/nao)', 'observacao'],
    list.map((g) => { acc += g.n; return [g.grupo, g.escola, g.materia, g.topico, g.n, g.banco, g.staging, `${Math.round((acc / total) * 1000) / 10}%`, g.pendencia, g.pendencias,
      g.candidata, lineText.get(g.candidata) ?? '', g.candidataShare, g.decisao, g.resolve, g.alerta, '', '']; }))),
    write('revisao-grupos-ids.csv', csv(['id', 'origem', 'grupo', 'decisao_topico', 'pendencia', 'candidata', 'motivo'],
      list.flatMap((g) => g.ids.map((id) => { const r = byId.get(id)!; return [id, r.origem, g.grupo, r.decisao_topico, pendencia(r), r.candidata, r.motivo]; })))),
    write('resumo-revisao-grupos.json', JSON.stringify({ fila: queue, grupos: list.length, gruposPara80: g80, resolvidasSeAprovar: resolves,
      leituraGrossa: { chave: 'escola + matéria do edital + tipo de pendência', grupos: coarse.size, gruposPara80: coarse80 },
      porPendencia: list.reduce((m, g) => ({ ...m, [g.pendencia]: (m[g.pendencia] ?? 0) + g.n }), {} as Record<string, number>),
      alertaCandidatos: { grupos: list.filter((g) => g.alerta).length, questoes: list.filter((g) => g.alerta).reduce((t, g) => t + g.n, 0) },
      porOrigem: { banco: list.reduce((s, g) => s + g.banco, 0), novas_e4: list.reduce((s, g) => s + g.staging, 0) } }, null, 2) + '\n'),
  ]);
  console.log(JSON.stringify({ fila: queue, grupos: list.length, gruposPara80: g80, resolvidasSeAprovar: resolves, grossa: { grupos: coarse.size, gruposPara80: coarse80 } }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
