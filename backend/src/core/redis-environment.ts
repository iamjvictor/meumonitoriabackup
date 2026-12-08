export type RedisEnvironment = 'sandbox' | 'production';

/** Keeps production keys readable under their existing names; non-production keys are isolated. */
export function environmentScopedRedisKey(key: string, environment: RedisEnvironment) {
  if (environment === 'production') return key;
  if (environment === 'sandbox') return `${environment}:${key}`;
  throw new Error('Redis environment must be explicitly set to production or sandbox.');
}

/** BullMQ uses its prefix for every queue key, including locks and stalled-job metadata. */
export function bullMqPrefix(environment: RedisEnvironment) {
  if (environment === 'production') return 'bull';
  if (environment === 'sandbox') return `${environment}:bull`;
  throw new Error('Redis environment must be explicitly set to production or sandbox.');
}
