import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { TranscriptionError } from '../types.js';
import { cleanSegments, parseSilences, planAudioChunks, transcribeWithWhisper, type WhisperDeps } from '../whisper-transcriber.js';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
function deps(duration: number, fetcher: typeof fetch): WhisperDeps {
  return {
    apiKey: 'k', fetcher, sleep: async () => {}, download: async (_uri, path) => writeFile(path, 'flac'),
    async command(binary, args) {
      if (binary === 'ffprobe') return { stdout: `${duration}\n`, stderr: '' };
      if (args.includes('null')) return { stdout: '', stderr: '[silencedetect] silence_start: 590\n[silencedetect] silence_end: 594 | silence_duration: 4\n' };
      await writeFile(args.at(-1)!, args[args.indexOf('-ss') + 1]!);
      return { stdout: '', stderr: '' };
    },
  };
}

test('corta na pausa mais próxima dos 10 min, sem buraco nem sobreposição', () => {
  const chunks = planAudioChunks(1900, [{ start: 560, end: 562 }, { start: 610, end: 612 }]);
  assert.equal(chunks[0]!.end, 611); assert.equal(chunks.at(-1)!.end, 1900);
  chunks.slice(1).forEach((chunk, index) => assert.equal(chunk.start, chunks[index]!.end));
  assert.deepEqual(planAudioChunks(650, []), [{ start: 0, end: 650 }]);
  assert.deepEqual(parseSilences('silence_start: -0.01\nsilence_end: 2.5 |'), [{ start: 0, end: 2.5 }]);
});
test('aula longa: os tempos de cada trecho voltam para a linha do tempo da aula, na ordem', async () => {
  const bodies: Array<Record<string, any>> = [];
  const result = await transcribeWithWhisper({ audioUri: 'gs://b/a.flac' }, deps(1000, (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)); bodies.push(body);
    const start = Number(Buffer.from(body.input_audio.data, 'base64').toString());
    await new Promise((resolve) => setTimeout(resolve, start === 0 ? 10 : 1));
    return json(200, { text: 'x', segments: [{ start: 1, end: 3, text: ` fala ${start}` }], usage: { cost: 0.001 } });
  }) as typeof fetch));
  assert.deepEqual(result.segments, [{ startSec: 1, endSec: 3, text: 'fala 0' }, { startSec: 593, endSec: 595, text: 'fala 592' }]);
  assert.equal(result.costEstimate, 0.002); assert.equal(result.provider, 'openrouter-whisper');
  assert.equal(bodies[0]!.provider.zdr, true, 'áudio do professor só vai para quem não guarda');
});
test('falha passageira repete só o trecho; sem crédito desiste na hora', async () => {
  let calls = 0;
  const ok = await transcribeWithWhisper({ audioUri: 'gs://b/a' }, deps(60, (async () => (++calls < 3 ? json(503, {}) : json(200, { text: 'oi', segments: [{ start: 0, end: 1, text: 'oi' }] }))) as typeof fetch));
  assert.equal(ok.fullText, 'oi'); assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(transcribeWithWhisper({ audioUri: 'gs://b/a' }, deps(60, (async () => { calls += 1; return json(402, {}); }) as typeof fetch)), (error) => error instanceof TranscriptionError && error.errorCode === 'STT_NO_CREDIT');
  assert.equal(calls, 1);
});
test('silêncio e frase repetida em sequência não viram conteúdo', () => {
  const loop = Array.from({ length: 6 }, (_, index) => ({ start: index, end: index + 1, text: 'Obrigado.' }));
  assert.equal(cleanSegments([...loop, { start: 9, end: 10, text: 'Legendas', no_speech_prob: 0.9, avg_logprob: -1.4 }], 0, 100).length, 2);
});
