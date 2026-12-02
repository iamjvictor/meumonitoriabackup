import assert from 'node:assert/strict';
import test from 'node:test';
import { buildVideoEncodingPlan, videoEncodingPlanArgs } from '../services/video-encoding-profile.js';

test('remuxa aula H.264/AAC compatível sem recompressão', () => {
  const plan = buildVideoEncodingPlan([
    { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1280, height: 720, bit_rate: '4500000' },
    { codec_type: 'audio', codec_name: 'aac' },
  ]);
  assert.equal(plan.reencodeVideo, false);
  assert.equal(plan.videoCodec, 'copy');
  assert.equal(plan.audioCodec, 'copy');
  assert.deepEqual(plan.videoFilters, []);
});

test('reencoda 4K de bitrate alto com CRF de qualidade e escala sem upscale', () => {
  const plan = buildVideoEncodingPlan([
    { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 3840, height: 2160, bit_rate: '24000000' },
    { codec_type: 'audio', codec_name: 'aac' },
  ]);
  assert.equal(plan.reencodeVideo, true);
  assert.equal(plan.videoCodec, 'libx264');
  assert.equal(plan.preset, 'fast');
  assert.equal(plan.crf, 20);
  assert.equal(plan.pixelFormat, 'yuv420p');
  assert.match(plan.videoFilters.join(','), /min\(1920,iw\)/);
  assert.match(plan.videoFilters.join(','), /min\(1080,ih\)/);
  assert.equal(plan.audioCodec, 'copy');
});

test('converte vídeo incompatível e áudio não AAC sem alterar layout de canais', () => {
  const plan = buildVideoEncodingPlan([
    { codec_type: 'video', codec_name: 'vp9', pix_fmt: 'yuv420p', width: 1280, height: 720 },
    { codec_type: 'audio', codec_name: 'opus' },
  ]);
  assert.equal(plan.videoCodec, 'libx264');
  assert.equal(plan.audioCodec, 'aac');
  assert.equal(plan.audioBitrate, '160k');
  assert.ok(!videoEncodingPlanArgs(plan).includes('-ac'), 'conversion must preserve the source channel layout');
  assert.deepEqual(plan.videoFilters, []);
});

test('vídeo H.264 dentro de bitrate razoável não é recompresso apenas por ter bitrate desconhecido', () => {
  const plan = buildVideoEncodingPlan([
    { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1920, height: 1080 },
    { codec_type: 'audio', codec_name: 'aac' },
  ]);
  assert.equal(plan.reencodeVideo, false);
});

test('normaliza dimensões ímpares quando o formato exige recodificação yuv420p', () => {
  const plan = buildVideoEncodingPlan([
    { codec_type: 'video', codec_name: 'vp9', pix_fmt: 'yuv420p', width: 1281, height: 721 },
    { codec_type: 'audio', codec_name: 'aac' },
  ]);
  assert.equal(plan.reencodeVideo, true);
  assert.equal(plan.videoFilters.length, 1);
  assert.match(plan.videoFilters[0]!, /force_divisible_by=2/);
});
