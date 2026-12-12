import assert from 'node:assert/strict';
import test from 'node:test';
import { build, normalizationRows, parseEditions, parseTriage, type BankItem } from './build.js';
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
    edition({ family: 'ITA', edition: 'ITA 2022', titleYear: 2022, applicationYear: 2021 }),
    edition({ family: 'ITA', edition: 'ITA 2025', titleYear: 2025, applicationYear: 2024 }),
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
    edition({ family: 'EAGS', edition: 'EAGS 2022', titleYear: 2022, applicationYear: 2021 }),
    edition({ family: 'EAGS', edition: 'EAGS 2023', titleYear: 2023, applicationYear: 2022 }),
  ];
  const eagsProva = prova('DIRENS - EEAR - EAGS - Sargento - Especialidade: Obras - 2022', 2022, 'EEAR');
  assert.equal(linkProva(eagsProva, eags).state, 'ambíguo');
  const byCaderno = linkProva(eagsProva, eags, ['EAGS 2023', 'EAGS 2023']);
  assert.equal(byCaderno.state, 'vinculado');
  assert.equal(byCaderno.edition?.edition, 'EAGS 2023');
  assert.equal(linkProva(eagsProva, eags, ['EAGS 2022', 'EAGS 2023']).state, 'ambíguo');
  assert.equal(linkProva(eagsProva, eags, ['EAGS 2030']).state, 'ambíguo', 'caderno de edição não obtida não vincula');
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

  const eagsEdition = edition({ family: 'EAGS', edition: 'EAGS 2023', titleYear: 2023, applicationYear: 2022, programFile: 'aeronautica.csv',
    programContest: 'EEAR - EAGS', programEdition: 'EAGS 2023', structureSchool: '', structureEdition: '' });
  const eagsProgram: ProgramRow[] = [
    { file: 'aeronautica.csv', concurso: 'EEAR - EAGS', edicao: 'EAGS 2023 (x)', especialidade: 'Comum (todas)', disciplina: 'Português' },
    { file: 'aeronautica.csv', concurso: 'EEAR - EAGS', edicao: 'EAGS 2023 (x)', especialidade: 'OBRAS – SOB', disciplina: 'Específica da especialidade' },
    { file: 'aeronautica.csv', concurso: 'EEAR - EAGS', edicao: 'EAGS 2023 (x)', especialidade: 'RADIOLOGIA - SRD', disciplina: 'Radiologia' },
  ];
  const obras = prova('DIRENS - EEAR - EAGS - Sargento - Especialidade: Obras - 2022', 2022, 'EEAR');
  const eagsRows = conferProva(obras, linkProva(obras, [eagsEdition], ['EAGS 2023']),
    new Map([['Língua Portuguesa', 20], ['Engenharia Civil', 40]]), [], eagsProgram);
  assert.deepEqual(eagsRows.map((row) => [row.editalSubject, row.state]),
    [['Específica da especialidade', 'edital não define quantidade'], ['Português', 'edital não define quantidade']]);

  const eearStructure: StructureRow[] = [
    { escola: 'EEAR', edicao: 'EAGS 2024 (IE)', modalidade_especialidade: 'Estágio (EAGS)', dia_fase: 'Prova escrita', materia: 'Língua Portuguesa', n_objetivas: null, n_discursivas: 0 },
    { escola: 'EEAR', edicao: 'EAGS 2024 (IE)', modalidade_especialidade: 'Estágio (EAGS)', dia_fase: 'Prova escrita', materia: 'Conhecimentos Especializados', n_objetivas: null, n_discursivas: 0 },
  ];
  const eags2024 = edition({ family: 'EAGS', edition: 'EAGS 2024', titleYear: 2024, applicationYear: null, structureSchool: 'EEAR', structureEdition: 'EAGS 2024' });
  const obras2024 = { ...obras, year: 2024 };
  const unquantified = conferProva(obras2024, linkProva(obras2024, [eags2024], ['EAGS 2024']),
    new Map([['Língua Portuguesa', 2], ['Engenharia Civil', 3]]), eearStructure, []);
  assert.deepEqual(unquantified.map((row) => [row.editalSubject, row.expected, row.state, row.source]), [
    ['Conhecimentos Especializados', null, 'edital não define quantidade', 'estrutura'],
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
  const result = build(items, schools, [edition({})], rows, [], new Map());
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
