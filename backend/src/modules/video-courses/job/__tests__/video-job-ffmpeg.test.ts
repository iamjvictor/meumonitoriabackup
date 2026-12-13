/**
 * CA2: FFmpeg real em vídeo curto de fixture (gerado por lavfi), com storage fake.
 * HLS multi-qualidade (master.m3u8 + 720p/ e 360p/) e áudio FLAC mono 16 kHz para a transcrição.
 * Sem ffmpeg/ffprobe no PATH (ou FFMPEG_PATH/FFPROBE_PATH), o teste é pulado; rode com scripts/test-video-ffmpeg-docker.sh.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateShortVideoFixture } from '../../__tests__/helpers/video-fixture.js';
import { FakeCourseVideoStorage } from '../../__tests__/helpers/fake-course-video-storage.js';
import { processVideoToGcsHls } from '../../services/local-gcs-video-processor.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
const available = spawnSync(ffmpeg, ['-version']).status === 0 && spawnSync(ffprobe, ['-version']).status === 0;

test('CA2: job com FFmpeg real gera HLS 720p+360p e extrai áudio FLAC mono 16 kHz', { skip: available ? false : 'ffmpeg/ffprobe indisponíveis' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ca2-'));
  try {
    const fixture = await generateShortVideoFixture(dir, ffmpeg);
    const storage = new FakeCourseVideoStorage();
    storage.seed('src/video.mp4', await readFile(fixture));
    const result = await processVideoToGcsHls({ videoId: 'vid-1', sourceKey: 'src/video.mp4', storage, audioKey: 'transcripts-audio/vid-1/v1.flac', force: true, env: { FFMPEG_PATH: ffmpeg, FFPROBE_PATH: ffprobe, VIDEO_COURSES_TEMP_DIR: dir } });
    assert.equal(result.outputKey, 'video-courses/vid-1/hls/master.m3u8');
    assert.equal(result.audioKey, 'transcripts-audio/vid-1/v1.flac');
    assert.ok(result.durationSeconds >= 2 && result.durationSeconds <= 4, `duração ${result.durationSeconds}`);
    const master = storage.objects.get(result.outputKey)!.data.toString('utf8');
    // Fixture 320x240: as duas variantes ficam em 240p (nunca há upscale).
    assert.equal(master.match(/#EXT-X-STREAM-INF:/g)?.length, 2);
    assert.match(master, /RESOLUTION=320x240/);
    for (const rendition of ['720p', '360p']) {
      assert.ok(master.includes(`${rendition}/index.m3u8`));
      const playlist = storage.objects.get(`video-courses/vid-1/hls/${rendition}/index.m3u8`)!.data.toString('utf8');
      assert.match(playlist, /#EXT-X-ENDLIST/);
      const segments = [...storage.objects.keys()].filter((k) => k.startsWith(`video-courses/vid-1/hls/${rendition}/segment-`));
      assert.ok(segments.length >= 1);
      for (const segment of segments) assert.ok(playlist.includes(segment.split('/').pop()!));
      const segmentPath = join(dir, `check-${rendition}.ts`); await writeFile(segmentPath, storage.objects.get(segments[0]!)!.data);
      const video = JSON.parse(spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,height', '-of', 'json', segmentPath], { encoding: 'utf8' }).stdout).streams[0];
      assert.equal(video.codec_name, 'h264');
      assert.equal(video.height, 240, `${rendition} sem upscale`);
    }
    const audio = storage.objects.get(result.audioKey!)!;
    assert.equal(audio.contentType, 'audio/flac');
    const audioPath = join(dir, 'check.flac'); await writeFile(audioPath, audio.data);
    const probe = JSON.parse(spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate', '-of', 'json', audioPath], { encoding: 'utf8' }).stdout);
    assert.deepEqual(probe.streams[0], { codec_name: 'flac', sample_rate: '16000', channels: 1 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('V6: escada 720p+360p real (fixture 1280x720) — job termina READY, áudio preservado e a master lista as duas qualidades', { skip: available ? false : 'ffmpeg/ffprobe indisponíveis' }, async () => {
  const { runVideoJob } = await import('../video-job.js');
  const dir = await mkdtemp(join(tmpdir(), 'v6-'));
  try {
    const fixture = await generateShortVideoFixture(dir, ffmpeg, '1280x720');
    const storage = new FakeCourseVideoStorage();
    storage.seed('src/video.mp4', await readFile(fixture));
    // db fake: reivindica o vídeo, aceita o fence e registra os UPDATEs do job.
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const raw = {
      async $queryRawUnsafe(sql: string, ...values: unknown[]) {
        statements.push({ sql, values });
        if (/RETURNING storage_key/.test(sql)) return [{ storage_key: 'src/video.mp4', lesson_id: 'lesson-1' }];
        if (/RETURNING/i.test(sql) || /processing_token = \$/.test(sql)) return [{ id: 'vid-v6' }];
        return [];
      },
    };
    const db = { ...raw, $transaction: async <T>(fn: (tx: typeof raw) => Promise<T>) => fn(raw) };
    const outcome = await runVideoJob(
      { videoId: 'vid-v6', version: 1, dispatchKey: 'dk', fenceToken: 'ft' },
      {
        db: db as never,
        audioUri: (key) => `gs://bucket/${key}`,
        heartbeatMs: 60_000,
        processHls: ({ videoId, sourceKey, audioKey }) => processVideoToGcsHls({ videoId, sourceKey, storage, audioKey, force: true, env: { FFMPEG_PATH: ffmpeg, FFPROBE_PATH: ffprobe, VIDEO_COURSES_TEMP_DIR: dir } }),
      },
    );
    assert.deepEqual(outcome, { status: 'READY', transcription: 'SKIPPED' });
    const ready = statements.find((item) => /processing_status = 'READY'/.test(item.sql));
    assert.ok(ready, 'o job gravou READY');
    assert.equal(ready.values[1], 'video-courses/vid-v6/hls/master.m3u8');
    const master = storage.objects.get('video-courses/vid-v6/hls/master.m3u8')!.data.toString('utf8');
    assert.equal(master.match(/#EXT-X-STREAM-INF:/g)?.length, 2, 'duas qualidades');
    assert.match(master, /RESOLUTION=1280x720/);
    assert.match(master, /RESOLUTION=640x360/);
    assert.ok(master.includes('720p/index.m3u8') && master.includes('360p/index.m3u8'));
    const expected = { '720p': 720, '360p': 360 } as const;
    for (const [rendition, height] of Object.entries(expected)) {
      const segment = [...storage.objects.keys()].find((key) => key.startsWith(`video-courses/vid-v6/hls/${rendition}/segment-`))!;
      const file = join(dir, `v6-${rendition}.ts`); await writeFile(file, storage.objects.get(segment)!.data);
      const probe = JSON.parse(spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,height', '-of', 'json', file], { encoding: 'utf8' }).stdout).streams as Array<{ codec_type: string; codec_name: string; height?: number }>;
      assert.equal(probe.find((stream) => stream.codec_type === 'video')?.height, height, `${rendition} na altura certa`);
      assert.equal(probe.find((stream) => stream.codec_type === 'audio')?.codec_name, 'aac', `${rendition} preserva o áudio`);
    }
    assert.ok(storage.objects.has('transcripts-audio/vid-v6/v1.flac'), 'áudio extraído para a transcrição');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
