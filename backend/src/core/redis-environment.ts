export type RedisEnvironment = 'sandbox' | 'production';

/** Keeps production keys readable under their existing names; non-production keys are isolated. */
export function environmentScopedRedisKey(key: string, environment: RedisEnvironment) {
  return environment === 'production' ? key : `${environment}:${key}`;
}

/** BullMQ uses its prefix for every queue key, including locks and stalled-job metadata. */
export function bullMqPrefix(environment: RedisEnvironment) {
  return environment === 'production' ? 'bull' : `${environment}:bull`;
}
