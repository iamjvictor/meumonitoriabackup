/**
 * CLI do E5: árvore canônica por escola + mapeamento da base reclassificada.
 * node --import tsx run-arvore.ts --base <base-reclassificada-proposta.csv> --edicoes <edicoes-edital-v8.csv> --programa <csv>...
 *   [--especialidades <correcoes-especialidade.csv> --arquivo-especialidades aeronautica.csv]
 *   --itens <itens.jsonl> --qc-confirmadas <csv> [--staging <jsonl> --qc-dir <dir>] [--correcoes <csv>] [--modelo <csv>]
 *   --escola "Escola Naval" [--escola ...] --saida <dir>
 * Saídas 0600: <escola>.md, arvore-<escola>.csv, mapeamento-<escola>.csv, conferencia-texto-<escola>.csv, modelo-entrada-<escola>.csv, resumo.json.
 * --modelo: CSV id;subtopico (chave do nó) devolvido pelo modelo local; entra como 3ª fonte da concordância.
 * O vocabulário (palavras do banco, sem texto) fica só em memória.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { parseEditions, table } from './build.js';
import { artifacts, subitemSignal, DEFAULT_POLICY, type SubtopicPolicy, buildTree, cleanText, remapKey, longAlerts, pairKey, DUPLICATE, matchDuplicates, type QuestionText, buildVocab, mapRow, report, similarAlerts, unknownWords, type BaseInput, type Correction, type LineVotes, type Mapped, type Sources } from './arvore.js';
import { fold } from './subjects.js';

const cell = (value: unknown) => { const text = value === null || value === undefined ? '' : String(value); return /[;"\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text; };
const csv = (header: string[], rows: unknown[][]) => '﻿' + [header, ...rows].map((row) => row.map(cell).join(';')).join('\n') + '\n';
const slug = (name: string) => fold(name).toLowerCase().replace(/ /g, '-');
const singleTotal: Record<string, number> = {};
const ENGLISH = /INGLES|INGLESA/;

async function main() {
  const { values } = parseArgs({ options: {
    base: { type: 'string' }, edicoes: { type: 'string' }, programa: { type: 'string', multiple: true }, itens: { type: 'string' },
    'qc-confirmadas': { type: 'string' }, staging: { type: 'string' }, 'qc-dir': { type: 'string' }, correcoes: { type: 'string' },
    modelo: { type: 'string' }, 'subtopico-automatico': { type: 'string', multiple: true }, 'modelo-sozinho': { type: 'string', multiple: true }, proposta: { type: 'string', multiple: true }, 'origem-provas': { type: 'string' }, especialidades: { type: 'string' }, semelhanca: { type: 'string' }, 'duplicatas-confirmadas': { type: 'string' }, remanejamento: { type: 'string', multiple: true }, 'arquivo-especialidades': { type: 'string' }, escola: { type: 'string', multiple: true }, saida: { type: 'string' },
  } });
  for (const name of ['base', 'edicoes', 'itens', 'qc-confirmadas', 'saida'] as const) if (!values[name]) throw new Error(`--${name} obrigatório`);
  const editions = parseEditions(await readFile(values.edicoes!, 'utf8'));
  // escolas com aceite automático de subtópico / do voto isolado do modelo (padrão: DEFAULT_POLICY, decisão do TL após o QA 2)
  const policy: SubtopicPolicy = { auto: values['subtopico-automatico'] ? new Set(values['subtopico-automatico']) : DEFAULT_POLICY.auto,
    modelAlone: values['modelo-sozinho'] ? new Set(values['modelo-sozinho']) : DEFAULT_POLICY.modelAlone };
  const files = new Map(await Promise.all((values.programa ?? []).map(async (path) => [basename(path), table(await readFile(path, 'utf8'))] as const)));
  const base = table(await readFile(values.base!, 'utf8')) as unknown as BaseInput[];
  // correções da conferência; as marcadas "confirmar" esperam decisão e não entram
  const correctionRows = values.correcoes ? table(await readFile(values.correcoes, 'utf8')) : [];
  const corrections: Correction[] = correctionRows.filter((row) => !/confirmar/i.test(row.motivo ?? '')).map((row) => ({ de: row.de!, para: row.para ?? '' }));
  const awaiting = correctionRows.filter((row) => /confirmar/i.test(row.motivo ?? '')).map((row) => `${row.de} → ${row.para}`);

  // provas catalogadas na escola errada (conferência): decisao=reatribuir leva a prova para a escola/edição de destino;
  // sem decisão, a prova sai da árvore com a escola provável e a evidência
  const origemProvas = new Map(values['origem-provas'] ? table(await readFile(values['origem-provas'], 'utf8')).map((row) => [row.prova!, row]) : []);
  const reassign = [...origemProvas.values()].filter((info) => /^reatribu/i.test(info.decisao ?? '') && info.escola_destino && info.edicao_destino);
  const destinationRows = (info: Record<string, string | undefined>) => base.filter((row) => row.escola === info.escola_destino && row.edicao_edital === info.edicao_destino && row.prova !== info.prova);
  const needText = new Set(reassign.flatMap((info) => [...base.filter((row) => row.prova === info.prova), ...destinationRows(info)].map((row) => row.id)));
  const texts = new Map<string, QuestionText>();  // só em memória, para deduplicar; nada é gravado

  // vocabulário: palavras (≥ 2 ocorrências) de enunciados/alternativas em português; só em memória
  const freq = new Map<string, number>();
  const bankTopic = new Map<string, string>();
  for (const line of (await readFile(values.itens!, 'utf8')).split('\n')) {
    if (!line) continue;
    const item = JSON.parse(line) as { id: string; subject?: string; topic?: string; subtopic?: string; subsubtopic?: string; statement_text?: string; alternatives?: unknown };
    const specific = [item.subsubtopic, item.subtopic, item.topic].find((value) => value && String(value).trim());
    if (specific) bankTopic.set(item.id, String(specific));
    if (needText.has(item.id)) texts.set(item.id, { enunciado: item.statement_text ?? '', alternativas: JSON.stringify(item.alternatives ?? '') });
    if (ENGLISH.test(fold(item.subject ?? ''))) continue;
    const text = `${item.statement_text ?? ''} ${JSON.stringify(item.alternatives ?? '')}`;
    for (const word of text.normalize('NFC').toLowerCase().match(/\p{L}+/gu) ?? []) freq.set(word, (freq.get(word) ?? 0) + 1);
  }
  const programTexts = [...files.values()].flatMap((rows) => rows.flatMap((row) => [row.disciplina, row.materia, row.topico, row.subtopico].filter((v): v is string => !!v)));
  const vocab = buildVocab(freq, programTexts);
  for (const { para } of corrections) for (const word of para.toLowerCase().match(/\p{L}+/gu) ?? []) vocab.add(word);

  // fontes de assunto: QC confirmado (banco), QC do dedup (staging), tópico do banco, modelo (opcional)
  const qc = new Map(table(await readFile(values['qc-confirmadas']!, 'utf8')).map((row) => [row.id!, row.assuntos_qc ?? '']));
  if (values.staging && values['qc-dir']) {
    const byCode = new Map<string, string>();
    for (const name of (await readdir(values['qc-dir'])).filter((n) => /^qc_.*_b\d+\.json$/.test(n)).sort()) {
      for (const item of JSON.parse(await readFile(join(values['qc-dir'], name), 'utf8')) as Array<{ q: string; assuntos?: string }>) {
        byCode.set(item.q, String(item.assuntos ?? '').replace(/^\[|\]$/g, '').split(/'\s*,\s*'/).map((a) => a.replace(/^'|'$/g, '')).join(' | '));
      }
    }
    for (const line of (await readFile(values.staging, 'utf8')).split('\n')) {
      if (!line) continue;
      const record = JSON.parse(line) as { id_staging: string; status_dedup: string; dedup_qc?: { codigo?: string } | null };
      if (record.status_dedup === 'nova_com_qc' && record.dedup_qc?.codigo) qc.set(record.id_staging, byCode.get(record.dedup_qc.codigo) ?? '');
    }
  }
  const model = values.modelo ? new Map(table(await readFile(values.modelo, 'utf8')).map((row) => [row.id!, row.subtopico ?? ''])) : new Map<string, string>();

  // votos por linha do híbrido do E1 (a última proposta vence, como na base)
  const lineVotes = new Map<string, LineVotes>();
  for (const path of values.proposta ?? []) for (const row of table(await readFile(path, 'utf8'))) {
    lineVotes.set(row.id!, { modelo: row.linha_candidata || undefined, banco: row.fonte_banco_linha || undefined, qc: row.fonte_qc_linha || undefined });
  }
  // provas catalogadas na escola errada (conferência): saem da árvore da escola, com a escola provável e a evidência
  // correção de especialidade por linha do programa (linha_csv;especialidade_correta), conferida no edital oficial
  // decisões da conferência dos alertas de semelhança (escola;topico;a;b;decisao=unir|manter;motivo)
  const similarity = values.semelhanca ? table(await readFile(values.semelhanca, 'utf8')).filter((row) => row.a && row.b && /^(unir|manter)$/i.test(row.decisao ?? '')) : [];
  const pairsFor = (escola: string, decisao: string) => new Set(similarity.filter((row) => row.escola === escola && row.decisao!.toLowerCase() === decisao).map((row) => pairKey(row.a!, row.b!)));
  // remanejamento por linha do programa (origem;item "Matéria > Tópico[ > Sub]";materia_correta;topico_correto;evidencia)
  const remap = new Map<string, { materia: string; topico: string }>();
  for (const path of values.remanejamento ?? []) for (const row of table(await readFile(path, 'utf8'))) {
    if (row.origem && row.item && row.materia_correta && row.topico_correto) remap.set(remapKey(row.origem, ...row.item.split(' > ')), { materia: row.materia_correta, topico: row.topico_correto });
  }
  const specialtyFile = values['arquivo-especialidades'] ?? 'aeronautica.csv';
  const specialtyFix = new Map(values.especialidades ? table(await readFile(values.especialidades, 'utf8'))
    .filter((row) => row.linha_csv && row.especialidade_correta).map((row) => [`${specialtyFile}:${row.linha_csv!.trim()}`, row.especialidade_correta!.trim()] as const) : []);
  // reatribuição: a questão muda de escola/edição; a linha do edital antigo não vale mais; duplicata da destino não entra em dobro
  const reassigned = new Map<string, { info: Record<string, string | undefined>; escolaOriginal: string; match?: { de: string; score: number; confirmada?: string } }>();
  // duplicata conferida por pessoa (id;duplicata_de;evidencia) vale acima da semelhança calculada
  const confirmed = new Map(values['duplicatas-confirmadas'] ? table(await readFile(values['duplicatas-confirmadas'], 'utf8'))
    .filter((row) => row.id && row.duplicata_de).map((row) => [row.id!, { de: row.duplicata_de!, score: 1, confirmada: row.evidencia ?? 'conferência local' }] as const) : []);
  for (const info of reassign) {
    const moving = base.filter((row) => row.prova === info.prova && row.escola === info.escola_catalogada);
    const pick = (rows: BaseInput[]) => new Map(rows.filter((row) => texts.has(row.id)).map((row) => [row.id, texts.get(row.id)!]));
    const matches = matchDuplicates(pick(moving), pick(destinationRows(info)));
    for (const row of moving) {
      reassigned.set(row.id, { info, escolaOriginal: row.escola, match: confirmed.get(row.id) ?? matches.get(row.id) });
      Object.assign(row, { escola: info.escola_destino!, edicao_edital: info.edicao_destino!, linha_edital_id: '' });
      lineVotes.delete(row.id);
    }
  }
  await mkdir(values.saida!, { recursive: true, mode: 0o700 });
  const write = (name: string, text: string) => writeFile(join(values.saida!, name), text, { mode: 0o600 });
  const schools = values.escola?.length ? values.escola : [...new Set(base.map((row) => row.escola))].sort();
  const summary: Record<string, unknown> = {};
  for (const escola of schools) {
    const tree = buildTree(escola, editions, files, vocab, corrections, specialtyFix, pairsFor(escola, 'unir'), remap);
    const rows = base.filter((row) => row.escola === escola);
    const mapped: Mapped[] = rows.map((row) => {
      const sources: Sources = { qc: qc.get(row.id) || undefined, banco: bankTopic.get(row.id), modelo: model.get(row.id) || undefined };
      const mappedRow = mapRow(row, tree, sources, lineVotes.get(row.id), policy);
      const moved = reassigned.get(row.id);
      if (moved) {
        const tag = { origem_reatribuida: 'sim', escola_original: moved.escolaOriginal };
        const why = `prova reatribuída de ${moved.escolaOriginal} para ${moved.info.escola_destino} (${moved.info.edicao_destino}) — ${moved.info.evidencia}`;
        if (moved.match && moved.match.score >= DUPLICATE) {
          return { ...mappedRow, ...tag, materia: '', topico: '', subtopico: '', estado_materia: 'duplicata' as const, estado_topico: 'pendente' as const,
            estado_subtopico: 'pendente' as const, fontes: '', duplicata_de: moved.match.de,
            motivo: `duplicata de ${moved.match.de} (${moved.match.confirmada ? `confirmada: ${moved.match.confirmada}` : `fim do enunciado e alternativas iguais, semelhança ${moved.match.score.toFixed(2)}`}): não entra em dobro; ${why}` };
        }
        const possible = moved.match ? `possível duplicata de ${moved.match.de} (semelhança ${moved.match.score.toFixed(2)}): conferir` : '';
        return { ...mappedRow, ...tag, duplicata_de: '',
          estado_topico: mappedRow.estado_topico === 'aceito' && possible ? 'sugerido' as const : mappedRow.estado_topico,
          estado_subtopico: mappedRow.estado_subtopico === 'aceito' && possible ? 'sugerido' as const : mappedRow.estado_subtopico,
          motivo: [possible, why, mappedRow.motivo].filter(Boolean).join('; ') };
      }
      const wrong = origemProvas.get(row.prova);
      if (wrong && wrong.escola_catalogada === escola && !/^reatribu/i.test(wrong.decisao ?? '')) {
        return { ...mappedRow, materia: '', topico: '', subtopico: '', estado_materia: 'fora_do_edital' as const, estado_topico: 'pendente' as const,
          estado_subtopico: 'pendente' as const, fontes: '', motivo: `prova de outra escola: ${wrong.escola_provavel} — ${wrong.evidencia}` };
      }
      return mappedRow;
    });
    // matérias fora do edital: agrupadas pela matéria do banco, com a prova e o órgão para explicar
    const outside = new Map<string, { n: number; provas: Map<string, number> }>();
    // questões de prova sem edital do ano: não são "fora do edital"; uma linha só, com os anos
    const noEdition = mapped.map((row, index) => [row, rows[index]!] as const).filter(([row, source]) => row.estado_materia !== 'canonica' && !source.edicao_edital);
    for (const [index, row] of mapped.entries()) {
      if (row.estado_materia === 'canonica' || !rows[index]!.edicao_edital) continue;
      const source = rows[index]!;
      const key = source.materia_atual || '(sem matéria)';
      const entry = outside.get(key) ?? { n: 0, provas: new Map() };
      entry.n++; entry.provas.set(source.prova, (entry.provas.get(source.prova) ?? 0) + 1);
      outside.set(key, entry);
    }
    const outsideByProva = new Map<string, Set<string>>();
    const inEditalByProva = new Map<string, number>();
    mapped.forEach((row, index) => {
      const source = rows[index]!;
      if (row.estado_materia === 'canonica') inEditalByProva.set(source.prova, (inEditalByProva.get(source.prova) ?? 0) + 1);
      else if (source.edicao_edital) outsideByProva.set(source.prova, (outsideByProva.get(source.prova) ?? new Set()).add(source.materia_atual || '(sem matéria)'));
    });
    const orgOf = (prova: string) => prova.split(' - ')[0]!.trim();
    const orgCount = new Map<string, number>();
    for (const row of rows) orgCount.set(orgOf(row.prova), (orgCount.get(orgOf(row.prova)) ?? 0) + 1);
    // prova que concentra 3+ matérias fora do edital: caderno de outro concurso catalogado com o nome da escola.
    // Uma entrada por prova; as questões dessa prova em matéria do edital deixam de ser "aceitas" e pedem conferência.
    const fora: Array<{ materia: string; n: number; motivo: string }> = [];
    for (const [prova, info] of origemProvas) {
      const n = rows.filter((row) => row.prova === prova).length;
      if (info.escola_catalogada === escola && n && !/^reatribu/i.test(info.decisao ?? '')) fora.push({ materia: `Prova "${prova}"`, n, motivo: `todas as ${n} questões saem da árvore: ${info.escola_provavel} — ${info.evidencia}` });
    }
    const mixed = new Set([...outsideByProva].filter(([prova, set]) => set.size >= 3 && !origemProvas.has(prova)).map(([prova]) => prova));
    for (const prova of mixed) {
      const bySubject = new Map<string, number>();
      mapped.forEach((row, index) => {
        const source = rows[index]!;
        if (source.prova !== prova) return;
        if (row.estado_materia !== 'canonica') { if (!source.edicao_edital) return; bySubject.set(source.materia_atual || '(sem matéria)', (bySubject.get(source.materia_atual || '(sem matéria)') ?? 0) + 1); return; }
        const alert = 'conferir a origem da prova (provável caderno de outro concurso)';
        if (row.estado_topico === 'aceito') row.estado_topico = 'sugerido';
        if (row.estado_subtopico === 'aceito') row.estado_subtopico = 'sugerido';
        row.motivo = [alert, row.motivo].filter(Boolean).join('; ');
      });
      const n = [...bySubject.values()].reduce((a, b) => a + b, 0);
      fora.push({ materia: `Prova "${prova}"`, n, motivo: `${[...bySubject].sort((a, b) => b[1] - a[1]).map(([m, k]) => `${m} ${k}`).join(', ')} — matérias que nenhum edital de ${escola} prevê, `
        + `mais ${inEditalByProva.get(prova) ?? 0} questões de matérias do edital (marcadas para conferir a origem, nenhuma fica aceita): provável caderno de outro concurso catalogado como ${escola}` });
    }
    for (const [materia, entry] of [...outside].sort((a, b) => b[1].n - a[1].n)) {
      const provas = [...entry.provas].filter(([prova]) => !mixed.has(prova) && !origemProvas.has(prova)).sort((a, b) => b[1] - a[1]);
      if (!provas.length) continue;
      const n = provas.reduce((a, [, k]) => a + k, 0);
      const orgs = [...new Set(provas.map(([prova]) => orgOf(prova)))];
      const rare = orgs.filter((org) => (orgCount.get(org) ?? 0) < 0.1 * rows.length);
      const reason = rare.length ? `órgão ${rare.join('/')} é minoritário nas provas da escola: provável outro concurso catalogado como ${escola} (conferir origem)`
        : materia === '(sem matéria)' ? 'questão sem matéria no banco' : 'matéria não prevista nos editais da escola';
      fora.push({ materia, n, motivo: `${reason} — provas: ${provas.slice(0, 3).map(([prova, k]) => `${prova} (${k})`).join('; ')}${provas.length > 3 ? ` e +${provas.length - 3}` : ''}` });
    }
    if (noEdition.length) {
      const years = [...new Set(noEdition.map(([, source]) => source.prova.match(/(19|20)\d{2}/g)?.at(-1) ?? 's/ano'))].sort();
      fora.push({ materia: 'Provas sem edital vinculado', n: noEdition.length, motivo: `sem edital do ano no catálogo (anos: ${years.join(', ')}): ficam fora da árvore até haver edital; não é erro de matéria` });
    }
    const name = slug(escola);
    const alerts = similarAlerts(tree, pairsFor(escola, 'manter'));
    // "de" = "para" na conferência: subtópico longo conferido e mantido (um assunto só, título de norma)
    const longs = longAlerts(tree, new Set(correctionRows.filter((row) => row.de && fold(row.de) === fold(row.para ?? '')).map((row) => fold(row.de!))));
    const perSub = new Map<string, number>();
    for (const row of mapped) if (row.subtopico) perSub.set(`${row.materia} > ${row.topico} > ${fold(row.subtopico)}`, (perSub.get(`${row.materia} > ${row.topico} > ${fold(row.subtopico)}`) ?? 0) + 1);
    const used = (topico: string, name: string) => perSub.get(`${topico} > ${fold(name)}`) ?? 0;
    await write(`alertas-semelhanca-${name}.csv`, csv(['escola', 'topico', 'a', 'b', 'palavras', 'grafia', 'questoes_a', 'questoes_b', 'decisao', 'motivo'],
      alerts.map((a) => [escola, a.topico, a.a, a.b, a.palavras, a.grafia, used(a.topico, a.a), used(a.topico, a.b), '', ''])
        .sort((x, y) => (Number(y[6]) + Number(y[7])) - (Number(x[6]) + Number(x[7])))));
    await write(`alertas-longos-${name}.csv`, csv(['chave', 'subtopico', 'tamanho'], longs.map((l) => [l.chave, l.subtopico, l.tamanho])));
    await write(`reparticao-${name}.csv`, csv(['de', 'para', 'criterio'], tree.reparticao.map((r) => [r.de, r.para, r.criterio])));
    const alertLines = alerts.length ? ['', '## Alertas de subtópicos parecidos no mesmo tópico (conferir: unir ou manter)', '',
      ...alerts.map((a) => `- ${a.topico}: "${a.a}" × "${a.b}" (palavras ${a.palavras}, grafia ${a.grafia})`)] : [];
    const movedIn = mapped.filter((row) => row.origem_reatribuida === 'sim');
    const movedOut = [...reassigned.values()].filter((entry) => entry.escolaOriginal === escola);
    const reassignLines = movedIn.length || movedOut.length ? ['', '## Provas reatribuídas (decisão registrada em origem-provas.csv)', '',
      ...reassign.filter((info) => info.escola_catalogada === escola || info.escola_destino === escola).map((info) => {
        const rowsOf = [...reassigned.values()].filter((entry) => entry.info === info);
        const dup = rowsOf.filter((entry) => entry.match && entry.match.score >= DUPLICATE).length;
        const possible = rowsOf.filter((entry) => entry.match && entry.match.score < DUPLICATE).length;
        return `- "${info.prova}": ${rowsOf.length} questões de ${info.escola_catalogada} → ${info.escola_destino} (${info.edicao_destino}); ${dup} duplicatas de questões já na escola (não entram em dobro), `
          + `${possible} possíveis duplicatas para conferir, ${rowsOf.length - dup - possible} novas no fluxo de vínculo. Evidência: ${info.evidencia}`;
      })] : [];
    const longLines = longs.length ? ['', `## Subtópicos longos ou enumerações (${longs.length}; mais de 120 caracteres ou mais de 3 vírgulas — lista em alertas-longos-${name}.csv)`] : [];
    const splitLines = tree.reparticao.length ? ['', '## Matéria combinada repartida (critério por tópico em reparticao-' + name + '.csv)', '',
      ...tree.reparticao.map((r) => `- ${r.de} → ${r.para} (${r.criterio})`)] : [];
    const extra = [...splitLines, ...reassignLines, ...longLines, ...alertLines];
    await write(`${name}.md`, report(tree, mapped, fora) + extra.join('\n') + (extra.length ? '\n' : ''));
    await write(`arvore-${name}.csv`, csv(['escola', 'materia', 'topico', 'subtopico', 'descricao', 'chave', 'nomes_anteriores', 'edicoes', 'n_edicoes', 'so_uma_edicao', 'historico', 'origens'],
      tree.nodes.map((node) => [node.escola, node.materia, node.topico, node.subtopico, node.descricao, node.chave, node.nomesAnteriores.join(' | '), node.edicoes.join(' | '),
        node.edicoes.length, node.edicoes.length === 1 && tree.edicoes.length > 1 ? 'sim' : 'nao', node.historico ? 'sim' : 'nao', node.origens.join(' | ')])));
    await write(`mapeamento-${name}.csv`, csv(['id', 'escola', 'origem', 'edicao', 'materia', 'topico', 'subtopico', 'estado_materia', 'estado_topico', 'estado_subtopico', 'fontes', 'motivo', 'origem_reatribuida', 'escola_original', 'duplicata_de'],
      mapped.map((row) => [row.id, row.escola, row.origem, row.edicao, row.materia, row.topico, row.subtopico, row.estado_materia, row.estado_topico, row.estado_subtopico, row.fontes, row.motivo,
        row.origem_reatribuida ?? '', row.escola_original ?? '', row.duplicata_de ?? ''])));
    // entrada do modelo local (Pleno): questões com tópico canônico e subtópico pendente + candidatos do tópico (sem enunciado)
    const entrada = mapped.filter((row) => row.topico && row.estado_subtopico === 'pendente').map((row) => {
      const topic = tree.nodes.find((node) => node.materia === row.materia && node.topico === row.topico && !node.subtopico);
      if (!topic) throw new Error(`tópico sem nó: ${row.materia} > ${row.topico} (${row.id})`);
      const items = tree.nodes.filter((node) => node.subtopico && node.chave.startsWith(`${topic.chave} > `) && (!row.edicao || node.edicoes.includes(row.edicao)));
      return [row.id, row.edicao, row.materia, row.topico, items.map((node) => `${node.chave} :: ${node.subtopico}`).join(' || ')];
    }).filter((line) => line[4]);
    await write(`modelo-entrada-${name}.csv`, csv(['id', 'edicao', 'materia', 'topico', 'candidatos'], entrada));
    // QA 2 (CIAGA Termologia): tópico com 1 candidato numa edição em que a linha do edital mostra subitens → extração incompleta
    const single = tree.nodes.filter((node) => node.topico && !node.subtopico && !node.historico).flatMap((topic) => {
      const items = tree.nodes.filter((node) => node.subtopico && node.chave.startsWith(`${topic.chave} > `));
      const editionsOne = topic.edicoes.filter((ed) => items.filter((item) => item.edicoes.includes(ed)).length === 1);
      if (!editionsOne.length) return [];
      const signals = topic.origens.map((origin) => {
        const [file, line] = origin.split(':');
        const text = files.get(file!)?.[Number(line) - 2]?.subtopico ?? '';
        return subitemSignal(text);
      }).filter(Boolean);
      if (!signals.length) return [];
      const n = mapped.filter((row) => row.materia === topic.materia && row.topico === topic.topico).length;
      const cands = [...new Set(editionsOne.map((ed) => items.find((item) => item.edicoes.includes(ed))!.subtopico))];
      return [[escola, topic.materia, topic.topico, editionsOne.join(' | '), cands.join(' | '), [...new Set(signals)].join(' | '), topic.origens.slice(0, 4).join(' | '), n]];
    });
    singleTotal[escola] = single.length;
    await write(`candidato-unico-${name}.csv`, csv(['escola', 'materia', 'topico', 'edicoes_com_1_candidato', 'candidato', 'sinal_no_edital', 'origens', 'questoes_no_topico'], single));
    // conferência de texto (Júnior): palavras longas fora do vocabulário nos nomes da árvore
    const suspects = new Map<string, Set<string>>();
    for (const node of tree.nodes) for (const word of unknownWords([node.materia, node.topico, node.subtopico].join(' '), vocab)) {
      suspects.set(word, (suspects.get(word) ?? new Set()).add(node.origens[0]!));
    }
    await write(`conferencia-texto-${name}.csv`, csv(['palavra', 'origens', 'de', 'para'], [...suspects].sort().map(([word, origins]) => [word, [...origins].slice(0, 3).join(' | '), '', ''])));
    const leftovers = tree.nodes.filter((node) => artifacts([node.materia, node.topico, node.subtopico].filter(Boolean).join(' '), vocab).length);
    await write(`artefatos-${name}.csv`, csv(['chave', 'texto', 'artefatos', 'limpeza_proposta', 'origens'], leftovers.map((node) => {
      const text = [node.materia, node.topico, node.subtopico].filter(Boolean).join(' > ');
      return [node.chave, text, artifacts(text, vocab).join(' | '), cleanText(text, vocab), node.origens.slice(0, 3).join(' | ')];
    })));
    const states = (key: keyof Mapped) => Object.fromEntries([...mapped.reduce((m, row) => m.set(String(row[key]), (m.get(String(row[key])) ?? 0) + 1), new Map<string, number>())].sort());
    summary[escola] = {
      questoes: mapped.length, materias: tree.nodes.filter((n) => !n.topico).length, topicos: tree.nodes.filter((n) => n.topico && !n.subtopico).length,
      subtopicos: tree.nodes.filter((n) => n.subtopico).length, linhasExcluidas: tree.excluidas.length, artefatosRestantes: leftovers.length,
      palavrasSuspeitas: suspects.size, historicos: tree.nodes.filter((n) => n.historico).length, alertasSemelhanca: alerts.length, alertasLongos: longs.length, reparticao: tree.reparticao.length, remanejados: tree.remanejados.length, estadoMateria: states('estado_materia'), estadoTopico: states('estado_topico'), estadoSubtopico: states('estado_subtopico'),
      reatribuidas: { entrada: movedIn.length, saida: movedOut.length, duplicatas: movedIn.filter((row) => row.estado_materia === 'duplicata').length,
        possiveisDuplicatas: movedIn.filter((row) => /possível duplicata/.test(row.motivo)).length },
      candidatoUnicoComSubitens: singleTotal[escola],
      fora,
    };
  }
  await write('resumo.json', JSON.stringify({ ...summary, ...(awaiting.length ? { correcoesAguardandoDecisao: awaiting } : {}) }, null, 2) + '\n');
  console.log(JSON.stringify(Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, { ...(v as Record<string, unknown>), fora: undefined }]))));
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
