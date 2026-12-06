import { prisma } from '../lib/prisma.js';

export type GenerationUnit = { stage: 'QUESTIONS' | 'FLASHCARDS'; unitKey: string; contentHash: string; documentId?: string | null };

/** Memoiza a saída de uma unidade de geração: o primeiro payload gravado vence e todas as execuções (reentregas e concorrentes) usam ele. */
export type GenerationMemo = <T>(unit: GenerationUnit, produce: () => Promise<T>) => Promise<{ value: T; reused: boolean }>;

export const passthroughGenerationMemo: GenerationMemo = async (_unit, produce) => ({ value: await produce(), reused: false });

type Db = Pick<typeof prisma, '$queryRaw' | '$executeRaw'>;

/** Janela de reaproveitamento: cobre reentregas/retentativas (horas); reprocessamento posterior gera de novo. */
export const GENERATION_SNAPSHOT_TTL_HOURS = 24;

export function createPrismaGenerationMemo(db: Db = prisma, ttlHours = GENERATION_SNAPSHOT_TTL_HOURS): GenerationMemo {
  const read = async (unit: GenerationUnit) => {
    const rows = await db.$queryRaw<Array<{ payload: unknown }>>`
      SELECT payload FROM document_generation_snapshots
      WHERE stage = ${unit.stage} AND unit_key = ${unit.unitKey} AND content_hash = ${unit.contentHash}
        AND created_at > now() - make_interval(hours => ${ttlHours}::int)`;
    return rows[0];
  };
  return async <T>(unit: GenerationUnit, produce: () => Promise<T>) => {
    const existing = await read(unit);
    if (existing) return { value: existing.payload as T, reused: true };
    const value = await produce();
    const payload = JSON.stringify(value ?? null);
    const inserted = await db.$executeRaw`
      INSERT INTO document_generation_snapshots (stage, unit_key, content_hash, document_id, payload)
      VALUES (${unit.stage}, ${unit.unitKey}, ${unit.contentHash}, ${unit.documentId ?? null}::uuid, ${payload}::jsonb)
      ON CONFLICT (stage, unit_key, content_hash) DO UPDATE
        SET payload = EXCLUDED.payload, document_id = EXCLUDED.document_id, created_at = now()
        WHERE document_generation_snapshots.created_at <= now() - make_interval(hours => ${ttlHours}::int)`;
    if (inserted === 1) return { value: JSON.parse(payload) as T, reused: false };
    const winner = await read(unit);
    if (!winner) throw new Error('Snapshot de geração desapareceu após conflito.');
    return { value: winner.payload as T, reused: true };
  };
}

export const prismaGenerationMemo = createPrismaGenerationMemo();
