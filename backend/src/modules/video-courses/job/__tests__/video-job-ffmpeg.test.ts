/**
 * CA2: FFmpeg real em vídeo curto de fixture (gerado por lavfi), com storage fake.
 * HLS (index.m3u8 + segmentos) e áudio FLAC mono 16 kHz para a transcrição.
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

test('CA2: job com FFmpeg real gera HLS e extrai áudio FLAC mono 16 kHz', { skip: available ? false : 'ffmpeg/ffprobe indisponíveis' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ca2-'));
  try {
    const fixture = await generateShortVideoFixture(dir, ffmpeg);
    const storage = new FakeCourseVideoStorage();
    storage.seed('src/video.mp4', await readFile(fixture));
    const result = await processVideoToGcsHls({ videoId: 'vid-1', sourceKey: 'src/video.mp4', storage, audioKey: 'transcripts-audio/vid-1/v1.flac', force: true, env: { FFMPEG_PATH: ffmpeg, FFPROBE_PATH: ffprobe, VIDEO_COURSES_TEMP_DIR: dir } });
    assert.equal(result.outputKey, 'video-courses/vid-1/hls/index.m3u8');
    assert.equal(result.audioKey, 'transcripts-audio/vid-1/v1.flac');
    assert.ok(result.durationSeconds >= 2 && result.durationSeconds <= 4, `duração ${result.durationSeconds}`);
    const manifest = storage.objects.get(result.outputKey)!.data.toString('utf8');
    assert.match(manifest, /#EXTM3U/);
    const segments = [...storage.objects.keys()].filter((k) => /hls\/segment-\d+\.ts$/.test(k));
    assert.ok(segments.length >= 1);
    for (const segment of segments) assert.ok(manifest.includes(segment.split('/').pop()!));
    const audio = storage.objects.get(result.audioKey!)!;
    assert.equal(audio.contentType, 'audio/flac');
    const audioPath = join(dir, 'check.flac'); await writeFile(audioPath, audio.data);
    const probe = JSON.parse(spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate', '-of', 'json', audioPath], { encoding: 'utf8' }).stdout);
    assert.deepEqual(probe.streams[0], { codec_name: 'flac', sample_rate: '16000', channels: 1 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
