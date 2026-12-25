import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrismaClient } from '@prisma/client';
import { indexVideoTranscript } from '../../transcription/index-video-transcript.js';
import { runVideoJob } from '../video-job.js';

const input = { videoId: 'v', version: 1, dispatchKey: 'd', fenceToken: 'f' };
const media = { outputKey: 'hls/master.m3u8', durationSeconds: 14_400, audioKey: 'a.flac' };

for (const [label, failure] of [
  ['prazo da transação', () => Object.assign(new Error('expired transaction'), { name: 'PrismaClientKnownRequestError' })],
  ['queda de conexão', () => new Error('Connection terminated unexpectedly')],
] as const) test(`oscilação do banco depois de horas de codificação (${label}): grava de novo, sem codificar outra vez`, async () => {
  let failures = 3; let encodes = 0; const timeouts = new Set<number | undefined>(); const writes: string[] = [];
  const raw = { async $queryRawUnsafe(sql: string) { writes.push(sql); return [{ storage_key: 's', lesson_id: 'l', ok: 1, id: 'v', processing_token: 't' }] as never; } };
  const db = { ...raw, async $transaction<T>(fn: (tx: typeof raw) => Promise<T>, options?: { timeout: number }) {
    timeouts.add(options?.timeout);
    if (failures-- > 0) throw failure();
    return fn(raw);
  } };
  const outcome = await runVideoJob(input, { db: db as never, newToken: () => 't', writeRetryMs: 0, audioUri: (key) => key, processHls: async () => { encodes += 1; return media; }, transcribe: async ({ guard }) => guard(async () => 'ok') });
  assert.deepEqual(outcome, { status: 'READY', transcription: 'DONE' });
  assert.equal(encodes, 1); assert.deepEqual([...timeouts], [120_000]);
});

test('aula de horas: os trechos entram em poucas gravações e a falha aparece como FAILED', async () => {
  const segments = Array.from({ length: 300 }, (_, index) => ({ text: `trecho ${index}`, startSec: index * 60, endSec: index * 60 + 59 }));
  const fullText = segments.map(({ text }) => text).join(' ');
  const { createHash } = await import('node:crypto');
  let inserts = 0; let broken = false; const statuses: unknown[] = [];
  const db = {
    async $queryRaw(query: { sql: string }) {
      if (/md5\(full_text\)/.test(query.sql)) return [{ text_md5: createHash('md5').update(fullText).digest('hex') }];
      if (/FROM video_course_transcripts/.test(query.sql)) return [{ video_id: 'v', version: 1, language: 'pt-BR', status: 'READY', index_status: 'PENDING', full_text: fullText, segments, duration_sec: 18_000, error_code: null }];
      if (/other\.version/.test(query.sql)) return [];
      return [{ id: 'doc', title: 'Aula' }];
    },
    async $executeRaw(query: { sql: string; values: unknown[] }) {
      if (/INSERT INTO document_chunks/.test(query.sql)) { if (broken) throw new Error('banco fora'); inserts += 1; }
      if (/SET index_status/.test(query.sql)) statuses.push(query.values[0]);
      return 1;
    },
  };
  const deps = { guard: async <T>(effect: (tx: never) => Promise<T>) => effect(db as never), scope: async () => ({ ok: true as const, teacherId: 't', monitorId: 'm', subjectId: 's', courseId: 'c', lessonId: 'l' }), embeddings: { model: 'x', version: '1', createEmbeddings: async (texts: string[]) => texts.map(() => [0.1]) } };
  const result = await indexVideoTranscript(db as unknown as PrismaClient, { videoId: 'v', version: 1 }, deps);
  assert.equal(result.chunkCount, 300); assert.equal(inserts, 8); assert.deepEqual(statuses, ['INDEXED']);
  broken = true;
  await assert.rejects(indexVideoTranscript(db as unknown as PrismaClient, { videoId: 'v', version: 1 }, deps), /banco fora/);
  assert.deepEqual(statuses, ['INDEXED', 'FAILED']);
});

test('posse perdida não é repetida', async () => {
  const { FenceLostError } = await import('../../../../core/tasks/domain-fence.js'); let calls = 0;
  const raw = { async $queryRawUnsafe() { return [{ storage_key: 's', lesson_id: 'l' }] as never; } };
  const db = { ...raw, async $transaction() { calls += 1; throw new FenceLostError('video_course_videos', 'v'); } };
  await assert.rejects(runVideoJob(input, { db: db as never, newToken: () => 't', writeRetryMs: 0, audioUri: (key) => key, processHls: async () => media }), FenceLostError);
  assert.equal(calls, 1);
});
