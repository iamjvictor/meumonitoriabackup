import { readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bookletEdition, matchItem, shingles, type Booklet } from './caderno-match.js';

/**
 * Uso: --itens itens.jsonl --cadernos DIR --saida-confronto ARQ.jsonl --saida-edicoes ARQ.csv [--escola-instituicoes "A|B"]
 * Gera o confronto no mesmo formato aceito por run.ts (--cadernos / --cadernos-edicao).
 */
async function main() {
  const { values } = parseArgs({ options: {
    itens: { type: 'string' }, cadernos: { type: 'string' }, 'saida-confronto': { type: 'string' }, 'saida-edicoes': { type: 'string' },
    instituicoes: { type: 'string' },
  } });
  if (!values.itens || !values.cadernos || !values['saida-confronto'] || !values['saida-edicoes']) {
    throw new Error('Uso: --itens --cadernos --saida-confronto --saida-edicoes [--instituicoes "A|B"]');
  }
  const dir = resolve(values.cadernos);
  const booklets: Booklet[] = [];
  for (const file of (await readdir(dir)).filter((name) => name.endsWith('.txt')).sort()) {
    const text = await readFile(join(dir, file), 'utf8');
    const edition = bookletEdition(text, file);
    if (!edition) throw new Error(`Caderno sem edição no cabeçalho: ${file}`);
    booklets.push({ name: basename(file, '.txt'), edition, shingles: shingles(text) });
  }
  const institutions = values.instituicoes ? new Set(values.instituicoes.split('|')) : null;
  const rows: string[] = [];
  const stats: Record<string, number> = {};
  for (const line of (await readFile(values.itens, 'utf8')).split('\n').filter(Boolean)) {
    const item = JSON.parse(line) as { id: string; institution: string | null; statement_text: string | null };
    if (institutions && !institutions.has(item.institution ?? '')) continue;
    const result = matchItem(item.statement_text ?? '', booklets);
    stats[result.status] = (stats[result.status] ?? 0) + 1;
    if (result.booklets.length) rows.push(JSON.stringify({ id: item.id, docs: result.booklets }));
  }
  const header = 'documento(s) Qconcursos;edição pelo cabeçalho';
  const editions = [header, ...booklets.map((booklet) => `${booklet.name};${booklet.edition}`)].join('\n') + '\n';
  await writeFile(values['saida-confronto'], rows.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  await writeFile(values['saida-edicoes'], editions, { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ booklets: booklets.map(({ name, edition }) => ({ name, edition })), stats }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
