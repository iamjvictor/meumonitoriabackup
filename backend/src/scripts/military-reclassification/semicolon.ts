export function readSemicolon(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  const push = () => {
    row.push(field);
    field = '';
    closed = false;
  };
  const line = () => {
    push();
    if (row.some(Boolean)) rows.push(row);
    row = [];
  };

  const source = input.replace(/^\uFEFF/, '');
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (quoted) {
      if (character !== '"') field += character;
      else if (source[index + 1] === '"') {
        field += '"';
        index++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (character === ';') {
      push();
    } else if (character === '\n' || character === '\r') {
      if (character === '\r' && source[index + 1] === '\n') index++;
      line();
    } else if (character === '"' && !field && !closed) {
      quoted = true;
    } else if (closed || character === '"') {
      throw new Error('CSV contém aspas inválidas');
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error('CSV termina com aspas em aberto');
  if (row.length || field || closed) line();
  if (rows.some((values) => values.length !== rows[0]?.length)) throw new Error('CSV contém colunas divergentes');
  return rows;
}

export function reconcileTriage(input: string, exported: number) {
  const [header, ...rows] = readSemicolon(input);
  const column = header?.indexOf('nº de questões') ?? -1;
  if (column < 0) throw new Error('Triagem sem coluna nº de questões');
  const count = rows.reduce((total, row) => {
    if (!/^\d+$/.test(row[column] ?? '')) throw new Error('Contagem inválida na triagem');
    return total + Number(row[column]);
  }, 0);
  return { groups: rows.length, count, difference: exported - count };
}

export function auditOfficialPrograms(input: string) {
  const fields = [
    'grupo', 'concurso', 'edicao', 'especialidade', 'fase', 'disciplina', 'materia', 'topico',
    'subtopico', 'url', 'localizador', 'confianca', 'observacao',
  ];
  const [header, ...rows] = readSemicolon(input);
  if (JSON.stringify(header) !== JSON.stringify(fields)) throw new Error('Cabeçalho de edital inválido');
  const byConfidence: Record<string, number> = {};
  const missingSource: number[] = [];
  for (const [index, row] of rows.entries()) {
    const confidence = row[11]?.trim().toLowerCase() || 'ausente';
    byConfidence[confidence] = (byConfidence[confidence] ?? 0) + 1;
    if (!row[9]?.trim() || !row[10]?.trim()) missingSource.push(index + 2);
  }
  return { rows: rows.length, byConfidence, missingSource, automaticScopeBindings: 0 };
}
