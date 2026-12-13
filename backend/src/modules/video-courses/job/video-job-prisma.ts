/** Cliente Prisma do job de vídeo: só DATABASE_URL e o pool (sem `config/env.ts`). */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { buildDatabasePoolOptions } from '../../../config/db-pool-config.js';
import type { VideoJobEnv } from './video-job-env.js';

export function createVideoJobPrisma(env: Pick<VideoJobEnv, 'DATABASE_URL' | 'DB_POOL_MAX' | 'DB_POOL_IDLE_TIMEOUT_MS'>): PrismaClient {
  const pool = new pg.Pool(buildDatabasePoolOptions(env.DATABASE_URL, env));
  return new PrismaClient({ adapter: new PrismaPg(pool) });
}
