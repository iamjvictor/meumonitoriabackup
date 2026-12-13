/**
 * Copia para o Cloudflare R2 os arquivos HLS que já existem no GCS (vídeos processados antes da entrega por R2).
 * Idempotente: pula o que já existe no R2. Sem --apply, só lista o que faria (dry-run).
 *
 *   COURSE_VIDEOS_GCS_BUCKET=... R2_ACCOUNT_ID=... R2_VIDEOS_BUCKET=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
 *     node --import tsx src/scripts/video-r2/sync-hls-to-r2.ts [--apply] [--prefix video-courses/<videoId>/]
 *
 * Rode antes de ligar VIDEO_PLAYBACK_DELIVERY=r2: com a flag ligada, segmentos ausentes no R2 dão 404 no player.
 */
import { Storage } from '@google-cloud/storage';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createR2VideoDeliveryFromEnv, type VideoDelivery } from '../../modules/video-courses/storage/r2-video-delivery.js';

export type HlsSource = {
  list(prefix: string): Promise<Array<{ key: string; bytes: number }>>;
  download(key: string, destination: string): Promise<void>;
};

const HLS_KEY = /^video-courses\/[A-Za-z0-9-]+\/hls\/(?:[A-Za-z0-9]+\/)?(?:[A-Za-z0-9_-]+\.m3u8|segment-\d+\.ts)$/;

export function contentTypeFor(key: string) {
  return key.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
}

export async function syncHlsToR2(input: { source: HlsSource; delivery: VideoDelivery; prefix: string; apply: boolean; log?: (line: object) => void }) {
  const log = input.log ?? ((line) => console.log(JSON.stringify(line)));
  if (!input.prefix.startsWith('video-courses/')) throw new Error('SYNC_PREFIX_INVALID');
  const listed = await input.source.list(input.prefix);
  const objects = listed.filter((object) => HLS_KEY.test(object.key));
  // Fora do padrão HLS (ex.: original enviado, .m4s legado): não copia, mas conta e lista o que é de /hls/ para revisão.
  const skipped = listed.filter((object) => !HLS_KEY.test(object.key));
  const skippedHls = skipped.filter((object) => object.key.includes('/hls/')).map((object) => object.key).sort();
  const summary = { scanned: objects.length, skipped: skipped.length, skippedHls: skippedHls.length, alreadyInR2: 0, copied: 0, wouldCopy: 0, bytes: 0, apply: input.apply };
  const dir = await mkdtemp(join(tmpdir(), 'hls-r2-sync-'));
  try {
    for (const object of objects) {
      if (await input.delivery.hasObject(object.key)) { summary.alreadyInR2 += 1; continue; }
      if (!input.apply) { summary.wouldCopy += 1; summary.bytes += object.bytes; continue; }
      const local = join(dir, 'object');
      await input.source.download(object.key, local);
      const { bytes } = await input.delivery.publishFile(object.key, local, contentTypeFor(object.key));
      await rm(local, { force: true });
      summary.copied += 1;
      summary.bytes += bytes;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  log({ event: 'video.r2_sync', ...summary, skippedHlsKeys: skippedHls.slice(0, 50) });
  return summary;
}

function gcsSource(bucketName: string): HlsSource {
  const bucket = new Storage().bucket(bucketName);
  return {
    async list(prefix) {
      const [files] = await bucket.getFiles({ prefix });
      return files.map((file) => ({ key: file.name, bytes: Number(file.metadata.size ?? 0) }));
    },
    async download(key, destination) { await bucket.file(key).download({ destination }); },
  };
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const prefixIndex = args.indexOf('--prefix');
  const prefix = prefixIndex >= 0 ? args[prefixIndex + 1] ?? '' : 'video-courses/';
  const bucket = process.env.COURSE_VIDEOS_GCS_BUCKET?.trim();
  if (!bucket) throw new Error('COURSE_VIDEOS_GCS_BUCKET obrigatório');
  const delivery = createR2VideoDeliveryFromEnv(process.env);
  if (!delivery) throw new Error('R2_* obrigatório');
  await syncHlsToR2({ source: gcsSource(bucket), delivery, prefix, apply });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
