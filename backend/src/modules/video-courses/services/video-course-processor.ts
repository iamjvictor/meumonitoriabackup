export type VideoProcessorEnv = Record<string, string | undefined>;
export type VideoProcessorResult =
  | { status: 'PROCESSING'; providerJobId: string }
  | { status: 'READY'; outputKey: string; durationSeconds: number }
  | { status: 'FAILED'; errorCode: string };

function required(env: VideoProcessorEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`VIDEO_PROCESSOR_NOT_CONFIGURED:${key}`);
  return value;
}

export async function requestVideoProcessing(input: {
  env?: VideoProcessorEnv;
  fetcher?: typeof fetch;
  videoId: string;
  idempotencyKey: string;
  sourceKey: string;
  providerJobId?: string | null;
}): Promise<VideoProcessorResult> {
  const env = input.env ?? process.env;
  const baseUrl = required(env, 'VIDEO_COURSES_PROCESSOR_URL').replace(/\/$/, '');
  const processorUrl = new URL(baseUrl);
  if (processorUrl.protocol !== 'https:' && !(processorUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(processorUrl.hostname))) throw new Error('VIDEO_PROCESSOR_URL_MUST_USE_HTTPS');
  if (processorUrl.username || processorUrl.password || processorUrl.search || processorUrl.hash) throw new Error('VIDEO_PROCESSOR_URL_INVALID');
  const token = required(env, 'VIDEO_COURSES_PROCESSOR_TOKEN');
  const bucket = required(env, 'COURSE_VIDEOS_GCS_BUCKET');
  const apiEndpoint = env.STORAGE_EMULATOR_HOST?.trim();
  const target = input.providerJobId
    ? `${baseUrl}/v1/jobs/${encodeURIComponent(input.providerJobId)}`
    : `${baseUrl}/v1/jobs`;
  const response = await (input.fetcher ?? fetch)(target, {
    method: input.providerJobId ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(input.providerJobId ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': input.idempotencyKey }),
    },
    ...(input.providerJobId ? {} : { body: JSON.stringify({
      videoId: input.videoId,
      source: { provider: 'gcs', bucket, ...(apiEndpoint ? { apiEndpoint } : {}), key: input.sourceKey },
      outputPrefix: `video-courses/${input.videoId}/hls/`,
      output: { provider: 'gcs', bucket, ...(apiEndpoint ? { apiEndpoint } : {}) },
      format: 'HLS_ADAPTIVE',
    }) }),
    signal: AbortSignal.timeout(20_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`VIDEO_PROCESSOR_HTTP_${response.status}`);
  const body = await response.json() as Record<string, unknown>;
  if (body.status === 'PROCESSING' && typeof body.jobId === 'string' && body.jobId) return { status: 'PROCESSING', providerJobId: body.jobId };
  if (body.status === 'READY' && typeof body.outputKey === 'string' && body.outputKey.startsWith(`video-courses/${input.videoId}/hls/`) && Number.isSafeInteger(body.durationSeconds) && Number(body.durationSeconds) > 0) {
    return { status: 'READY', outputKey: body.outputKey, durationSeconds: Number(body.durationSeconds) };
  }
  if (body.status === 'FAILED' && typeof body.errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(body.errorCode)) return { status: 'FAILED', errorCode: body.errorCode };
  throw new Error('VIDEO_PROCESSOR_INVALID_RESPONSE');
}
