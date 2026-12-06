import { TranscriptionError, type TranscriptSegment, type VideoTranscriptResult } from './types.js';

export const SPEECH_V2_DEFAULT_MODEL = 'long';

type Offset = string | { seconds?: string | number; nanos?: number } | number | undefined | null;
type Word = { startOffset?: Offset; endOffset?: Offset; word?: string };
type SpeechResult = { alternatives?: Array<{ transcript?: string; words?: Word[] }>; resultEndOffset?: Offset };
export type SpeechV2BatchOutput = { results?: SpeechResult[]; metadata?: { totalBilledDuration?: Offset } };

/** Accepts "12.340s" (JSON duration), {seconds,nanos} and numbers. Returns null when absent or malformed. */
export function parseDurationSeconds(value: Offset): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const match = /^(-?\d+(?:\.\d+)?)s$/.exec(value.trim());
    return match ? Number(match[1]) : null;
  }
  const seconds = Number(value.seconds ?? 0);
  const nanos = Number(value.nanos ?? 0);
  return Number.isFinite(seconds) && Number.isFinite(nanos) ? seconds + nanos / 1e9 : null;
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;

/**
 * Converts one BatchRecognizeResults JSON (the file written to GCS) into text and timed segments.
 * Uses word offsets when present; otherwise starts at the previous result end and ends at resultEndOffset.
 * Results without a transcript (silence, other channel duplicates) are ignored.
 */
export function parseSpeechV2BatchResult(json: unknown, options: { model?: string; pricePerMinute?: number | null } = {}): VideoTranscriptResult {
  if (!json || typeof json !== 'object') throw new TranscriptionError('STT_INVALID_RESPONSE', 'Speech output is not an object');
  const output = json as SpeechV2BatchOutput;
  if (output.results !== undefined && !Array.isArray(output.results)) throw new TranscriptionError('STT_INVALID_RESPONSE', 'Speech output results is not a list');

  const segments: TranscriptSegment[] = [];
  let cursor = 0;
  for (const result of output.results ?? []) {
    const best = result.alternatives?.[0];
    const text = best?.transcript?.trim();
    const endOffset = parseDurationSeconds(result.resultEndOffset);
    if (!text) { if (endOffset !== null) cursor = Math.max(cursor, endOffset); continue; }
    const words = (best?.words ?? []).filter((word) => parseDurationSeconds(word.startOffset) !== null && parseDurationSeconds(word.endOffset) !== null);
    const start = words.length ? parseDurationSeconds(words[0]!.startOffset)! : cursor;
    const end = words.length ? parseDurationSeconds(words[words.length - 1]!.endOffset)! : (endOffset ?? start);
    const safeStart = Math.max(0, start); const safeEnd = Math.max(safeStart, end);
    segments.push({ startSec: round3(safeStart), endSec: round3(safeEnd), text });
    cursor = Math.max(cursor, safeEnd, endOffset ?? 0);
  }
  segments.sort((a, b) => a.startSec - b.startSec);

  const billed = parseDurationSeconds(output.metadata?.totalBilledDuration);
  const lastEnd = segments.length ? segments[segments.length - 1]!.endSec : 0;
  const durationSec = round3(Math.max(billed ?? 0, lastEnd));
  const pricePerMinute = options.pricePerMinute ?? null;
  return {
    fullText: segments.map((segment) => segment.text).join(' '),
    segments,
    durationSec,
    provider: 'google-stt-v2',
    model: options.model ?? SPEECH_V2_DEFAULT_MODEL,
    costEstimate: pricePerMinute !== null && billed !== null ? Math.round((billed / 60) * pricePerMinute * 10000) / 10000 : null,
  };
}
