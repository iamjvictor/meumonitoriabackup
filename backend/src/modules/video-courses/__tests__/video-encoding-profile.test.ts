import assert from 'node:assert/strict';
import test from 'node:test';
import { assertProbedVideo, HLS_LADDER, HLS_MASTER_PLAYLIST, HLS_SEGMENT_SECONDS, hlsLadderArgs } from '../services/video-encoding-profile.js';

const valueAfter = (args: string[], flag: string, nth = 0) => args.filter((_, index) => args[index - 1] === flag)[nth];

test('escada fixa 720p + 360p com tetos de bitrate para custo previsível', () => {
  assert.deepEqual(HLS_LADDER.map((rendition) => rendition.name), ['720p', '360p']);
  assert.deepEqual(HLS_LADDER.map((rendition) => rendition.maxrate), ['1800k', '600k']);
  assert.equal(HLS_SEGMENT_SECONDS, 6);
  assert.equal(HLS_MASTER_PLAYLIST, 'master.m3u8');
});

test('gera argumentos ffmpeg de HLS multi-qualidade com áudio', () => {
  const args = hlsLadderArgs({ sourcePath: '/tmp/in/source', outputDir: '/tmp/out/hls', hasAudio: true });
  const filter = valueAfter(args, '-filter_complex')!;
  assert.match(filter, /split=2/);
  assert.match(filter, /min\(720,ih\)/);
  assert.match(filter, /min\(360,ih\)/, 'nunca faz upscale');
  assert.equal(valueAfter(args, '-crf:v:0'), '23');
  assert.equal(valueAfter(args, '-crf:v:1'), '26');
  assert.equal(valueAfter(args, '-maxrate:v:0'), '1800k');
  assert.equal(valueAfter(args, '-maxrate:v:1'), '600k');
  assert.equal(args.filter((arg) => arg === '0:a:0').length, 2);
  assert.equal(valueAfter(args, '-hls_time'), '6');
  assert.equal(valueAfter(args, '-hls_playlist_type'), 'vod');
  assert.equal(valueAfter(args, '-master_pl_name'), 'master.m3u8');
  assert.equal(valueAfter(args, '-var_stream_map'), 'v:0,a:0,name:720p v:1,a:1,name:360p');
  assert.equal(valueAfter(args, '-hls_segment_filename'), '/tmp/out/hls/%v/segment-%04d.ts');
  assert.equal(args.at(-1), '/tmp/out/hls/%v/index.m3u8');
  assert.ok(args.includes('-force_key_frames'));
});

test('vídeo sem áudio não mapeia faixa de áudio', () => {
  const args = hlsLadderArgs({ sourcePath: '/tmp/in/source', outputDir: '/tmp/out/hls', hasAudio: false });
  assert.ok(!args.includes('0:a:0'));
  assert.equal(valueAfter(args, '-var_stream_map'), 'v:0,name:720p v:1,name:360p');
});

test('valida o probe: exige vídeo e detecta áudio', () => {
  assert.deepEqual(assertProbedVideo([{ codec_type: 'video', width: 1080, height: 1920 }]), { width: 1080, height: 1920, hasAudio: false });
  assert.deepEqual(assertProbedVideo([{ codec_type: 'video', width: 1920, height: 1080 }, { codec_type: 'audio' }]), { width: 1920, height: 1080, hasAudio: true });
  assert.throws(() => assertProbedVideo([{ codec_type: 'audio' }]));
});
