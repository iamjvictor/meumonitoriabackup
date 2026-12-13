/**
 * Validação mínima do ambiente do Cloud Run Job `video-processor`.
 * NÃO importa `config/env.ts` (que exige Supabase, Asaas, Redis etc. que o job não usa).
 * Só exige o que o job realmente lê; os erros citam nomes de variáveis, nunca valores.
 */
import { z } from 'zod';

const required = (name: string) => z.string({ error: `${name} obrigatório no job de vídeo` }).trim().min(1, `${name} obrigatório no job de vídeo`);

const baseSchema = z.object({
  DATABASE_URL: required('DATABASE_URL').refine((value) => { try { new URL(value); return true; } catch { return false; } }, 'DATABASE_URL inválida'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(20).default(10),
  DB_POOL_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  COURSE_VIDEOS_GCS_BUCKET: required('COURSE_VIDEOS_GCS_BUCKET'),
  VIDEO_TRANSCRIPTION_ENABLED: z.string().optional(),
});

const transcriptionSchema = z.object({
  OPENROUTER_API_KEY: required('OPENROUTER_API_KEY'),
  OPENROUTER_EMBEDDING_MODEL: required('OPENROUTER_EMBEDDING_MODEL'),
  OPENROUTER_EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(2048),
});

export type VideoJobEnv = {
  DATABASE_URL: string;
  DB_POOL_MAX: number;
  DB_POOL_IDLE_TIMEOUT_MS: number;
  COURSE_VIDEOS_GCS_BUCKET: string;
  transcription: { enabled: false } | { enabled: true; OPENROUTER_API_KEY: string; OPENROUTER_EMBEDDING_MODEL: string; OPENROUTER_EMBEDDING_DIMENSIONS: number };
};

export function parseVideoJobEnv(source: NodeJS.ProcessEnv = process.env): VideoJobEnv {
  const base = baseSchema.safeParse(source);
  const enabled = source.VIDEO_TRANSCRIPTION_ENABLED === 'true';
  const extra = enabled ? transcriptionSchema.safeParse(source) : null;
  const issues = [...(base.success ? [] : base.error.issues), ...(extra && !extra.success ? extra.error.issues : [])];
  if (issues.length > 0) {
    const names = [...new Set(issues.map((issue) => String(issue.path[0] ?? 'ENV')))];
    throw new Error(`VIDEO_JOB_ENV_INVALID: ${names.join(', ')}`);
  }
  const b = base.data!;
  return {
    DATABASE_URL: b.DATABASE_URL, DB_POOL_MAX: b.DB_POOL_MAX, DB_POOL_IDLE_TIMEOUT_MS: b.DB_POOL_IDLE_TIMEOUT_MS, COURSE_VIDEOS_GCS_BUCKET: b.COURSE_VIDEOS_GCS_BUCKET,
    transcription: extra ? { enabled: true, ...extra.data! } : { enabled: false },
  };
}
