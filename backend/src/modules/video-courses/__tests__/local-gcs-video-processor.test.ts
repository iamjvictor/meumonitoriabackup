import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import test from 'node:test';
import type { CourseVideoStorage } from '../storage/course-video-gcs.storage.js';
import type { VideoDelivery } from '../storage/r2-video-delivery.js';
import { processVideoToGcsHls } from '../services/local-gcs-video-processor.js';

const VIDEO_ID = 'c42de410-7c64-4a27-a3b7-b33b8b71f15c';
const PREFIX = `video-courses/${VIDEO_ID}/hls/`;

function memoryStorage() {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  const storage: CourseVideoStorage = {
    async createResumableUpload() { return 'http://local.invalid/upload'; },
    async getMetadata(key) { const object = objects.get(key); return { sizeBytes: object?.bytes.length ?? 0, contentType: object?.contentType ?? null, etag: null }; },
    async delete(key) { objects.delete(key); },
    readStream() { throw new Error('not used'); },
    async downloadToFile(_key, destination) { await writeFile(destination, Buffer.from('synthetic source')); },
    async uploadFromFile(key, source, contentType) { objects.set(key, { bytes: await readFile(source), contentType }); },
    async uploadBuffer(key, bytes, contentType) { objects.set(key, { bytes, contentType }); },
    async createSignedReadUrl() { throw new Error('not used'); },
  };
  return { objects, storage };
}

/** Simula o ffmpeg: escreve master + playlist e 2 segmentos por variante, como a escada real. */
function fakeRunner(commands: Array<{ binary: string; args: string[] }>, streams: object[]) {
  return async (binary: string, args: string[]) => {
    commands.push({ binary, args });
    if (binary === 'ffprobe') return JSON.stringify({ format: { duration: '12.2' }, streams });
    if (!args.includes('-master_pl_name')) return '';
    const playlistTemplate = args.at(-1)!;
    const segmentTemplate = args[args.indexOf('-hls_segment_filename') + 1]!;
    const outputDir = dirname(dirname(playlistTemplate));
    for (const name of ['720p', '360p']) {
      await mkdir(`${outputDir}/${name}`, { recursive: true });
      for (const index of ['0000', '0001']) await writeFile(segmentTemplate.replace('%v', name).replace('%04d', index), Buffer.from(`seg-${name}-${index}`));
      await writeFile(playlistTemplate.replace('%v', name), '#EXTM3U\n#EXTINF:6.0,\nsegment-0000.ts\n#EXTINF:6.0,\nsegment-0001.ts\n#EXT-X-ENDLIST\n');
    }
    await writeFile(`${outputDir}/master.m3u8`, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2120800,RESOLUTION=1280x720\n720p/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=730400,RESOLUTION=640x360\n360p/index.m3u8\n');
    return '';
  };
}

const EXPECTED_KEYS = [
  'master.m3u8',
  '360p/index.m3u8', '360p/segment-0000.ts', '360p/segment-0001.ts',
  '720p/index.m3u8', '720p/segment-0000.ts', '720p/segment-0001.ts',
].map((name) => `${PREFIX}${name}`).sort();

test('gera escada 720p+360p, guarda só chaves privadas no GCS e publica tudo no R2', async () => {
  const { objects, storage } = memoryStorage();
  const published: Array<{ key: string; contentType: string }> = [];
  const delivery: VideoDelivery = {
    provider: 'r2', bucket: 'videos-test',
    presignGet: () => { throw new Error('not used'); },
    hasObject: async () => false,
    async publishFile(key, path, contentType) { published.push({ key, contentType }); return { bytes: (await readFile(path)).length }; },
  };
  const commands: Array<{ binary: string; args: string[] }> = [];
  const result = await processVideoToGcsHls({
    videoId: VIDEO_ID, sourceKey: 'video-courses/test/source', env: { VIDEO_COURSES_PROCESSOR_MODE: 'LOCAL_FFMPEG' }, storage, delivery,
    commandRunner: fakeRunner(commands, [
      { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 3840, height: 2160, bit_rate: '24000000' },
      { codec_type: 'audio', codec_name: 'aac', channels: 2 },
    ]),
  });

  const ffmpeg = commands.find((command) => command.binary === 'ffmpeg' && command.args.includes('-master_pl_name'))!;
  assert.equal(ffmpeg.args[ffmpeg.args.indexOf('-var_stream_map') + 1], 'v:0,a:0,name:720p v:1,a:1,name:360p');
  assert.equal(result.outputKey, `${PREFIX}master.m3u8`);
  assert.equal(result.durationSeconds, 13);
  assert.deepEqual([...objects.keys()].sort(), EXPECTED_KEYS);
  assert.ok([...objects.keys()].every((key) => !key.startsWith('http')));
  assert.deepEqual(published.map((item) => item.key).sort(), EXPECTED_KEYS);
  assert.equal(published.at(-1)!.key, `${PREFIX}master.m3u8`, 'a playlist principal só aparece depois dos segmentos');
  assert.equal(published.find((item) => item.key.endsWith('.ts'))!.contentType, 'video/mp2t');
  assert.equal(published.find((item) => item.key.endsWith('.m3u8'))!.contentType, 'application/vnd.apple.mpegurl');
});

test('sem R2 configurado, mantém só o GCS (rollback) e vídeo sem áudio não mapeia áudio', async () => {
  const { objects, storage } = memoryStorage();
  const commands: Array<{ binary: string; args: string[] }> = [];
  const result = await processVideoToGcsHls({
    videoId: VIDEO_ID, sourceKey: 'video-courses/test/source', env: { VIDEO_COURSES_PROCESSOR_MODE: 'LOCAL_FFMPEG' }, storage, delivery: null,
    commandRunner: fakeRunner(commands, [{ codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920 }]),
  });
  const ffmpeg = commands.find((command) => command.args.includes('-master_pl_name'))!;
  assert.ok(!ffmpeg.args.includes('0:a:0'));
  assert.equal(result.outputKey, `${PREFIX}master.m3u8`);
  assert.deepEqual([...objects.keys()].sort(), EXPECTED_KEYS);
});

test('falha se o ffmpeg não gerar uma das variantes', async () => {
  const { storage } = memoryStorage();
  await assert.rejects(processVideoToGcsHls({
    videoId: VIDEO_ID, sourceKey: 'video-courses/test/source', env: { VIDEO_COURSES_PROCESSOR_MODE: 'LOCAL_FFMPEG' }, storage, delivery: null,
    commandRunner: async (binary) => binary === 'ffprobe'
      ? JSON.stringify({ format: { duration: '5' }, streams: [{ codec_type: 'video', width: 1280, height: 720 }] })
      : '',
  }), /LOCAL_VIDEO_HLS_OUTPUT_INVALID/);
});

test('fonte longa: lê do bucket montado, extrai o áudio na mesma passada e recusa acima de 12 h', async () => {
  const { objects, storage } = memoryStorage();
  storage.downloadToFile = async () => assert.fail('com o bucket montado, nada é baixado');
  const { mkdtemp, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const mount = await mkdtemp(join(tmpdir(), 'mount-'));
  try {
    await writeFile(join(mount, 'fonte'), 'x');
    const commands: Array<{ binary: string; args: string[] }> = [];
    const streams = [{ codec_type: 'video', width: 1920, height: 1080 }, { codec_type: 'audio' }];
    const fake = fakeRunner(commands, streams);
    const run = async (binary: string, args: string[]) => { const audio = args.find((arg) => arg.endsWith('audio.flac')); if (audio) await writeFile(audio, 'flac'); return fake(binary, args); };
    const input = { videoId: VIDEO_ID, sourceKey: 'fonte', env: { VIDEO_SOURCE_MOUNT_DIR: mount }, force: true, storage, delivery: null, audioKey: 'transcripts-audio/a.flac' };
    const result = await processVideoToGcsHls({ ...input, commandRunner: run });
    assert.equal(result.audioKey, 'transcripts-audio/a.flac'); assert.ok(objects.has('transcripts-audio/a.flac'));
    assert.equal(commands.filter(({ binary }) => binary === 'ffmpeg').length, 1);
    await assert.rejects(processVideoToGcsHls({ ...input, commandRunner: async () => JSON.stringify({ format: { duration: String(13 * 3600) }, streams }) }), /VIDEO_TOO_LONG/);
    await assert.rejects(processVideoToGcsHls({ ...input, sourceKey: 'nao-existe', commandRunner: run }), /VIDEO_SOURCE_NOT_MOUNTED/);
    await assert.rejects(processVideoToGcsHls({ ...input, sourceKey: '../fora', commandRunner: run }), /LOCAL_VIDEO_SOURCE_INVALID/);
  } finally { await rm(mount, { recursive: true, force: true }); }
});

test('armazenamento fora do ar durante a codificação: queda curta se recupera; acúmulo grande para o FFmpeg', async () => {
  const streams = [{ codec_type: 'video', width: 1280, height: 720 }];
  const slowEncoder = (seen: { aborted: boolean }) => async (binary: string, args: string[], signal?: AbortSignal) => {
    if (binary === 'ffprobe') return JSON.stringify({ format: { duration: '60' }, streams });
    const template = args[args.indexOf('-hls_segment_filename') + 1]!;
    for (let index = 0; index < 8; index += 1) {
      if (signal?.aborted) { seen.aborted = true; throw new Error('ffmpeg parado'); }
      for (const name of ['720p', '360p']) await writeFile(template.replace('%v', name).replace('%04d', String(index).padStart(4, '0')), Buffer.alloc(1000));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await fakeRunner([], streams)(binary, args);
    return '';
  };
  const base = { videoId: VIDEO_ID, sourceKey: 's', env: {}, force: true, delivery: null, drainIntervalMs: 5, publishRetryMs: 0 };
  const recovering = memoryStorage(); const upload = recovering.storage.uploadFromFile.bind(recovering.storage); let failures = 9;
  recovering.storage.uploadFromFile = async (...args) => { if (failures > 0) { failures -= 1; throw new Error('503'); } return upload(...args); };
  await processVideoToGcsHls({ ...base, storage: recovering.storage, commandRunner: slowEncoder({ aborted: false }) });
  assert.equal([...recovering.objects.keys()].filter((key) => key.endsWith('.ts')).length, 16, 'nenhum segmento se perde');
  const down = memoryStorage(); down.storage.uploadFromFile = async () => { throw new Error('GCS_FORA'); };
  const seen = { aborted: false };
  await assert.rejects(processVideoToGcsHls({ ...base, storage: down.storage, commandRunner: slowEncoder(seen), maxBacklogBytes: 1500 }), /GCS_FORA|VIDEO_SEGMENT_BACKLOG/);
  assert.equal(seen.aborted, true);
  // Envio pendurado não gera erro sozinho: o vigia para a codificação e o prazo solta a fila.
  const hung = memoryStorage(); hung.storage.uploadFromFile = () => new Promise(() => {});
  const stuck = { aborted: false };
  await assert.rejects(processVideoToGcsHls({ ...base, storage: hung.storage, commandRunner: slowEncoder(stuck), maxBacklogBytes: 1500, publishTimeoutMs: 40 }), /VIDEO_SEGMENT/);
  assert.equal(stuck.aborted, true);
});

test('tarefa cancelada: nada mais é enviado e o vídeo não termina como sucesso', async () => {
  const { objects, storage } = memoryStorage(); const upload = storage.uploadFromFile.bind(storage); const abort = new AbortController();
  storage.uploadFromFile = async (...args) => { const result = await upload(...args); abort.abort(new Error('posse perdida')); return result; };
  await assert.rejects(processVideoToGcsHls({ videoId: VIDEO_ID, sourceKey: 's', env: {}, force: true, delivery: null, storage, publishRetryMs: 0, signal: abort.signal, commandRunner: fakeRunner([], [{ codec_type: 'video', width: 1280, height: 720 }]) }), /posse perdida/);
  assert.ok(![...objects.keys()].some((key) => key.endsWith('.m3u8')));
});

test('tarefa cancelada durante um envio com falha: não há nova tentativa', async () => {
  const { storage } = memoryStorage(); const abort = new AbortController(); let uploads = 0;
  storage.uploadFromFile = async () => { uploads += 1; abort.abort(new Error('posse perdida')); throw new Error('503'); };
  await assert.rejects(processVideoToGcsHls({ videoId: VIDEO_ID, sourceKey: 's', env: {}, force: true, delivery: null, storage, publishRetryMs: 0, signal: abort.signal, commandRunner: fakeRunner([], [{ codec_type: 'video', width: 1280, height: 720 }]) }), /posse perdida/);
  assert.ok(uploads <= 6, 'no máximo um envio por faixa paralela');
});
