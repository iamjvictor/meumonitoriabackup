import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { computeQuestionContentHash } from '../../modules/question-bank/services/question-bank-content.service.js';
import { classificationSchema, type ClassificationPath } from './contracts.js';

export interface Transaction {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
export interface RehearsalDatabase {
  transaction<T>(operation: (transaction: Transaction) => Promise<T>): Promise<T>;
}

type Snapshot = ClassificationPath & {
  subject: string;
  taxonomy_path: string[];
  content_hash: string;
  version: string;
};

export type IsolatedChange = {
  id: string;
  before: Snapshot;
  after: ClassificationPath;
};

type Journal = { item_id: string; before_state: Snapshot; after_state: Snapshot };
type Stored = Snapshot & { statement_text: string; alternatives: unknown; correct_answer: string };

const proposedPath = classificationSchema.extend({ subject: z.string().trim().min(1) })
  .refine((path) => !path.subtopic || !!path.topic);
const alternativesSchema = z.array(z.object({ label: z.string(), text: z.string() }));
const currentState = (row: Stored): Snapshot => ({
  subject: row.subject, topic: row.topic, subtopic: row.subtopic,
  taxonomy_path: row.taxonomy_path, content_hash: row.content_hash, version: row.version,
});

// Apenas a suíte isolada fornece esta implementação de banco e as tabelas do ensaio.
async function lockScope(tx: Transaction) {
  await tx.query('LOCK TABLE military_rehearsal.questions IN SHARE ROW EXCLUSIVE MODE');
}

async function readItem(tx: Transaction, id: string) {
  const { rows: [row] } = await tx.query<Stored>(`
    SELECT subject, topic, subtopic, taxonomy_path, content_hash, updated_at::text AS version,
           statement_text, alternatives, correct_answer
    FROM military_rehearsal.question_bank_items AS item
    WHERE id = $1::uuid AND exam_type = 'MILITAR' AND subsubtopic IS NULL
      AND status NOT IN ('DELETED', 'ARCHIVED')
      AND NOT EXISTS (SELECT 1 FROM military_rehearsal.questions WHERE question_bank_item_id = item.id)
    FOR UPDATE OF item
  `, [id]);
  if (!row) throw new Error(`Item fora do escopo ou protegido: ${id}`);
  return row;
}

async function updateItem(tx: Transaction, id: string, snapshot: Omit<Snapshot, 'version'>) {
  const { rows: [row] } = await tx.query<{ version: string }>(`
    UPDATE military_rehearsal.question_bank_items
    SET subject = $2, topic = $3, subtopic = $4, taxonomy_path = $5::jsonb, content_hash = $6,
        updated_at = GREATEST(clock_timestamp()::timestamp, updated_at + interval '1 millisecond')
    WHERE id = $1::uuid
    RETURNING updated_at::text AS version
  `, [id, snapshot.subject, snapshot.topic, snapshot.subtopic, JSON.stringify(snapshot.taxonomy_path), snapshot.content_hash]);
  if (!row) throw new Error(`Atualização sem efeito: ${id}`);
  return { ...snapshot, version: row.version };
}

export async function applyInRehearsal(database: RehearsalDatabase, batch: string, changes: IsolatedChange[]) {
  if (!changes.length || new Set(changes.map(({ id }) => id)).size !== changes.length) {
    throw new Error('Lote vazio ou com IDs repetidos');
  }
  await database.transaction(async (tx) => {
    await lockScope(tx);
    for (const { id, before, after } of [...changes].sort((a, b) => a.id.localeCompare(b.id))) {
      const row = await readItem(tx, id);
      if (!isDeepStrictEqual(currentState(row), before)) throw new Error(`Alteração concorrente: ${id}`);
      const path = proposedPath.parse(after);
      if (isDeepStrictEqual({ subject: row.subject, topic: row.topic, subtopic: row.subtopic }, path)) {
        throw new Error(`Item sem alteração: ${id}`);
      }
      const expected = {
        ...path,
        taxonomy_path: [path.topic ?? path.subject, ...(path.subtopic ? [path.subtopic] : [])],
        content_hash: computeQuestionContentHash({
          provider: '', providerQuestionId: '',
          ...path, statementText: row.statement_text,
          alternatives: alternativesSchema.parse(row.alternatives), correctAnswer: row.correct_answer,
        }),
      };
      const updated = await updateItem(tx, id, expected);
      await tx.query(`
        INSERT INTO military_rehearsal.journal (batch, item_id, before_state, after_state)
        VALUES ($1, $2::uuid, $3::jsonb, $4::jsonb)
      `, [batch, id, JSON.stringify(before), JSON.stringify(updated)]);
    }
  });
}

export async function revertInRehearsal(database: RehearsalDatabase, batch: string) {
  await database.transaction(async (tx) => {
    await lockScope(tx);
    const { rows } = await tx.query<Journal>(`
      SELECT item_id, before_state, after_state
      FROM military_rehearsal.journal WHERE batch = $1 AND reverted_at IS NULL
      ORDER BY item_id FOR UPDATE
    `, [batch]);
    if (!rows.length) throw new Error('Lote sem reversão pendente');
    for (const entry of rows) {
      const row = await readItem(tx, entry.item_id);
      if (!isDeepStrictEqual(currentState(row), entry.after_state)) {
        throw new Error(`Alteração concorrente após aplicação: ${entry.item_id}`);
      }
      await updateItem(tx, entry.item_id, entry.before_state);
    }
    await tx.query('UPDATE military_rehearsal.journal SET reverted_at = clock_timestamp() WHERE batch = $1', [batch]);
  });
}
