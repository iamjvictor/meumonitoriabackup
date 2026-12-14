import assert from 'node:assert/strict';
import test from 'node:test';
import { build, normalizationRows, parseEditions, parseTriage, titleSchoolDivergence, type BankItem } from './build.js';
import { conferProva, type ProgramRow, type StructureRow } from './counts.js';
import { linkProva, parseProva, type Edition } from './link.js';
import { canonicalBankSubject, mapToEdital } from './subjects.js';

const edition = (overrides: Partial<Edition>): Edition => ({
  family: 'CPACN', school: 'CN', edition: 'CPACN 2023', titleYear: 2023, applicationYear: 2023, yearEvidence: 'calendário',
  source: 'oficial', programFile: 'marinha.csv', programContest: 'Colégio Naval (CPACN)', programEdition: 'CPACN 2023',
  structureSchool: 'Colégio Naval', structureEdition: 'CPACN 2023', bankYear: null, bankYearEvidence: '', ...overrides,
});
const structure = (rows: Array<[string, string, string, number]>, edicao = 'CPACN 2023', escola = 'Colégio Naval'): StructureRow[] =>
  rows.map(([modalidade, dia, materia, n]) => ({ escola, edicao, modalidade_especialidade: modalidade, dia_fase: dia, materia, n_objetivas: n, n_discursivas: 0 }));
const prova = (examName: string, year: number, school: string) =>
  parseProva({ examName, year, board: 'Banca', institution: 'Instituição', school });

test('normalização de matérias é determinística e segue os exemplos da especificação', () => {
  assert.equal(canonicalBankSubject('Língua Portuguesa').key, 'PORTUGUES');
  assert.equal(mapToEdital('Língua Portuguesa', ['Português', 'Matemática']).target, 'Português');
  assert.equal(mapToEdital('Raciocínio Lógico', ['Português', 'Matemática']).target, 'Matemática');
  assert.equal(mapToEdital('Estatística', ['Matemática']).target, 'Matemática');
  const cn = ['Matemática', 'Inglês', 'Português', 'Estudos Sociais', 'Ciências'];
  for (const subject of ['Biologia', 'Química', 'Física']) assert.equal(mapToEdital(subject, cn).target, 'Ciências');
  for (const subject of ['História', 'Geografia']) assert.equal(mapToEdital(subject, cn).target, 'Estudos Sociais');
  assert.equal(mapToEdital('Física', ['Ciências (Física e Química)']).target, 'Ciências (Física e Química)');
  assert.equal(mapToEdital('Biologia', ['Ciências (Física e Química)']).target, null);
  assert.equal(mapToEdital('Física', ['Física', 'Ciências']).target, 'Física', 'correspondência direta antes da composta (ordem alfabética estável)');
  assert.equal(mapToEdital('Artes', ['Teoria Musical']).target, 'Teoria Musical');
  assert.equal(mapToEdital('Enfermagem', ['Conhecimentos Específicos de Enfermagem']).target, 'Conhecimentos Específicos de Enfermagem');
  assert.equal(mapToEdital('Engenharia Civil', ['Português', 'Específica da especialidade']).target, 'Específica da especialidade');
  assert.equal(mapToEdital('Língua Portuguesa', ['Português', 'Específica da especialidade']).target, 'Português');
  assert.equal(mapToEdital('Direito Civil', ['Português', 'Matemática']).target, null);
  for (let run = 0; run < 3; run++) {
    assert.deepEqual(mapToEdital('Geografia', [...cn].reverse()), mapToEdital('Geografia', cn), 'independe da ordem de entrada');
  }
});

test('família, especialidade e dia vêm do título e da escola da triagem', () => {
  const eags = prova('EEAR - Aeronáutica - Sargento da Aeronáutica - Área Enfermagem - 2019', 2019, 'EEAR');
  assert.equal(eags.family, 'EAGS');
  assert.equal(eags.familyRule, 'especialidade só existe no EAGS');
  assert.equal(prova('EEAR - Aeronáutica - EAGS - Sargento - Especialidade: Obras - 2021', 2021, 'EEAR').familyRule, 'título cita EAGS');
  assert.equal(prova('EEAR - Aeronáutica - Sargento - Especialidade: Controle de Tráfego Aéreo - 2020', 2020, 'EEAR').family, 'CFS');
  assert.equal(prova('EPCAR - EPCAR - Cadetes do Ar - 2018', 2018, 'EPCAR').family, 'CPCAR');
  assert.equal(prova('EPCAR - EPCAR - Oficial Aviador - 2018', 2018, 'EPCAR').family, 'CFOAV');
  const sergeant = prova('EPCAR - Aeronáutica - Sargento - 2020', 2020, 'EPCAR');
  assert.equal(sergeant.family, 'CFS', 'prova de sargento sob escola EPCAR: título prevalece');
  assert.match(sergeant.familyRule, /título cita sargento \(escola EPCAR\)/);
  assert.equal(prova('AFA - Aeronáutica - EAGS - Sargento - Especialidade: Obras - 2021', 2021, 'AFA').family, 'EAGS');
  assert.equal(prova('MAR - CFN - Sargentos Músicos do Corpo de Fuzileiros Navais - Curso de Formação - 2016', 2016, 'CFN').family, 'CFN-MUSICO');
  assert.equal(prova('SSPM - CN - Aluno do Colégio Naval 2º Dia - 2025', 2025, 'CN').day, 2);
  assert.equal(prova('SSPM - Escola Naval - Aspirante da Escola Naval - Prova 1 - 2024', 2024, 'Escola Naval').day, 1);
  assert.equal(prova('ESA - ESA - Sargento - Especialidade: Músico - 2024', 2024, 'ESA').specialty, 'Músico');
  assert.equal(prova('ESA - ESA - Sargento - Especialidade: Técnico em Enfermagem - 2011', 2011, 'ESA').specialty, 'Saúde');
  assert.throws(() => prova('Prova qualquer - 2020', 2020, 'Desconhecida'), /Escola sem regra/);
});

test('vínculo exige uma única edição pelas duas leituras do ano ou caderno conferido', () => {
  const marinha = [edition({}), edition({ edition: 'CPACN 2024', titleYear: 2024, applicationYear: 2024 })];
  const cn = prova('SSPM - CN - Aluno do Colégio Naval Dia 1 - 2023', 2023, 'CN');
  assert.equal(linkProva(cn, marinha).state, 'vinculado');
  assert.equal(linkProva({ ...cn, year: 2021 }, marinha).state, 'sem edital do ano');

  const ita = [
    edition({ family: 'ITA', school: 'ITA', edition: 'ITA 2022', titleYear: 2022, applicationYear: 2021 }),
    edition({ family: 'ITA', school: 'ITA', edition: 'ITA 2025', titleYear: 2025, applicationYear: 2024 }),
  ];
  const itaProva = prova('ITA - ITA - Engenheiro - 2022', 2022, 'ITA');
  const ambiguous = linkProva(itaProva, ita);
  assert.equal(ambiguous.state, 'ambíguo', 'ano do título e aplicação divergem');
  assert.ok(ambiguous.candidates.some((name) => name.includes('não obtida')));
  assert.equal(linkProva({ ...itaProva, year: 2024 }, ita).state, 'ambíguo');
  assert.equal(linkProva({ ...itaProva, year: 2019 }, ita).state, 'sem edital do ano');

  const itaRule = ita.map((item) => ({ ...item, bankYear: 'aplicacao' as const, bankYearEvidence: 'Vestibular N aplicado em N-1' }));
  const byRule = linkProva({ ...itaProva, year: 2021 }, itaRule);
  assert.equal(byRule.state, 'vinculado');
  assert.equal(byRule.edition?.edition, 'ITA 2022');
  assert.match(byRule.criterion, /aplicação/);
  assert.equal(linkProva({ ...itaProva, year: 2022 }, itaRule).state, 'sem edital do ano', 'ITA 2023 não obtido');
  assert.throws(() => linkProva(itaProva, [itaRule[0]!, { ...itaRule[1]!, bankYear: 'titulo' }]), /convenções/);

  const eags = [
    edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS 2022', titleYear: 2022, applicationYear: 2021 }),
    edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS 2023', titleYear: 2023, applicationYear: 2022 }),
  ];
  const eagsProva = prova('DIRENS - EEAR - EAGS - Sargento - Especialidade: Obras - 2022', 2022, 'EEAR');
  assert.equal(linkProva(eagsProva, eags).state, 'ambíguo');
  const byCaderno = linkProva(eagsProva, eags, [['EAGS 2023'], ['EAGS 2023'], ['EAGS 2023'], []]);
  assert.equal(byCaderno.state, 'vinculado');
  assert.equal(byCaderno.edition?.edition, 'EAGS 2023');
  const mixed = linkProva(eagsProva, eags, [['EAGS 2022'], ['EAGS 2023'], ['EAGS 2023']]);
  assert.equal(mixed.state, 'ambíguo', 'sem edição dominante');
  assert.match(mixed.criterion, /^mistura de edições/);
  assert.match(linkProva(eagsProva, eags, [['EAGS 2023'], ['EAGS 2023']]).criterion, /^poucos itens casados/);
  assert.equal(linkProva(eagsProva, eags, [['EAGS 2023']]).state, 'ambíguo', 'um item só não basta');
  const lowCoverage = linkProva(eagsProva, eags, [...Array.from({ length: 4 }, () => ['EAGS 2023']), ...Array.from({ length: 6 }, () => [])]);
  assert.equal(lowCoverage.state, 'ambíguo', 'menos de 50% da prova casada pode ser prova misturada');
  assert.match(lowCoverage.criterion, /4 de 10 itens da prova/);
  assert.match(lowCoverage.criterion, /^cobertura baixa: casados concentrados em EAGS 2023/, 'motivo é cobertura, não mistura');
  const reused = linkProva(eagsProva, eags, [...Array.from({ length: 19 }, () => ['EAGS 2023']), ['EAGS 2022']]);
  assert.equal(reused.edition?.edition, 'EAGS 2023', 'questão repetida de outra edição não impede o vínculo');
  assert.match(reused.criterion, /19 de 20.*1 repetidos/);
  assert.equal(linkProva(eagsProva, eags, [['EAGS 2030'], ['EAGS 2030'], ['EAGS 2030']]).state, 'ambíguo', 'caderno de edição não obtida não vincula');
});

test('conferência por matéria: bate, faltam, sobram, fora do edital, sem edital e estados sem quantidade', () => {
  const cnEdition = edition({});
  const rows = structure([
    ['Comum (todas)', '1º dia', 'Matemática', 20], ['Comum (todas)', '1º dia', 'Inglês', 20],
    ['Comum (todas)', '2º dia', 'Português', 20], ['Comum (todas)', '2º dia', 'Ciências', 18],
  ]);
  const dayTwo = prova('SSPM - CN - Aluno do Colégio Naval Dia 2 - 2023', 2023, 'CN');
  const link = linkProva(dayTwo, [cnEdition]);
  const bank = new Map([['Língua Portuguesa', 21], ['Biologia', 5], ['Física', 6], ['Química', 6], ['Direito Civil', 1]]);
  const result = conferProva(dayTwo, link, bank, rows, []);
  const by = (subject: string) => result.find((row) => row.editalSubject === subject || row.bankSubject === subject)!;
  assert.equal(by('Português').state, 'sobram 1');
  assert.equal(by('Ciências').state, 'faltam 1');
  assert.equal(by('Ciências').bank, 17);
  assert.equal(by('Direito Civil').state, 'matéria fora do edital');
  assert.equal(result.some((row) => row.editalSubject === 'Matemática'), false, 'só matérias do dia da prova');
  assert.equal(result.reduce((sum, row) => sum + row.bank, 0), 39, 'soma preserva o banco');

  const dayOne = prova('SSPM - CN - Aluno do Colégio Naval Dia 1 - 2023', 2023, 'CN');
  const exact = conferProva(dayOne, linkProva(dayOne, [cnEdition]), new Map([['Matemática', 20]]), rows, []);
  assert.deepEqual(exact.map((row) => [row.editalSubject, row.state]), [['Inglês', 'lacuna de cadastro'], ['Matemática', 'bate']]);
  const short = conferProva(dayOne, linkProva(dayOne, [cnEdition]), new Map([['Matemática', 18], ['Língua Inglesa', 20]]), rows, []);
  assert.deepEqual(short.map((row) => row.state), ['bate', 'faltam 2']);
  const noProgram = conferProva(dayOne, linkProva(dayOne, [edition({ programFile: '', structureSchool: '' })]), new Map([['Matemática', 3]]), [], []);
  assert.deepEqual(noProgram.map((row) => row.state), ['estrutura pendente'], 'edital sem programa não gera matéria fora do edital');

  const missing = conferProva({ ...dayOne, year: 2019 }, linkProva({ ...dayOne, year: 2019 }, [cnEdition]), new Map([['Matemática', 3]]), rows, []);
  assert.deepEqual(missing.map((row) => row.state), ['sem edital']);

  const program: ProgramRow[] = [{ file: 'marinha.csv', concurso: 'Colégio Naval (CPACN)', edicao: 'CPACN 2023 (edital oficial)', especialidade: 'Comum (todas)', disciplina: 'Matemática' }];
  const pending = conferProva(dayOne, linkProva(dayOne, [cnEdition]), new Map([['Matemática', 3]]), [], program);
  assert.deepEqual(pending.map((row) => row.state), ['estrutura pendente']);

  const eagsEdition = edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS 2023', titleYear: 2023, applicationYear: 2022, programFile: 'aeronautica.csv',
    programContest: 'EEAR - EAGS', programEdition: 'EAGS 2023', structureSchool: '', structureEdition: '' });
  const eagsProgram: ProgramRow[] = [
    { file: 'aeronautica.csv', concurso: 'EEAR - EAGS', edicao: 'EAGS 2023 (x)', especialidade: 'Comum (todas)', disciplina: 'Português' },
    { file: 'aeronautica.csv', concurso: 'EEAR - EAGS', edicao: 'EAGS 2023 (x)', especialidade: 'OBRAS – SOB', disciplina: 'Específica da especialidade' },
    { file: 'aeronautica.csv', concurso: 'EEAR - EAGS', edicao: 'EAGS 2023 (x)', especialidade: 'RADIOLOGIA - SRD', disciplina: 'Radiologia' },
  ];
  const obras = prova('DIRENS - EEAR - EAGS - Sargento - Especialidade: Obras - 2022', 2022, 'EEAR');
  const eagsRows = conferProva(obras, linkProva(obras, [eagsEdition], [['EAGS 2023'], ['EAGS 2023'], ['EAGS 2023']]),
    new Map([['Língua Portuguesa', 20], ['Engenharia Civil', 40]]), [], eagsProgram);
  assert.deepEqual(eagsRows.map((row) => [row.editalSubject, row.state]),
    [['Específica da especialidade', 'específica de especialidade'], ['Português', 'edital não define quantidade']]);

  const eearStructure: StructureRow[] = [
    { escola: 'EEAR', edicao: 'EAGS 2024 (IE)', modalidade_especialidade: 'Estágio (EAGS)', dia_fase: 'Prova escrita', materia: 'Língua Portuguesa', n_objetivas: null, n_discursivas: 0 },
    { escola: 'EEAR', edicao: 'EAGS 2024 (IE)', modalidade_especialidade: 'Estágio (EAGS)', dia_fase: 'Prova escrita', materia: 'Conhecimentos Especializados', n_objetivas: null, n_discursivas: 0 },
  ];
  const eags2024 = edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS 2024', titleYear: 2024, applicationYear: null, structureSchool: 'EEAR', structureEdition: 'EAGS 2024' });
  const obras2024 = { ...obras, year: 2024 };
  const unquantified = conferProva(obras2024, linkProva(obras2024, [eags2024], [['EAGS 2024'], ['EAGS 2024'], ['EAGS 2024']]),
    new Map([['Língua Portuguesa', 2], ['Engenharia Civil', 3]]), eearStructure, []);
  assert.deepEqual(unquantified.map((row) => [row.editalSubject, row.expected, row.state, row.source]), [
    ['Conhecimentos Especializados', null, 'específica de especialidade', 'estrutura'],
    ['Língua Portuguesa', null, 'edital não define quantidade', 'estrutura'],
  ]);
});

test('triagem aceita observação com hipótese e o build reconcilia com o banco', () => {
  const triage = [
    'instituição;sigla atual;sigla proposta;nº de questões;anos;matérias;observação;triagem',
    'Colégio Naval;CN;;2;2023;Matemática;Prova: SSPM - CN - Aluno do Colégio Naval Dia 1 - 2023 | banca: SSPM;-',
    'Escola Naval;;Escola Naval;1;2016;Física;Prova: ComDN - Escola Naval - Prova 1 - 2016 | banca: MD | hipótese, a confirmar;-',
  ].join('\n');
  const schools = parseTriage(triage);
  assert.equal(schools.get('ComDN - Escola Naval - Prova 1 - 2016\u0000MD'), 'Escola Naval');
  const items: BankItem[] = [
    { id: 'a', exam_name: 'SSPM - CN - Aluno do Colégio Naval Dia 1 - 2023', exam_year: 2023, board: 'SSPM', institution: 'CN', subject: 'Matemática' },
    { id: 'b', exam_name: 'SSPM - CN - Aluno do Colégio Naval Dia 1 - 2023', exam_year: 2023, board: 'SSPM', institution: 'CN', subject: 'Raciocínio Lógico' },
    { id: 'c', exam_name: 'ComDN - Escola Naval - Prova 1 - 2016', exam_year: 2016, board: 'MD', institution: 'EN', subject: 'Física' },
  ];
  const rows = structure([['Comum (todas)', '1º dia', 'Matemática', 2]]);
  const result = build(items, schools, [edition({})], rows, [], new Map<string, string[]>());
  assert.deepEqual(result.provas.map(({ link }) => link.state).sort(), ['sem edital do ano', 'vinculado']);
  assert.equal(result.counts.find((row) => row.editalSubject === 'Matemática')?.state, 'bate');
  const normalization = normalizationRows(result);
  assert.equal(normalization.reduce((sum, row) => sum + row.count, 0), 3);
  assert.equal(normalization.find((row) => row.bankSubject === 'Raciocínio Lógico')?.editalSubject, 'Matemática');
  assert.throws(() => build([{ ...items[0]!, board: 'Outra' }], schools, [], [], [], new Map()), /sem escola na triagem/);
});

test('catálogo de edições rejeita duplicata, ano inválido e fonte desconhecida', () => {
  const header = 'familia;escola;edicao;ano_titulo;ano_aplicacao;evidencia_ano;fonte;programa_arquivo;programa_concurso;programa_edicao;estrutura_escola;estrutura_edicao';
  const row = 'CPACN;CN;CPACN 2023;2023;2023;calendário;oficial;marinha.csv;CN;CPACN 2023;Colégio Naval;CPACN 2023';
  assert.equal(parseEditions(`${header}\n${row}`)[0]?.applicationYear, 2023);
  assert.throws(() => parseEditions(`${header}\n${row}\n${row}`), /duplicada/);
  assert.throws(() => parseEditions(`${header}\n${row.replace(';2023;2023;', ';23;2023;')}`), /ano_titulo inválido/);
  assert.throws(() => parseEditions(`${header}\n${row.replace('oficial', 'blog')}`), /Fonte inválida/);
  const withConvention = parseEditions(`${header};ano_banco;evidencia_ano_banco\n${row};aplicacao;regra do edital`);
  assert.equal(withConvention[0]?.bankYear, 'aplicacao');
  assert.throws(() => parseEditions(`${header};ano_banco;evidencia_ano_banco\n${row};talvez;x`), /ano_banco inválido/);
});

test('partes do mesmo concurso e ano são conferidas juntas; prova sem dia vira parte sem dia', () => {
  const name = (suffix: string) => `SSPM - CN - Aluno do Colégio Naval${suffix} - 2023`;
  const triage = ['instituição;sigla atual;sigla proposta;nº de questões;anos;matérias;observação;triagem',
    ...[' Dia 1', ' Dia 2', ''].map((suffix) => `CN;CN;;1;2023;x;Prova: ${name(suffix)} | banca: SSPM;-`)].join('\n');
  const item = (id: string, suffix: string, subject: string): BankItem =>
    ({ id, exam_name: name(suffix), exam_year: 2023, board: 'SSPM', institution: 'CN', subject });
  const items = [
    ...Array.from({ length: 15 }, (_, i) => item(`m${i}`, ' Dia 1', 'Matemática')),
    ...Array.from({ length: 5 }, (_, i) => item(`x${i}`, '', 'Matemática')),
    ...Array.from({ length: 12 }, (_, i) => item(`e${i}`, ' Dia 2', i % 2 ? 'História' : 'Geografia')),
    item('s', '', 'Estatística'),
  ];
  const rows = structure([
    ['Comum (todas)', '1º dia', 'Matemática', 21], ['Comum (todas)', '2º dia', 'Estudos Sociais', 12],
  ]);
  const result = build(items, parseTriage(triage), [edition({})], rows, [], new Map());
  assert.deepEqual(result.provas.map(({ part }) => part).sort(), ['dia 1', 'dia 2', 'parte sem dia']);
  assert.deepEqual(result.counts.map((row) => [row.editalSubject, row.bank, row.state]),
    [['Estudos Sociais', 12, 'bate'], ['Matemática', 21, 'bate']], 'Estatística entra em Matemática e as 3 partes somam');
  assert.equal(new Set(result.provas.map(({ unit }) => unit)).size, 1);
});

test('estados e normalizações pouco exercitados nos dados reais', () => {
  const esa = edition({ family: 'CFGS', school: 'ESA', edition: 'CA 2026', titleYear: 2026, applicationYear: 2026,
    structureSchool: 'ESA', structureEdition: 'CFGS 2027' });
  const music = structure([
    ['Área Músico', 'Exame intelectual', 'Teoria Musical', 12], ['Área Músico', 'Exame intelectual', 'Matemática', 10],
    ['Área Geral', 'Exame intelectual', 'Matemática', 14],
  ], 'CFGS 2027 (CA 2026)', 'ESA');
  const musician = prova('ESA - ESA - Sargento - Especialidade: Músico - 2026', 2026, 'ESA');
  const rows = conferProva(musician, linkProva(musician, [esa]), new Map([['Artes', 12], ['Raciocínio Lógico', 4], ['Matemática', 6], ['Direito Penal', 2]]), music, []);
  assert.deepEqual(rows.map((row) => [row.bankSubject, row.editalSubject, row.bank, row.expected, row.state]), [
    ['Direito Penal', null, 2, null, 'matéria fora do edital'],
    ['Matemática + Raciocínio Lógico', 'Matemática', 10, 10, 'bate'],
    ['Artes', 'Teoria Musical', 12, 12, 'bate'],
  ], 'área Músico não soma a Matemática da área Geral');
});

test('caderno oficial com quantidade prevalece sobre a IE sem quantidade; Suprimento é CFS', () => {
  const cfs = edition({ family: 'CFS', school: 'EEAR', edition: 'CFS 2/2021', titleYear: 2021, applicationYear: 2020,
    structureSchool: 'EEAR', structureEdition: 'CFS 2/2021' });
  const rows: StructureRow[] = [
    { escola: 'EEAR', edicao: 'CFS 2/2021 (IE oficial)', modalidade_especialidade: 'Sargento (CFS)', dia_fase: 'Prova escrita', materia: 'Física', n_objetivas: null, n_discursivas: 0 },
    { escola: 'EEAR', edicao: 'CFS 2/2021 (caderno oficial cód. 41)', modalidade_especialidade: 'Sargento (CFS)', dia_fase: 'Prova escrita', materia: 'Física', n_objetivas: 24, n_discursivas: 0 },
  ];
  const sargento = prova('EEAR - Aeronáutica - Sargento - Área: Aeronavegantes/Não-Aeronavegantes - 2020', 2020, 'EEAR');
  const result = conferProva(sargento, linkProva(sargento, [cfs], [['CFS 2/2021'], ['CFS 2/2021'], ['CFS 2/2021']]), new Map([['Física', 23]]), rows, []);
  assert.deepEqual(result.map((row) => [row.expected, row.state]), [[24, 'faltam 1']]);
  assert.equal(prova('EEAR - Aeronáutica - Sargento - Especialidade: Suprimento - 2017', 2017, 'EEAR').family, 'CFS');
  assert.equal(titleSchoolDivergence('EPCAR - Aeronáutica - Aspirante Oficial Intendente - 2021', 'AFA'), 'título começa com EPCAR; triagem indica AFA');
  assert.equal(titleSchoolDivergence('DIRENS - Aeronáutica - AFA - Oficial Aviador - 2022', 'AFA'), null);
});

test('EAGS: usa só o caderno da especialidade da prova; sem caderno da área volta à IE', () => {
  const eags = edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS 2021', titleYear: 2021, applicationYear: 2020,
    structureSchool: 'EEAR', structureEdition: 'EAGS 2021' });
  const row = (edicao: string, modalidade: string, materia: string, n: number | null): StructureRow =>
    ({ escola: 'EEAR', edicao, modalidade_especialidade: modalidade, dia_fase: 'Prova escrita', materia, n_objetivas: n, n_discursivas: 0 });
  const rows = [
    row('EAGS 2021 (IE oficial)', 'Estágio (EAGS)', 'Língua Portuguesa', null),
    row('EAGS 2021 (IE oficial)', 'Estágio (EAGS)', 'Conhecimentos Especializados', null),
    row('EAGS 2021 (caderno cód. 26)', 'Estágio (EAGS)', 'Língua Portuguesa', 40),
    row('EAGS 2021 (caderno cód. 26)', 'Estágio (EAGS) – Pavimentação', 'Específica da especialidade', 60),
    row('EAGS 2021 (caderno cód. 86)', 'Estágio (EAGS)', 'Língua Portuguesa', 40),
    row('EAGS 2021 (caderno cód. 86)', 'Estágio (EAGS) – Administração', 'Específica da especialidade', 60),
  ];
  const adm = prova('EEAR - Aeronáutica - EAGS - Sargento da Aeronáutica - Especialidade: Administração - 2021', 2021, 'EEAR');
  const admRows = conferProva(adm, linkProva(adm, [eags], [['EAGS 2021'], ['EAGS 2021'], ['EAGS 2021']]), new Map([['Língua Portuguesa', 40], ['Contabilidade Geral', 58]]), rows, []);
  assert.deepEqual(admRows.map((r) => [r.editalSubject, r.bank, r.expected, r.state]),
    [['Específica da especialidade', 58, 60, 'faltam 2'], ['Língua Portuguesa', 40, 40, 'bate']]);
  const obras = prova('EEAR - Aeronáutica - EAGS - Sargento da Aeronáutica - Especialidade: Obras - 2021', 2021, 'EEAR');
  const obrasRows = conferProva(obras, linkProva(obras, [eags], [['EAGS 2021'], ['EAGS 2021'], ['EAGS 2021']]), new Map([['Língua Portuguesa', 10], ['Engenharia Civil', 50]]), rows, []);
  assert.deepEqual(obrasRows.map((r) => [r.editalSubject, r.expected, r.state]),
    [['Conhecimentos Especializados', null, 'específica de especialidade'], ['Língua Portuguesa', null, 'edital não define quantidade']]);
});

test('confronto por item: sequências de 8 palavras, edição pelo cabeçalho e limiar de 60%', async () => {
  const { bookletEdition, matchItem, shingles } = await import('./caderno-match.js');
  assert.equal(bookletEdition('EXAME DE ADMISSÃO ... CFS 2/2021 *** AERONAVEGANTES'), 'CFS 2/2021');
  assert.equal(bookletEdition('ESTÁGIO DE ADAPTAÇÃO EAGS 2022 CÓDIGO 29'), 'EAGS 2022');
  assert.equal(bookletEdition('texto sem cabeçalho'), null);
  assert.equal(bookletEdition('EXAME DE ADMISSÃO AO CFS-B 1/2016 ***'), 'CFS-B 1/2016');
  assert.equal(bookletEdition('EXAME DE ADMISSÃO AO CFS-B / 2017 ***'), 'CFS-B 2017');
  assert.equal(bookletEdition('EXAME DE ADMISSÃO AO EAGS B - 1-2/2016 *** ADMINISTRAÇÃO'), 'EAGS-B 1-2/2016');
  assert.equal(bookletEdition('(EA EAGS-B 1-2/2016) PROVAS DE LÍNGUA PORTUGUESA'), 'EAGS-B 1-2/2016');
  assert.equal(bookletEdition('EXAME DE ADMISSÃO AO EAGS-ME-B 2016 *** ELETRÔNICA'), 'EAGS-ME-B 2016');
  assert.equal(bookletEdition('EXAME DE ADMISSÃO AO EAGS-B 2017 GABARITO OFICIAL'), 'EAGS-B 2017');
  assert.equal(bookletEdition('EXAME DE ADMISSÃO AO CFS *** BCT', 'CFS_1_2022__prova_cod_05.txt'), 'CFS 1/2022', 'sem edição no cabeçalho: pasta da lista oficial');
  assert.equal(bookletEdition('sem cabeçalho', 'CFS_B_2017__gab_cod_13.txt'), 'CFS-B 2017');
  assert.equal(bookletEdition('sem cabeçalho', 'EAGS_2018__gab_cod_1.txt'), 'EAGS 2018');
  assert.throws(() => bookletEdition('AO CFS 2/2018 ***', 'CFS_1_2018__x.txt'), /cabeçalho CFS 2\/2018 ≠ pasta CFS 1\/2018/);
  const text = 'Uma frase sintética com muitas palavras para formar várias sequências distintas de oito termos cada uma no caderno de teste';
  const booklet = { name: 'cad', edition: 'CFS 2/2021', shingles: shingles(`cabeçalho ${text} rodapé`) };
  assert.deepEqual(matchItem(text, [booklet]), { status: 'casado', booklets: ['cad'] });
  assert.equal(matchItem('Texto curto demais', [booklet]).status, 'curto');
  assert.equal(matchItem('Outra frase sintética completamente diferente que não aparece em lugar nenhum do caderno de teste aqui', [booklet]).status, 'sem caderno');
  assert.equal(matchItem(text.toUpperCase().normalize('NFD').replace(/\p{M}/gu, ''), [booklet]).status, 'casado', 'ignora acento e caixa');
});

test('CFS é prova comum: partes por especialidade da mesma edição são conferidas juntas', () => {
  // BCT tem caderno próprio (inglês intermediário) e é conferido à parte; as demais especialidades somam.
  const names = ['EEAR - Sargento - Especialidade: Guarda e Segurança - 2019', 'EEAR - Sargento - Área: Aeronavegantes/Não-Aeronavegantes - 2019'];
  const triage = ['instituição;sigla atual;sigla proposta;nº de questões;anos;matérias;observação;triagem',
    ...names.map((name) => `EEAR;EEAR;;1;2019;x;Prova: ${name} | banca: DIRENS;-`)].join('\n');
  const items: BankItem[] = names.flatMap((name, n) => Array.from({ length: 4 }, (_, i) =>
    ({ id: `${n}-${i}`, exam_name: name, exam_year: 2019, board: 'DIRENS', institution: 'EEAR', subject: 'Física' })));
  const cfs = edition({ family: 'CFS', school: 'EEAR', edition: 'CFS 2/2020', titleYear: 2020, applicationYear: 2019,
    structureSchool: 'EEAR', structureEdition: 'CFS 2/2020' });
  const rows: StructureRow[] = [{ escola: 'EEAR', edicao: 'CFS 2/2020 (caderno)', modalidade_especialidade: 'Sargento (CFS)', dia_fase: 'Prova escrita', materia: 'Física', n_objetivas: 8, n_discursivas: 0 }];
  const caderno = new Map(items.map((item) => [item.id, ['CFS 2/2020']]));
  const result = build(items, parseTriage(triage), [cfs], rows, [], caderno);
  assert.deepEqual(result.counts.map((row) => [row.editalSubject, row.bank, row.state]), [['Física', 8, 'bate']]);
  const bct: BankItem[] = Array.from({ length: 8 }, (_, i) => ({ id: `bct-${i}`, exam_name: 'EEAR - Sargento - Especialidade: Controle de Tráfego Aéreo - 2019',
    exam_year: 2019, board: 'DIRENS', institution: 'EEAR', subject: 'Física' }));
  const triage2 = `${triage}\nEEAR;EEAR;;1;2019;x;Prova: ${bct[0]!.exam_name} | banca: DIRENS;-`;
  const both = build([...items, ...bct], parseTriage(triage2), [cfs], rows, [], new Map([...caderno, ...bct.map((item) => [item.id, ['CFS 2/2020']] as [string, string[]])]));
  assert.deepEqual(both.counts.map((row) => [row.editalSubject, row.bank, row.state]).sort(), [['Física', 8, 'bate'], ['Física', 8, 'bate']], 'BCT é unidade própria');
});

test('unidade vinculada confere questões distintas: a mesma questão em duas provas do banco conta uma vez', () => {
  const names = ['DIRENS - EEAR - Sargento - Especialidade: Topografia - 2021', 'EEAR - EAGS - Sargento - Especialidade: Topografia - 2021'];
  const triage = ['instituição;sigla atual;sigla proposta;nº de questões;anos;matérias;observação;triagem',
    ...names.map((name) => `EEAR;EEAR;;1;2021;x;Prova: ${name} | banca: DIRENS;-`)].join('\n');
  const text = (n: number) => `Enunciado sintético número ${n} de topografia usado apenas para testar a contagem de questões distintas na unidade`;
  const alts = (n: number) => ['A', 'B', 'C', 'D'].map((letter) => `opção ${letter} ${n}`);
  // 10 questões na primeira prova; a segunda repete 8 delas e traz 2 novas → 12 distintas.
  const items: BankItem[] = [
    ...Array.from({ length: 10 }, (_, i) => ({ id: `a${String(i).padStart(2, '0')}`, exam_name: names[0]!, exam_year: 2021, board: 'DIRENS',
      institution: 'EEAR', subject: 'Topografia', statement_text: text(i), alternatives: alts(i) })),
    ...Array.from({ length: 10 }, (_, i) => ({ id: `b${String(i).padStart(2, '0')}`, exam_name: names[1]!, exam_year: 2021, board: 'DIRENS',
      institution: 'EEAR', subject: 'Topografia', statement_text: text(i < 8 ? i : 100 + i), alternatives: alts(i < 8 ? i : 100 + i) })),
  ];
  const eags = edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS 2022', titleYear: 2022, applicationYear: 2021,
    structureSchool: 'EEAR', structureEdition: 'EAGS 2022' });
  const rows: StructureRow[] = [{ escola: 'EEAR', edicao: 'EAGS 2022 (caderno)', modalidade_especialidade: 'Estágio (EAGS) – Topografia',
    dia_fase: 'Prova escrita', materia: 'Específica da especialidade', n_objetivas: 12, n_discursivas: 0 }];
  const result = build(items, parseTriage(triage), [eags], rows, [], new Map(items.map((item) => [item.id, ['EAGS 2022']])));
  assert.deepEqual(result.counts.map((row) => [row.bank, row.distinct, row.state]), [[20, 12, 'bate']]);
  assert.match(result.counts[0]!.normalizationRule, /12 questões distintas \(8 repetidas\)/);
});

test('EAGS: Português comum é conferido somando as especialidades da mesma edição', () => {
  const names = ['EEAR - EAGS - Especialidade: Administração - 2022', 'EEAR - EAGS - Especialidade: Obras - 2022'];
  const triage = ['instituição;sigla atual;sigla proposta;nº de questões;anos;matérias;observação;triagem',
    ...names.map((name) => `EEAR;EEAR;;1;2022;x;Prova: ${name} | banca: DIRENS;-`)].join('\n');
  const make = (name: string, prefix: string, subject: string, n: number): BankItem[] => Array.from({ length: n }, (_, i) =>
    ({ id: `${prefix}${i}`, exam_name: name, exam_year: 2022, board: 'DIRENS', institution: 'EEAR', subject }));
  const items = [...make(names[0]!, 'ap', 'Língua Portuguesa', 25), ...make(names[0]!, 'ae', 'Contabilidade Geral', 60),
    ...make(names[1]!, 'op', 'Língua Portuguesa', 15), ...make(names[1]!, 'oe', 'Engenharia Civil', 59)];
  const eags = edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS 2023', titleYear: 2023, applicationYear: 2022,
    structureSchool: 'EEAR', structureEdition: 'EAGS 2023' });
  const row = (modalidade: string, materia: string, n: number): StructureRow =>
    ({ escola: 'EEAR', edicao: 'EAGS 2023 (caderno)', modalidade_especialidade: modalidade, dia_fase: 'Prova escrita', materia, n_objetivas: n, n_discursivas: 0 });
  const rows = [row('Estágio (EAGS)', 'Língua Portuguesa', 40), row('Estágio (EAGS) – Administração', 'Específica da especialidade', 60),
    row('Estágio (EAGS) – Obras', 'Específica da especialidade', 60)];
  const caderno = new Map(items.map((item) => [item.id, ['EAGS 2023']]));
  const result = build(items, parseTriage(triage), [eags], rows, [], caderno);
  assert.deepEqual(result.counts.map((r) => [r.editalSubject, r.bank, r.state]).sort(), [
    ['Específica da especialidade', 59, 'faltam 1'], ['Específica da especialidade', 60, 'bate'], ['Língua Portuguesa', 40, 'bate'],
  ]);
  assert.equal(result.counts.reduce((sum, r) => sum + r.bank, 0), items.length);
});

test('parte comum do EAGS: questão repetida entre especialidades conta uma vez', async () => {
  const { distinctQuestions, words } = await import('./caderno-match.js');
  assert.deepEqual(words('Eﬁciência, ﬂuxo: AÇÃO!'), ['eficiencia', 'fluxo', 'acao'], 'ligaduras de PDF e pontuação');
  const passage = 'Texto base sintético sobre concordância verbal usado apenas para testar a deduplicação da parte comum entre especialidades';
  const statement = (n: number, tweak = '') => `${passage}${tweak} Questão ${n}.`;
  const alternatives = (n: number) => ['A', 'B', 'C', 'D'].map((letter) => `alternativa ${letter} da questão ${n}`);
  const q = (n: number, tweak = '') => ({ statement: statement(n, tweak), alternatives: alternatives(n) });
  assert.equal(distinctQuestions([q(1), q(1, ' (adaptada)'), q(2), { statement: null }, { statement: 'Curta' }, { statement: 'Curta' }]), 4,
    'variação leve conta uma vez; mesmo texto-base com alternativas diferentes são duas; curta só por texto igual; ausente conta');
  // Sem encadeamento: B divide 3 de 5 alternativas com A e com C, mas A e C só dividem 1 → A e C ficam distintas.
  const chain = (alternatives: string[]) => ({ statement: statement(7), alternatives });
  assert.equal(distinctQuestions([chain(['a1', 'a2', 'x', 'y', 'z']), chain(['a1', 'a2', 'c1', 'c2', 'z']), chain(['c1', 'c2', 'k', 'w', 'z'])]), 2,
    'B (meio) casa com A e some; C não casa com A e fica');
  const names = ['EEAR - EAGS - Especialidade: Administração - 2022', 'EEAR - EAGS - Especialidade: Obras - 2022'];
  const triage = ['instituição;sigla atual;sigla proposta;nº de questões;anos;matérias;observação;triagem',
    ...names.map((name) => `EEAR;EEAR;;1;2022;x;Prova: ${name} | banca: DIRENS;-`)].join('\n');
  const make = (name: string, prefix: string, subject: string, n: number, text: (i: number) => { statement: string; alternatives: string[] }): BankItem[] =>
    Array.from({ length: n }, (_, i) => ({ id: `${prefix}${String(i).padStart(2, '0')}`, exam_name: name, exam_year: 2022, board: 'DIRENS',
      institution: 'EEAR', subject, statement_text: text(i).statement, alternatives: text(i).alternatives }));
  // 30 + 20 cadastradas, das quais 12 da segunda repetem a primeira com texto levemente diferente → 38 distintas.
  const items = [...make(names[0]!, 'a', 'Língua Portuguesa', 30, (i) => q(i)),
    ...make(names[1]!, 'b', 'Língua Portuguesa', 20, (i) => (i < 12 ? q(i, ' Assinale.') : q(100 + i)))];
  const eags = edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS 2023', titleYear: 2023, applicationYear: 2022,
    structureSchool: 'EEAR', structureEdition: 'EAGS 2023' });
  const rows: StructureRow[] = [{ escola: 'EEAR', edicao: 'EAGS 2023 (caderno)', modalidade_especialidade: 'Estágio (EAGS)',
    dia_fase: 'Prova escrita', materia: 'Língua Portuguesa', n_objetivas: 40, n_discursivas: 0 }];
  const result = build(items, parseTriage(triage), [eags], rows, [], new Map(items.map((item) => [item.id, ['EAGS 2023']])));
  const common = result.counts.find((row) => row.examName.startsWith('parte comum'))!;
  assert.deepEqual([common.bank, common.distinct, common.state], [50, 38, 'faltam 2'], 'estado pelas distintas; n_banco segue reconciliando');
  assert.match(common.normalizationRule, /38 questões distintas \(12 repetidas/);
  assert.equal(result.counts.reduce((sum, r) => sum + r.bank, 0), items.length);
});

test('vínculo por item: parte única, várias edições e item sem caderno', async () => {
  const { splitByItem } = await import('./link.js');
  const names = ['EEAR - EAGS - Especialidade: Obras - 2021', 'EEAR - EAGS - Especialidade: Obras - 2022'];
  const triage = ['instituição;sigla atual;sigla proposta;nº de questões;anos;matérias;observação;triagem',
    ...names.map((name) => `EEAR;EEAR;;1;2021;x;Prova: ${name} | banca: DIRENS;-`)].join('\n');
  const eags = [2021, 2022].map((year) => edition({ family: 'EAGS', school: 'EEAR', edition: `EAGS ${year}`, titleYear: year,
    applicationYear: year - 1, structureSchool: 'EEAR', structureEdition: `EAGS ${year}` }));
  const make = (name: string, year: number, prefix: string, n: number): BankItem[] => Array.from({ length: n }, (_, i) =>
    ({ id: `${prefix}${String(i).padStart(2, '0')}`, exam_name: name, exam_year: year, board: 'DIRENS', institution: 'EEAR', subject: 'Engenharia Civil' }));
  // Prova misturada: 5 itens só de EAGS 2021, 4 só de EAGS 2022, 1 casado com as duas, 2 sem caderno.
  const mixed = make(names[0]!, 2021, 'm', 12);
  // Prova inteira (parte única): 6 itens, todos no caderno de EAGS 2022.
  const whole = make(names[1]!, 2022, 'w', 6);
  const caderno = new Map<string, string[]>([
    ...mixed.slice(0, 5).map((item) => [item.id, ['EAGS 2021']] as [string, string[]]),
    ...mixed.slice(5, 9).map((item) => [item.id, ['EAGS 2022']] as [string, string[]]),
    [mixed[9]!.id, ['EAGS 2021', 'EAGS 2022']],
    ...whole.map((item) => [item.id, ['EAGS 2022']] as [string, string[]]),
  ]);
  const rows: StructureRow[] = [2021, 2022].map((year) => ({ escola: 'EEAR', edicao: `EAGS ${year} (caderno)`,
    modalidade_especialidade: 'Estágio (EAGS) – Obras', dia_fase: 'Prova escrita', materia: 'Específica da especialidade', n_objetivas: 10, n_discursivas: 0 }));
  const items = [...mixed, ...whole];
  const result = build(items, parseTriage(triage), eags, rows, [], caderno);

  const lines = result.provas.map((row) => [row.prova.year, row.origin, row.link.state, row.link.edition?.edition ?? null, row.items]);
  assert.deepEqual(lines, [
    [2021, 'por item', 'ambíguo por item', null, 1],
    [2021, 'por item', 'pendente: sem caderno', null, 2],
    [2021, 'por item', 'vinculado', 'EAGS 2021', 5],
    [2021, 'por item', 'vinculado', 'EAGS 2022', 4],
    [2022, 'prova inteira', 'vinculado', 'EAGS 2022', 6],
  ]);
  assert.equal(result.provas.reduce((sum, row) => sum + row.items, 0), items.length, 'soma das linhas prova×edição');

  const byId = new Map(result.questions.map((question) => [question.id, question]));
  assert.equal(result.questions.length, items.length);
  assert.equal(byId.get('m00')!.link.edition?.edition, 'EAGS 2021');
  assert.equal(byId.get('m05')!.link.edition?.edition, 'EAGS 2022');
  assert.equal(byId.get('m09')!.link.state, 'ambíguo por item');
  assert.deepEqual(byId.get('m09')!.cadernoEditions, ['EAGS 2021', 'EAGS 2022']);
  assert.equal(byId.get('m11')!.link.state, 'pendente: sem caderno');
  assert.equal(byId.get('w00')!.origin, 'prova inteira');

  // A parte "por item" de EAGS 2022 é conferida junto com a prova inteira da mesma edição e especialidade: 4 + 6 = 10.
  const conferred = result.counts.filter((row) => row.edition).map((row) => [row.edition, row.bank, row.state]).sort();
  assert.deepEqual(conferred, [['EAGS 2021', 5, 'faltam 5'], ['EAGS 2022', 10, 'bate']]);
  assert.equal(result.counts.reduce((sum, row) => sum + row.bank, 0), items.length);

  const prova = parseProva({ examName: names[0]!, year: 2021, board: 'DIRENS', institution: 'EEAR', school: 'EEAR' });
  assert.match(splitByItem(prova, eags, [['EAGS 2030']])[0]!.link.criterion, /fora das edições EAGS do catálogo/);
});

test('modalidades antigas (CFS-B, EAGS-B, EAGS-ME-B) são parte comum do caderno', async () => {
  const { editalSubjects } = await import('./counts.js');
  const cfsb = edition({ family: 'CFS', school: 'EEAR', edition: 'CFS-B 2017', titleYear: 2017, applicationYear: null, structureSchool: 'EEAR', structureEdition: 'CFS B 2017' });
  const rows: StructureRow[] = [{ escola: 'EEAR', edicao: 'CFS B 2017 (caderno oficial cód. 11)', modalidade_especialidade: 'Sargento (CFS-B)',
    dia_fase: 'Prova escrita', materia: 'Física', n_objetivas: 24, n_discursivas: 0 }];
  const p = prova('EEAR - Aeronáutica - Sargento - Especialidade: Cartografia - 2017', 2017, 'EEAR');
  assert.equal(editalSubjects(p, cfsb, rows, []).quantities?.get('Física')?.objective, 24);
  const eagsb = edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS-ME-B 2016', titleYear: 2016, applicationYear: null, structureSchool: 'EEAR', structureEdition: 'EAGS-ME-B-2016' });
  const eRows: StructureRow[] = [
    { escola: 'EEAR', edicao: 'EAGS-ME-B-2016 (gabarito oficial cód. 85)', modalidade_especialidade: 'Estágio (EAGS-ME-B)', dia_fase: 'Prova escrita', materia: 'Língua Portuguesa', n_objetivas: 40, n_discursivas: 0 },
    { escola: 'EEAR', edicao: 'EAGS-ME-B-2016 (gabarito oficial cód. 85)', modalidade_especialidade: 'Estágio (EAGS-ME-B) – Eletrônica', dia_fase: 'Prova escrita', materia: 'Específica da especialidade', n_objetivas: 60, n_discursivas: 0 },
  ];
  const e = prova('DEPENS - EEAR - EAGS - Sargento - Especialidade: Eletrônica - 2016', 2016, 'EEAR');
  assert.deepEqual([...editalSubjects(e, eagsb, eRows, []).quantities!.entries()].map(([k, v]) => [k, v.objective]).sort(),
    [['Específica da especialidade', 60], ['Língua Portuguesa', 40]]);
});

test('QConcursos: nome da prova vira família/turma e o ano é lido como aplicação ou título', async () => {
  const { parseQcProva, qcProvaEditions } = await import('./qconcursos.js');
  assert.deepEqual(parseQcProva(2020, 'Aeronáutica - 2020 - EEAR - Sargento da Aeronáutica - Controle de Tráfego Aéreo (Turma 1)'), { year: 2020, family: 'CFS', turma: 1 });
  assert.deepEqual(parseQcProva(2021, 'Aeronáutica - 2021 - EEAR - Eletrônica'), { year: 2021, family: 'EAGS', turma: null });
  assert.deepEqual(parseQcProva(2016, 'Aeronáutica - 2016 - EEAR - Sargento da Aeronáutica - Guarda e Segurança'), { year: 2016, family: 'CFS', turma: null });
  assert.equal(parseQcProva(2022, 'Aeronáutica - 2022 - EEAR - Sargento da Aeronáutica').family, null, 'sem área: família desconhecida');
  const eear = [
    edition({ family: 'EAGS', school: 'EEAR', edition: 'EAGS 2022', titleYear: 2022, applicationYear: 2021 }),
    edition({ family: 'CFS', school: 'EEAR', edition: 'CFS 1/2021', titleYear: 2021, applicationYear: 2020 }),
    edition({ family: 'CFS', school: 'EEAR', edition: 'CFS 2/2021', titleYear: 2021, applicationYear: 2020 }),
    edition({ family: 'CFS', school: 'EEAR', edition: 'CFS-B 2017', titleYear: 2017, applicationYear: null }),
  ];
  assert.deepEqual(qcProvaEditions(2021, 'Aeronáutica - 2021 - EEAR - Eletrônica', eear, 'aplicacao'), ['EAGS 2022']);
  assert.deepEqual(qcProvaEditions(2021, 'Aeronáutica - 2021 - EEAR - Eletrônica', eear, 'titulo'), []);
  assert.deepEqual(qcProvaEditions(2020, 'Aeronáutica - 2020 - EEAR - Controle de Tráfego Aéreo (Turma 2)', eear, 'aplicacao'), ['CFS 2/2021'], 'turma = número do CFS');
  assert.deepEqual(qcProvaEditions(2020, 'Aeronáutica - 2020 - EEAR - Controle de Tráfego Aéreo', eear, 'aplicacao'), ['CFS 1/2021', 'CFS 2/2021'], 'sem turma: duas edições');
  assert.deepEqual(qcProvaEditions(2016, 'Aeronáutica - 2016 - EEAR - Controle de Tráfego Aéreo', eear, 'aplicacao'), [], 'edição sem ano de aplicação no catálogo não é inferida');
});

test('QConcursos: concordância com cadernos decide a convenção do ano e bloqueia o uso abaixo do mínimo', async () => {
  const { decideQc, qcAgreement, parseQcEvidence, QC_MIN_COMPARED } = await import('./qconcursos.js');
  const eags = [2020, 2021, 2022].map((year) => edition({ family: 'EAGS', school: 'EEAR', edition: `EAGS ${year}`, titleYear: year, applicationYear: year - 1 }));
  const ids = Array.from({ length: QC_MIN_COMPARED }, (_, i) => `c${i}`);
  const caderno = new Map(ids.map((id) => [id, ['EAGS 2022']]));
  const evidence = ids.map((id) => ({ id, q: `Q${id}`, score: 0.9, provas: [{ ano: 2021, prova: 'Aeronáutica - 2021 - EEAR - Radiologia' }] }));
  const ok = decideQc(evidence, eags, caderno);
  assert.equal(ok.convention, 'aplicacao');
  assert.equal(ok.usable, true);
  assert.deepEqual([ok.byConvention.aplicacao.agree, ok.byConvention.aplicacao.compared], [100, 100]);
  assert.deepEqual([ok.byConvention.titulo.agree, ok.byConvention.titulo.compared], [0, 100]);
  assert.match(ok.reason, /100\/100 \(100\.0%\) com ano do QC = ano de aplicação/);
  // Abaixo do mínimo de concordância: 10% de discordância.
  const noisy = evidence.map((row, i) => i < 10 ? { ...row, provas: [{ ano: 2019, prova: 'Aeronáutica - 2019 - EEAR - Radiologia' }] } : row);
  assert.equal(decideQc(noisy, eags, caderno).usable, false);
  // Poucas questões comparáveis.
  assert.equal(decideQc(evidence.slice(0, 10), eags, caderno).usable, false);
  // Score abaixo de 0,5 é ignorado; questão com QC ambíguo não entra na comparação.
  assert.equal(decideQc(evidence.map((row) => ({ ...row, score: 0.4 })), eags, caderno).byConvention.aplicacao.compared, 0);
  const multi = qcAgreement(new Map([['c0', ['EAGS 2021', 'EAGS 2022']]]), caderno);
  assert.deepEqual([multi.compared, multi.qcMultiple], [0, 1]);
  assert.throws(() => parseQcEvidence('{"id":"a","q":"Q1","score":1,"provas":[],"txt":"enunciado"}'), /não pode trazer enunciado/);
});

test('QConcursos: só vincula pendentes, nunca troca caderno nem ano, e registra conflitos', () => {
  const names = ['EEAR - EAGS - Especialidade: Obras - 2021', 'EEAR - EAGS - Especialidade: Obras - 2022'];
  const triage = ['instituição;sigla atual;sigla proposta;nº de questões;anos;matérias;observação;triagem',
    ...names.map((name) => `EEAR;EEAR;;1;2021;x;Prova: ${name} | banca: DIRENS;-`)].join('\n');
  const eags = [2021, 2022].map((year) => edition({ family: 'EAGS', school: 'EEAR', edition: `EAGS ${year}`, titleYear: year,
    applicationYear: year - 1, structureSchool: 'EEAR', structureEdition: `EAGS ${year}` }));
  const make = (name: string, year: number, prefix: string, n: number): BankItem[] => Array.from({ length: n }, (_, i) =>
    ({ id: `${prefix}${String(i).padStart(2, '0')}`, exam_name: name, exam_year: year, board: 'DIRENS', institution: 'EEAR', subject: 'Engenharia Civil' }));
  // Prova misturada (por item): m00-m04 caderno 2021; m05-m08 caderno 2022; m09 caderno 2021+2022; m10-m11 sem caderno.
  const mixed = make(names[0]!, 2021, 'm', 12);
  const whole = make(names[1]!, 2022, 'w', 3);
  const caderno = new Map<string, string[]>([
    ...mixed.slice(0, 5).map((item) => [item.id, ['EAGS 2021']] as [string, string[]]),
    ...mixed.slice(5, 9).map((item) => [item.id, ['EAGS 2022']] as [string, string[]]),
    [mixed[9]!.id, ['EAGS 2021', 'EAGS 2022']],
    ...whole.map((item) => [item.id, ['EAGS 2022']] as [string, string[]]),
  ]);
  const qc = new Map<string, string[]>([
    ['m00', ['EAGS 2022']], // vinculado por caderno a 2021: caderno prevalece, conflito
    ['m09', ['EAGS 2022']], // ambíguo por item: QC escolhe entre as edições do caderno
    ['m10', ['EAGS 2021']], // sem caderno: QC vincula
    ['m11', ['EAGS 2030']], // fora do catálogo: conflito, segue pendente
    ['w00', ['EAGS 2022']], // concorda com o caderno: nada muda
  ]);
  const rows: StructureRow[] = [2021, 2022].map((year) => ({ escola: 'EEAR', edicao: `EAGS ${year} (caderno)`,
    modalidade_especialidade: 'Estágio (EAGS) – Obras', dia_fase: 'Prova escrita', materia: 'Específica da especialidade', n_objetivas: 10, n_discursivas: 0 }));
  const items = [...mixed, ...whole];
  const without = build(items, parseTriage(triage), eags, rows, [], caderno);
  const result = build(items, parseTriage(triage), eags, rows, [], caderno, qc);
  const byId = new Map(result.questions.map((question) => [question.id, question]));
  const before = new Map(without.questions.map((question) => [question.id, question]));

  assert.equal(byId.get('m00')!.link.edition?.edition, 'EAGS 2021', 'caderno oficial prevalece');
  assert.equal(byId.get('m00')!.link.basis, 'caderno');
  assert.equal(byId.get('m09')!.link.state, 'vinculado');
  assert.equal(byId.get('m09')!.link.basis, 'qconcursos');
  assert.match(byId.get('m09')!.link.criterion, /QConcursos \(terceiro\), confiança média: escolhe EAGS 2022 entre as edições do caderno/);
  assert.equal(byId.get('m10')!.link.edition?.edition, 'EAGS 2021');
  assert.match(byId.get('m10')!.link.criterion, /questão sem caderno oficial/);
  assert.equal(byId.get('m11')!.link.state, 'pendente: sem caderno');
  for (const [id, question] of before) {
    if (question.link.state === 'vinculado') assert.equal(byId.get(id)!.link.edition?.edition, question.link.edition?.edition, `vínculo de ${id} preservado`);
  }
  assert.deepEqual(result.qcConflicts.map((row) => [row.id, row.reason]), [
    ['m00', 'vínculo por caderno oficial prevalece sobre o QC'],
    ['m11', 'QC aponta EAGS 2030, fora das edições EAGS do catálogo'],
  ]);
  assert.equal(result.questions.length, items.length);
  assert.equal(result.provas.reduce((sum, row) => sum + row.items, 0), items.length);
  assert.equal(result.counts.reduce((sum, row) => sum + row.bank, 0), items.length);
  // Sem QC o resultado é idêntico ao da v6.
  assert.deepEqual(build(items, parseTriage(triage), eags, rows, [], caderno, undefined), without);
});

test('QConcursos: prova ambígua pelo ano é dividida por item; o resto segue ambíguo', () => {
  const name = 'EEAR - Aeronáutica - Sargento da Aeronáutica - Área Enfermagem - 2019';
  const triage = ['instituição;sigla atual;sigla proposta;nº de questões;anos;matérias;observação;triagem',
    `EEAR;EEAR;;1;2019;x;Prova: ${name} | banca: DIRENS;-`].join('\n');
  const eags = [2019, 2020].map((year) => edition({ family: 'EAGS', school: 'EEAR', edition: `EAGS ${year}`, titleYear: year,
    applicationYear: year - 1, structureSchool: 'EEAR', structureEdition: `EAGS ${year}` }));
  const items: BankItem[] = Array.from({ length: 4 }, (_, i) => ({ id: `a${i}`, exam_name: name, exam_year: 2019, board: 'DIRENS', institution: 'EEAR', subject: 'Enfermagem' }));
  const plain = build(items, parseTriage(triage), eags, [], [], new Map());
  assert.equal(plain.provas[0]!.link.state, 'ambíguo');
  const result = build(items, parseTriage(triage), eags, [], [], new Map(), new Map([['a0', ['EAGS 2019']], ['a1', ['EAGS 2019']], ['a2', ['EAGS 2019', 'EAGS 2020']]]));
  assert.deepEqual(result.provas.map((row) => [row.origin, row.link.state, row.link.edition?.edition ?? null, row.items]), [
    ['por item', 'ambíguo', null, 2],
    ['por item', 'vinculado', 'EAGS 2019', 2],
  ]);
  assert.equal(result.qcConflicts.length, 0, 'QC com duas edições não decide nem conflita');
});

test('v8: edição tem de ser da escola da questão; outra escola só sinaliza divergência', () => {
  const cfs = [edition({ family: 'CFS', school: 'EEAR', edition: 'CFS 2/2021', titleYear: 2021, applicationYear: 2021 })];
  const epcar = prova('EPCAR - Aeronáutica - Sargento - 2021', 2021, 'EPCAR');
  assert.equal(epcar.family, 'CFS');
  const link = linkProva(epcar, cfs);
  assert.equal(link.state, 'ambíguo', 'nunca vincula a edital de outra escola');
  assert.equal(link.basis, 'escola');
  assert.match(link.criterion, /^escola divergente: a prova levaria a CFS 2\/2021 \(escola EEAR\), mas a triagem indica EPCAR/);
  assert.equal(linkProva({ ...epcar, year: 2015 }, cfs).state, 'sem edital do ano', 'sem edição nem na outra escola: segue sem edital do ano');
  assert.equal(linkProva(prova('EEAR - Aeronáutica - Sargento - 2021', 2021, 'EEAR'), cfs).state, 'vinculado');
});

test('v8: QC de todas as escolas lista divergência de ano sem corrigir', async () => {
  const { parseQcAllSchools } = await import('./qconcursos.js');
  const { evidence, divergences } = parseQcAllSchools([
    { id: 'a', escola: 'IME', ano_banco: '2020', ano_qc: '2020', prova_banco: 'IME 2020', prova_qc: 'IME - 2020', score: '0.9', codigo_qc: 'Q1' },
    { id: 'b', escola: 'AFA', ano_banco: '2019', ano_qc: '2018', prova_banco: 'AFA 2019', prova_qc: 'AFA - 2018', score: '0.8', codigo_qc: 'Q2' },
  ]);
  assert.deepEqual(evidence.map((row) => [row.id, row.provas[0]!.ano]), [['a', 2020], ['b', 2018]]);
  assert.deepEqual(divergences.map((row) => [row.id, row.anoBanco, row.anoQc]), [['b', 2019, 2018]]);
  assert.throws(() => parseQcAllSchools([{ id: 'c', ano_qc: 'x', ano_banco: '2020', score: '1', prova_qc: 'p' }]), /Linha QC inválida/);
});

test('E1: matéria proposta, tópico por QC confirmado ou híbrido e asserts da base consolidada', async () => {
  const { consolidate, proposedSubject, mapQcToLines, qcTerms, programLines } = await import('./base-reclassificada.js');
  const eagsQ = { estado: 'vinculado', familia: 'EAGS', especialidade: 'Enfermagem', materia_banco: 'Enfermagem', materia_edital: '', regra_materia: 'x' };
  assert.equal(proposedSubject(eagsQ).materia, 'Específica: Enfermagem');
  assert.equal(proposedSubject({ ...eagsQ, materia_banco: 'Língua Portuguesa', materia_edital: 'Português' }).materia, 'Português');
  assert.equal(proposedSubject({ ...eagsQ, estado: 'sem edital do ano' }).materia, '');
  assert.deepEqual([...qcTerms('Matemática | Geometria Plana: Triângulos')], ['geome', 'plana', 'trian']);

  const cn = edition({});
  const files = new Map([['marinha.csv', [
    { concurso: 'Colégio Naval (CPACN)', edicao: 'CPACN 2023', especialidade: 'Comum (todas)', disciplina: 'Matemática', materia: 'Geometria', topico: 'Geometria plana: triângulos', subtopico: '' },
    { concurso: 'Colégio Naval (CPACN)', edicao: 'CPACN 2023', especialidade: 'Comum (todas)', disciplina: 'Matemática', materia: 'Álgebra', topico: 'Equações do 2º grau', subtopico: '' },
    { concurso: 'Colégio Naval (CPACN)', edicao: 'CPACN 2022', especialidade: 'Comum (todas)', disciplina: 'Matemática', materia: 'Geometria', topico: 'Geometria plana: triângulos', subtopico: '' },
  ]]]);
  const lines = programLines(cn, { family: 'CPACN', specialty: null }, files);
  assert.deepEqual(lines.map((line) => line.id), ['marinha.csv:2', 'marinha.csv:3'], 'registro = linha de dados + 2, só a edição da prova');
  assert.equal(mapQcToLines('Matemática', 'Geometria Plana: Triângulos', lines).lines[0]!.id, 'marinha.csv:2');
  assert.match(mapQcToLines('Matemática', 'Trigonometria', lines).reason, /não cabe/);
  assert.match(mapQcToLines('Direito Civil', 'Contratos', lines).reason, /sem disciplina/);
  // rodada 4: prova sem especialidade num programa de especialidade única (C-FSD-FN) usa as linhas dessa especialidade
  const fn = (espec: string) => ({ concurso: 'CFN (C-FSD-FN)', edicao: 'C-FSD-FN 2018 (aplicação 2017)', especialidade: espec, disciplina: 'Matemática', materia: 'Álgebra', topico: 'Equações', subtopico: '' });
  const cfn = { ...cn, programFile: 'marinha-exercito.csv', programContest: 'CFN (C-FSD-FN)', programEdition: 'C-FSD-FN 2018 (' };
  assert.equal(programLines(cfn, { family: 'CFSDFN', specialty: null }, new Map([['marinha-exercito.csv', [fn('Soldado Fuzileiro Naval'), fn('Soldado Fuzileiro Naval')]]])).length, 2);
  assert.equal(programLines(cfn, { family: 'CFSDFN', specialty: null }, new Map([['marinha-exercito.csv', [fn('Soldado Fuzileiro Naval'), fn('Músico')]]])).length, 0,
    'duas especialidades na edição: sem especialidade na prova continua sem linha');

  const v = (id: string, estado = 'vinculado') => ({ id, escola: 'CN', escola_edicao: 'CN', prova: 'CN 2023', ano: '2023', estado, criterio: 'c', familia: 'CPACN',
    especialidade: '', edicao_edital: estado === 'vinculado' ? 'CPACN 2023' : '', confianca: 'alta', materia_banco: 'Matemática', materia_edital: 'Matemática', regra_materia: 'idêntica' });
  const ids = ['sem', 'amb', 'qc', 'qcFora', 'qcDiv', 'fora', 'mix', 'novo'];
  const vinculo = [v('sem', 'sem edital do ano'), v('amb', 'ambíguo'), ...ids.slice(2).map((id) => v(id))];
  const items = new Map(ids.map((id) => [id, { subject: 'Matemática', topic: 'Geometria' }]));
  const qcConfirmed = new Map([
    ['qc', { id: 'qc', materia_qc: 'Matemática', assuntos_qc: 'Geometria Plana: Triângulos' }],
    ['qcFora', { id: 'qcFora', materia_qc: 'Matemática', assuntos_qc: 'Trigonometria' }],
    ['qcDiv', { id: 'qcDiv', materia_qc: 'Matemática', assuntos_qc: 'Geometria Plana: Triângulos' }],
  ]);
  const proposta = new Map([
    ['qcDiv', { id: 'qcDiv', decisao: 'aceito', linha_edital: 'marinha.csv:3', motivo: 'm' }],
    ['fora', { id: 'fora', decisao: 'fora_do_programa', linha_edital: '', motivo: 'fora' }],
    ['mix', { id: 'mix', decisao: 'idioma_misto', linha_edital: '', motivo: 'idioma' }],
    ['novo', { id: 'novo', decisao: 'aceito', linha_edital: 'marinha.csv:4', motivo: 'proxy de outra edição' }],
  ]);
  const rows = consolidate({ vinculo, items, proposta, qcConfirmed, editions: [cn], files });
  const by = new Map(rows.map((row) => [row.id, row]));
  assert.deepEqual(ids.map((id) => [id, by.get(id)!.decisao_topico, by.get(id)!.fonte_topico]), [
    ['sem', 'sem_edital', ''], ['amb', 'revisao_humana', 'vinculo_pendente'], ['qc', 'aceito', 'qconcursos_confirmado'],
    ['qcFora', 'revisao_humana', 'qconcursos_confirmado'], ['qcDiv', 'revisao_humana', 'qconcursos_confirmado'],
    ['fora', 'revisao_humana', 'hibrido_v5'], ['mix', 'idioma_misto', 'hibrido_v5'], ['novo', 'revisao_humana', 'hibrido_v5'],
  ]);
  assert.equal(by.get('qc')!.linha_edital_id, 'marinha.csv:2');
  assert.equal(by.get('qc')!.qc_confirmado, 'sim');
  assert.equal(by.get('novo')!.qc_confirmado, 'nao');
  assert.match(by.get('novo')!.motivo, /não é do programa da edição CPACN 2023/, 'linha de outra edição (proxy) não é aceita');
  assert.throws(() => consolidate({ vinculo: [...vinculo, v('qc')], items, proposta, qcConfirmed, editions: [cn], files }), /id duplicado/);
  assert.throws(() => consolidate({ vinculo: [v('x')], items, proposta, qcConfirmed, editions: [cn], files }), /fora de itens/);
});

test('portão do QA v8: escola reprovada, a+c sem confiança alta, QC com várias linhas, amostra pequena e linha corrigida', async () => {
  const { consolidate, qaGate, QA_MOTIVO } = await import('./base-reclassificada.js');
  const ok = { decisao: 'aceito', concordancia: 'a+b', confianca: 'média', fonte_qc_linha: 'exercito.csv:385' };
  assert.equal(qaGate('EsPCEx', ok), QA_MOTIVO.reprovada);
  assert.equal(qaGate('EsPCEx', { ...ok, decisao: 'imagem' }), null, 'só aceitos voltam');
  assert.equal(qaGate('EEAR', ok), null);
  assert.equal(qaGate('EEAR', { ...ok, concordancia: 'a+c' }), QA_MOTIVO.ac);
  assert.equal(qaGate('EEAR', { ...ok, concordancia: 'a+c', confianca: 'alta' }), null);
  assert.equal(qaGate('EEAR', { ...ok, confianca: 'alta', fonte_qc_linha: 'exercito.csv:385 ; exercito.csv:387' }), QA_MOTIVO.qcVarias);
  assert.equal(qaGate('EEAR', { ...ok, fonte_qc_linha: '' }), null);

  const cn = edition({});
  const files = new Map([['marinha.csv', [
    { concurso: 'Colégio Naval (CPACN)', edicao: 'CPACN 2023', especialidade: 'Comum (todas)', disciplina: 'Matemática', materia: 'Geometria', topico: 'Triângulos', subtopico: '' },
    { concurso: 'Colégio Naval (CPACN)', edicao: 'CPACN 2023', especialidade: 'Comum (todas)', disciplina: 'Matemática', materia: 'Álgebra', topico: 'Equações', subtopico: '' },
  ]]]);
  const v = (id: string, escola: string) => ({ id, escola, escola_edicao: 'CN', prova: 'CN 2023', ano: '2023', estado: 'vinculado', criterio: 'c', familia: 'CPACN',
    especialidade: '', edicao_edital: 'CPACN 2023', confianca: 'alta', materia_banco: 'Matemática', materia_edital: 'Matemática', regra_materia: 'idêntica' });
  const ids = ['espcex', 'ac', 'varias', 'cn', 'eear', 'f6e4d115-bc87-4573-838d-5f8ca525927d'];
  const escolas = ['EsPCEx', 'EEAR', 'EEAR', 'CN', 'EEAR', 'EEAR'];
  const vinculo = ids.map((id, i) => v(id, escolas[i]!));
  const items = new Map(ids.map((id) => [id, { subject: 'Matemática', topic: '' }]));
  const p = (id: string, extra: Record<string, string> = {}) => [id, { id, decisao: 'aceito', linha_edital: 'marinha.csv:2', materia_edital: 'Geometria',
    topico_edital: 'Triângulos', concordancia: 'a+b', confianca: 'alta', fonte_qc_linha: '', motivo: 'm', ...extra }] as const;
  const proposta = new Map([p('espcex'), p('ac', { concordancia: 'a+c', confianca: 'média' }), p('varias', { fonte_qc_linha: 'marinha.csv:2;marinha.csv:3' }),
    p('cn'), p('eear'), p(ids[5]!)]);
  // Linha corrigida pelo QA aqui é de marinha.csv só para o fixture; no real é aeronautica.csv:1833.
  const { QA_LINHAS } = await import('./base-reclassificada.js');
  (QA_LINHAS as Map<string, string>).set(ids[5]!, 'marinha.csv:3');
  try {
    const by = new Map(consolidate({ vinculo, items, proposta, qcConfirmed: new Map(), editions: [cn], files }).map((row) => [row.id, row]));
    assert.deepEqual(ids.map((id) => [by.get(id)!.decisao_topico, by.get(id)!.motivo.slice(0, 25), by.get(id)!.flag_qa ?? '']), [
      ['revisao_humana', QA_MOTIVO.reprovada.slice(0, 25), ''], ['revisao_humana', QA_MOTIVO.ac.slice(0, 25), ''], ['revisao_humana', QA_MOTIVO.qcVarias, ''],
      ['aceito', 'm', 'amostra_pequena_qa'], ['aceito', 'm', ''], ['aceito', 'linha corrigida pelo QA v8'.slice(0, 25), ''],
    ]);
    assert.equal(by.get(ids[5]!)!.linha_edital_id, 'marinha.csv:3');
    assert.equal(by.get(ids[5]!)!.topico_proposto, 'Álgebra > Equações');
    assert.equal(by.get('espcex')!.linha_edital_id, '', 'revisão não leva linha');
    // QC confirmado: escola reprovada volta mesmo com a linha do QC; amostra pequena leva a flag.
    const qcConfirmed = new Map([['espcex', { id: 'espcex', materia_qc: 'Matemática', assuntos_qc: 'Triângulos' }], ['cn', { id: 'cn', materia_qc: 'Matemática', assuntos_qc: 'Triângulos' }]]);
    const byQc = new Map(consolidate({ vinculo, items, proposta, qcConfirmed, editions: [cn], files }).map((row) => [row.id, row]));
    assert.deepEqual(['espcex', 'cn'].map((id) => [byQc.get(id)!.decisao_topico, byQc.get(id)!.fonte_topico, byQc.get(id)!.motivo.slice(0, 25), byQc.get(id)!.flag_qa ?? '']), [
      ['revisao_humana', 'qconcursos_confirmado', QA_MOTIVO.reprovada.slice(0, 25), ''], ['aceito', 'qconcursos_confirmado', 'assunto do QC confirmado ', 'amostra_pequena_qa']]);
    // Aceito medido pelo QA na escola reprovada volta mesmo quando a rodada nova do híbrido já não o aceita e o QC confirmado dá a linha.
    const medido = '01eb94cc-0000-0000-0000-000000000000';
    const byMedido = consolidate({ vinculo: [v(medido, 'EsPCEx')], items: new Map([[medido, { subject: 'Matemática', topic: '' }]]),
      proposta: new Map([[medido, { id: medido, decisao: 'revisao_humana', linha_edital: '', motivo: 'a+c' }]]),
      qcConfirmed: new Map([[medido, { id: medido, materia_qc: 'Matemática', assuntos_qc: 'Triângulos' }]]), editions: [cn], files })[0]!;
    assert.deepEqual([byMedido.decisao_topico, byMedido.motivo, byMedido.linha_edital_id], ['revisao_humana', QA_MOTIVO.reprovada, '']);
    (QA_LINHAS as Map<string, string>).set(ids[5]!, 'marinha.csv:99');
    assert.throws(() => consolidate({ vinculo, items, proposta, qcConfirmed: new Map(), editions: [cn], files }), /correção do QA fora do programa/);
  } finally {
    (QA_LINHAS as Map<string, string>).set(ids[5]!, 'aeronautica.csv:1833');
  }
});

test('padrões do QA 2: linha vizinha devolvida pelo banco e Português texto × gramática viram conferência do aceito', async () => {
  const { padroesQa, PADRAO_QA } = await import('./base-reclassificada.js');
  const L = (n: number, discipline: string, text: string) => ({ id: `a.csv:${n}`, discipline, materia: '', topico: text, text: `${discipline} | ${text}` });
  const lines = [L(321, 'Física', 'Ondas'), L(324, 'Física', 'Matéria e radiação'), L(340, 'Física', 'Óptica'), L(1832, 'Língua Portuguesa', '1.1 TEXTO: interpretação'),
    L(1833, 'Língua Portuguesa', '1.2 GRAMÁTICA: figuras de linguagem'), L(1840, 'Língua Portuguesa', 'Sintaxe'), L(500, 'Matemática', 'Álgebra')];
  const p = (linha: string, banco: string) => ({ decisao: 'aceito', linha_edital: linha, fonte_banco_linha: banco });
  assert.deepEqual(padroesQa(p('a.csv:324', 'a.csv:321 ; a.csv:324'), lines, 'Física'), [PADRAO_QA.vizinhas]);
  assert.deepEqual(padroesQa(p('a.csv:324', 'a.csv:324 ; a.csv:340'), lines, 'Física'), [], 'linha distante não é vizinha');
  assert.deepEqual(padroesQa(p('a.csv:324', 'a.csv:324 ; a.csv:500'), lines, 'Física'), [], 'outra disciplina não conta');
  assert.deepEqual(padroesQa(p('a.csv:1832', 'a.csv:1832 ; a.csv:1833'), lines, 'Interpretação de Texto'), [PADRAO_QA.vizinhas, PADRAO_QA.textoGramatica]);
  assert.deepEqual(padroesQa(p('a.csv:1832', 'a.csv:1832'), lines, 'Sintaxe: conectivos'), [PADRAO_QA.textoGramatica], 'rótulo do banco do outro lado');
  assert.deepEqual(padroesQa(p('a.csv:1832', 'a.csv:1832'), lines, 'Interpretação de Texto'), []);
  assert.deepEqual(padroesQa({ ...p('a.csv:324', 'a.csv:321 ; a.csv:324'), decisao: 'revisao_humana' }, lines, ''), []);
});

test('CFS: Inglês "nível básico (demais especialidades)" entra para prova comum; "intermediário (somente BCT)" só para BCT', async () => {
  const { specialtyMatches } = await import('./counts.js');
  const basic = 'Sargento (CFS): Língua Inglesa, nível básico (candidatos às demais especialidades)';
  const bctOnly = 'Sargento (CFS): Língua Inglesa, nível intermediário (somente candidatos à especialidade Controle de Tráfego Aéreo – BCT)';
  const comum = { specialty: null } as never;
  const bct = { specialty: 'Controle de Tráfego Aéreo – BCT' } as never;
  assert.equal(specialtyMatches(basic, comum), true);
  assert.equal(specialtyMatches(bctOnly, comum), false);
  assert.equal(specialtyMatches(bctOnly, bct), true);
  assert.equal(specialtyMatches(basic, bct), false);
  assert.equal(specialtyMatches('Sargento (CFS): comum a todas as especialidades', comum), true);
});

test('reatribuição de escola por origem-provas.csv: só reatribuir sem edição de destino e aplicar_no_vinculo=sim; prova tem de existir', async () => {
  const { applyReassign } = await import('./build.js');
  const schools = new Map([['P1\u0000b', 'EPCAR'], ['P1\u0000c', 'EPCAR'], ['P2\u0000b', 'EPCAR'], ['P3\u0000b', 'Escola Naval']]);
  const row = (prova: string, extra: Record<string, string> = {}) => ({ prova, escola_catalogada: 'EPCAR', decisao: 'reatribuir', escola_destino: 'AFA', edicao_destino: '', aplicar_no_vinculo: 'sim', ...extra });
  const done = applyReassign(schools, [row('P1'), row('P2', { aplicar_no_vinculo: 'nao' }), row('P3', { escola_catalogada: 'Escola Naval', edicao_destino: 'CPACN 2020' })]);
  assert.deepEqual(done, [{ prova: 'P1', de: 'EPCAR', para: 'AFA' }]);
  assert.deepEqual([...schools.values()], ['AFA', 'AFA', 'EPCAR', 'Escola Naval']);
  assert.throws(() => applyReassign(new Map(schools), [row('X')]), /fora da triagem/);
  assert.throws(() => applyReassign(new Map([['P2\u0000b', 'ESA']]), [row('P2')]), /está em ESA/);
});

test('E1 proxy: edital real vence o proxy; aceito_proxy separado, só até 8 anos, reprovado do QA e linha inexistente vão para revisão', async () => {
  const { applyProxy, assertAuditado, motivoPendencia, PROXY_MAX_DISTANCIA, PROXY_MOTIVO_REPROVADO } = await import('./base-reclassificada.js');
  const row = (id: string, decisao: string, edicao = '') => ({ id, escola: 'IME', prova: 'IME 2017', ano: '2017', edicao_edital: edicao, confianca_vinculo: '',
    materia_atual: 'Matemática', materia_proposta: '', regra_materia: '', topico_atual: '', topico_proposto: '', linha_edital_id: edicao ? 'm.csv:9' : '',
    decisao_topico: decisao, fonte_topico: '', motivo: decisao === 'sem_edital' ? 'sem edital do ano' : 'tópico em revisão', qc_confirmado: 'nao', versao: 'v' });
  const rows = [row('real0001', 'aceito', 'CA CFG 2020/21'), row('realrev1', 'revisao_humana', 'CA CFG 2020/21'), row('ok000001', 'sem_edital'),
    row('lim00008', 'sem_edital'), row('lim00009', 'sem_edital'), row('escola01', 'sem_edital'), row('4b10fe49-x', 'sem_edital'), row('linha001', 'sem_edital'), row('semdist1', 'sem_edital'), row('rev00001', 'sem_edital')];
  const p = (id: string, distancia: string, linha = 'm.csv:5', decisao = 'aceito_proxy') => ({ id, edicao_proxy: 'CA CFG 2020/2021', distancia_anos: distancia, linha_edital: linha, decisao, motivo: 'modelo estável' });
  const proxy = [p('real0001', '1', 'm.csv:7'), p('realrev1', '1'), p('ok000001', '3'), p(`lim0000${PROXY_MAX_DISTANCIA}`, String(PROXY_MAX_DISTANCIA)),
    p('lim00009', '9'), p('4b10fe49-x', '2'), p('linha001', '1', 'm.csv:999'), p('semdist1', ''), { ...p('escola01', '1'), escola: 'EPCAR' }, p('rev00001', '1', 'm.csv:5', 'revisao_humana')];
  const lineOf = (id: string) => (id === 'm.csv:5' ? { disciplina: 'Matemática', materia: 'Álgebra', topico: 'Funções' } : null);
  const stats = applyProxy(rows, proxy, lineOf);
  const by = new Map(rows.map((r) => [r.id, r as Record<string, string>]));
  // prioridade: edital real > proxy (aceito e revisão reais ficam como estão)
  assert.equal(by.get('real0001')!.decisao_topico, 'aceito'); assert.equal(by.get('real0001')!.linha_edital_id, 'm.csv:9');
  assert.equal(by.get('realrev1')!.decisao_topico, 'revisao_humana'); assert.equal(by.get('realrev1')!.edicao_proxy, undefined);
  const ok = by.get('ok000001')!;
  assert.deepEqual([ok.decisao_topico, ok.fonte_topico, ok.confianca_vinculo, ok.edicao_proxy, ok.distancia_anos, ok.linha_edital_id, ok.topico_proposto, ok.materia_proposta],
    ['aceito_proxy', 'edital_proxy', 'média', 'CA CFG 2020/2021', '3', 'm.csv:5', 'Álgebra > Funções', 'Matemática']);
  assert.equal(motivoPendencia(ok as never), '');
  // limite de distância: 8 entra, 9 e vazio vão para revisão
  assert.equal(by.get('lim00008')!.decisao_topico, 'aceito_proxy');
  assert.equal(by.get('lim00009')!.decisao_topico, 'revisao_humana'); assert.match(by.get('lim00009')!.motivo ?? '', /9 anos.*> 8/);
  assert.equal(by.get('semdist1')!.decisao_topico, 'revisao_humana');
  assert.deepEqual([by.get('4b10fe49-x')!.decisao_topico, by.get('4b10fe49-x')!.motivo], ['revisao_humana', PROXY_MOTIVO_REPROVADO]);
  assert.match(by.get('linha001')!.motivo ?? '', /não existe no programa/);
  assert.equal(by.get('rev00001')!.decisao_topico, 'sem_edital', 'proxy em revisão não muda a questão sem edital');
  assert.match(by.get('escola01')!.motivo ?? '', /proxy da escola EPCAR, mas a prova agora é da IME/);
  assert.deepEqual(stats, { aceito_proxy: 2, edital_real_vence: 2, revisao_distancia: 2, revisao_reprovado: 1, revisao_linha: 1, revisao_escola: 1 });
  assert.doesNotThrow(() => assertAuditado(rows as never));
  assert.throws(() => applyProxy(rows, [p('fora', '1')], lineOf), /fora da base/);
  assert.throws(() => assertAuditado([{ ...ok, linha_edital_id: '' }] as never), /sem linha/);
});

test('E1 rodada 4: híbrido em ITA/ESA sem QC na concordância vai para revisão; nas outras escolas fica aceito com pendente_qa', async () => {
  const { applyR4Gate, R4_MOTIVO, R4_MEDIDO } = await import('./base-reclassificada.js');
  const row = (id: string, escola: string, fonte = 'hibrido_v5', decisao = 'aceito', flag?: string) => ({ id, escola, prova: 'P', ano: '2020', edicao_edital: 'E', confianca_vinculo: 'alta',
    materia_atual: 'M', materia_proposta: 'M', regra_materia: '', topico_atual: '', topico_proposto: 'M > T', linha_edital_id: 'x.csv:5', decisao_topico: decisao,
    fonte_topico: fonte, motivo: 'modelo estável', qc_confirmado: 'nao', versao: 'v', ...(flag ? { flag_qa: flag } : {}) });
  const rows = [row('ita-ab', 'ITA'), row('ita-ac', 'ITA'), row('esa-abc', 'ESA'), row('esa-qc', 'ESA', 'qconcursos_confirmado'), row('afa-ab', 'AFA', 'hibrido_v5', 'aceito', 'amostra_pequena_qa'),
    row('cfn-rev', 'CFN', 'hibrido_v5', 'revisao_humana'), row('ita-velho', 'ITA'), row('esp-ab', 'EsPCEx')];
  const proposta = new Map([['ita-ab', 'a+b'], ['ita-ac', 'a+c'], ['esa-abc', 'a+b+c'], ['esa-qc', 'a+b'], ['afa-ab', 'a+b'], ['cfn-rev', 'a+b'], ['ita-velho', 'a+b'], ['esp-ab', 'a+b']]
    .map(([id, c]) => [id!, { id: id!, concordancia: c! }]));
  const stats = applyR4Gate(rows, proposta, new Set(['ita-ab', 'ita-ac', 'esa-abc', 'esa-qc', 'afa-ab', 'cfn-rev', 'esp-ab']));
  const by = new Map(rows.map((r) => [r.id, r as Record<string, string | undefined>]));
  assert.deepEqual([by.get('ita-ab')!.decisao_topico, by.get('ita-ab')!.motivo, by.get('ita-ab')!.linha_edital_id], ['revisao_humana', R4_MOTIVO, '']);
  assert.equal(by.get('ita-ac')!.decisao_topico, 'aceito'); assert.equal(by.get('esa-abc')!.decisao_topico, 'aceito');
  assert.equal(by.get('esa-qc')!.decisao_topico, 'aceito', 'QC confirmado continua');
  // AFA medida pelo QA (v1+v2): sem pendente_qa, motivo registra a medição; escola não medida continua pendente_qa
  assert.deepEqual([by.get('afa-ab')!.decisao_topico, by.get('afa-ab')!.flag_qa, by.get('afa-ab')!.motivo], ['aceito', 'amostra_pequena_qa', `modelo estável; ${R4_MEDIDO}`]);
  assert.deepEqual([by.get('esp-ab')!.decisao_topico, by.get('esp-ab')!.flag_qa], ['aceito', 'pendente_qa']);
  assert.equal(by.get('cfn-rev')!.flag_qa, undefined);
  assert.equal(by.get('ita-velho')!.decisao_topico, 'aceito', 'fora da rodada 4 não muda');
  assert.deepEqual(stats, { revisao: { ITA: 1 }, pendente_qa: { EsPCEx: 1 }, medidos: { AFA: 1 }, confirmados: { ITA: 1, ESA: 1 } });
});
