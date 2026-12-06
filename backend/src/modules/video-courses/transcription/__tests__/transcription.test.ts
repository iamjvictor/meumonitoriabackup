import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createGoogleSpeechBatchClient, parseSpeechV2BatchResult, transcribeVideoAudio, TranscriptionError, type SpeechBatchClient, type SpeechOperation } from '../index.js';

const fixtureText = readFileSync(fileURLToPath(new URL('./fixtures/speech-v2-batch-output.json', import.meta.url)), 'utf8');
const audio = 'gs://bucket/transcripts-audio/video-1/v1.flac'; const prefix = 'gs://bucket/transcripts-out/video-1/v1/';
const input = { audioGcsUri: audio, outputGcsPrefix: prefix, language: 'pt-BR' as const };
const output = `${prefix}audio_transcript.json`;

function fakeSpeech(steps: SpeechOperation[], seen: { started: unknown[]; polled: string[] } = { started: [], polled: [] }): SpeechBatchClient & { seen: typeof seen } {
  let index = 0;
  return { seen, async start(request) { seen.started.push(request); return steps[index++]!; }, async poll(name) { seen.polled.push(name); return steps[index++]!; } };
}
const running = { name: 'projects/p/locations/global/operations/op-1', done: false };
const finished: SpeechOperation = { name: running.name, done: true, results: { [audio]: { uri: output } }, totalBilledDurationSec: 30 };

test('parser: fullText and segments from a realistic v2 batch output (word offsets, resultEndOffset, object duration)', () => {
  const result = parseSpeechV2BatchResult(JSON.parse(fixtureText), { pricePerMinute: 0.016 });
  assert.deepEqual(result.segments, [
    { startSec: 0.48, endSec: 8.64, text: 'Olá, pessoal. Hoje vamos estudar equações do segundo grau.' },
    { startSec: 9.36, endSec: 14.76, text: 'A fórmula de Bhaskara resolve qualquer equação desse tipo.' },
    { startSec: 20, endSec: 26.5, text: 'Sem timestamps por palavra neste trecho.' },
  ]);
  assert.equal(result.fullText, 'Olá, pessoal. Hoje vamos estudar equações do segundo grau. A fórmula de Bhaskara resolve qualquer equação desse tipo. Sem timestamps por palavra neste trecho.');
  assert.equal(result.durationSec, 30); assert.equal(result.provider, 'google-stt-v2'); assert.equal(result.model, 'long');
  assert.equal(result.costEstimate, 0.008);
  assert.equal(parseSpeechV2BatchResult(JSON.parse(fixtureText)).costEstimate, null);
});

test('parser: empty output is a valid silent transcript; malformed output is rejected', () => {
  const empty = parseSpeechV2BatchResult({});
  assert.deepEqual({ text: empty.fullText, segments: empty.segments, duration: empty.durationSec }, { text: '', segments: [], duration: 0 });
  assert.throws(() => parseSpeechV2BatchResult(null), (e: unknown) => e instanceof TranscriptionError && e.errorCode === 'STT_INVALID_RESPONSE');
  assert.throws(() => parseSpeechV2BatchResult({ results: 'x' }), (e: unknown) => e instanceof TranscriptionError && e.errorCode === 'STT_INVALID_RESPONSE');
});

test('transcribe: long running operation is polled until done, then output is read from GCS', async () => {
  const speech = fakeSpeech([running, running, finished]); const sleeps: number[] = []; const reads: string[] = [];
  const result = await transcribeVideoAudio(input, { speech, storage: { async readText(uri) { reads.push(uri); return fixtureText; } }, pollIntervalMs: 5000, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(speech.seen.started, [{ ...input, model: 'long' }]);
  assert.deepEqual(speech.seen.polled, [running.name, running.name]); assert.deepEqual(sleeps, [5000, 5000]); assert.deepEqual(reads, [output]);
  assert.equal(result.segments.length, 3); assert.equal(result.durationSec, 30);
});

test('transcribe: AbortSignal stops polling and never reads output', async () => {
  const controller = new AbortController(); const speech = fakeSpeech([running, running, finished]); let reads = 0;
  const promise = transcribeVideoAudio(input, { speech, storage: { async readText() { reads++; return fixtureText; } }, signal: controller.signal, sleep: async () => { controller.abort(new DOMException('stop', 'AbortError')); } });
  await assert.rejects(promise, (e: Error) => e.name === 'AbortError');
  assert.equal(speech.seen.polled.length, 0); assert.equal(reads, 0);
  await assert.rejects(transcribeVideoAudio(input, { speech: fakeSpeech([finished]), storage: { async readText() { return fixtureText; } }, signal: controller.signal }), (e: Error) => e.name === 'AbortError');
});

test('transcribe: poll timeout is a retryable errorCode', async () => {
  let clock = 0; const speech = fakeSpeech([running, running, running, running]);
  await assert.rejects(transcribeVideoAudio(input, { speech, storage: { async readText() { return ''; } }, timeoutMs: 1000, pollIntervalMs: 400, sleep: async () => { clock += 400; }, now: () => clock }),
    (e: unknown) => e instanceof TranscriptionError && e.errorCode === 'STT_POLL_TIMEOUT' && e.retryable);
});

test('transcribe: provider errors map to stable errorCode and retryability', async () => {
  const cases: Array<[SpeechOperation, string, boolean]> = [
    [{ name: 'o', done: true, error: { code: 3, message: 'bad audio' } }, 'STT_INVALID_AUDIO', false],
    [{ name: 'o', done: true, error: { code: 7, message: 'denied' } }, 'STT_PERMISSION_DENIED', false],
    [{ name: 'o', done: true, error: { code: 8, message: 'quota' } }, 'STT_QUOTA_EXCEEDED', true],
    [{ name: 'o', done: true, results: { [audio]: { error: { code: 5, message: 'missing' } } } }, 'STT_AUDIO_NOT_FOUND', false],
    [{ name: 'o', done: true, results: {} }, 'STT_NO_OUTPUT', false],
  ];
  for (const [operation, code, retryable] of cases) {
    await assert.rejects(transcribeVideoAudio(input, { speech: fakeSpeech([operation]), storage: { async readText() { return fixtureText; } } }), (e: unknown) => e instanceof TranscriptionError && e.errorCode === code && e.retryable === retryable, code);
  }
  await assert.rejects(transcribeVideoAudio(input, { speech: { async start() { throw Object.assign(new Error('unavailable'), { code: 14 }); }, async poll() { return finished; } }, storage: { async readText() { return ''; } } }), (e: unknown) => e instanceof TranscriptionError && e.errorCode === 'STT_UNAVAILABLE' && e.retryable);
  await assert.rejects(transcribeVideoAudio(input, { speech: fakeSpeech([finished]), storage: { async readText() { return 'not json'; } } }), (e: unknown) => e instanceof TranscriptionError && e.errorCode === 'STT_INVALID_RESPONSE');
  await assert.rejects(transcribeVideoAudio(input, { speech: fakeSpeech([finished]), storage: { async readText() { throw new Error('gcs down'); } } }), (e: unknown) => e instanceof TranscriptionError && e.errorCode === 'STT_OUTPUT_READ_FAILED' && e.retryable);
  await assert.rejects(transcribeVideoAudio({ ...input, audioGcsUri: 'https://x/y' }, { speech: fakeSpeech([]), storage: { async readText() { return ''; } } }), (e: unknown) => e instanceof TranscriptionError && e.errorCode === 'STT_INVALID_INPUT');
});

test('REST client builds batchRecognize request (pt-BR, punctuation, word offsets, GCS output) and maps HTTP errors', async () => {
  const calls: Array<{ url: string; method: string; body?: { config?: unknown; files?: unknown; recognitionOutputConfig?: unknown }; auth: string }> = [];
  const responses = [
    { ok: true, status: 200, body: { name: 'projects/p/locations/global/operations/1', done: false } },
    { ok: true, status: 200, body: { name: 'projects/p/locations/global/operations/1', done: true, response: { results: { [audio]: { uri: output } }, totalBilledDuration: '30s' } } },
    { ok: false, status: 429, body: {} },
  ];
  const client = createGoogleSpeechBatchClient({ projectId: 'p', getAccessToken: async () => 'token-x', fetch: async (url, init) => { const r = responses.shift()!; calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.authorization! }); return { ok: r.ok, status: r.status, async json() { return r.body; }, async text() { return JSON.stringify(r.body); } }; } });
  const started = await client.start({ ...input, model: 'long' });
  assert.equal(calls[0]!.url, 'https://speech.googleapis.com/v2/projects/p/locations/global/recognizers/_:batchRecognize');
  assert.deepEqual(calls[0]!.body!.config, { autoDecodingConfig: {}, languageCodes: ['pt-BR'], model: 'long', features: { enableAutomaticPunctuation: true, enableWordTimeOffsets: true } });
  assert.deepEqual(calls[0]!.body!.files, [{ uri: audio }]); assert.deepEqual(calls[0]!.body!.recognitionOutputConfig, { gcsOutputConfig: { uri: prefix } });
  assert.equal(calls[0]!.auth, 'Bearer token-x'); assert.equal(started.done, false);
  const done = await client.poll(started.name);
  assert.equal(calls[1]!.url, `https://speech.googleapis.com/v2/${started.name}`); assert.equal(done.done, true); assert.equal(done.totalBilledDurationSec, 30); assert.equal(done.results?.[audio]?.uri, output);
  await assert.rejects(client.poll(started.name), (e: { code?: number }) => e.code === 8);
});
