import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { agree, artifacts, buildTree, buildVocab, canonicalSubject, cleanText, mapRow, reconcile, splitItems, titleCase, type BaseInput } from './arvore.js';
import { parseEditions, table } from './build.js';
import type { Edition } from './link.js';
import { editalSubjectKeys, fold } from './subjects.js';

const vocab = new Set(['pertinência', 'comunicativas', 'multiplicação', 'causativo', 'algarismos', 'significativos', 'equações', 'ondas', 'sonoras',
  'principais', 'funções', 'reais', 'graus', 'radianos', 'medidas', 'arcos', 'vice', 'versa', 'vetores']);

test('limpeza: espaço quebrado, hifenização, pedaços curtos e R²; palavras reais ficam separadas', () => {
  assert.equal(cleanText('Noções; Pertinê ncia; Funções Comunicativ As', vocab), 'Noções; Pertinência; Funções Comunicativas');
  assert.equal(cleanText('mul- tiplicação; Causati - vo; Algarismo s significativos; e quações', vocab), 'multiplicação; Causativo; Algarismos significativos; equações');
  assert.equal(cleanText('Pri nci- pais funções reais; medidas de arcos em gr aus e radianos', new Set([...vocab, 'pri', 'nci'].filter((w) => w !== 'pri' && w !== 'nci'))),
    'Principais funções reais; medidas de arcos em graus e radianos');
  assert.equal(cleanText('energia d e um corpo; vice -versa; Vetores noR2 e IR 3', vocab), 'energia de um corpo; vice-versa; Vetores no R² e R³');
  assert.equal(cleanText('Ondas sonoras, a ondas', vocab), 'Ondas sonoras, a ondas');
  assert.equal(cleanText('inferência do significa- do; pré- natal', new Set(['significado', 'significa'])), 'inferência do significado; pré-natal');  // duas palavras conhecidas: não junta
  assert.equal(cleanText('Classiﬁcação', new Set(['classificação'])), 'Classificação');
  assert.deepEqual(artifacts('Pertinê ncia', vocab), ['espaço quebrado']);
  assert.ok(artifacts('Formas ver- bais', vocab).includes('hifenização'));
  assert.deepEqual(artifacts('Pertinência', vocab), []);
});

test('vocabulário: palavra inteira do edital entra; pedaço que junto forma palavra existente sai', () => {
  const v = buildVocab(new Map([['de', 50], ['funções', 3]]), ['Pertinência de conjuntos', 'Noções; Pertinê ncia', 'Pertinê ncia de x']);
  assert.ok(v.has('pertinência'));
  assert.ok(!v.has('pertinê') && !v.has('ncia'));
  assert.ok(v.has('de'));
});

test('itens do edital: cabeça vira subtópico, continuação fica na cabeça, lista antiga com vírgulas, rodapé do DOU fora', () => {
  assert.deepEqual(splitItems('Eletrostática: carga, campo; Eletrodinâmica: corrente; Magnetismo: ímã; lei de Ampère, indução').map((i) => i.name),
    ['Eletrostática', 'Eletrodinâmica', 'Magnetismo']);
  assert.match(splitItems('Eletrostática: carga; Magnetismo: ímã; lei de Ampère')[1]!.desc, /ímã; lei de Ampère/);
  // item em maiúscula depois de cabeça é item próprio (antes virava descrição e gerava falso positivo: Probabilidade em "Sequências")
  assert.deepEqual(splitItems('Sequências: PA e PG; Análise combinatória; Probabilidade').map((i) => i.name), ['Sequências', 'Análise combinatória', 'Probabilidade']);
  assert.deepEqual(splitItems('Sistema de unidades, Sistema internacional, Conversão de unidades, Ordem de grandeza').map((i) => i.name),
    ['Sistema de unidades', 'Sistema internacional', 'Conversão de unidades', 'Ordem de grandeza']);
  assert.deepEqual(splitItems('Funções; Equações algébricas. 29/04/2026, 08:15 DOU; Imprensa Nacional https://x').map((i) => i.name), ['Funções', 'Equações algébricas']);
  assert.deepEqual(splitItems('Os candidatos devem usar as estruturas abaixo; Modais').map((i) => i.name), ['Modais']);
});

test('nomes: sinônimos de matéria num nome só e caixa estável entre anos', () => {
  assert.equal(canonicalSubject('Português'), canonicalSubject('Língua Portuguesa'));
  assert.equal(canonicalSubject('Inglês'), 'Língua Inglesa');
  assert.equal(titleCase('ANÁLISE E ÁLGEBRA'), titleCase('Análise E Álgebra'));
  assert.equal(titleCase('ANÁLISE E ÁLGEBRA'), 'Análise e Álgebra');
});

// ---------- árvore em fixture ----------
const edition = (name: string, year: number, programEdition: string): Edition => ({
  family: 'CPAEN', school: 'Escola Naval', edition: name, titleYear: year, applicationYear: year, yearEvidence: '', source: 'oficial',
  programFile: 'marinha.csv', programContest: 'Escola Naval (CPAEN)', programEdition, structureSchool: '', structureEdition: '', bankYear: null, bankYearEvidence: '',
});
const row = (edicao: string, disciplina: string, materia: string, subtopico: string) => ({ concurso: 'Escola Naval (CPAEN)', edicao, especialidade: 'Comum (todas)',
  disciplina, materia, topico: materia, subtopico });
const files = new Map([['marinha.csv', [
  row('CPAEN 2023 (x)', 'Matemática', 'ANÁLISE E ÁLGEBRA', 'Noções sobre conjuntos; Pertinê ncia; Funções reais; Derivadas'),   // linha 2
  row('CPAEN 2023 (x)', 'Língua Portuguesa', 'GRAMÁTICA', 'Classes de palavras'),                                                 // 3
  row('CPAEN 2024 (x)', 'Matemática', 'Análise E Álgebra', 'Noções sobre conjuntos; Pertinência; Funções reais; Derivadas'),     // 4
  row('CPAEN 2024 (x)', 'Português', 'Gramática', 'Classes de palavras; Crase'),                                                   // 5
  row('CPAEN 2025 (x)', 'Matemática', 'ÁLGEBRA', 'Noções sobre conjuntos; Pertinência; Funções reais'),                           // 6
  row('CPAEN 2025 (x)', 'Matemática', 'CÁLCULO', 'Derivadas; Integrais'),                                                         // 7
  row('CPAEN 2025 (x)', 'Língua Portuguesa', 'Gramática', 'Classes de palavras; Crase'),                                           // 8
  row('CPAEN 2025 (x)', 'Inglês', 'REFERÊNCIAS', 'MURPHY, R. Grammar in use'),                                                     // 9
]]]);
const editions = [edition('CPAEN 2023', 2023, 'CPAEN 2023'), edition('CPAEN 2024', 2024, 'CPAEN 2024'), edition('CPAEN 2025', 2025, 'CPAEN 2025')];
const tree = buildTree('Escola Naval', editions, files, buildVocab(new Map(), [...files.get('marinha.csv')!].map((r) => r.subtopico)));

test('árvore: uma matéria por sinônimo, tópico renomeado entre anos vira o atual com o nome antigo guardado, subtópico migra', () => {
  const subjects = tree.nodes.filter((n) => !n.topico).map((n) => n.materia);
  assert.deepEqual(subjects.sort(), ['Língua Portuguesa', 'Matemática']);
  const topics = tree.nodes.filter((n) => n.topico && !n.subtopico);
  assert.deepEqual(topics.map((n) => n.topico).sort(), ['Cálculo', 'Gramática', 'Álgebra']);
  const algebra = topics.find((n) => n.topico === 'Álgebra')!;
  assert.deepEqual(algebra.nomesAnteriores, ['Análise e Álgebra']);
  assert.deepEqual(algebra.edicoes, ['CPAEN 2023', 'CPAEN 2024', 'CPAEN 2025']);
  const derivadas = tree.nodes.find((n) => n.subtopico === 'Derivadas')!;
  assert.equal(derivadas.topico, 'Cálculo');                    // subtópico foi para o tópico atual que o contém
  assert.deepEqual(derivadas.edicoes, ['CPAEN 2023', 'CPAEN 2024', 'CPAEN 2025']);
  assert.equal(tree.nodes.filter((n) => n.subtopico === 'Pertinência').length, 1);  // "Pertinê ncia" limpo e unido
  assert.equal(tree.lineTopic.get('marinha.csv:2'), algebra.chave);
  assert.equal(tree.excluidas.length, 1);                        // referência bibliográfica não é nó
  assert.equal(tree.nodes.find((n) => n.subtopico === 'Crase')!.edicoes.length, 2);  // só a partir de 2024: marcado pelas edições
});

test('árvore: todo nó tem origem numa linha do edital e nenhum nome tem artefato', () => {
  const rows = files.get('marinha.csv')!;
  for (const node of tree.nodes) {
    assert.ok(node.origens.length, node.chave);
    for (const origin of node.origens) {
      const [file, line] = origin.split(':');
      assert.ok(files.has(file!) && rows[Number(line) - 2], origin);
    }
    assert.deepEqual(artifacts([node.materia, node.topico, node.subtopico].filter(Boolean).join(' '), new Set()), [], node.chave);
  }
});

const base = (over: Partial<BaseInput>): BaseInput => ({ id: 'q1', escola: 'Escola Naval', prova: 'P', edicao_edital: 'CPAEN 2024', materia_atual: 'Matemática',
  materia_proposta: 'Matemática', linha_edital_id: 'marinha.csv:4', decisao_topico: 'aceito', motivo: '', origem: 'banco', ...over });

test('mapeamento: tópico pela linha, subtópico só com concordância; fora do edital e soma por escola', () => {
  const ok = mapRow(base({}), tree, { qc: 'Matemática | Derivadas', banco: 'Derivadas' });
  assert.deepEqual([ok.topico, ok.subtopico, ok.estado_topico, ok.estado_subtopico], ['Cálculo', 'Derivadas', 'aceito', 'aceito']);
  const one = mapRow(base({ id: 'q2' }), tree, { banco: 'Derivadas' });
  assert.deepEqual([one.topico, one.estado_subtopico], ['Álgebra', 'pendente']);
  assert.match(one.motivo, /só uma fonte/);
  const model = mapRow(base({ id: 'q7' }), tree, { banco: 'Derivadas', modelo: 'MATEMATICA > CALCULO > DERIVADAS' });
  assert.deepEqual([model.topico, model.subtopico, model.estado_subtopico, model.fontes], ['Cálculo', 'Derivadas', 'aceito', 'subtópico: banco+modelo']);
  const clash = mapRow(base({ id: 'q3' }), tree, { qc: 'Funções reais', banco: 'Derivadas' });
  assert.match(clash.motivo, /fontes discordam/);
  const queue = mapRow(base({ id: 'q4', linha_edital_id: '', decisao_topico: 'revisao_humana', motivo: 'sem linha' }), tree, {}, { modelo: 'marinha.csv:6', banco: 'marinha.csv:4' });
  assert.deepEqual([queue.topico, queue.estado_topico], ['Álgebra', 'sugerido']);  // linhas diferentes, mesmo tópico canônico
  const out = mapRow(base({ id: 'q5', materia_proposta: '', materia_atual: 'História', linha_edital_id: '' }), tree, {});
  assert.equal(out.estado_materia, 'sem_materia');
  const pt = mapRow(base({ id: 'q6', materia_proposta: 'Português', linha_edital_id: 'marinha.csv:5' }), tree, {});
  assert.equal(pt.materia, 'Língua Portuguesa');
  assert.deepEqual(reconcile([ok, one, clash, queue, out, pt]), { total: 6, canonica: 5, fora_do_edital: 0, sem_materia: 1 });
  assert.equal(agree({ qc: 'Trigonometria' }, []).motivo, 'assunto das fontes não cabe num nó único');
  assert.equal(agree({ qc: 'x' }, []).motivo, 'sem fonte com assunto específico (QC/banco/modelo)');
});

// ---------- dados reais (só local; pulado sem os arquivos) ----------
const S = join(homedir(), 'OpenBot/Shared/Specs/militar-20261212');
const REAL = join(S, 'base-reclassificada-e4', 'arvore');
test('dados reais: árvores entregues sem matéria duplicada, nó sem origem, artefato ou soma divergente', { skip: !existsSync(join(REAL, 'resumo.json')) }, () => {
  const resumo = JSON.parse(readFileSync(join(REAL, 'resumo.json'), 'utf8')) as Record<string, { questoes: number; estadoMateria: Record<string, number>; artefatosRestantes: number }>;
  const program = new Map(['aeronautica.csv', 'marinha.csv', 'exercito.csv', 'ita.csv', 'marinha-exercito.csv'].map((f) => [f, table(readFileSync(join(S, f), 'utf8'))]));
  const baseRows = table(readFileSync(join(S, 'base-reclassificada-e4', 'base-reclassificada-proposta.csv'), 'utf8'));
  parseEditions(readFileSync(join(S, 'edicoes-edital-v8.csv'), 'utf8'));
  for (const [escola, r] of Object.entries(resumo).filter(([, value]) => !Array.isArray(value))) {
    const slug = fold(escola).toLowerCase().replace(/ /g, '-');
    const nodes = table(readFileSync(join(REAL, `arvore-${slug}.csv`), 'utf8'));
    const subjects = nodes.filter((n) => !n.topico).map((n) => n.materia!);
    assert.equal(new Set(subjects.map((s) => fold(s))).size, subjects.length, `${escola}: matéria duplicada por grafia`);
    const keys = subjects.filter((s) => !s.startsWith('Específica: ')).map((s) => editalSubjectKeys(s).join('+'));
    assert.equal(new Set(keys).size, keys.length, `${escola}: matéria duplicada por sinônimo`);
    for (const node of nodes) {
      assert.ok(node.origens, `${escola}: nó sem origem ${node.chave}`);
      for (const origin of node.origens!.split(' | ')) {
        const [file, line] = origin.split(':');
        assert.ok(program.get(basename(file!))?.[Number(line) - 2], `${escola}: origem inexistente ${origin}`);
      }
      assert.ok(!/\p{L}-\s\p{Ll}|\p{L} - \p{Ll}|Pertinê ncia|Comunicativ As/u.test(`${node.topico} ${node.subtopico}`), `${escola}: artefato em ${node.chave}`);
    }
    assert.equal(r.artefatosRestantes, 0, `${escola}: artefatos`);
    const total = baseRows.filter((b) => b.escola === escola).length;
    assert.equal(r.questoes, total, `${escola}: total`);
    assert.equal(Object.values(r.estadoMateria).reduce((a, b) => a + b, 0), total, `${escola}: soma por escola`);
    const mapping = table(readFileSync(join(REAL, `mapeamento-${slug}.csv`), 'utf8'));
    assert.equal(mapping.length, total, `${escola}: mapeamento por id`);
    assert.equal(new Set(mapping.map((m) => m.id)).size, total, `${escola}: id repetido`);
  }
});
