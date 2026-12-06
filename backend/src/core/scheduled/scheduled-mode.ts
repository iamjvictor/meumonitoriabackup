import type { ScheduledName } from './scheduled-routes.js';

export function scheduledMode(name: ScheduledName, env: NodeJS.ProcessEnv = process.env): 'worker' | 'http' {
  const key = `SCHEDULED_${name.replaceAll('-', '_').toUpperCase()}_MODE`;
  const mode = env[key] ?? 'worker';
  if (mode !== 'worker' && mode !== 'http') throw new Error(`${key} must be worker or http`);
  return mode;
}

export function startScheduledInterval(name: ScheduledName, run: () => Promise<unknown>, milliseconds: number, env: NodeJS.ProcessEnv = process.env, timer: typeof setInterval = setInterval): ReturnType<typeof setInterval> | null {
  if (scheduledMode(name, env) === 'http') return null;
  const invoke = () => { void run().catch((error) => console.error({ event: 'scheduled.worker_failed', name, errorType: error instanceof Error ? error.name : 'UnknownError' })); };
  const handle = timer(invoke, milliseconds);
  invoke();
  return handle;
}
