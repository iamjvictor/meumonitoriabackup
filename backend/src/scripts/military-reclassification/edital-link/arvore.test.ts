import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { agree, artifacts, DEFAULT_POLICY, inflectionOnly, subitemSignal, nameForKey, buildTree, longAlerts, pairKey, remapKey, DUPLICATE, matchDuplicates, questionSimilarity, buildVocab, canonicalSubject, cleanText, mapRow, reconcile, sameItem, similarAlerts, splitItems, titleCase, type BaseInput } from './arvore.js';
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

test('grafia parecida só une flexão; nome exibido segue a chave', () => {
  assert.equal(inflectionOnly('Transformação de Datum', 'Transformação de Datuns'), true);
  assert.equal(inflectionOnly('Perfil', 'Perfis'), true);
  assert.equal(inflectionOnly('Governo Jânio', 'Governo Jango'), false);
  assert.equal(inflectionOnly('Isótopos', 'Isótonos'), false);
  assert.equal(inflectionOnly('Conjunto dos números racionais', 'Conjunto dos números naturais'), false);
  assert.equal(sameItem('Governo Jânio', 'Governo Jango'), false);
  assert.equal(sameItem('Subconjunto', 'Subconjuntos'), true);
  const names = new Map([['Concordância nominal', 3], ['Concordância nominal e verbal', 1]]);
  assert.equal(nameForKey('CONCORDANCIA NOMINAL E VERBAL', names), 'Concordância nominal e verbal');
  assert.equal(nameForKey('OUTRA', names), 'Concordância nominal', 'sem nome da chave: o mais frequente');
  for (const node of tree.nodes) assert.equal(fold(node.subtopico || node.topico || node.materia), node.chave.split(' > ').at(-1), node.chave);
});

test('subitens com cabeçalho em minúscula viram itens; sinal de extração incompleta', () => {
  assert.deepEqual(splitItems('termometria: conceito de temperatura, escalas, calorimetria: conceito de calor, e termodinâmica: ciclo de Carnot.').map((i) => i.name),
    ['Termometria', 'Calorimetria', 'Termodinâmica']);
  assert.deepEqual(splitItems('Funções: domínio, imagem, gráfico').map((i) => i.name), ['Funções']);
  assert.equal(subitemSignal('a) termometria: x, b) calorimetria: y'), '2 marcadores a) b)');
  assert.equal(subitemSignal('termometria: x, calorimetria: y'), '2 cabeçalhos "nome:"');
  assert.equal(subitemSignal('Funções: domínio, imagem'), '');
});

test('mapeamento: tópico pela linha, subtópico só com concordância; fora do edital e soma por escola', () => {
  const ok = mapRow(base({}), tree, { qc: 'Matemática | Derivadas', banco: 'Derivadas' });
  assert.deepEqual([ok.topico, ok.subtopico, ok.estado_topico, ok.estado_subtopico], ['Cálculo', 'Derivadas', 'aceito', 'aceito']);
  const one = mapRow(base({ id: 'q2' }), tree, { banco: 'Derivadas' });
  assert.deepEqual([one.topico, one.estado_subtopico], ['Álgebra', 'pendente']);
  assert.match(one.motivo, /só uma fonte/);
  const model = mapRow(base({ id: 'q7' }), tree, { banco: 'Derivadas', modelo: 'MATEMATICA > CALCULO > DERIVADAS' });
  assert.deepEqual([model.topico, model.subtopico, model.estado_subtopico, model.fontes], ['Cálculo', 'Derivadas', 'aceito', 'subtópico: banco+modelo']);
  // Voto do modelo com confiança alta: aceito sozinho se for candidato do tópico; fora dos candidatos ou contra outra fonte, fica pendente.
  // Regra do QA 2: aceito sozinho só com ≥ 2 candidatos e em escola aprovada na medição cega (EEAR); senão, sugerido com motivo.
  const twoCands = { id: 'q8', edicao_edital: 'CPAEN 2025', linha_edital_id: 'marinha.csv:7' };
  const alone = mapRow(base({ ...twoCands, escola: 'EEAR' }), tree, { modelo: 'MATEMATICA > CALCULO > DERIVADAS' });
  assert.deepEqual([alone.subtopico, alone.estado_subtopico, alone.fontes], ['Derivadas', 'aceito', 'subtópico: modelo (confiança alta)']);
  const otherSchool = mapRow(base(twoCands), tree, { modelo: 'MATEMATICA > CALCULO > DERIVADAS' });
  assert.deepEqual([otherSchool.subtopico, otherSchool.estado_subtopico], ['Derivadas', 'sugerido']);
  assert.match(otherSchool.motivo, /escola sem aprovação na medição cega/);
  const oneCand = mapRow(base({ id: 'q11', escola: 'EEAR', edicao_edital: 'CPAEN 2023', materia_proposta: 'Português', linha_edital_id: 'marinha.csv:3' }), tree,
    { modelo: 'LINGUA PORTUGUESA > GRAMATICA > CLASSES DE PALAVRAS' });
  assert.deepEqual([oneCand.subtopico, oneCand.estado_subtopico], ['Classes de palavras', 'sugerido']);
  assert.match(oneCand.motivo, /com 1 candidato \(mínimo 2\)/);
  const withBank = mapRow(base({ id: 'q12', edicao_edital: 'CPAEN 2023', materia_proposta: 'Português', linha_edital_id: 'marinha.csv:3' }), tree,
    { banco: 'Classes de palavras', modelo: 'LINGUA PORTUGUESA > GRAMATICA > CLASSES DE PALAVRAS' });
  assert.equal(withBank.estado_subtopico, 'aceito', 'concordância com banco continua valendo');
  // Regra por escola (TL, medição v2): fora de EEAR/Escola Naval, até a concordância QC+banco vira sugerido; o tópico não muda.
  const ciaga = mapRow(base({ id: 'q13', escola: 'CIAGA' }), tree, { qc: 'Matemática | Derivadas', banco: 'Derivadas' });
  assert.deepEqual([ciaga.topico, ciaga.estado_topico, ciaga.subtopico, ciaga.estado_subtopico], [ok.topico, 'aceito', 'Derivadas', 'sugerido']);
  assert.match(ciaga.motivo, /sem aceite automático de subtópico/);
  const configured = mapRow(base({ id: 'q14', escola: 'CIAGA' }), tree, { qc: 'Matemática | Derivadas', banco: 'Derivadas' }, {},
    { ...DEFAULT_POLICY, auto: new Set(['CIAGA']) });
  assert.equal(configured.estado_subtopico, 'aceito', 'política configurável');
  assert.deepEqual([...DEFAULT_POLICY.auto].sort(), ['EEAR', 'Escola Naval']);
  const notCandidate = mapRow(base({ id: 'q9' }), tree, { modelo: 'MATEMATICA > CALCULO > INEXISTENTE' });
  assert.deepEqual([notCandidate.subtopico, notCandidate.estado_subtopico], ['', 'pendente']);
  const against = mapRow(base({ id: 'q10' }), tree, { qc: 'Funções reais', modelo: 'MATEMATICA > CALCULO > DERIVADAS' });
  assert.equal(against.estado_subtopico, 'pendente');
  assert.match(against.motivo, /fontes discordam/);
  const clash = mapRow(base({ id: 'q3' }), tree, { qc: 'Funções reais', banco: 'Derivadas' });
  assert.match(clash.motivo, /fontes discordam/);
  const queue = mapRow(base({ id: 'q4', linha_edital_id: '', decisao_topico: 'revisao_humana', motivo: 'sem linha' }), tree, {}, { modelo: 'marinha.csv:6', banco: 'marinha.csv:4' });
  assert.deepEqual([queue.topico, queue.estado_topico], ['Álgebra', 'sugerido']);  // linhas diferentes, mesmo tópico canônico
  const out = mapRow(base({ id: 'q5', materia_proposta: '', materia_atual: 'História', linha_edital_id: '' }), tree, {});
  assert.equal(out.estado_materia, 'sem_materia');
  const pt = mapRow(base({ id: 'q6', materia_proposta: 'Português', linha_edital_id: 'marinha.csv:5' }), tree, {});
  assert.equal(pt.materia, 'Língua Portuguesa');
  assert.deepEqual(reconcile([ok, one, clash, queue, out, pt]), { total: 6, canonica: 5, fora_do_edital: 0, sem_materia: 1, duplicata: 0 });
  assert.equal(agree({ qc: 'Trigonometria' }, []).motivo, 'assunto das fontes não cabe num nó único');
  assert.equal(agree({ qc: 'x' }, []).motivo, 'sem fonte com assunto específico (QC/banco/modelo)');
});

// ---------- correções do Tech Lead (escola-naval.md) ----------
test('limpeza: "no R²" não vira "nor²" e o detector pega notação colada, conjunção solta e número de página', () => {
  const v = new Set([...vocab, 'nor', 'geometria', 'analítica']);
  assert.equal(cleanText('Geometria analítica no R² e R³', v), 'Geometria analítica no R² e R³');
  assert.equal(cleanText('Geometria analítica no R 2 e R 3', v), 'Geometria analítica no R² e R³');
  assert.equal(cleanText('Vetores nor² e R³', v), 'Vetores no R² e R³');
  assert.ok(artifacts('Geometria analítica nor² e R³', new Set()).includes('notação colada (ex.: nor²)'));
  assert.ok(artifacts('E A Marinha', new Set()).includes('conjunção ou pontuação solta'));
  assert.ok(artifacts('Trabalho e empregos e', new Set()).includes('conjunção ou pontuação solta'));
  assert.ok(artifacts('Trabalho e empregos. 41', new Set()).includes('número de página'));
  assert.deepEqual(artifacts('Notação musical (notas - escala - pauta)', new Set()), []);   // separador de lista não é hifenização
  assert.equal(cleanText('Marcadores (By the way, in my opinion)', new Set([...vocab, 'bytheway', 'myopinion', 'opinion'])), 'Marcadores (By the way, in my opinion)');
});

test('itens: menor unidade com sentido, sem "E …" solto, sem nº de página, parênteses inteiros, seção seguinte fora', () => {
  const names = (text: string) => splitItems(text).map((item) => item.name);
  assert.deepEqual(names('Cotidiano; Trabalho e empregos, e A Marinha. 41'), ['Cotidiano', 'Trabalho e empregos', 'A Marinha']);
  assert.deepEqual(names('Inferência do significado; e identificação do caráter emocional'), ['Inferência do significado', 'Identificação do caráter emocional']);
  assert.deepEqual(names('E Conectivos; Ou Pronomes; E “so/too”'), ['Conectivos', 'Pronomes', '“so/too”']);
  assert.deepEqual(splitItems('Classificação em cinco Reinos (Monera, Protista, Fungi, Plantae e Animalia); Vírus'),
    [{ name: 'Classificação em cinco Reinos', desc: 'Monera, Protista, Fungi, Plantae e Animalia' }, { name: 'Vírus', desc: '' }]);  // parênteses inteiros viram descrição
  assert.deepEqual(names('Crase; Regência 2 ESPECIALIDADES 2.1 ADMINISTRAÇÃO – SAD Contabilidade; Orçamento'), ['Crase', 'Regência']);
  assert.deepEqual(names('Escalas maiores e menores, com sustenidos e'), ['Escalas maiores e menores, com sustenidos']);
  for (const name of names('Tempo livre; E A Marinha; , Viagens; Ou Moradia e')) assert.ok(!/^(E|Ou)\s|^[,;:]|\s(e|ou)$/u.test(name), name);
});

test('mesmo item entre anos: grafia, prefixo e palavras; itens diferentes ficam separados', () => {
  assert.ok(sameItem('Cotidiano', 'Quotidiano'));
  assert.ok(sameItem('Sentimentos, opiniões e experiências', 'Sentimentos pessoais, opiniões e experiências'));
  assert.ok(sameItem('Vetores no R² e R³', 'Vetores no R² e R³ adição de vetores, multiplicação por escalar'));
  assert.ok(!sameItem('Concordância (nominal e verbal)', 'Regência (nominal e verbal)'));
  assert.ok(!sameItem('Eletrostática', 'Eletrodinâmica'));
});

// fixture do Inglês da EN: nomes que mudam, item composto, tópico que some em 2018, tópico renomeado
const enRow = (edicao: string, materia: string, subtopico: string) => row(edicao, 'Inglês', materia, subtopico);
const enFiles = new Map([['marinha.csv', [
  enRow('CPAEN 2017 (x)', 'TÓPICOS', 'Quotidiano; Sentimentos pessoais, opiniões e experiências; Trabalho e empregos, e A Marinha'),                // 2
  enRow('CPAEN 2017 (x)', 'FUNÇÕES, NOÇÕES E TAREFAS COMUNICATIVAS', 'Pedir desculpas; Agradecer; Cumprimentar; Expressar opinião'),          // 3
  enRow('CPAEN 2017 (x)', 'LEITURA', 'Leitura de textos, inferência do significado de palavras, identificação da ideia principal e identificação do caráter emocional'), // 4
  enRow('CPAEN 2024 (x)', 'TÓPICOS', 'Cotidiano; Sentimentos, opiniões e experiências; Trabalho e empregos; A Marinha'),                         // 5
  enRow('CPAEN 2024 (x)', 'LEITURA', 'Inferência do significado de palavras; Identificação da ideia principal; Identificação do caráter emocional'), // 6
  enRow('CPAEN 2025 (x)', 'TÓPICOS', 'Cotidiano; Sentimentos, opiniões e experiências; Trabalho e empregos; A Marinha; Esporte; Esportes'),       // 7
  enRow('CPAEN 2025 (x)', 'LEITURA', 'Inferência do significado de palavras; Identificação da ideia principal; Identificação do caráter emocional'), // 8
]]]);
const enEditions = [edition('CPAEN 2017', 2017, 'CPAEN 2017'), edition('CPAEN 2024', 2024, 'CPAEN 2024'), edition('CPAEN 2025', 2025, 'CPAEN 2025')];
const enTree = buildTree('Escola Naval', enEditions, enFiles, buildVocab(new Map(), enFiles.get('marinha.csv')!.map((r) => r.subtopico)),
  [{ de: 'Tópicos', para: 'Temas de vocabulário' }]);
const sub = (topico: string) => enTree.nodes.filter((n) => n.subtopico && n.topico === topico);

test('árvore EN: une pelo conceito guardando nomes antigos, divide composto nas partes, recolhe histórico, tópico com nome útil', () => {
  const temas = enTree.nodes.find((n) => n.topico && !n.subtopico && n.topico === 'Temas de Vocabulário')!;
  assert.ok(temas, 'tópico "Tópicos" renomeado');
  assert.ok(temas.nomesAnteriores.some((name) => /^Tópicos/.test(name)));
  const names = sub('Temas de Vocabulário').map((n) => n.subtopico).sort();
  assert.deepEqual(names, ['A Marinha', 'Cotidiano', 'Esporte', 'Sentimentos, opiniões e experiências', 'Trabalho e empregos']);
  const cotidiano = sub('Temas de Vocabulário').find((n) => n.subtopico === 'Cotidiano')!;
  assert.deepEqual(cotidiano.nomesAnteriores, ['Quotidiano']);
  assert.deepEqual(cotidiano.edicoes, ['CPAEN 2017', 'CPAEN 2024', 'CPAEN 2025']);
  assert.ok(sub('Temas de Vocabulário').find((n) => n.subtopico === 'A Marinha')!.edicoes.includes('CPAEN 2017'));  // veio de "…, e A Marinha"
  // composto antigo da Leitura: partes herdam a edição e guardam o nome composto; o composto não vira nó
  const leitura = sub('Leitura');
  assert.ok(!leitura.some((n) => /,.*,/.test(n.subtopico)), 'item composto não fica como nó');
  for (const part of leitura.filter((n) => /Inferência|ideia principal|caráter/.test(n.subtopico))) {
    assert.ok(part.edicoes.includes('CPAEN 2017'), part.subtopico);
  }
  // Funções comunicativas (só 2017): histórico recolhido, fora da árvore atual
  const funcoes = enTree.nodes.filter((n) => /Funções, Noções/.test(n.topico));
  assert.ok(funcoes.length && funcoes.every((n) => n.historico));
  assert.ok(enTree.nodes.filter((n) => n.topico === 'Temas de Vocabulário').every((n) => !n.historico));
  for (const node of enTree.nodes.filter((n) => n.subtopico)) assert.ok(!/^(E|Ou)\s/u.test(node.subtopico), node.subtopico);
});

test('alerta: subtópicos muito parecidos no mesmo tópico aparecem para conferência', () => {
  const fixture = { ...enTree, nodes: [
    { ...enTree.nodes[0]!, materia: 'Física', topico: 'Mecânica', subtopico: '', chave: 'FISICA > MECANICA' },
    { ...enTree.nodes[0]!, materia: 'Física', topico: 'Mecânica', subtopico: 'Cinemática escalar', chave: 'FISICA > MECANICA > A' },
    { ...enTree.nodes[0]!, materia: 'Física', topico: 'Mecânica', subtopico: 'Cinemática angular', chave: 'FISICA > MECANICA > B' },
    { ...enTree.nodes[0]!, materia: 'Física', topico: 'Mecânica', subtopico: 'Hidrostática', chave: 'FISICA > MECANICA > C' },
  ] };
  const alerts = similarAlerts(fixture);
  assert.equal(alerts.length, 1);
  assert.deepEqual([alerts[0]!.a, alerts[0]!.b].sort(), ['Cinemática angular', 'Cinemática escalar']);
  assert.equal(similarAlerts(fixture, new Set([pairKey('Cinemática escalar', 'Cinemática angular')])).length, 0);  // par conferido não volta
});

test('itens: enumeração numa linha vira itens; "Nome (lista)" vira nome + descrição; 3 vírgulas ou menos fica', () => {
  const mec = splitItems('Introdução ao método científico na Física, conceitos básicos de cinemática, movimento uniforme, movimento uniformemente variado, movimentos circulares e leis de Kepler');
  assert.deepEqual(mec.map((i) => i.name), ['Introdução ao método científico na Física', 'Conceitos básicos de cinemática', 'Movimento uniforme', 'Movimento uniformemente variado', 'Movimentos circulares e leis de Kepler']);
  assert.deepEqual(splitItems('Da Reta (equação geral, equação reduzida, distância de um ponto a uma reta)'), [{ name: 'Da Reta', desc: 'equação geral, equação reduzida, distância de um ponto a uma reta' }]);
  assert.deepEqual(splitItems('Prismas, Pirâmides, Cilindro, Cone e Esfera (conceitos, cálculos de áreas e volumes)'),
    [{ name: 'Prismas, Pirâmides, Cilindro, Cone e Esfera', desc: 'conceitos, cálculos de áreas e volumes' }]);
  assert.deepEqual(splitItems('Orações condicionais (tipos 0, 1 e 2)').map((i) => i.name), ['Orações condicionais']);
  const morf = splitItems('Frase, oração e período, termos da oração, orações do período (desenvolvidas e reduzidas), sintaxe de regência (verbal e nominal), sintaxe de concordância (verbal e nominal) e sintaxe de colocação');
  assert.ok(morf.length >= 5 && morf.every((i) => i.name.length <= 120), JSON.stringify(morf.map((i) => i.name)));
});

// fixture CN/ESA: matéria agrupadora, tópico com nome da matéria e matéria combinada repartida
const cnRow = (edicao: string, disciplina: string, materia: string, subtopico: string) => ({ concurso: 'Escola Naval (CPAEN)', edicao, especialidade: 'Comum (todas)', disciplina, materia, topico: materia, subtopico });
const cnFiles = new Map([['marinha.csv', [
  cnRow('CPAEN 2023 (x)', 'Ciências', 'Física', 'Cinemática; Dinâmica'),                                   // 2
  cnRow('CPAEN 2023 (x)', 'Ciências', 'Biologia', 'Citologia; Genética'),                                  // 3
  cnRow('CPAEN 2023 (x)', 'Língua Inglesa', 'Inglês', 'Tempos verbais; Pronomes'),                         // 4
  cnRow('CPAEN 2023 (x)', 'História e Geografia do Brasil', 'A Era Vargas', 'O Estado Novo; Governo Provisório'), // 5
  cnRow('CPAEN 2023 (x)', 'História e Geografia do Brasil', 'O Espaço Natural', 'Clima; Relevo; Bacias hidrográficas'), // 6
  cnRow('CPAEN 2023 (x)', 'História e Geografia do Brasil', 'História e Geografia do Brasil', 'Urbanização brasileira; Período Regencial'), // 7
  cnRow('CPAEN 2025 (x)', 'Física', 'Mecânica', 'Cinemática; Dinâmica'),                                   // 8
  cnRow('CPAEN 2025 (x)', 'História', 'A Era Vargas', 'O Estado Novo; Governo Provisório'),               // 9
  cnRow('CPAEN 2025 (x)', 'Geografia', 'O Espaço Natural', 'Clima; Relevo'),                               // 10
]]]);
const cnTree = buildTree('Escola Naval', [edition('CPAEN 2023', 2023, 'CPAEN 2023'), edition('CPAEN 2025', 2025, 'CPAEN 2025')], cnFiles,
  buildVocab(new Map(), cnFiles.get('marinha.csv')!.map((r) => r.subtopico)));

test('estrutura: Biologia em Biologia (Ciências guardada), tópico com nome da matéria desce um nível, matéria combinada repartida', () => {
  const subjects = cnTree.nodes.filter((n) => !n.topico);
  assert.deepEqual(subjects.map((n) => n.materia).sort(), ['Biologia', 'Física', 'Geografia', 'História', 'Língua Inglesa']);
  assert.ok(subjects.find((n) => n.materia === 'Biologia')!.nomesAnteriores.includes('Ciências (agrupado no edital)'));
  assert.ok(cnTree.nodes.some((n) => n.materia === 'Biologia' && n.topico === 'Citologia' && !n.subtopico));
  assert.ok(cnTree.nodes.some((n) => n.materia === 'Língua Inglesa' && n.topico === 'Tempos Verbais'));
  assert.ok(!cnTree.nodes.some((n) => n.topico === 'Inglês' || n.topico === 'Língua Inglesa'));
  const vargas = cnTree.nodes.find((n) => n.topico === 'A Era Vargas' && !n.subtopico)!;
  assert.equal(vargas.materia, 'História');
  assert.ok(vargas.nomesAnteriores.some((a) => a.startsWith('História e Geografia do Brasil')));
  assert.equal(cnTree.nodes.find((n) => n.topico === 'O Espaço Natural' && !n.subtopico)!.materia, 'Geografia');
  assert.equal(cnTree.nodes.find((n) => n.topico === 'Urbanização Brasileira' && !n.subtopico)?.materia, 'Geografia');
  assert.equal(cnTree.nodes.find((n) => n.topico === 'Período Regencial' && !n.subtopico)?.materia, 'História');
  assert.ok(cnTree.reparticao.every((r) => r.criterio), 'repartição registra o motivo');
  assert.ok(!subjects.some((n) => /Geografia do Brasil|Ciências/.test(n.materia)));
  // questão com matéria combinada: a linha do edital escolhe; sem linha, a matéria do banco
  const byLine = mapRow(base({ id: 'h1', materia_proposta: 'História e Geografia do Brasil', linha_edital_id: 'marinha.csv:6', edicao_edital: 'CPAEN 2023' }), cnTree, {});
  assert.equal(byLine.materia, 'Geografia');
  const byBank = mapRow(base({ id: 'h2', materia_proposta: 'Ciências', materia_atual: 'Biologia', linha_edital_id: '', edicao_edital: 'CPAEN 2023' }), cnTree, {});
  assert.equal(byBank.materia, 'Biologia');
});

test('alerta: subtópico longo ou com mais de 3 vírgulas', () => {
  const node = { ...cnTree.nodes[0]!, topico: 'T', historico: false };
  const fixture = { ...cnTree, nodes: [{ ...node, subtopico: 'a, b, c, d, e', chave: 'X > T > A' }, { ...node, subtopico: 'x'.repeat(130), chave: 'X > T > B' }, { ...node, subtopico: 'Curto (a, b, c, d, e)', chave: 'X > T > C' }] };
  assert.deepEqual(longAlerts(fixture).map((a) => a.chave), ['X > T > A', 'X > T > B']);
});

test('conferência: remanejamento por linha, unir por decisão e subtópico longo mantido', () => {
  const files = new Map([['marinha.csv', [
    cnRow('CPAEN 2025 (x)', 'Ciências', 'Física', 'Cinemática; Citologia; Genética'),     // 2: Biologia extraída dentro de Física
    cnRow('CPAEN 2025 (x)', 'Matemática', 'Álgebra', 'Polinômios; Polinomios e equações'), // 3
  ]]]);
  const ed = [edition('CPAEN 2025', 2025, 'CPAEN 2025')];
  const vocab = buildVocab(new Map(), files.get('marinha.csv')!.map((r) => r.subtopico));
  const remap = new Map([[remapKey('marinha.csv:2', 'Física', 'Citologia'), { materia: 'Biologia', topico: 'Citologia' }],
    [remapKey('marinha.csv:2', 'Física', 'Genética'), { materia: 'Biologia', topico: 'Genética' }]]);
  const t = buildTree('Escola Naval', ed, files, vocab, [], new Map(), new Set([pairKey('Polinômios', 'Polinomios e equações')]), remap);
  assert.deepEqual(t.nodes.filter((n) => n.materia === 'Biologia' && n.topico && !n.subtopico).map((n) => n.topico).sort(), ['Citologia', 'Genética']);
  assert.ok(!t.nodes.some((n) => n.materia === 'Física' && /Citologia|Genética/.test(n.topico)));
  assert.equal(t.remanejados.length, 2);
  assert.equal(t.nodes.filter((n) => n.topico === 'Álgebra' && n.subtopico).length, 1);   // "unir" da conferência
  const long = { ...t, nodes: [{ ...t.nodes[0]!, subtopico: 'x'.repeat(130), chave: 'A > B > C', historico: false }] };
  assert.equal(longAlerts(long).length, 1);
  assert.equal(longAlerts(long, new Set([fold('x'.repeat(130))])).length, 0);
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
      assert.ok(!/\p{L}-\s\p{Ll}|Pertinê ncia|Comunicativ As|\p{L}{2,}r[²³]/u.test(`${node.topico} ${node.subtopico}`), `${escola}: artefato em ${node.chave}`);
      for (const name of [node.topico, node.subtopico].filter(Boolean)) {
        assert.ok(!/^(E|Ou)\s|^[,;:]|[,;]?\s(e|ou)$|[\p{L})]\.\s*\d{1,3}$/u.test(name!), `${escola}: conjunção/pontuação solta ou nº de página em "${node.chave}"`);
      }
    }
    assert.equal(r.artefatosRestantes, 0, `${escola}: artefatos`);
    for (const node of nodes.filter((n) => n.topico && !n.subtopico)) {
      assert.notEqual(editalSubjectKeys(node.topico!).join(), editalSubjectKeys(node.materia!).join(), `${escola}: tópico com o nome da matéria ${node.chave}`);
    }
    // prova reatribuída (origem-provas.csv, decisao=reatribuir): sai da escola catalogada e entra na de destino
    const moves = table(readFileSync(join(REAL, 'origem-provas.csv'), 'utf8')).filter((m) => /^reatribu/i.test(m.decisao ?? ''));
    const out = baseRows.filter((b) => moves.some((m) => m.prova === b.prova && m.escola_catalogada === escola && b.escola === escola)).length;
    const into = baseRows.filter((b) => moves.some((m) => m.prova === b.prova && m.escola_destino === escola && b.escola === m.escola_catalogada)).length;
    const total = baseRows.filter((b) => b.escola === escola).length - out + into;
    assert.equal(r.questoes, total, `${escola}: total`);
    assert.equal(Object.values(r.estadoMateria).reduce((a, b) => a + b, 0), total, `${escola}: soma por escola`);
    const mapping = table(readFileSync(join(REAL, `mapeamento-${slug}.csv`), 'utf8'));
    assert.equal(mapping.length, total, `${escola}: mapeamento por id`);
    assert.equal(new Set(mapping.map((m) => m.id)).size, total, `${escola}: id repetido`);
    for (const m of mapping.filter((row) => row.estado_materia === 'duplicata')) {
      assert.ok(mapping.some((row) => row.id === m.duplicata_de && row.estado_materia !== 'duplicata'), `${escola}: duplicata ${m.id} sem id canônico na escola`);
    }
  }
});

// enunciados só em memória; o teste mostra apenas ids
test('dados reais: nenhuma questão do CN 2020 aparece duas vezes depois da reatribuição', { skip: !existsSync(join(REAL, 'mapeamento-cn.csv')) || !existsSync(join(S, 'itens.jsonl')) }, () => {
  const all = table(readFileSync(join(REAL, 'mapeamento-cn.csv'), 'utf8'));
  assert.ok(all.some((row) => row.origem_reatribuida === 'sim'), 'reatribuição aplicada');
  const mapping = all.filter((row) => row.edicao === 'CPACN 2020' && row.estado_materia !== 'duplicata');
  const ids = new Set(mapping.map((row) => row.id));
  const texts = new Map<string, { enunciado: string; alternativas: string }>();
  for (const line of readFileSync(join(S, 'itens.jsonl'), 'utf8').split('\n')) {
    if (!line) continue;
    const item = JSON.parse(line) as { id: string; statement_text?: string; alternatives?: unknown };
    if (ids.has(item.id)) texts.set(item.id, { enunciado: item.statement_text ?? '', alternativas: JSON.stringify(item.alternatives ?? '') });
  }
  const list = [...texts];
  const repeated: string[] = [];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    if (questionSimilarity(list[i]![1], list[j]![1]) >= DUPLICATE) repeated.push(`${list[i]![0]} = ${list[j]![0]}`);
  }
  assert.deepEqual(repeated, []);
});

test('duplicata: mesma pergunta e alternativas casa; mesmo texto-base com outra pergunta não casa; cada existente casa uma vez', () => {
  const passage = 'Leia o texto a seguir sobre a navegação costeira e responda. '.repeat(20);
  const q = (pergunta: string, alts: string[]) => ({ enunciado: `${passage}${pergunta}`, alternativas: JSON.stringify(alts) });
  const a = q('Qual é a ideia principal do texto?', ['A', 'B', 'C', 'D', 'E'].map((x) => `alternativa ${x} da questão um`));
  const b = q('Qual é o sentido da palavra "rumo" no segundo parágrafo?', ['A', 'B', 'C', 'D', 'E'].map((x) => `opção ${x} sobre o sentido de rumo`));
  assert.ok(questionSimilarity(a, { ...a }) >= DUPLICATE);
  assert.ok(questionSimilarity(a, b) < 0.85);
  const match = matchDuplicates(new Map([['novo1', a], ['novo2', { ...a }]]), new Map([['cn1', a], ['cn2', b]]));
  assert.deepEqual([...match.keys()], ['novo1']);              // cn1 só serve de canônico para uma questão
  assert.equal(match.get('novo1')!.de, 'cn1');
});
