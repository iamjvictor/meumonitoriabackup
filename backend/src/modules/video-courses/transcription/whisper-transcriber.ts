/**
 * Transcrição por Whisper (OpenRouter): cerca de um quinto do preço do Google Speech e alguns segundos por hora de aula.
 * O áudio é cortado em trechos de ~10 min numa pausa da fala, cada trecho é repetido sozinho se falhar, e os tempos
 * voltam para a linha do tempo da aula. Só provedores sem retenção de dados (ZDR).
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscriptionError, type TranscriptSegment, type VideoTranscriptResult } from './types.js';

export const WHISPER_DEFAULT_MODEL = 'openai/whisper-large-v3-turbo';
/** Ordem medida em 25/12/2026: a DeepInfra é mais barata, mas perde frases na emenda de cada 30 s. */
export const WHISPER_DEFAULT_PROVIDERS = ['groq', 'primeintellect'];
const ENDPOINT = 'https://openrouter.ai/api/v1/audio/transcriptions';
const CHUNK_SECONDS = 600;
const SEARCH_WINDOW_SECONDS = 60;
const CHUNK_TIMEOUT_MS = 180_000;
const ATTEMPTS = 4;

type Command = (binary: string, args: string[], signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>;
export type WhisperDeps = {
  apiKey: string;
  model?: string;
  providers?: string[];
  download: (audioUri: string, destination: string) => Promise<void>;
  fetcher?: typeof fetch;
  command?: Command;
  concurrency?: number;
  tempDir?: string;
  ffmpeg?: string;
  ffprobe?: string;
  sleep?: (ms: number) => Promise<void>;
};
type WhisperSegment = { start?: number; end?: number; text?: string; avg_logprob?: number; no_speech_prob?: number };
type WhisperResponse = { text?: string; segments?: WhisperSegment[]; usage?: { cost?: number }; error?: { message?: string } };

const runCommand: Command = (binary, args, signal) => new Promise((resolve, reject) => {
  const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], ...(signal ? { signal } : {}) });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  // Uma linha por pausa: 12 h de aula cabem com folga; o teto só protege de saída descontrolada.
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8_000_000); });
  child.once('error', reject);
  child.once('close', (code) => code === 0 ? resolve({ stdout, stderr }) : reject(new TranscriptionError('STT_AUDIO_SPLIT_FAILED', `ffmpeg exit ${code}: ${stderr.slice(-500)}`)));
});

/** Corta perto de cada 10 min, no meio da pausa mais próxima; sem pausa na janela, corta no tempo exato. */
export function planAudioChunks(durationSec: number, silences: Array<{ start: number; end: number }>, chunkSeconds = CHUNK_SECONDS): Array<{ start: number; end: number }> {
  const chunks: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (durationSec - start > chunkSeconds + SEARCH_WINDOW_SECONDS) {
    const target = start + chunkSeconds;
    const cut = silences.map((silence) => (silence.start + silence.end) / 2)
      .filter((middle) => Math.abs(middle - target) <= SEARCH_WINDOW_SECONDS)
      .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0] ?? target;
    chunks.push({ start, end: cut });
    start = cut;
  }
  chunks.push({ start, end: durationSec });
  return chunks;
}

export function parseSilences(stderr: string): Array<{ start: number; end: number }> {
  const silences: Array<{ start: number; end: number }> = [];
  let start: number | null = null;
  for (const match of stderr.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    const value = Number(match[2]);
    if (match[1] === 'start') start = Math.max(0, value);
    else if (start !== null) { silences.push({ start, end: value }); start = null; }
  }
  return silences;
}

/** Em trecho sem fala o Whisper inventa texto ou repete a mesma frase; os dois casos ficam de fora. */
export function cleanSegments(segments: WhisperSegment[], offset: number, limit: number): TranscriptSegment[] {
  const result: TranscriptSegment[] = [];
  let repeated = 0;
  for (const segment of segments) {
    const text = segment.text?.trim();
    if (!text || !Number.isFinite(segment.start) || !Number.isFinite(segment.end)) continue;
    if ((segment.no_speech_prob ?? 0) > 0.6 && (segment.avg_logprob ?? 0) < -1) continue;
    repeated = result.at(-1)?.text === text ? repeated + 1 : 0;
    if (repeated >= 2) continue;
    const startSec = Math.min(limit, offset + Math.max(0, segment.start!));
    result.push({ startSec: round3(startSec), endSec: round3(Math.min(limit, Math.max(startSec, offset + segment.end!))), text });
  }
  return result;
}

export async function transcribeWithWhisper(input: { audioUri: string; signal?: AbortSignal }, deps: WhisperDeps): Promise<VideoTranscriptResult> {
  const command = deps.command ?? runCommand;
  const model = deps.model ?? WHISPER_DEFAULT_MODEL;
  const ffmpeg = deps.ffmpeg ?? 'ffmpeg';
  const directory = await mkdtemp(join(deps.tempDir ?? tmpdir(), 'mmia-whisper-'));
  try {
    const audio = join(directory, 'audio.flac');
    try { await deps.download(input.audioUri, audio); } catch (error) { throw new TranscriptionError('STT_AUDIO_NOT_FOUND', message(error), true); }
    const durationSec = Number((await command(deps.ffprobe ?? 'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', audio], input.signal)).stdout.trim());
    if (!Number.isFinite(durationSec) || durationSec <= 0) throw new TranscriptionError('STT_INVALID_AUDIO', 'Áudio sem duração');
    const silences = durationSec > CHUNK_SECONDS + SEARCH_WINDOW_SECONDS
      ? parseSilences((await command(ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-i', audio, '-af', 'silencedetect=noise=-32dB:d=0.35', '-f', 'null', '-'], input.signal)).stderr)
      : [];
    const chunks = planAudioChunks(durationSec, silences);
    const results: Array<{ segments: TranscriptSegment[]; cost: number }> = new Array(chunks.length);
    const failed = new AbortController();
    const signal = input.signal ? AbortSignal.any([input.signal, failed.signal]) : failed.signal;
    let next = 0;
    const lane = async () => {
      while (next < chunks.length) {
        signal.throwIfAborted();
        const index = next++;
        const chunk = chunks[index]!;
        const path = join(directory, `trecho-${index}.ogg`);
        await command(ffmpeg, ['-nostdin', '-v', 'error', '-ss', chunk.start.toFixed(3), '-t', (chunk.end - chunk.start).toFixed(3), '-i', audio, '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', path], signal);
        const response = await requestChunk(await readFile(path), { ...deps, model }, signal);
        await rm(path, { force: true });
        results[index] = { segments: cleanSegments(response.segments ?? [], chunk.start, chunk.end), cost: response.usage?.cost ?? 0 };
      }
    };
    const lanes = await Promise.allSettled(Array.from({ length: Math.min(deps.concurrency ?? 3, chunks.length) }, () => lane().catch((error) => { failed.abort(error); throw error; })));
    input.signal?.throwIfAborted();
    if (lanes.some((item) => item.status === 'rejected')) throw failed.signal.reason;
    const segments = results.flatMap((item) => item.segments);
    return {
      fullText: segments.map((segment) => segment.text).join(' '), segments, durationSec: round3(durationSec),
      provider: 'openrouter-whisper', model, costEstimate: Math.round(results.reduce((sum, item) => sum + item.cost, 0) * 1e6) / 1e6,
    };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function requestChunk(audio: Buffer, deps: WhisperDeps & { model: string }, signal: AbortSignal): Promise<WhisperResponse> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const providers = deps.providers?.length ? deps.providers : WHISPER_DEFAULT_PROVIDERS;
  const body = JSON.stringify({
    model: deps.model, language: 'pt', input_audio: { data: audio.toString('base64'), format: 'ogg' },
    response_format: 'verbose_json', timestamp_granularities: ['segment'],
    provider: { zdr: true, data_collection: 'deny', only: providers, order: providers },
  });
  for (let attempt = 1; ; attempt += 1) {
    let failure: TranscriptionError;
    try {
      const response = await (deps.fetcher ?? fetch)(ENDPOINT, {
        method: 'POST', body, headers: { Authorization: `Bearer ${deps.apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(CHUNK_TIMEOUT_MS)]),
      });
      const payload = await response.json().catch(() => null) as WhisperResponse | null;
      if (response.ok && payload && Array.isArray(payload.segments)) return payload;
      if (response.ok && payload && !payload.text?.trim()) return { segments: [], usage: payload.usage };
      const retryable = response.ok || response.status === 408 || response.status === 429 || response.status >= 500;
      const code = response.status === 402 ? 'STT_NO_CREDIT' : response.status === 401 ? 'STT_UNAUTHENTICATED' : response.status === 429 ? 'STT_QUOTA_EXCEEDED' : 'STT_PROVIDER_ERROR';
      failure = new TranscriptionError(code, `Whisper respondeu ${response.status}: ${payload?.error?.message?.slice(0, 200) ?? 'sem segmentos'}`, retryable);
    } catch (error) {
      signal.throwIfAborted();
      failure = new TranscriptionError('STT_UNAVAILABLE', message(error), true);
    }
    if (!failure.retryable || attempt >= ATTEMPTS) throw failure;
    await sleep(2_000 * 2 ** (attempt - 1));
    signal.throwIfAborted();
  }
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
