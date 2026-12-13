/** Ambiente mínimo do video-processor: validação própria, grafo sem `config/env.ts`, entrada executável só com as variáveis do job. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { parseVideoJobEnv } from '../video-job-env.js';
import { createVideoJobEmbeddings } from '../video-job-embeddings.js';

const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const MINIMAL = { DATABASE_URL: 'postgresql://user:pass@localhost:5432/db', COURSE_VIDEOS_GCS_BUCKET: 'bucket-teste' };

test('ambiente mínimo (DATABASE_URL + bucket) passa e aplica defaults do pool', () => {
  const env = parseVideoJobEnv(MINIMAL);
  assert.equal(env.DB_POOL_MAX, 10);
  assert.equal(env.transcription.enabled, false);
});

test('falha cita só nomes das variáveis, nunca valores', () => {
  assert.throws(() => parseVideoJobEnv({ DATABASE_URL: 'segredo-invalido-123' }), (e: Error) => /VIDEO_JOB_ENV_INVALID: DATABASE_URL, COURSE_VIDEOS_GCS_BUCKET/.test(e.message) && !e.message.includes('segredo-invalido-123'));
});

test('transcrição ligada exige OpenRouter; desligada não', () => {
  assert.throws(() => parseVideoJobEnv({ ...MINIMAL, VIDEO_TRANSCRIPTION_ENABLED: 'true' }), /OPENROUTER_API_KEY, OPENROUTER_EMBEDDING_MODEL/);
  const env = parseVideoJobEnv({ ...MINIMAL, VIDEO_TRANSCRIPTION_ENABLED: 'true', OPENROUTER_API_KEY: 'k', OPENROUTER_EMBEDDING_MODEL: 'm' });
  assert.equal(env.transcription.enabled && env.transcription.OPENROUTER_EMBEDDING_DIMENSIONS, 2048);
});

test('embeddings do job: ordena por índice, valida dimensão e não vaza a chave no erro', async () => {
  const fetcher = (async () => new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }))) as typeof fetch;
  const client = createVideoJobEmbeddings({ apiKey: 'chave-secreta', model: 'm', dimensions: 2, fetcher });
  assert.deepEqual(await client.createEmbeddings(['a', 'b']), [[1, 0], [0, 1]]);
  await assert.rejects(createVideoJobEmbeddings({ apiKey: 'chave-secreta', model: 'm', dimensions: 3, fetcher }).createEmbeddings(['a', 'b']), (e: Error) => !e.message.includes('chave-secreta'));
});

test('grafo de imports do video-job (estático e dinâmico) não inclui config/env.ts nem lib/prisma.ts', () => {
  const configPath = ts.findConfigFile(backendRoot, ts.sys.fileExists, 'tsconfig.json')!;
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, backendRoot);
  const program = ts.createProgram({ rootNames: [join(backendRoot, 'src/video-job.ts')], options: { ...parsed.options, noEmit: true } });
  const files = program.getSourceFiles().map((f) => relative(backendRoot, f.fileName).split(sep).join('/')).filter((f) => f.startsWith('src/'));
  assert.ok(files.includes('src/video-job.ts') && files.includes('src/modules/video-courses/job/video-job-env.ts'), 'grafo deve incluir o job e a validação própria');
  assert.ok(files.length > 10, 'grafo deveria ter sido resolvido');
  assert.deepEqual(files.filter((f) => f === 'src/config/env.ts' || f === 'src/lib/prisma.ts' || f === 'src/worker/client/openrouter.client.ts'), []);
});

test('entrada do job com só as variáveis necessárias passa da validação de ambiente', () => {
  const run = (extra: Record<string, string>) => spawnSync(process.execPath, ['--import', 'tsx', 'src/video-job.ts'], {
    cwd: backendRoot, encoding: 'utf8', timeout: 60_000,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...extra },
  });
  const ok = run({ ...MINIMAL });
  // Sem VIDEO_VERSION/VIDEO_ID o job para em videoJobInputFromEnv, depois da validação de ambiente.
  assert.notEqual(ok.status, 0);
  assert.match(ok.stderr, /VIDEO_VERSION obrigatório no job de vídeo/);
  assert.doesNotMatch(ok.stderr, /VIDEO_JOB_ENV_INVALID|SUPABASE|ASAAS|REDIS_URL|Invalid environment/i);
  const bad = run({});
  assert.match(bad.stderr, /VIDEO_JOB_ENV_INVALID: DATABASE_URL, COURSE_VIDEOS_GCS_BUCKET/);
});
