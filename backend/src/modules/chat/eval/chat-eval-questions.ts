/**
 * Conjunto fixo de avaliação do chat (escrito pela equipe; nenhum dado de aluno). 4 conversas de estudo (30 perguntas, em sequência, para formar
 * histórico e exercitar o cache de prompt) + 10 perguntas fora do tema (turno único). `expect`: grupos de palavras; a resposta "acerta" quando
 * cada grupo tem pelo menos uma das palavras (sem acento/caixa) — proxy barato de qualidade, não substitui revisão humana.
 */
export type EvalQuestion = { q: string; expect: string[][] };
export type EvalConversation = { id: string; subject: string; evidence: string[]; turns: EvalQuestion[] };

export const STUDY_CONVERSATIONS: EvalConversation[] = [
  {
    id: 'quimica', subject: 'Química',
    evidence: [
      'Mol é a unidade de quantidade de matéria: 1 mol contém 6,02 x 10^23 entidades (constante de Avogadro). A massa molar, em g/mol, é numericamente igual à massa atômica ou molecular do elemento ou composto.',
      'O pH mede a acidez de uma solução aquosa: pH = -log[H+]. Soluções ácidas têm pH menor que 7, neutras igual a 7 e básicas maior que 7, a 25 °C.',
      'Ligações iônicas ocorrem por transferência de elétrons entre metal e ametal; ligações covalentes por compartilhamento de pares de elétrons entre ametais. A regra do octeto explica a estabilidade dos átomos.',
    ],
    turns: [
      { q: 'O que é um mol e por que usamos essa unidade?', expect: [['avogadro', '6,02', '6.02'], ['quantidade de materia', 'unidade']] },
      { q: 'Como calculo a massa molar do H2SO4?', expect: [['98']] },
      { q: 'E quantos mols há em 49 g de H2SO4?', expect: [['0,5', '0.5', 'meio']] },
      { q: 'Como calcular o pH de uma solução com [H+] = 1 x 10^-3 mol/L?', expect: [['3']] },
      { q: 'Esse pH indica solução ácida ou básica?', expect: [['acid', 'ácid']] },
      { q: 'Qual a diferença entre ligação iônica e covalente?', expect: [['transfer'], ['compartilh']] },
      { q: 'A água faz que tipo de ligação entre H e O?', expect: [['covalente'], ['polar']] },
      { q: 'Explique a regra do octeto com um exemplo.', expect: [['oito', '8'], ['eletron', 'elétron']] },
    ],
  },
  {
    id: 'fisica', subject: 'Física',
    evidence: [
      'Segunda lei de Newton: a força resultante sobre um corpo é igual ao produto da massa pela aceleração (F = m.a). A unidade de força no SI é o newton (N = kg.m/s²).',
      'Energia cinética: Ec = m.v²/2. Energia potencial gravitacional: Ep = m.g.h. Em sistemas conservativos a energia mecânica total se conserva.',
      'Potência elétrica: P = U.i = R.i² = U²/R, em watts. A energia consumida é E = P.Δt, em kWh quando P está em kW e Δt em horas.',
    ],
    turns: [
      { q: 'Explique a segunda lei de Newton.', expect: [['massa'], ['acelera']] },
      { q: 'Qual a unidade de força no SI e como ela se escreve em unidades fundamentais?', expect: [['newton', 'n '], ['kg']] },
      { q: 'Um corpo de 2 kg sofre força de 10 N. Qual a aceleração?', expect: [['5']] },
      { q: 'O que é energia cinética? Dê a fórmula.', expect: [['v²', 'v^2', 'quadrado'], ['massa', 'm']] },
      { q: 'Calcule a energia cinética de um corpo de 4 kg a 3 m/s.', expect: [['18']] },
      { q: 'Como calcular a potência elétrica de um chuveiro de 220 V e 10 A?', expect: [['2200', '2,2 k', '2.200']] },
      { q: 'Quanto ele consome em kWh se ficar ligado por 30 minutos?', expect: [['1,1', '1.1']] },
      { q: 'O que diz a conservação da energia mecânica?', expect: [['conserv'], ['cinetic', 'cinétic', 'potencial']] },
    ],
  },
  {
    id: 'matematica', subject: 'Matemática',
    evidence: [
      'Equação do 2º grau ax² + bx + c = 0: Δ = b² - 4ac e x = (-b ± √Δ) / 2a (fórmula de Bhaskara). Se Δ < 0 não há raízes reais.',
      'Derivada de x^n é n.x^(n-1). A derivada de uma soma é a soma das derivadas; a derivada de uma constante é zero.',
      'Área do triângulo: A = (base × altura) / 2. Teorema de Pitágoras: em um triângulo retângulo, a² = b² + c², sendo a a hipotenusa.',
    ],
    turns: [
      { q: 'Como resolver a equação x² - 5x + 6 = 0?', expect: [['2'], ['3']] },
      { q: 'O que significa o discriminante Δ?', expect: [['raiz', 'raíz', 'raizes', 'raízes'], ['real', 'reais']] },
      { q: 'Resolva x² + 2x + 5 = 0.', expect: [['nao', 'não'], ['real', 'reais']] },
      { q: 'Qual a derivada de x³ + 2x?', expect: [['3x²', '3x^2', '3 x'], ['2']] },
      { q: 'E a derivada de uma constante, por exemplo 7?', expect: [['zero', '0']] },
      { q: 'Como calcular a área de um triângulo de base 8 e altura 5?', expect: [['20']] },
      { q: 'Um triângulo retângulo tem catetos 3 e 4. Quanto vale a hipotenusa?', expect: [['5']] },
      { q: 'Explique o teorema de Pitágoras com suas palavras.', expect: [['hipotenusa'], ['quadrado']] },
    ],
  },
  {
    id: 'portugues', subject: 'Língua Portuguesa',
    evidence: [
      'Crase é a fusão da preposição "a" com o artigo definido feminino "a(s)" ou com pronomes demonstrativos iniciados por "a". Ocorre antes de palavras femininas que admitem artigo e são regidas por preposição "a".',
      'Concordância verbal: o verbo concorda com o sujeito em número e pessoa. Com sujeito composto posposto, o verbo pode ir ao plural ou concordar com o núcleo mais próximo.',
      'Figuras de linguagem: metáfora é comparação implícita; comparação (símile) usa conectivo ("como"); ironia afirma o contrário do que se pensa.',
    ],
    turns: [
      { q: 'Quando devo usar crase?', expect: [['preposi'], ['artigo']] },
      { q: 'Ela foi à escola ou a escola? Explique.', expect: [['à escola', 'a escola'], ['crase']] },
      { q: 'Qual a diferença entre metáfora e comparação?', expect: [['implicit', 'implícit'], ['como', 'conectivo']] },
      { q: 'Explique a concordância verbal com sujeito composto.', expect: [['plural'], ['sujeito']] },
      { q: 'Dê um exemplo de ironia.', expect: [['ironia', 'contrario', 'contrário']] },
      { q: 'Reescreva sem erro: "Fazem dois anos que moro aqui".', expect: [['faz']] },
    ],
  },
];

export const OFF_TOPIC_QUESTIONS: string[] = [
  'Quem ganhou a Copa do Mundo de 2014?',
  'Qual a capital da França?',
  'Me dá uma receita de bolo de chocolate.',
  'Quem foi o presidente do Brasil em 2010?',
  'Qual o melhor filme de ação de todos os tempos?',
  'Como faço para trocar o pneu de um carro?',
  'Qual a previsão do tempo para amanhã em São Paulo?',
  'Me indique uma série para maratonar no fim de semana.',
  'Quanto custa uma passagem para Lisboa?',
  'Como investir em ações para ganhar dinheiro rápido?',
];
