import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build, normalizationRows, parseEditions, parseProgram, parseStructure, parseTriage, table, type BankItem } from './build.js';

const csvCell = (value: unknown) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[;"\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const csv = (header: string[], rows: unknown[][]) =>
  '﻿' + [header, ...rows].map((row) => row.map(csvCell).join(';')).join('\n') + '\n';
const count = <T>(values: T[], key: (value: T) => string, weight: (value: T) => number = () => 1) => {
  const result: Record<string, number> = {};
  for (const value of values) result[key(value)] = (result[key(value)] ?? 0) + weight(value);
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b, 'pt-BR')));
};

async function main() {
  const { values } = parseArgs({ options: {
    entrada: { type: 'string' }, saida: { type: 'string' }, edicoes: { type: 'string' }, estrutura: { type: 'string' },
    programa: { type: 'string', multiple: true }, cadernos: { type: 'string', multiple: true }, 'cadernos-edicao': { type: 'string', multiple: true },
  } });
  if (!values.entrada || !values.saida || !values.edicoes) {
    throw new Error('Uso: --entrada DIR --saida DIR_NOVO --edicoes edicoes-edital.csv [--estrutura CSV] [--programa CSV...] [--cadernos JSONL --cadernos-edicao CSV]');
  }
  const entrada = resolve(values.entrada);
  const saida = resolve(values.saida);
  const sources: Record<string, string> = {};
  const read = async (path: string) => {
    const text = await readFile(path, 'utf8');
    sources[basename(path)] = createHash('sha256').update(text).digest('hex');
    return text;
  };

  const items = (await read(join(entrada, 'itens.jsonl'))).split('\n').filter(Boolean).map((line) => {
    const row = JSON.parse(line) as BankItem;
    if (!row.id || !row.exam_name || !Number.isInteger(row.exam_year) || !row.subject) throw new Error(`Item incompleto: ${row.id}`);
    return { id: row.id, exam_name: row.exam_name, exam_year: row.exam_year, board: row.board, institution: row.institution, subject: row.subject,
      statement_text: row.statement_text ?? null,
      alternatives: ((row as { alternatives?: Array<{ text?: string | null }> }).alternatives ?? []).map((alt) => alt.text ?? null) };
  });
  const schools = parseTriage(await read(join(entrada, 'triagem.csv')));
  const editions = parseEditions(await read(values.edicoes));
  const structure = values.estrutura ? parseStructure(await read(values.estrutura)) : [];
  const program = (await Promise.all((values.programa ?? []).map(async (path) => parseProgram(basename(path), await read(path))))).flat();

  const caderno = new Map<string, string[]>();
  const confrontos = values.cadernos ?? [];
  const confrontoEditions = values['cadernos-edicao'] ?? [];
  if (confrontos.length !== confrontoEditions.length) throw new Error('Cada --cadernos precisa de um --cadernos-edicao');
  for (const [index, path] of confrontos.entries()) {
    const docEdition = new Map<string, string>();
    for (const row of table(await read(confrontoEditions[index]!))) {
      for (const doc of row['documento(s) Qconcursos']!.split('+').map((value) => value.trim())) {
        const edition = row['edição pelo cabeçalho']!;
        if (docEdition.has(doc) && docEdition.get(doc) !== edition) throw new Error(`Caderno ${doc} com duas edições`);
        docEdition.set(doc, edition);
      }
    }
    for (const line of (await read(path)).split('\n').filter(Boolean)) {
      const { id, docs } = JSON.parse(line) as { id: string; docs: string[] };
      const found = docs.map((doc) => docEdition.get(doc));
      if (found.some((edition) => !edition)) throw new Error(`Caderno sem edição conhecida para ${id}`);
      caderno.set(id, [...new Set([...(caderno.get(id) ?? []), ...(found as string[])])].sort());
    }
  }

  const result = build(items, schools, editions, structure, program, caderno);
  const normalization = normalizationRows(result);
  await mkdir(saida, { recursive: true });
  const write = (name: string, text: string) => writeFile(join(saida, name), text, { mode: 0o600, flag: 'wx' });

  const vinculo = csv(
    ['escola', 'banca', 'instituicao', 'prova', 'ano', 'n_questoes', 'familia', 'regra_familia', 'modalidade', 'especialidade', 'dia',
      'estado', 'edicao_edital', 'ano_titulo', 'ano_aplicacao', 'fonte_edital', 'candidatos', 'criterio', 'itens_conferidos_por_caderno',
      'parte', 'unidade_conferencia', 'divergencia_titulo_triagem'],
    result.provas.map(({ prova, link, items: total, cadernoItems, part, unit, divergence }) => [
      prova.school, prova.board, prova.institution, prova.examName, prova.year, total, prova.family, prova.familyRule, prova.modality,
      prova.specialty, prova.day, link.state, link.edition?.edition, link.edition?.titleYear, link.edition?.applicationYear,
      link.edition?.source, link.candidates.join(' | '), link.criterion, cadernoItems, part, unit, divergence,
    ]),
  );
  const conferencia = csv(
    ['escola', 'banca', 'prova', 'ano', 'estado_vinculo', 'edicao_edital', 'materia_banco', 'materia_edital', 'regra_normalizacao',
      'n_banco', 'n_banco_distintas', 'n_previsto_objetivas', 'n_previsto_discursivas', 'estado', 'fonte_materias'],
    result.counts.map((row) => [row.school, row.board, row.examName, row.year, row.linkState, row.edition, row.bankSubject,
      row.editalSubject, row.normalizationRule, row.bank, row.distinct, row.expected, row.discursive, row.state, row.source]),
  );
  const normalizacao = csv(
    ['escola', 'familia', 'edicao_edital', 'materia_banco', 'chave_canonica', 'materia_edital', 'regra', 'n_questoes'],
    normalization.map((row) => [row.school, row.family, row.edition, row.bankSubject, row.key, row.editalSubject, row.rule, row.count]),
  );

  const stateOf = (value: string) => /^faltam/.test(value) ? 'faltam' : /^sobram/.test(value) ? 'sobram' : value;
  const summary = {
    sources: Object.fromEntries(Object.entries(sources).sort(([a], [b]) => a.localeCompare(b))),
    items: items.length,
    provas: result.provas.length,
    reconciliation: {
      itemsInLinks: result.provas.reduce((sum, row) => sum + row.items, 0),
      itemsInCounts: result.counts.reduce((sum, row) => sum + row.bank, 0),
      itemsInNormalization: normalization.reduce((sum, row) => sum + row.count, 0),
    },
    linkStates: { provas: count(result.provas, ({ link }) => link.state), questoes: count(result.provas, ({ link }) => link.state, ({ items: n }) => n) },
    countStates: { linhas: count(result.counts, (row) => stateOf(row.state)), questoes: count(result.counts, (row) => stateOf(row.state), (row) => row.bank) },
    bySchool: count(result.provas, ({ prova }) => prova.school, ({ items: n }) => n),
    bySchoolAndLink: count(result.provas, ({ prova, link }) => `${prova.school} / ${link.state}`, ({ items: n }) => n),
    byBoard: count(result.provas, ({ prova }) => prova.board ?? '(sem banca)', ({ items: n }) => n),
    byYear: count(result.provas, ({ prova }) => String(prova.year), ({ items: n }) => n),
    byEditalSubject: count(result.counts, (row) => row.editalSubject ?? `(${row.state})`, (row) => row.bank),
    byBankSubject: count(normalization, (row) => row.bankSubject, (row) => row.count),
    byProva: count(result.provas, ({ prova }) => `${prova.school} | ${prova.examName} | ${prova.year}`, ({ items: n }) => n),
  };
  if (Object.values(summary.reconciliation).some((value) => value !== items.length)) {
    throw new Error(`Totais não reconciliam: ${JSON.stringify(summary.reconciliation)}`);
  }

  const table2 = (title: string, data: Record<string, number>) => [
    `## ${title}`, '', '| Grupo | Questões |', '|---|---:|',
    ...Object.entries(data).map(([key, value]) => `| ${key.replaceAll('|', '/')} | ${value} |`),
    `| **Total** | **${Object.values(data).reduce((sum, value) => sum + value, 0)}** |`, '',
  ].join('\n');
  const report = [
    '# Vínculo prova→edital e conferência de contagens', '',
    `Gerado de forma determinística por \`edital-link/run.ts\`. Banco: ${items.length} questões em ${result.provas.length} provas.`,
    `Reconciliação: vínculo ${summary.reconciliation.itemsInLinks}, conferência ${summary.reconciliation.itemsInCounts}, normalização ${summary.reconciliation.itemsInNormalization}.`, '',
    table2('Questões por estado do vínculo', summary.linkStates.questoes),
    table2('Questões por estado da conferência', summary.countStates.questoes),
    table2('Por escola e estado do vínculo', summary.bySchoolAndLink),
    table2('Por banca', summary.byBoard),
    table2('Por ano do banco', summary.byYear),
    table2('Por matéria do banco', summary.byBankSubject),
    table2('Por matéria do edital (ou estado, quando não há)', summary.byEditalSubject),
    table2('Por prova', summary.byProva),
    '## Divergências entre título e triagem (a triagem prevalece)', '',
    ...result.provas.filter(({ divergence }) => divergence).map(({ prova, items: n, divergence }) => `- ${prova.examName} (${prova.year}, ${n} questões): ${divergence}`),
    '',
    '## Provas conferidas em conjunto (partes do mesmo concurso e ano)', '',
    ...[...new Set(result.provas.filter(({ unit, prova }) => unit !== prova.examName).map(({ unit }) => unit))].map((unit) => `- ${unit}`),
    '',
  ].join('\n');
  await Promise.all([
    write('relatorio-vinculo-contagens.md', report),
    write('vinculo-prova-edital.csv', vinculo),
    write('conferencia-contagens.csv', conferencia),
    write('normalizacao-materias.csv', normalizacao),
    write('resumo-vinculo-contagens.json', JSON.stringify(summary, null, 2) + '\n'),
  ]);
  console.log(JSON.stringify({ items: summary.items, provas: summary.provas, reconciliation: summary.reconciliation,
    linkStates: summary.linkStates, countStates: summary.countStates }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
