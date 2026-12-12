import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { buildSelectionWhere, normalizeQuestionBankSelection } from '../../modules/question-bank/services/question-bank-selection.service.js';
import { applyInRehearsal, revertInRehearsal, type IsolatedChange, type RehearsalDatabase, type Transaction } from './rehearsal.js';

const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';
const linked = '00000000-0000-4000-8000-000000000003';
const outside = '00000000-0000-4000-8000-000000000004';
const engine = process.env.MILITARY_PGLITE_MODULE;

test('Postgres isolado: filtros efetivos, vínculo protegido, atomicidade, concorrência e reversão', {
  skip: engine ? false : 'requer módulo PGlite local para o ensaio',
}, async () => {
  assert.ok(engine);
  const { PGlite } = await import(pathToFileURL(engine).href) as {
    PGlite: new () => RehearsalDatabase & Transaction & { exec(sql: string): Promise<unknown>; close(): Promise<void> };
  };
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE SCHEMA military_rehearsal;
      CREATE TABLE military_rehearsal.question_bank_items (
        id uuid PRIMARY KEY, exam_type text NOT NULL, board text,
        subject text NOT NULL, topic text, subtopic text, subsubtopic text,
        taxonomy_path jsonb NOT NULL, content_hash text NOT NULL, updated_at timestamp(3) NOT NULL,
        statement_text text NOT NULL, alternatives jsonb NOT NULL, correct_answer text NOT NULL,
        status text NOT NULL, raw_payload jsonb NOT NULL
      );
      CREATE TABLE military_rehearsal.questions (
        id uuid PRIMARY KEY, question_bank_item_id uuid NOT NULL
          REFERENCES military_rehearsal.question_bank_items(id) ON DELETE RESTRICT,
        topic_id uuid NOT NULL
      );
      CREATE TABLE military_rehearsal.journal (
        batch text NOT NULL, item_id uuid NOT NULL, before_state jsonb NOT NULL, after_state jsonb NOT NULL,
        reverted_at timestamp, PRIMARY KEY (batch, item_id)
      );
      INSERT INTO military_rehearsal.question_bank_items
        SELECT id, type, 'BANCA', 'Matemática', 'Funções', NULL, NULL, '["Funções"]'::jsonb,
          'hash-original', '2026-01-01', 'Questão sintética',
          '[{"label":"A","text":"1"},{"label":"B","text":"2"}]'::jsonb,
          'B', 'IMPORTED', '{"origin":"sintética"}'::jsonb
        FROM (VALUES ('${first}'::uuid, 'MILITAR'), ('${second}'::uuid, 'MILITAR'),
          ('${linked}'::uuid, 'MILITAR'), ('${outside}'::uuid, 'CONCURSO')) AS sample(id, type);
      INSERT INTO military_rehearsal.questions VALUES ('${first}', '${linked}', '${second}');
    `);
    const original = {
      subject: 'Matemática', topic: 'Funções', subtopic: null,
      taxonomy_path: ['Funções'], content_hash: 'hash-original', version: '2026-01-01 00:00:00',
    };
    const proposed: IsolatedChange = {
      id: first, before: original, after: { subject: 'Matemática', topic: 'Álgebra', subtopic: 'Função afim' },
    };
    const fetchFiltered = async (path: { topic: string; subtopic: string | null }) => {
      const where = buildSelectionWhere(normalizeQuestionBankSelection({
        ...path, subject: 'Matemática', board: 'BANCA', examType: 'MILITAR',
      }));
      const columns: Record<string, string> = { examType: 'exam_type', subsubtopic: 'subsubtopic' };
      const filter = Object.keys(where).map((key, index) => `${columns[key] ?? key} IS NOT DISTINCT FROM $${index + 1}`);
      const { rows } = await db.query<{ id: string }>(`
        SELECT id FROM military_rehearsal.question_bank_items
        WHERE status NOT IN ('DELETED', 'ARCHIVED') AND ${filter.join(' AND ')}
        ORDER BY id
      `, Object.values(where));
      return rows.map(({ id }) => id);
    };
    const readContents = () => db.query(`
      SELECT id, exam_type, board, statement_text, alternatives, correct_answer, status, raw_payload
      FROM military_rehearsal.question_bank_items ORDER BY id
    `);
    const beforeContents = await readContents();
    const beforeLinks = await db.query('SELECT * FROM military_rehearsal.questions');
    assert.deepEqual(await fetchFiltered({ topic: 'Funções', subtopic: null }), [first, second, linked]);
    await assert.rejects(applyInRehearsal(db, 'atomico', [
      proposed, { ...proposed, id: second, before: { ...original, version: 'obsoleto' } },
    ]), /Alteração concorrente/);
    assert.equal((await db.query('SELECT * FROM military_rehearsal.journal')).rows.length, 0);
    assert.deepEqual(await fetchFiltered({ topic: 'Álgebra', subtopic: 'Função afim' }), []);
    for (const id of [linked, outside]) {
      await assert.rejects(applyInRehearsal(db, 'fora', [{ ...proposed, id }]), /fora do escopo ou protegido/);
    }
    await applyInRehearsal(db, 'ensaio', [proposed, { ...proposed, id: second }]);
    assert.deepEqual(await fetchFiltered({ topic: 'Álgebra', subtopic: 'Função afim' }), [first, second]);
    assert.deepEqual(await fetchFiltered({ topic: 'Funções', subtopic: null }), [linked]);
    assert.equal((await db.query('SELECT * FROM military_rehearsal.journal')).rows.length, 2);
    assert.deepEqual((await readContents()).rows, beforeContents.rows);
    assert.deepEqual((await db.query('SELECT * FROM military_rehearsal.questions')).rows, beforeLinks.rows);
    await assert.rejects(applyInRehearsal(db, 'repetido', [proposed]), /Alteração concorrente/);

    await db.query("UPDATE military_rehearsal.question_bank_items SET topic = 'Outro valor' WHERE id = $1", [second]);
    await assert.rejects(revertInRehearsal(db, 'ensaio'), /Alteração concorrente após aplicação/);
    assert.deepEqual(await fetchFiltered({ topic: 'Álgebra', subtopic: 'Função afim' }), [first]);
    await db.query("UPDATE military_rehearsal.question_bank_items SET topic = 'Álgebra' WHERE id = $1", [second]);

    await revertInRehearsal(db, 'ensaio');
    assert.deepEqual(await fetchFiltered({ topic: 'Funções', subtopic: null }), [first, second, linked]);
    assert.deepEqual(await fetchFiltered({ topic: 'Álgebra', subtopic: 'Função afim' }), []);
    const restored = await db.query(`
      SELECT subject, topic, subtopic, taxonomy_path, content_hash
      FROM military_rehearsal.question_bank_items WHERE id IN ($1, $2) ORDER BY id
    `, [first, second]);
    const { version: _version, ...originalTaxonomy } = original;
    assert.deepEqual(restored.rows, [originalTaxonomy, originalTaxonomy]);
    assert.deepEqual((await readContents()).rows, beforeContents.rows);
    assert.deepEqual((await db.query('SELECT * FROM military_rehearsal.questions')).rows, beforeLinks.rows);
    await assert.rejects(revertInRehearsal(db, 'ensaio'), /sem reversão pendente/);
  } finally {
    await db.close();
  }
});
