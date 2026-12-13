/**
 * Normalização determinística de matérias: banco → chave canônica → matéria do edital.
 * Nenhuma regra depende de enunciado; só do nome da matéria e da matéria prevista no edital.
 */

export const fold = (value: string) => value
  .normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

type BankRule = { key: string; rule: string };

const bankRules: Record<string, BankRule> = {
  'LINGUA PORTUGUESA': { key: 'PORTUGUES', rule: 'sinônimo' },
  PORTUGUES: { key: 'PORTUGUES', rule: 'idêntica' },
  'LINGUA INGLESA': { key: 'INGLES', rule: 'sinônimo' },
  INGLES: { key: 'INGLES', rule: 'idêntica' },
  MATEMATICA: { key: 'MATEMATICA', rule: 'idêntica' },
  'RACIOCINIO LOGICO': { key: 'MATEMATICA', rule: 'conteúdo de Matemática no edital' },
  ESTATISTICA: { key: 'MATEMATICA', rule: 'conteúdo de Matemática no edital' },
  'MATEMATICA FINANCEIRA': { key: 'MATEMATICA', rule: 'conteúdo de Matemática no edital' },
  FISICA: { key: 'FISICA', rule: 'idêntica' },
  QUIMICA: { key: 'QUIMICA', rule: 'idêntica' },
  BIOLOGIA: { key: 'BIOLOGIA', rule: 'idêntica' },
  HISTORIA: { key: 'HISTORIA', rule: 'idêntica' },
  GEOGRAFIA: { key: 'GEOGRAFIA', rule: 'idêntica' },
  ARTES: { key: 'MUSICA', rule: 'Artes no banco = teoria musical (só existe em provas de músicos)' },
  ENFERMAGEM: { key: 'ENFERMAGEM', rule: 'idêntica' },
  REDACAO: { key: 'REDACAO', rule: 'idêntica' },
};

/** Chave canônica da matéria do banco. Matéria sem regra mantém o próprio nome normalizado. */
export function canonicalBankSubject(subject: string): BankRule {
  const folded = fold(subject);
  return bankRules[folded] ?? { key: folded, rule: 'sem sinônimo: nome próprio' };
}

const editalAliases: Array<[RegExp, string[], string]> = [
  [/^(LINGUA )?PORTUGUESA?$|^PORTUGUES$/, ['PORTUGUES'], 'Português'],
  [/^(LINGUA )?INGLES(A)?$/, ['INGLES'], 'Inglês'],
  [/^MATEMATICA$/, ['MATEMATICA'], 'Matemática'],
  [/^FISICA$/, ['FISICA'], 'Física'],
  [/^QUIMICA$/, ['QUIMICA'], 'Química'],
  [/^CIENCIAS FISICA E QUIMICA$/, ['FISICA', 'QUIMICA'], 'Ciências (Física e Química)'],
  [/^CIENCIAS$/, ['FISICA', 'QUIMICA', 'BIOLOGIA'], 'Ciências'],
  [/^ESTUDOS SOCIAIS$/, ['HISTORIA', 'GEOGRAFIA'], 'Estudos Sociais'],
  [/^HISTORIA E GEOGRAFIA( DO BRASIL)?$/, ['HISTORIA', 'GEOGRAFIA'], 'História e Geografia do Brasil'],
  [/^HISTORIA( DO BRASIL)?$/, ['HISTORIA'], 'História'],
  [/^GEOGRAFIA( DO BRASIL)?$/, ['GEOGRAFIA'], 'Geografia'],
  [/^TEORIA MUSICAL$|^PROGRAMA DO EXAME DE HABILITACAO MUSICAL$/, ['MUSICA'], 'Teoria Musical'],
  [/^(CONHECIMENTOS ESPECIFICOS DE )?ENFERMAGEM$|^TECNICO EM ENFERMAGEM$/, ['ENFERMAGEM'], 'Enfermagem'],
  [/^REDACAO$/, ['REDACAO'], 'Redação'],
];

/** Nome de exibição do sinônimo do edital (ex.: "Programa do Exame de Habilitação Musical" → "Teoria Musical"); null sem sinônimo. */
export function editalDisplay(subject: string): string | null {
  const folded = fold(subject);
  for (const [pattern, , display] of editalAliases) if (pattern.test(folded)) return display;
  return null;
}

/** Chaves canônicas cobertas por uma matéria do edital. '*' = qualquer matéria não comum (parte específica). */
export function editalSubjectKeys(subject: string): string[] {
  const folded = fold(subject);
  if (/^ESPECIFICA DA ESPECIALIDADE$|^CONHECIMENTOS ESPECIALIZADOS$/.test(folded)) return ['*'];
  for (const [pattern, keys] of editalAliases) if (pattern.test(folded)) return keys;
  return [folded];
}

/**
 * Liga a matéria do banco a uma das matérias do edital.
 * Preferência: correspondência explícita; '*' só recebe o que não casa com nenhuma matéria explícita.
 * Empate entre matérias explícitas é resolvido pela ordem alfabética, e a regra registra o empate.
 */
export function mapToEdital(bankSubject: string, editalSubjects: string[]) {
  const { key, rule } = canonicalBankSubject(bankSubject);
  const ordered = [...new Set(editalSubjects)].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const explicit = ordered.filter((subject) => editalSubjectKeys(subject).includes(key))
    .sort((a, b) => editalSubjectKeys(a).length - editalSubjectKeys(b).length || a.localeCompare(b, 'pt-BR'));
  if (explicit.length) {
    const target = explicit[0]!;
    const composite = editalSubjectKeys(target).length > 1;
    return {
      key, target,
      rule: [rule, composite ? `parte de ${target}` : null, explicit.length > 1 ? `empate com ${explicit.slice(1).join(', ')}` : null]
        .filter(Boolean).join('; '),
    };
  }
  const wildcard = ordered.find((subject) => editalSubjectKeys(subject).includes('*'));
  if (wildcard) return { key, target: wildcard, rule: `${rule}; parte específica da especialidade` };
  return { key, target: null, rule: `${rule}; sem matéria correspondente no edital` };
}
