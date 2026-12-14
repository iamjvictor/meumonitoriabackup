/**
 * E5 (fechamento): estrutura final por escola (matéria → tópico → subtópico, com questões aceitas × em revisão) e amostra
 * cega de subtópicos aceitos para o QA 2. Sem enunciado: lê só a base consolidada e os mapeamentos da árvore.
 *   --base base-reclassificada-proposta.csv --arvore <dir com mapeamento-*.csv e arvore-*.csv> --saida <dir> [--semente 20261213]
 *   [--amostra-arquivo amostra-subtopico-qa-v2.csv --amostra-fora-eear 60 --amostra-eear 20 --excluir amostra-anterior.csv]
 * Saídas 0600 (não sobrescreve): estrutura-final.md e a amostra cega (sem a resposta do modelo).
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { table } from './build.js';
import { artifacts } from './arvore.js';
import { fold } from './subjects.js';

export type Linha = { id: string; escola: string; edicao: string; materia: string; topico: string; subtopico: string; estado_materia: string;
  estado_topico: string; estado_subtopico: string; decisao: string };
export const DECISOES = ['aceito', 'aceito_proxy', 'revisao_humana', 'imagem', 'idioma_misto', 'sem_edital'] as const;
export const SEM_MATERIA: Record<string, string> = { sem_materia: '(sem matéria do edital)', fora_do_edital: '(matéria fora do edital)', duplicata: '(duplicata de outra questão)' };
export const SEM_TOPICO = '(tópico pendente)';
export const SEM_SUBTOPICO: Record<string, string> = { pendente: '(subtópico pendente)', nao_se_aplica: '(tópico sem subtópicos)' };

type No = { nome: string; total: number; aceitas: number; filhos: Map<string, No> };
const no = (nome: string): No => ({ nome, total: 0, aceitas: 0, filhos: new Map() });
const filho = (pai: No, nome: string) => pai.filhos.get(nome) ?? pai.filhos.set(nome, no(nome)).get(nome)!;

/** Caminho da questão na estrutura: subtópico só quando aceito ou sugerido; senão o balde de pendência do nível. */
export function caminho(row: Linha): [string, string, string] {
  if (!row.materia) return [SEM_MATERIA[row.estado_materia] ?? '(sem matéria do edital)', '', ''];
  if (!row.topico) return [row.materia, SEM_TOPICO, ''];
  const sub = row.subtopico && (row.estado_subtopico === 'aceito' || row.estado_subtopico === 'sugerido') ? row.subtopico
    : SEM_SUBTOPICO[row.estado_subtopico] ?? SEM_SUBTOPICO.pendente!;
  return [row.materia, row.topico, sub];
}

export function estrutura(rows: Linha[]) {
  const escolas = new Map<string, No>();
  for (const row of rows) {
    const raiz = escolas.get(row.escola) ?? escolas.set(row.escola, no(row.escola)).get(row.escola)!;
    const aceita = row.decisao === 'aceito' ? 1 : 0;
    let atual = raiz;
    raiz.total++; raiz.aceitas += aceita;
    for (const nome of caminho(row).filter(Boolean)) { atual = filho(atual, nome); atual.total++; atual.aceitas += aceita; }
  }
  return escolas;
}

/** Critérios do TL: nenhum nome com artefato e nenhum irmão com o mesmo nome (dobrado); devolve os problemas. */
export function problemas(escolas: Map<string, No>) {
  const out: string[] = [];
  const walk = (node: No, path: string) => {
    const seen = new Map<string, string>();
    for (const child of node.filhos.values()) {
      const key = fold(child.nome);
      if (seen.has(key)) out.push(`${path} > ${child.nome}: nome duplicado de "${seen.get(key)}"`);
      seen.set(key, child.nome);
      if (!child.nome.startsWith('(')) for (const kind of artifacts(child.nome, new Set())) out.push(`${path} > ${child.nome}: ${kind}`);
      walk(child, `${path} > ${child.nome}`);
    }
  };
  for (const [escola, raiz] of escolas) walk(raiz, escola);
  return out;
}

export function resumo(rows: Linha[]) {
  const porEscola = new Map<string, Record<string, number>>();
  for (const row of rows) {
    const acc = porEscola.get(row.escola) ?? porEscola.set(row.escola, { total: 0, comSubtopico: 0, aceitasComSubtopico: 0, ...Object.fromEntries(DECISOES.map((d) => [d, 0])) }).get(row.escola)!;
    acc.total!++; acc[row.decisao] = (acc[row.decisao] ?? 0) + 1;
    if (row.estado_subtopico === 'aceito') { acc.comSubtopico!++; if (row.decisao === 'aceito') acc.aceitasComSubtopico!++; }
  }
  return porEscola;
}

/** Amostra estratificada por escola entre subtópicos aceitos: proporcional (maior resto), ≥ 1 por escola com aceitos; ordem por hash com semente. */
export function amostra(rows: Linha[], n: number, semente: string) {
  const pool = rows.filter((row) => row.estado_subtopico === 'aceito');
  const by = new Map<string, Linha[]>();
  for (const row of pool) (by.get(row.escola) ?? by.set(row.escola, []).get(row.escola)!).push(row);
  const escolas = [...by.keys()].sort();
  const alvo = Math.min(n, pool.length);
  const quota = new Map(escolas.map((e) => [e, Math.min(by.get(e)!.length, Math.max(1, Math.floor((alvo * by.get(e)!.length) / pool.length)))]));
  const restos = escolas.map((e) => [e, (alvo * by.get(e)!.length) / pool.length % 1] as const).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  let soma = [...quota.values()].reduce((s, v) => s + v, 0);
  for (let i = 0; soma < alvo; i = (i + 1) % restos.length) {
    const e = restos[i]![0];
    if (quota.get(e)! < by.get(e)!.length) { quota.set(e, quota.get(e)! + 1); soma++; }
  }
  while (soma > alvo) { const maior = escolas.reduce((a, b) => (quota.get(a)! >= quota.get(b)! ? a : b)); quota.set(maior, quota.get(maior)! - 1); soma--; }
  const ordem = (row: Linha) => createHash('sha256').update(`${semente}:${row.id}`).digest('hex');
  return escolas.flatMap((e) => [...by.get(e)!].sort((a, b) => ordem(a).localeCompare(ordem(b))).slice(0, quota.get(e)));
}

/** Amostra v2 (TL): N fora da EEAR + M da EEAR, estratificada; tira os ids da amostra anterior quando ainda sobra o bastante (senão usa todos). */
export function amostraV2(rows: Linha[], fora: number, eear: number, semente: string, excluir: ReadonlySet<string> = new Set()) {
  let excluidos = 0;
  const part = (list: Linha[], n: number) => {
    const fresh = list.filter((row) => !excluir.has(row.id));
    const pool = fresh.filter((row) => row.estado_subtopico === 'aceito').length >= n ? fresh : list;
    excluidos += pool === fresh ? list.length - fresh.length : 0;
    return amostra(pool, n, semente);
  };
  const sample = [...part(rows.filter((row) => row.escola !== 'EEAR'), fora), ...part(rows.filter((row) => row.escola === 'EEAR'), eear)];
  return { sample, excluidos };
}

const pct = (a: number, b: number) => (b ? `${(Math.round((a / b) * 1000) / 10).toString().replace('.', ',')}%` : '—');
const cell = (v: unknown) => { const t = v === null || v === undefined ? '' : String(v); return /[;"\n\r]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t; };

export function markdown(rows: Linha[]) {
  const escolas = estrutura(rows);
  const res = resumo(rows);
  const nomes = [...escolas.keys()].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const md = ['# Estrutura final militar (E5)', '', 'Gerado por `edital-link/estrutura-final.ts` a partir da base consolidada E4 e dos mapeamentos da árvore E5. Sem enunciados.',
    'Contagem em cada nó: questões (aceitas · em revisão). "Aceitas" = decisão aceito na base; "em revisão" = todas as outras (aceito_proxy, revisao_humana, imagem, idioma_misto, sem_edital). aceito_proxy (tópico por edital proxy de outro ano, confiança média) fica separado de aceito.',
    'A questão fica no subtópico só quando o subtópico está aceito ou sugerido; senão, no balde de pendência do nível. A escola é a da árvore (provas reatribuídas contam na escola de destino). Só aparecem nós com questões; a árvore completa de cada escola está em `<escola>.md`.', '',
    '## Resumo por escola', '', '| Escola | Questões | Aceitas | aceito_proxy | revisao_humana | imagem | idioma_misto | sem_edital | Com subtópico aceito | % com subtópico (do total) | % com subtópico (das aceitas) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
  const tot: Record<string, number> = {};
  for (const e of nomes) {
    const r = res.get(e)!;
    for (const [k, v] of Object.entries(r)) tot[k] = (tot[k] ?? 0) + v;
    md.push(`| ${e} | ${r.total} | ${r.aceito} | ${r.aceito_proxy} | ${r.revisao_humana} | ${r.imagem} | ${r.idioma_misto} | ${r.sem_edital} | ${r.comSubtopico} | ${pct(r.comSubtopico!, r.total!)} | ${pct(r.aceitasComSubtopico!, r.aceito!)} |`);
  }
  md.push(`| **Total** | ${tot.total} | ${tot.aceito} | ${tot.aceito_proxy} | ${tot.revisao_humana} | ${tot.imagem} | ${tot.idioma_misto} | ${tot.sem_edital} | ${tot.comSubtopico} | ${pct(tot.comSubtopico!, tot.total!)} | ${pct(tot.aceitasComSubtopico!, tot.aceito!)} |`);
  const fmt = (n: No) => `${n.total} (${n.aceitas} · ${n.total - n.aceitas})`;
  const ordenar = (m: Map<string, No>) => [...m.values()].sort((a, b) => Number(a.nome.startsWith('(')) - Number(b.nome.startsWith('(')) || a.nome.localeCompare(b.nome, 'pt-BR'));
  for (const e of nomes) {
    const raiz = escolas.get(e)!;
    md.push('', `## ${e} — ${fmt(raiz)}`, '');
    for (const materia of ordenar(raiz.filhos)) {
      md.push(`- **${materia.nome}** — ${fmt(materia)}`);
      for (const topico of ordenar(materia.filhos)) {
        md.push(`  - ${topico.nome} — ${fmt(topico)}`);
        for (const sub of ordenar(topico.filhos)) md.push(`    - ${sub.nome} — ${fmt(sub)}`);
      }
    }
  }
  return { md: md.join('\n') + '\n', escolas, total: tot.total ?? 0 };
}

async function main() {
  const { values } = parseArgs({ options: { base: { type: 'string' }, arvore: { type: 'string' }, saida: { type: 'string' }, semente: { type: 'string' },
    'amostra-arquivo': { type: 'string' }, 'sem-amostra': { type: 'boolean' }, 'amostra-fora-eear': { type: 'string' }, 'amostra-eear': { type: 'string' }, excluir: { type: 'string' } } });
  if (!values.base || !values.arvore || !values.saida) throw new Error('Uso: --base CSV --arvore DIR --saida DIR [--amostra 50] [--semente 20261213]');
  const base = new Map(table(await readFile(values.base, 'utf8')).map((r) => [r.id!, r]));
  const rows: Linha[] = [];
  const candidatos = new Map<string, string[]>();
  for (const name of (await readdir(values.arvore)).filter((n) => /^mapeamento-.*\.csv$/.test(n)).sort()) {
    for (const m of table(await readFile(join(values.arvore, name), 'utf8'))) {
      const b = base.get(m.id!);
      if (!b) throw new Error(`id do mapeamento fora da base: ${m.id}`);
      rows.push({ id: m.id!, escola: m.escola!, edicao: m.edicao ?? '', materia: m.materia ?? '', topico: m.topico ?? '', subtopico: m.subtopico ?? '',
        estado_materia: m.estado_materia!, estado_topico: m.estado_topico!, estado_subtopico: m.estado_subtopico!, decisao: b.decisao_topico! });
    }
  }
  for (const name of (await readdir(values.arvore)).filter((n) => /^arvore-.*\.csv$/.test(n))) {
    for (const node of table(await readFile(join(values.arvore, name), 'utf8'))) {
      if (!node.subtopico) continue;
      const key = [node.escola, node.materia, node.topico].join('\u0000');
      for (const ed of (node.edicoes ?? '').split(/\s*[|;,]\s*/).filter(Boolean)) {
        const k = `${key}\u0000${ed}`;
        (candidatos.get(k) ?? candidatos.set(k, []).get(k)!).push(node.subtopico);
      }
      (candidatos.get(key) ?? candidatos.set(key, []).get(key)!).push(node.subtopico);
    }
  }
  // Critérios do TL
  if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new Error('id duplicado nos mapeamentos');
  if (rows.length !== base.size) throw new Error(`mapeamentos têm ${rows.length} questões; base tem ${base.size}`);
  const { md, escolas, total } = markdown(rows);
  if (total !== base.size) throw new Error(`estrutura soma ${total}; base tem ${base.size}`);
  const erros = problemas(escolas);
  if (erros.length) throw new Error(`estrutura com ${erros.length} problema(s): ${erros.slice(0, 5).join('; ')}`);
  const excluir = values.excluir ? new Set(table(await readFile(values.excluir, 'utf8')).map((r) => r.id!)) : new Set<string>();
  const { sample, excluidos } = amostraV2(rows, Number(values['amostra-fora-eear'] ?? 60), Number(values['amostra-eear'] ?? 20), values.semente ?? '20261213', excluir);
  const cands = (r: Linha) => [...new Set(candidatos.get([r.escola, r.materia, r.topico, r.edicao].join('\u0000')) ?? candidatos.get([r.escola, r.materia, r.topico].join('\u0000')) ?? [])];
  const write = (name: string, text: string) => writeFile(join(values.saida!, name), text, { mode: 0o600, flag: 'wx' });
  await write('estrutura-final.md', md);
  if (!values['sem-amostra']) await write(values['amostra-arquivo'] ?? 'amostra-subtopico-qa-v2.csv', '﻿' + [['id', 'escola', 'edicao', 'materia', 'topico', 'candidatos_subtopico'],
    ...sample.map((r) => [r.id, r.escola, r.edicao, r.materia, r.topico, cands(r).join(' | ')])].map((l) => l.map(cell).join(';')).join('\n') + '\n');
  const porEscola = Object.fromEntries([...resumo(rows)].sort().map(([e, r]) => [e, r]));
  console.log(JSON.stringify({ questoes: rows.length, base: base.size, amostra: sample.length, excluidosDaAnterior: excluidos, amostraPorEscola: sample.reduce((m, r) => ({ ...m, [r.escola]: (m[r.escola] ?? 0) + 1 }), {} as Record<string, number>), porEscola }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
