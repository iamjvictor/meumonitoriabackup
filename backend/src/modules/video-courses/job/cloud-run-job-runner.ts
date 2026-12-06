/**
 * Disparo de execução de Cloud Run Job (Admin API v2, REST) com overrides de env.
 * Sem SDK extra: usa google-auth-library (ADC da service account do Cloud Run).
 */
export type JobRunRequest = { env: Record<string, string>; timeoutSeconds?: number };
export type JobRunResult = { executionName: string };
export interface CloudRunJobRunner { run(request: JobRunRequest): Promise<JobRunResult> }

export class CloudRunJobRunError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'CloudRunJobRunError'; }
  get permanent() { return this.status === 400 || this.status === 403 || this.status === 404; }
}

type AuthClient = { getRequestHeaders(url?: string): Promise<Record<string, string> | Headers> };

export function createCloudRunJobRunner(config: { project: string; location: string; job: string; fetcher?: typeof fetch; auth?: () => Promise<AuthClient> }): CloudRunJobRunner {
  const url = `https://run.googleapis.com/v2/projects/${encodeURIComponent(config.project)}/locations/${encodeURIComponent(config.location)}/jobs/${encodeURIComponent(config.job)}:run`;
  const getAuth = config.auth ?? (async () => {
    const { GoogleAuth } = await import('google-auth-library');
    return new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] }).getClient() as unknown as AuthClient;
  });
  const fetcher = config.fetcher ?? fetch;
  return {
    async run(request) {
      const client = await getAuth();
      const raw = await client.getRequestHeaders(url);
      const headers = raw instanceof Headers ? Object.fromEntries(raw.entries()) : raw;
      const body = {
        overrides: {
          containerOverrides: [{ env: Object.entries(request.env).map(([name, value]) => ({ name, value })) }],
          ...(request.timeoutSeconds ? { timeout: `${request.timeoutSeconds}s` } : {}),
        },
      };
      const response = await fetcher(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const json = await response.json().catch(() => ({})) as { name?: string; metadata?: { name?: string }; error?: { message?: string } };
      if (!response.ok) throw new CloudRunJobRunError(response.status, json.error?.message ?? `Cloud Run jobs.run falhou (${response.status})`);
      const executionName = json.metadata?.name ?? json.name;
      if (!executionName) throw new CloudRunJobRunError(502, 'Cloud Run jobs.run sem nome de execução/operação');
      return { executionName };
    },
  };
}

export function createCloudRunJobRunnerFromEnv(source: NodeJS.ProcessEnv = process.env): CloudRunJobRunner {
  const need = (name: string) => {
    const value = source[name]?.trim();
    if (!value) throw new Error(`${name} obrigatório para TASK_QUEUE_DRIVER_VIDEO_PROCESSING=cloudtasks`);
    return value;
  };
  return createCloudRunJobRunner({ project: need('CLOUD_TASKS_PROJECT'), location: need('CLOUD_TASKS_LOCATION'), job: source.VIDEO_PROCESSOR_JOB?.trim() || 'video-processor' });
}
