import { environmentScopedRedisKey, type RedisEnvironment } from '../core/redis-environment.js';

export const WORKER_HEARTBEAT_KEY = 'monitor:worker:heartbeat:v1';
export const WORKER_HEARTBEAT_TTL_SECONDS = 300;
export const WORKER_HEARTBEAT_INTERVAL_MS = 120_000;

export type WorkerHealthClient = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttl: number): Promise<unknown>;
};

export function buildWorkerHeartbeatKey(environment: RedisEnvironment = 'production') {
  return environmentScopedRedisKey(WORKER_HEARTBEAT_KEY, environment);
}

export async function getWorkerHealth(redis: Pick<WorkerHealthClient, 'get'>, environment: RedisEnvironment = 'production') {
  const heartbeat = await redis.get(buildWorkerHeartbeatKey(environment));
  return { ready: Boolean(heartbeat) };
}

export function startWorkerHeartbeat(
  redis: WorkerHealthClient,
  intervalMs = WORKER_HEARTBEAT_INTERVAL_MS,
  environment: RedisEnvironment = 'production',
) {
  const publish = () => {
    void redis.set(
      buildWorkerHeartbeatKey(environment),
      new Date().toISOString(),
      'EX',
      WORKER_HEARTBEAT_TTL_SECONDS,
    ).catch((error: unknown) => {
      console.warn('Falha ao publicar heartbeat do worker', {
        event: 'monitor.worker_heartbeat_failed',
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  publish();
  const timer = setInterval(publish, intervalMs);
  timer.unref?.();

  return () => clearInterval(timer);
}

/** WORKER_HEARTBEAT_REQUIRED=false: modo sob demanda (sem worker contínuo); o heartbeat não é publicado nem exigido. Padrão: true. */
export function workerHeartbeatRequired(source: NodeJS.ProcessEnv = process.env): boolean {
  const raw = source.WORKER_HEARTBEAT_REQUIRED?.trim().toLowerCase();
  return !(raw === 'false' || raw === '0' || raw === 'off');
}

export type WorkerHealthResponse = { statusCode: number; body: { status: 'ok' | 'unavailable'; worker: 'ready' | 'not_ready' | 'on-demand' | 'health_check_failed' } };

export async function resolveWorkerHealthResponse(redis: Pick<WorkerHealthClient, 'get'>, source: NodeJS.ProcessEnv = process.env, environment: RedisEnvironment = 'production'): Promise<WorkerHealthResponse> {
  if (!workerHeartbeatRequired(source)) return { statusCode: 200, body: { status: 'ok', worker: 'on-demand' } };
  try {
    return (await getWorkerHealth(redis, environment)).ready
      ? { statusCode: 200, body: { status: 'ok', worker: 'ready' } }
      : { statusCode: 503, body: { status: 'unavailable', worker: 'not_ready' } };
  } catch (error) {
    console.warn('Falha ao consultar saúde do worker', { event: 'monitor.worker_health_check_failed', error: error instanceof Error ? error.message : String(error) });
    return { statusCode: 503, body: { status: 'unavailable', worker: 'health_check_failed' } };
  }
}
