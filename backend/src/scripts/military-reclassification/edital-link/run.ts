import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { decideQc, parseQcAllSchools, parseQcEvidence } from './qconcursos.js';
import { parseProva } from './link.js';
import { applyReassign, build, normalizationRows, parseEditions, parseProgram, parseStructure, parseTriage, table, type BankItem } from './build.js';
import type { Link } from './link.js';

const csvCell = (value: unknown) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[;"\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const csv = (header: string[], rows: unknown[][]) =>
  '﻿' + [header, ...rows].map((row) => row.map(csvCell).join(';')).join('\n') + '\n';
/** Base e confiança só para vínculos: caderno oficial e ano do edital = alta; QConcursos (terceiro) = média. */
const basisLabel = (link: Link) => link.state !== 'vinculado' ? null
  : link.basis === 'qconcursos' ? 'QConcursos (terceiro)' : link.basis === 'caderno' ? 'caderno oficial' : 'ano do edital';
/** Confiança do vínculo: QC ou edital de terceiro (espelho) = média; caderno oficial ou ano com edital oficial = alta. */
const confidenceOf = (link: Link) => link.state !== 'vinculado' ? null
  : link.basis === 'qconcursos' || link.edition?.source === 'terceiro' ? 'média' : 'alta';
const count = <T>(values: T[], key: (value: T) => string, weight: (value: T) => number = () => 1) => {
  const result: Record<string, number> = {};
  for (const value of values) result[key(value)] = (result[key(value)] ?? 0) + weight(value);
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b, 'pt-BR')));
};

async function main() {
  const { values } = parseArgs({ options: {
    entrada: { type: 'string' }, saida: { type: 'string' }, edicoes: { type: 'string' }, estrutura: { type: 'string' },
    programa: { type: 'string', multiple: true }, cadernos: { type: 'string', multiple: true }, 'cadernos-edicao': { type: 'string', multiple: true },
    qconcursos: { type: 'string' }, 'qconcursos-todas': { type: 'string' }, reatribuicoes: { type: 'string' },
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
  const reatribuidas = values.reatribuicoes ? applyReassign(schools, table(await read(values.reatribuicoes))) : [];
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

  // QConcursos (terceiro): só entra se concordar com os cadernos oficiais nas questões que têm os dois.
  const qcEear = values.qconcursos ? parseQcEvidence(await read(values.qconcursos)) : [];
  const qcAll = values['qconcursos-todas'] ? parseQcAllSchools(table(await read(values['qconcursos-todas']))) : { evidence: [], divergences: [] };
  // Família/escola da prova de cada questão: provas do QC fora da EEAR usam a família do banco (uma edição por ano).
  const bankFamily = new Map(items.map((item) => {
    const school = schools.get(`${item.exam_name.trim()}\u0000${(item.board ?? '').trim()}`);
    const prova = school ? parseProva({ examName: item.exam_name, year: item.exam_year, board: item.board, institution: item.institution, school }) : null;
    return [item.id, prova ? { family: prova.family, school: prova.school } : undefined] as const;
  }));
  const qcEvidence = [...qcEear, ...qcAll.evidence];
  const qcDecision = qcEvidence.length ? decideQc(qcEvidence, editions, caderno, (id) => bankFamily.get(id)) : null;
  const result = build(items, schools, editions, structure, program, caderno, qcDecision?.usable ? qcDecision.qc : undefined);
  const normalization = normalizationRows(result);
  await mkdir(saida, { recursive: true });
  const write = (name: string, text: string) => writeFile(join(saida, name), text, { mode: 0o600, flag: 'wx' });

  const vinculo = csv(
    ['escola', 'banca', 'instituicao', 'prova', 'ano', 'n_questoes', 'familia', 'regra_familia', 'modalidade', 'especialidade', 'dia',
      'estado', 'edicao_edital', 'ano_titulo', 'ano_aplicacao', 'fonte_edital', 'candidatos', 'criterio', 'itens_conferidos_por_caderno',
      'parte', 'unidade_conferencia', 'divergencia_titulo_triagem', 'origem_vinculo', 'base_vinculo', 'confianca'],
    result.provas.map(({ prova, link, origin, items: total, cadernoItems, part, unit, divergence }) => [
      prova.school, prova.board, prova.institution, prova.examName, prova.year, total, prova.family, prova.familyRule, prova.modality,
      prova.specialty, prova.day, link.state, link.edition?.edition, link.edition?.titleYear, link.edition?.applicationYear,
      link.edition?.source, link.candidates.join(' | '), link.criterion, cadernoItems, part, unit, divergence, origin,
      basisLabel(link), confidenceOf(link),
    ]),
  );
  const qcById = qcDecision?.qc ?? new Map<string, string[]>();
  const porQuestao = csv(
    ['id', 'escola', 'prova', 'ano', 'banca', 'familia', 'especialidade', 'estado', 'edicao_edital', 'origem_vinculo', 'edicoes_do_caderno', 'criterio',
      'base_vinculo', 'confianca', 'edicoes_qconcursos', 'escola_edicao', 'materia_banco', 'materia_edital', 'regra_materia', 'estado_contagem'],
    result.questions.map(({ id, prova, link, origin, cadernoEditions, bankSubject, editalSubject, subjectRule, countState }) => [id, prova.school,
      prova.examName, prova.year, prova.board, prova.family, prova.specialty, link.state, link.edition?.edition, origin, cadernoEditions.join(' | '),
      link.criterion, basisLabel(link), confidenceOf(link), (qcById.get(id) ?? []).join(' | '), link.edition?.school, bankSubject, editalSubject,
      subjectRule, countState]),
  );
  const divergenciasAno = csv(
    ['id', 'escola', 'ano_banco', 'ano_qc', 'diferenca', 'prova_banco', 'prova_qc', 'score', 'estado_vinculo', 'edicao_edital', 'leitura'],
    [...qcAll.divergences].sort((a, b) => a.escola.localeCompare(b.escola) || a.id.localeCompare(b.id)).map((row) => {
      const question = result.questions.find((item) => item.id === row.id);
      return [row.id, row.escola, row.anoBanco, row.anoQc, row.anoQc - row.anoBanco, row.provaBanco, row.provaQc, row.score,
        question?.link.state, question?.link.edition?.edition,
        'candidata a erro de ano no banco, questão repetida de outra edição ou convenção diferente; não corrigida automaticamente'];
    }),
  );
  const conflitosQc = csv(
    ['id', 'escola', 'prova', 'ano', 'estado', 'edicao_vinculo', 'edicoes_do_caderno', 'edicao_qconcursos', 'motivo'],
    result.qcConflicts.map((row) => [row.id, row.prova.school, row.prova.examName, row.prova.year, row.state, row.edition,
      row.caderno.join(' | '), row.qc, row.reason]),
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
  const summary = { reatribuidas,
    sources: Object.fromEntries(Object.entries(sources).sort(([a], [b]) => a.localeCompare(b))),
    items: items.length,
    provas: new Set(result.provas.map(({ prova }) => JSON.stringify([prova.examName, prova.year, prova.board, prova.institution]))).size,
    linhasProvaEdicao: result.provas.length,
    reconciliation: {
      itemsInLinks: result.provas.reduce((sum, row) => sum + row.items, 0),
      itemsInQuestionLinks: result.questions.length,
      itemsInCounts: result.counts.reduce((sum, row) => sum + row.bank, 0),
      itemsInNormalization: normalization.reduce((sum, row) => sum + row.count, 0),
    },
    linkStates: { linhas: count(result.provas, ({ link }) => link.state), questoes: count(result.provas, ({ link }) => link.state, ({ items: n }) => n) },
    linkOrigins: count(result.provas, ({ origin, link }) => `${origin} / ${link.state}`, ({ items: n }) => n),
    linkBases: count(result.provas, ({ link }) => basisLabel(link) ?? `(${link.state})`, ({ items: n }) => n),
    qconcursos: qcDecision ? {
      used: qcDecision.usable, convention: qcDecision.convention, decision: qcDecision.reason,
      agreement: qcDecision.byConvention,
      bankIdsWithQc: qcById.size,
      yearAgreementBySchool: Object.fromEntries([...new Set(qcAll.evidence.map((row) => bankFamily.get(row.id)?.school ?? '?'))].sort().map((school) => {
        const rows = qcAll.evidence.filter((row) => (bankFamily.get(row.id)?.school ?? '?') === school);
        const diverging = new Set(qcAll.divergences.map((row) => row.id));
        return [school, { agree: rows.filter((row) => !diverging.has(row.id)).length, total: rows.length }];
      })),
      linkedByQcBySchool: count(result.questions.filter(({ link }) => link.basis === 'qconcursos'), ({ prova }) => prova.school),
      linkedByQc: result.questions.filter(({ link }) => link.basis === 'qconcursos').length,
      conflicts: count(result.qcConflicts, (row) => row.reason.replace(/QC aponta \S+ \S+,/, 'QC aponta edição,')),
    } : null,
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
    `Gerado de forma determinística por \`edital-link/run.ts\`. Banco: ${items.length} questões em ${summary.provas} provas (${result.provas.length} linhas prova×edição).`, '',
    '## Formato (mudança na v5)', '',
    '- `vinculo-prova-edital.csv` tem uma linha por prova×edição. `origem_vinculo` = `prova inteira` (vínculo da prova toda, pelo ano ou por caderno dominante) ou `por item` (prova sem edição dominante nos cadernos, dividida pelo caderno de cada questão).',
    '- Nas partes `por item`: `vinculado` = questões casadas só com cadernos de uma edição do catálogo; `ambíguo por item` = casadas com mais de uma edição (ou com edição fora do catálogo da família); `pendente: sem caderno` = sem caderno oficial casado.',
    '- `vinculo-questao-edital.csv` traz o mesmo vínculo por questão (id → edição), entrada da reclassificação de tópicos. Só IDs e metadados; nenhum enunciado.',
    '- Partes vinculadas da mesma edição (e especialidade, no EAGS/CFGS) são conferidas juntas, inclusive partes `por item` de provas diferentes do banco.',
    '',
    `Reconciliação: vínculo ${summary.reconciliation.itemsInLinks}, conferência ${summary.reconciliation.itemsInCounts}, normalização ${summary.reconciliation.itemsInNormalization}.`, '',
    table2('Questões por estado do vínculo', summary.linkStates.questoes),
    table2('Questões por origem e estado do vínculo', summary.linkOrigins),
    table2('Questões por base do vínculo', summary.linkBases),
    ...(qcDecision ? [
      '## QConcursos (terceiro, confiança média) — v7', '',
      '- Evidência secundária só para questões sem vínculo: edição única apontada pelo nome/ano da prova no QC, do catálogo da família da prova e compatível com o caderno da questão quando houver. Vínculo por caderno oficial ou ano nunca é trocado; divergências em `conflitos-qconcursos.csv`.',
      `- Decisão: ${qcDecision.reason}.`,
      `- Concordância com cadernos oficiais, ano do QC = aplicação: ${qcDecision.byConvention.aplicacao.agree}/${qcDecision.byConvention.aplicacao.compared}; = título: ${qcDecision.byConvention.titulo.agree}/${qcDecision.byConvention.titulo.compared} (questões com caderno e QC de edição única).`,
      `- Questões do banco com casamento QC: ${qcById.size}; vinculadas pelo QC: ${summary.qconcursos!.linkedByQc}; conflitos registrados: ${result.qcConflicts.length}.`,
      '', table2('Conflitos QC por motivo', summary.qconcursos!.conflicts),
    ] : []),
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
    write('vinculo-questao-edital.csv', porQuestao),
    write('conferencia-contagens.csv', conferencia),
    write('normalizacao-materias.csv', normalizacao),
    ...(qcDecision ? [write('conflitos-qconcursos.csv', conflitosQc)] : []),
    ...(values['qconcursos-todas'] ? [write('divergencias-ano-qc.csv', divergenciasAno)] : []),
    write('resumo-vinculo-contagens.json', JSON.stringify(summary, null, 2) + '\n'),
  ]);
  console.log(JSON.stringify({ items: summary.items, provas: summary.provas, reconciliation: summary.reconciliation,
    linkStates: summary.linkStates, linkOrigins: summary.linkOrigins, countStates: summary.countStates }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
