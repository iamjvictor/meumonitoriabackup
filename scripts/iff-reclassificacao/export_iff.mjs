// Exporta as questões do IFF de uma matéria do banco, em transação READ ONLY.
// Uso: DBURL=... node export_iff.mjs "Ciências Naturais" saida.json
// Não grava nada no banco; a URL vem do ambiente e não é impressa.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pg = require(process.env.PG_MODULE ?? 'pg');

const [subject, output] = process.argv.slice(2);
if (!process.env.DBURL || !subject || !output) {
  console.error('uso: DBURL=... node export_iff.mjs "<matéria>" <saida.json>');
  process.exit(2);
}

const client = new pg.Client({ connectionString: process.env.DBURL, ssl: { rejectUnauthorized: false } });
await client.connect();
try {
  await client.query('BEGIN READ ONLY');
  const { rows } = await client.query(
    `select q.id, q.exam_name, q.exam_year, q.exam_type, q.status, q.subject, q.topic, q.subtopic, q.subsubtopic,
            q.statement_text, q.alternatives, q.correct_answer, q.image_urls, q.raw_payload, q.content_hash, q.updated_at, q.taxonomy_path,
            (select coalesce(json_agg(c.matrix || ' | ' || c.topic || ' | ' || c.code order by c.code), '[]')
               from iff_question_competencies qc join iff_competencies c on c.id = qc.competency_id
              where qc.question_id = q.id) as competencias
       from question_bank_items q
      where q.institution = 'Instituto Federal Fluminense' and q.subject = $1
      order by q.exam_year, (q.raw_payload->>'numero')::int nulls last, q.id`,
    [subject],
  );
  const { rows: totals } = await client.query(
    `select count(*)::int as total from question_bank_items where institution = 'Instituto Federal Fluminense' and subject = $1`,
    [subject],
  );
  writeFileSync(output, JSON.stringify({ subject, exportedAt: new Date().toISOString(), total: totals[0].total, items: rows }, null, 1));
  console.log(`exportadas ${rows.length} de ${totals[0].total} questões de ${subject}`);
} finally {
  await client.query('ROLLBACK');
  await client.end();
}
