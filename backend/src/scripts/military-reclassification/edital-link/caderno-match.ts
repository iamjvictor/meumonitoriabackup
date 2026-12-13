/**
 * Confronto por item entre o enunciado do banco e o texto de cadernos/gabaritos oficiais.
 * Determinístico: sequências de 8 palavras normalizadas (NFKD, sem acento, minúsculas, só letras e dígitos). Um item casa com um
 * caderno quando pelo menos 60% das sequências do enunciado (mínimo 3) estão no caderno.
 * A saída só tem IDs e códigos de caderno; nenhum enunciado sai do Mac nem vai para o Git.
 */

export const SHINGLE = 8;
export const MIN_SHINGLES = 3;
export const MIN_SHARE = 0.6;

/**
 * Palavras alfanuméricas com compatibilidade Unicode (NFKD): ligaduras de PDF ("ﬁ", "ﬂ") viram letras
 * comuns, acentos saem e a pontuação não entra nas sequências.
 */
export const words = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[a-z0-9]+/g) ?? [];

export function shingles(text: string) {
  const list = words(text);
  const result = new Set<string>();
  for (let index = 0; index + SHINGLE <= list.length; index++) result.add(list.slice(index, index + SHINGLE).join(' '));
  return result;
}

/**
 * Edição do caderno: pelo cabeçalho (ex.: "CFS 2/2021", "CFS-B 1/2016", "CFS-B / 2017", "EAGS 2022", "EAGS B - 1-2/2016") ou, quando o
 * cabeçalho não traz a edição, pela pasta da lista oficial da EEAR que prefixa o nome do arquivo ("CFS_1_2022__...").
 * Cabeçalho e pasta divergentes é erro.
 */
export function bookletEdition(text: string, fileName = '') {
  const head = text.slice(0, 1500).replace(/\s+/g, ' ');
  const fromHead = (() => {
    const cfs = head.match(/\bCFS(-B)?\s*([12])?\s*\/\s*(20\d\d)\b/);
    if (cfs) return cfs[2] ? `CFS${cfs[1] ?? ''} ${cfs[2]}/${cfs[3]}` : `CFS${cfs[1] ?? ''} ${cfs[3]}`;
    // EAGS 2022 | EAGS-B 2017 | EAGS B - 1-2/2016 | EAGS-ME-B 2016 (modalidade B e ME = antigas)
    const eags = head.match(/\bEAGS(?:[\s-]*(ME))?(?:[\s-]*(B))?\s*(?:[-–]\s*)?(?:(\d-\d|[12])\s*\/\s*)?(20\d\d)\b/);
    return eags ? `EAGS${eags[1] ? '-ME' : ''}${eags[2] ? '-B' : ''} ${eags[3] ? `${eags[3]}/` : ''}${eags[4]}` : null;
  })();
  const folder = fileName.match(/^(CFS|EAGS)(?:([-_])B)?(?:_([12]))?[-_](20\d\d)__/);
  const fromFolder = folder
    ? folder[1] === 'EAGS' ? `EAGS ${folder[4]}` : `CFS${folder[2] ? '-B' : ''}${folder[3] ? ` ${folder[3]}/` : ' '}${folder[4]}`
    : null;
  if (fromHead && fromFolder && fromHead !== fromFolder) throw new Error(`Caderno ${fileName}: cabeçalho ${fromHead} ≠ pasta ${fromFolder}`);
  return fromHead ?? fromFolder;
}

export type Booklet = { name: string; edition: string; shingles: Set<string> };

export function matchItem(statement: string, booklets: Booklet[]) {
  const own = shingles(statement);
  if (own.size < MIN_SHINGLES) return { status: 'curto' as const, booklets: [] as string[] };
  const hits = booklets.filter((booklet) => {
    let found = 0;
    for (const value of own) if (booklet.shingles.has(value)) found++;
    return found / own.size >= MIN_SHARE;
  }).map((booklet) => booklet.name).sort();
  return { status: hits.length ? 'casado' as const : 'sem caderno' as const, booklets: hits };
}

export type QuestionText = { statement: string | null | undefined; alternatives?: Array<string | null | undefined> };

/**
 * Questões distintas num conjunto (ex.: a mesma questão comum cadastrada em várias especialidades, com pequenas
 * diferenças de texto). Duas questões são a mesma quando:
 * - o enunciado é parecido: ≥60% das sequências do menor estão no outro (curtos, com menos de 3 sequências, só por
 *   texto normalizado idêntico); e
 * - as alternativas coincidem: ≥60% das alternativas não vazias do menor conjunto aparecem, normalizadas, no outro.
 *   Isso separa questões diferentes que repetem o mesmo texto-base. Sem alternativas com texto, vale só o enunciado.
 * Comparação par a par contra os representantes já mantidos, na ordem recebida (o build ordena por id), sem
 * encadeamento: A~B e B~C não juntam A e C se A e C não passam no critério. Enunciado ausente conta como distinta.
 */
export function distinctQuestions(questions: QuestionText[]) {
  const kept: Array<{ text: string; shingles: Set<string>; alternatives: Set<string> }> = [];
  for (const question of questions) {
    const statement = question.statement ?? '';
    const own = { text: words(statement).join(' '), shingles: shingles(statement),
      alternatives: new Set((question.alternatives ?? []).map((value) => words(value ?? '').join(' ')).filter(Boolean)) };
    if (!own.text) { kept.push(own); continue; }
    const duplicate = kept.some((other) => {
      if (!other.text) return false;
      let sameStatement: boolean;
      if (own.shingles.size < MIN_SHINGLES || other.shingles.size < MIN_SHINGLES) sameStatement = other.text === own.text;
      else {
        const [small, large] = own.shingles.size <= other.shingles.size ? [own.shingles, other.shingles] : [other.shingles, own.shingles];
        let found = 0;
        for (const value of small) if (large.has(value)) found++;
        sameStatement = found / small.size >= MIN_SHARE;
      }
      if (!sameStatement) return false;
      if (!own.alternatives.size || !other.alternatives.size) return true;
      const [small, large] = own.alternatives.size <= other.alternatives.size ? [own.alternatives, other.alternatives] : [other.alternatives, own.alternatives];
      let found = 0;
      for (const value of small) if (large.has(value)) found++;
      return found / small.size >= MIN_SHARE;
    });
    if (!duplicate) kept.push(own);
  }
  return kept.length;
}
