import { z } from 'zod';

export const databasePoolConfigSchema = z.object({
  DB_POOL_MAX: z.coerce.number().int().min(1).max(20).default(10),
  DB_POOL_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
});

export type DatabasePoolConfig = z.infer<typeof databasePoolConfigSchema>;

export function buildDatabasePoolOptions(
  connectionString: string,
  config: DatabasePoolConfig,
  maxLimit = config.DB_POOL_MAX,
) {
  return {
    connectionString,
    max: Math.min(config.DB_POOL_MAX, maxLimit),
    idleTimeoutMillis: config.DB_POOL_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: 10_000,
  };
}
