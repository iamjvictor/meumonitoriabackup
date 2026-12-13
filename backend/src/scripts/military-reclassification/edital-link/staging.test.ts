import assert from 'node:assert/strict';
import test from 'node:test';
import { assertAuditado, type BaseRow } from './base-reclassificada.js';
import type { Edition } from './link.js';
import { alertaGrupo, ALERTA_CANDIDATOS, groups, groupsToCover, pendencia, type QueueRow } from './revisao-grupos.js';
import { stagingEdition, stagingRows, type StagingRecord } from './staging.js';

const edition = (overrides: Partial<Edition>): Edition => ({
  family: 'CPAEN', school: 'Escola Naval', edition: 'CPAEN 2025', titleYear: 2025, applicationYear: 2025, yearEvidence: 'calendário',
  source: 'oficial', programFile: 'marinha.csv', programContest: 'Escola Naval (CPAEN)', programEdition: 'CPAEN 2025',
  structureSchool: 'Escola Naval', structureEdition: 'CPAEN 2025', bankYear: null, bankYearEvidence: '', ...overrides,
});
const program = new Map([['marinha.csv', [
  { concurso: 'Escola Naval (CPAEN)', edicao: 'CPAEN 2025', especialidade: 'Comum (todas)', disciplina: 'Matemática', materia: 'Álgebra', topico: 'Matrizes e determinantes', subtopico: '' },
  { concurso: 'Escola Naval (CPAEN)', edicao: 'CPAEN 2025', especialidade: 'Comum (todas)', disciplina: 'Matemática', materia: 'Geometria', topico: 'Geometria espacial: pirâmides e troncos', subtopico: '' },
]]]);
const record = (overrides: Partial<StagingRecord>): StagingRecord => ({
  id_staging: 'pa-1', escola: 'escola-naval', concurso_edicao: 'CPAEN 2025', ano_aplicacao: 2025, dia_codigo: '1º dia – amarela', materia: 'Matemática',
  numero: 1, gabarito: 'A', gabarito_status: 'definitivo', qualidade: [], fonte: 'oficial', status_dedup: 'nova_com_qc', versao_caderno: 'canonico',
  dedup_qc: { codigo: 'Q1', score: 0.95 }, ...overrides,
});

test('staging: edição pelo nome do caderno ou pelo ano de aplicação; sem edição = sem edital do ano', () => {
  const eds = [edition({}), edition({ edition: 'CPAEN 2024', applicationYear: 2024 })];
  assert.equal(stagingEdition(record({}), eds).edition?.edition, 'CPAEN 2025');
  assert.equal(stagingEdition(record({ concurso_edicao: 'EN 2024', ano_aplicacao: 2024 }), eds).edition?.edition, 'CPAEN 2024');
  assert.match(stagingEdition(record({ concurso_edicao: 'CPAEN 2015', ano_aplicacao: 2015 }), eds).criterio, /^sem edital do ano/);
  assert.throws(() => stagingEdition(record({ escola: 'xyz' }), eds), /sem mapeamento/);
});

test('staging: decisão final com motivo; QC numa linha só vira aceito; extração/figura/gabarito ficam na fila', () => {
  const qc = new Map([['Q1', { disc: 'Matemática', assuntos: 'Álgebra | Matrizes' }]]);
  const rows = stagingRows({ editions: [edition({})], files: program, qc, versao: 'teste', records: [
    record({}),
    record({ id_staging: 'pa-2', qualidade: ['ocr', 'gabarito_pendente'] }),
    record({ id_staging: 'pa-3', qualidade: ['figura'] }),
    record({ id_staging: 'pa-4', status_dedup: 'nova', dedup_qc: null }),
    record({ id_staging: 'pa-5', concurso_edicao: 'CPAEN 2015', ano_aplicacao: 2015 }),
    record({ id_staging: 'pa-6', status_dedup: 'existe_banco' }),
    record({ id_staging: 'pa-7', versao_caderno: 'outro_codigo' }),
    record({ id_staging: 'pa-8', qualidade: ['materia_ausente', 'ano_a_conferir', 'alternativa_longa'] }),
    record({ id_staging: 'pa-9', materia: '', qualidade: ['materia_ausente'] }),
  ] });
  const by = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.deepEqual(Object.keys(by).sort(), ['pa-1', 'pa-2', 'pa-3', 'pa-4', 'pa-5', 'pa-8', 'pa-9']);  // já no banco e outras versões não entram
  assert.equal(by['pa-1']!.decisao_topico, 'aceito');
  assert.equal(by['pa-1']!.linha_edital_id, 'marinha.csv:2');
  assert.equal(by['pa-1']!.materia_proposta, 'Matemática');
  assert.equal(by['pa-2']!.decisao_topico, 'revisao_humana');
  assert.match(by['pa-2']!.motivo, /OCR.*|gabarito oficial pendente/);
  assert.equal(by['pa-2']!.topico_proposto, 'Álgebra > Matrizes e determinantes');  // sugestão mantida para o revisor
  assert.equal(by['pa-3']!.decisao_topico, 'imagem');
  assert.match(by['pa-4']!.motivo, /sem assunto do QC/);
  assert.equal(by['pa-5']!.decisao_topico, 'sem_edital');
  assert.equal(by['pa-8']!.decisao_topico, 'revisao_humana');  // QA 2: sem matéria / ano EEAR sem evidência nunca viram aceito
  assert.match(by['pa-8']!.motivo, /matéria não identificada.*ano de aplicação sem evidência.*alternativa com texto de fora/);
  assert.equal(by['pa-9']!.motivo, 'matéria não identificada no caderno');  // nada de 'matéria ""'
  assertAuditado(rows);
});

test('auditado: nao_processado ou pendência sem motivo derrubam o assert', () => {
  const row = (decisao: string, motivo: string) => ({ id: decisao, decisao_topico: decisao, motivo }) as unknown as BaseRow;
  assert.doesNotThrow(() => assertAuditado([row('aceito', ''), row('revisao_humana', 'seleção instável'), row('sem_edital', 'sem edital do ano')]));
  assert.throws(() => assertAuditado([row('nao_processado', 'questão vinculada ainda não processada pelo híbrido')]), /sem decisão final/);
  assert.throws(() => assertAuditado([row('imagem', '')]), /sem motivo legível/);
});

test('grupos de revisão: chave escola+matéria+tópico, linha majoritária resolve o grupo, cobertura de 80%', () => {
  const q = (id: string, topico: string, candidata: string, decisao = 'revisao_humana', motivo = 'seleção instável'): QueueRow => ({
    id, origem: 'banco', escola: 'EEAR', prova: 'p', materia_proposta: 'Língua Portuguesa', materia_atual: 'Português', topico_atual: topico,
    topico_proposto: '', decisao_topico: decisao, motivo, candidata });
  const rows = [q('a', 'Crase', 'x:1'), q('b', 'Crase', 'x:1'), q('c', 'Crase', 'x:1'), q('d', 'Crase', 'x:2'),
    q('e', 'Regência', 'x:5'), q('f', 'Regência', 'x:6'), q('g', 'Vozes', '', 'imagem', 'questão com imagem'), q('h', 'Vozes', '', 'aceito')];
  const list = groups(rows);
  assert.equal(list.reduce((s, g) => s + g.n, 0), 7);  // aceito fora da fila
  const crase = list.find((g) => g.topico === 'Crase')!;
  assert.equal(crase.decisao, 'aceitar a linha x:1 para o grupo');
  assert.equal(crase.resolve, 3);
  assert.equal(list.find((g) => g.topico === 'Regência')!.resolve, 0);
  assert.equal(list.find((g) => g.topico === 'Vozes')!.pendencia, 'figura');
  assert.equal(groupsToCover(list, 0.8), 2);  // 4 + 2 de 7 ≥ 80%
  assert.equal(pendencia({ decisao_topico: 'revisao_humana', motivo: 'vínculo ambíguo: x' }), 'vínculo da prova');
  // Padrões do QA 2: aceito com flag de conferência entra num grupo próprio, sem sair de aceito; amostra_pequena_qa sozinha não entra.
  const flagged = [...rows, { ...q('i', 'Crase', 'x:9', 'aceito'), flag_qa: 'amostra_pequena_qa,conferir_linhas_vizinhas' }, { ...q('j', 'Crase', 'x:9', 'aceito'), flag_qa: 'amostra_pequena_qa' }];
  const withQa = groups(flagged);
  assert.equal(withQa.reduce((s, g) => s + g.n, 0), 8);
  const conf = withQa.find((g) => g.pendencia === 'aceito a conferir (padrão do QA)')!;
  assert.deepEqual([conf.ids, conf.topico, conf.resolve], [['i'], 'conferir aceito: linha vizinha na disciplina certa', 0]);
  // Árvore E5: aceito com subtópico pendente vira grupo de subtópico; sugestão majoritária resolve o grupo.
  const sp = (id: string, sugerido: string): QueueRow => ({ ...q(id, 'Crase', 'x:9', 'aceito'), subtopico_pendente: { materia: 'Língua Portuguesa', topico: 'Sintaxe', sugerido } });
  const withSub = groups([...flagged, sp('k', 'Crase'), sp('l', 'Crase'), sp('m', 'Crase'), sp('n', '')]);
  const sub = withSub.find((g) => g.pendencia === 'subtópico (árvore E5)')!;
  assert.deepEqual([sub.topico, sub.n, sub.decisao, sub.resolve], ['subtópico de: Sintaxe', 4, 'aceitar o subtópico "Crase" para o grupo', 3]);
  assert.equal(withSub.reduce((s, g) => s + g.n, 0), 12);
  assert.equal(alertaGrupo('CIAGA', 'Física'), ALERTA_CANDIDATOS);
  assert.equal(alertaGrupo('EAM', 'Matemática'), ALERTA_CANDIDATOS);
  assert.equal(alertaGrupo('EAM', 'Língua Portuguesa'), '');
  assert.equal(alertaGrupo('EEAR', 'Física'), '');
  assert.equal(groups([{ ...q('z', 'Ondas', ''), escola: 'CIAGA', materia_proposta: 'Física' }])[0]!.alerta, ALERTA_CANDIDATOS);
});
