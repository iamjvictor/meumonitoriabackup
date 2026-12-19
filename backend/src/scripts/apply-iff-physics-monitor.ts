import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { INSTITUTION, hashFor, planDigest, type Plan } from './reclassify-iff-physics.js';

const subject = 'Ciências Naturais';
const monitorName = 'Pré-IFF — Cursos Técnicos Integrados';
const tree = [
  ['monitor_topics', 'subject_id'],
  ['monitor_subtopics', 'monitor_topic_id'],
  ['monitor_subsubtopics', 'monitor_subtopic_id'],
] as const;
const bankFields = ['topic', 'subtopic', 'subsubtopic', 'taxonomy_path', 'content_hash', 'updated_at'];
const copyFields = ['topic_id', 'subtopic_id', 'subsubtopic_id', 'updated_at'];
type Row = Record<string, any>;
type Node = { level: number; id: string; parent: string; name: string; position: number };
type Snapshot = { digest: string; before: State; after: State; created: Node[] };
type State = Awaited<ReturnType<typeof readState>>;
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function readState(client: pg.Client, ids: string[], monitor: string) {
  const bank = (await client.query(
    'SELECT to_jsonb(b) AS row FROM question_bank_items b WHERE id=ANY($1::uuid[]) ORDER BY id', [ids],
  )).rows.map(({ row }) => row);
  const copies = (await client.query(
    'SELECT to_jsonb(q) AS row FROM questions q WHERE monitor_id=$1 AND question_bank_item_id=ANY($2::uuid[]) ORDER BY id', [monitor, ids],
  )).rows.map(({ row }) => row);
  const links = (await client.query(
    'SELECT to_jsonb(qt) AS row FROM question_topics qt WHERE question_id=ANY($1::uuid[]) ORDER BY question_id,topic_id',
    [copies.map(row => row.id)],
  )).rows.map(({ row }) => row);
  return { bank, copies, links };
}

async function outsideScope(client: pg.Client, ids: string[], monitor: string) {
  return (await client.query(`
    SELECT
      (SELECT count(*) FROM question_bank_items WHERE institution=$1 AND subject=$2) AS bank_total,
      (SELECT md5(string_agg(to_jsonb(b)::text, '' ORDER BY b.id))
        FROM question_bank_items b WHERE institution=$1 AND NOT (id=ANY($3::uuid[]))) AS other_bank,
      (SELECT count(*) FROM questions WHERE monitor_id=$4) AS monitor_total,
      (SELECT md5(string_agg(to_jsonb(q)::text, '' ORDER BY q.id))
        FROM questions q WHERE monitor_id=$4 AND NOT coalesce(question_bank_item_id=ANY($3::uuid[]), false)) AS other_copies,
      (SELECT md5(string_agg(to_jsonb(qt)::text, '' ORDER BY qt.question_id,qt.topic_id))
        FROM question_topics qt JOIN questions q ON q.id=qt.question_id
        WHERE monitor_id=$4 AND NOT coalesce(question_bank_item_id=ANY($3::uuid[]), false)) AS other_links
  `, [INSTITUTION, subject, ids, monitor])).rows[0];
}

async function update(client: pg.Client, table: 'questions' | 'question_bank_items', fields: string[], row: Row) {
  const values = fields.map(field => field === 'taxonomy_path' ? JSON.stringify(row[field]) : row[field]);
  const sets = fields.map((field, i) => `${field}=$${i + 2}`);
  const result = await client.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id=$1`, [row.id, ...values]);
  if (result.rowCount !== 1) throw new Error(`Registro ausente em ${table}`);
}

async function removeNode(client: pg.Client, node: Node) {
  const [table, parent] = tree[node.level];
  const current = await client.query(`SELECT id FROM ${table} WHERE id=$1 AND ${parent}=$2 AND name=$3 AND position=$4 FOR UPDATE`,
    [node.id, node.parent, node.name, node.position]);
  if (current.rowCount !== 1) throw new Error('Nó criado foi alterado após a operação.');
  // Detecta referências novas antes de qualquer DELETE com cascata.
  const refs = await client.query(`
    SELECT format('%I.%I', n.nspname, t.relname) AS relation, quote_ident(a.attname) AS column
    FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=c.conkey[1]
    JOIN pg_attribute b ON b.attrelid=c.confrelid AND b.attnum=c.confkey[1]
    WHERE c.contype='f' AND c.confrelid=$1::regclass AND cardinality(c.conkey)=1 AND b.attname='id'`, [table]);
  for (const ref of refs.rows) {
    const linked = await client.query(`SELECT 1 FROM ${ref.relation} WHERE ${ref.column}=$1 LIMIT 1`, [node.id]);
    if (linked.rowCount) throw new Error('Nó criado ganhou referências após a operação.');
  }
  await client.query(`DELETE FROM ${table} WHERE id=$1`, [node.id]);
}

async function run(client: pg.Client, plan: Plan, mode: string, output?: string) {
  const ids = plan.changes.map(change => change.id);
  if (ids.length !== 29 || new Set(ids).size !== 29 || planDigest(plan.changes) !== plan.sha256) {
    throw new Error('O plano aprovado precisa conter 29 questões únicas e o hash precisa conferir.');
  }
  await client.query(mode === '--preview' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL SERIALIZABLE');
  try {
    await client.query("SET LOCAL lock_timeout='5s'");
    if (mode !== '--preview') {
      await client.query('SELECT pg_advisory_xact_lock(64201929)');
    }
    const scope = await client.query(`
      SELECT m.id AS monitor, s.id AS subject FROM monitors m JOIN monitor_subjects s ON s.monitor_id=m.id
      WHERE m.name=$1 AND s.name=$2`, [monitorName, subject]);
    if (scope.rowCount !== 1) throw new Error('Monitor e matéria precisam ser únicos.');
    const target = scope.rows[0];
    if (mode !== '--preview') {
      await client.query('SELECT id FROM monitor_subjects WHERE id=$1 FOR UPDATE', [target.subject]);
      await client.query('SELECT id FROM question_bank_items WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
      await client.query('SELECT id FROM questions WHERE monitor_id=$1 AND question_bank_item_id=ANY($2::uuid[]) ORDER BY id FOR UPDATE', [target.monitor, ids]);
    }
    const before = await readState(client, ids, target.monitor);
    const outside = await outsideScope(client, ids, target.monitor);
    if (before.bank.length !== ids.length || outside.bank_total !== '126') throw new Error('Inventário do IFF divergiu.');
    if (before.copies.length !== ids.length || new Set(before.copies.map(row => row.question_bank_item_id)).size !== before.copies.length
      || before.copies.some(row => row.subject_id !== target.subject)) {
      throw new Error('Há cópias ausentes, duplicadas ou em outra matéria.');
    }
    if (mode === '--rollback') {
      const saved = JSON.parse(await readFile(output!, 'utf8')) as Snapshot;
      if (saved.digest !== plan.sha256) throw new Error('Snapshot pertence a outro plano.');
      const nodesRemaining = await client.query(
        'SELECT id FROM monitor_topics WHERE id=ANY($1::uuid[]) UNION ALL SELECT id FROM monitor_subtopics WHERE id=ANY($1::uuid[]) UNION ALL SELECT id FROM monitor_subsubtopics WHERE id=ANY($1::uuid[])',
        [saved.created.map(node => node.id)],
      );
      if (equal(before, saved.before) && !nodesRemaining.rowCount) return { restored: 0 };
      if (!equal(before, saved.after)) throw new Error('Registros mudaram após a aplicação. Rollback cancelado.');
      for (const row of saved.before.bank) await update(client, 'question_bank_items', bankFields, row);
      for (const row of saved.before.copies) await update(client, 'questions', copyFields, row);
      await client.query('DELETE FROM question_topics WHERE question_id=ANY($1::uuid[])', [before.copies.map(row => row.id)]);
      for (const row of saved.before.links) {
        await client.query('INSERT INTO question_topics SELECT * FROM jsonb_populate_record(NULL::question_topics,$1::jsonb)', [JSON.stringify(row)]);
      }
      for (const node of [...saved.created].reverse()) await removeNode(client, node);
      if (!equal(saved.before, await readState(client, ids, target.monitor))) throw new Error('Rollback não reconciliou.');
      if (!equal(outside, await outsideScope(client, ids, target.monitor))) throw new Error('Dados fora do escopo divergiram.');
      await client.query('COMMIT');
      return { restored: saved.before.bank.length, copies: saved.before.copies.length };
    }

    const nodes = new Map<string, Node>();
    const created: Node[] = [];
    async function resolveNode(level: number, parent: string, name: string) {
      const key = JSON.stringify([level, parent, name]);
      const known = nodes.get(key);
      if (known) return known.id;
      const [table, foreignKey] = tree[level];
      const siblings = (await client.query(`SELECT id,name,position FROM ${table} WHERE ${foreignKey}=$1`, [parent])).rows;
      const matched = siblings.filter(row => row.name === name);
      if (matched.length > 1) throw new Error('Hierarquia duplicada.');
      const position = Math.max(-1, ...siblings.map(row => row.position),
        ...created.filter(node => node.parent === parent).map(node => node.position)) + 1;
      const node = { id: matched[0]?.id ?? randomUUID(), level, name, parent, position };
      nodes.set(key, node);
      if (!matched.length) created.push(node);
      return node.id;
    }

    const bankUpdates: Row[] = [];
    const copyUpdates: Row[] = [];
    const date = new Date().toISOString();
    for (const { id, expected, proposed } of plan.changes) {
      const row = before.bank.find(row => row.id === id)!;
      if (row.institution !== INSTITUTION || row.provider !== 'MANUAL' || row.subject !== subject
        || expected.subject !== subject || proposed.subject !== subject || proposed.topic !== 'Física'
        || !proposed.subtopic || !proposed.subsubtopic
        || !equal(proposed.taxonomyPath, [subject, proposed.topic, proposed.subtopic, proposed.subsubtopic])) {
        throw new Error(`Questão fora do escopo: ${id}`);
      }
      const content = {
        ...row, providerQuestionId: row.provider_question_id, statementText: row.statement_text,
        correctAnswer: row.correct_answer,
      } as Parameters<typeof hashFor>[0];
      const hash = hashFor(content, proposed);
      const applied = row.topic === proposed.topic && row.subtopic === proposed.subtopic
        && row.subsubtopic === proposed.subsubtopic && equal(row.taxonomy_path, proposed.taxonomyPath)
        && row.content_hash === hash;
      if (!applied) {
        if (row.topic !== expected.topic || row.subtopic !== expected.subtopic || row.subsubtopic !== expected.subsubtopic
          || row.content_hash !== expected.contentHash || row.content_hash !== hashFor(content, content)) {
          throw new Error(`Classificação ou conteúdo divergiu do plano: ${id}`);
        }
        bankUpdates.push({ id, topic: proposed.topic, subtopic: proposed.subtopic, subsubtopic: proposed.subsubtopic,
          taxonomy_path: proposed.taxonomyPath, content_hash: hash, updated_at: date });
      }
      const copy = before.copies.find(row => row.question_bank_item_id === id);
      if (!copy) continue;
      const topicId = await resolveNode(0, target.subject, proposed.topic);
      const areaId = await resolveNode(1, topicId, proposed.subtopic);
      const leafId = await resolveNode(2, areaId, proposed.subsubtopic);
      const main = before.links.filter(row => row.question_id === copy.id && row.is_primary);
      if (copy.topic_id !== topicId || copy.subtopic_id !== areaId || copy.subsubtopic_id !== leafId
        || main.length !== 1 || main[0].topic_id !== topicId) {
        copyUpdates.push({ id: copy.id, topic_id: topicId, subtopic_id: areaId, subsubtopic_id: leafId, updated_at: date });
      }
    }
    const stats = { bankTotal: Number(outside.bank_total), bankPending: bankUpdates.length,
      bankMatched: ids.length - bankUpdates.length, copies: before.copies.length, copiesPending: copyUpdates.length,
      missingCopies: ids.filter(id => !before.copies.some(row => row.question_bank_item_id === id)),
      nodesToCreate: created.length, duplicateCopies: 0 };
    if (mode === '--preview' || (!bankUpdates.length && !copyUpdates.length)) return stats;
    for (const node of created) {
      const [table, parent] = tree[node.level];
      await client.query(`INSERT INTO ${table}(id,${parent},name,position,updated_at) VALUES ($1,$2,$3,$4,$5)`,
        [node.id, node.parent, node.name, node.position, date]);
    }
    for (const row of bankUpdates) await update(client, 'question_bank_items', bankFields, row);
    for (const row of copyUpdates) {
      await update(client, 'questions', copyFields, row);
      await client.query('UPDATE question_topics SET is_primary=false WHERE question_id=$1 AND is_primary AND topic_id<>$2', [row.id, row.topic_id]);
      await client.query(`INSERT INTO question_topics(question_id,topic_id,is_primary) VALUES ($1,$2,true)
        ON CONFLICT (question_id,topic_id) DO UPDATE SET is_primary=true`, [row.id, row.topic_id]);
    }
    const after = await readState(client, ids, target.monitor);
    for (const row of bankUpdates) {
      const actual = after.bank.find(item => item.id === row.id)!;
      if (bankFields.slice(0, -1).some(field => !equal(actual[field], row[field]))) {
        throw new Error('Classificação do banco divergiu após a escrita.');
      }
    }
    for (const row of copyUpdates) {
      const actual = after.copies.find(item => item.id === row.id)!;
      const primary = after.links.filter(link => link.question_id === row.id && link.is_primary);
      if (copyFields.slice(0, -1).some(field => actual[field] !== row[field])
        || primary.length !== 1 || primary[0].topic_id !== row.topic_id) {
        throw new Error('Classificação do monitor divergiu após a escrita.');
      }
    }
    if (!equal(outside, await outsideScope(client, ids, target.monitor))) throw new Error('Dados fora do escopo divergiram.');
    // O arquivo precisa estar em disco antes que a transação possa ser confirmada.
    await writeFile(output!, JSON.stringify({ digest: plan.sha256, before, after, created } satisfies Snapshot), { flag: 'wx', mode: 0o600, flush: true });
    await client.query('COMMIT');
    return { ...stats, snapshot: output, committedAt: new Date().toISOString() };
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  const [mode, planPath, snapshot] = process.argv.slice(2);
  if (!['--preview', '--apply', '--rollback'].includes(mode) || !planPath || (mode !== '--preview' && !snapshot)) {
    throw new Error('Uso: --preview|--apply|--rollback <plano-aprovado.json> [snapshot.json]');
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL ausente.');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    console.log(JSON.stringify(await run(client, JSON.parse(await readFile(planPath, 'utf8')), mode, snapshot)));
  } finally {
    await client.end();
  }
}

main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; });
