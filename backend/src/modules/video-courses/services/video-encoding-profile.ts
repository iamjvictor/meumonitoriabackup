/**
 * Perfil de codificação das videoaulas: escada HLS com 720p e 360p (o player escolhe pela conexão).
 * Sempre recodifica: a fonte do professor pode vir em 1080p/4K a 8–24 Mb/s, e entregar isso custa banda.
 * CRF com teto de bitrate (maxrate/bufsize) mantém texto de slide nítido e limita o pior caso.
 * Nunca aumenta a resolução da fonte; vídeo vertical respeita a proporção (limite aplicado à altura).
 */
export type ProbedVideoStream = {
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  bit_rate?: string | number;
};

export type HlsRendition = {
  name: '720p' | '360p';
  maxHeight: number;
  crf: number;
  maxrate: string;
  bufsize: string;
  audioBitrate: string;
};

export const HLS_LADDER: readonly HlsRendition[] = [
  { name: '720p', maxHeight: 720, crf: 23, maxrate: '1800k', bufsize: '3600k', audioBitrate: '128k' },
  { name: '360p', maxHeight: 360, crf: 26, maxrate: '600k', bufsize: '1200k', audioBitrate: '64k' },
];

/** Duração alvo de cada segmento: 6 s equilibra início rápido e número de leituras no storage. */
export const HLS_SEGMENT_SECONDS = 6;
export const HLS_MASTER_PLAYLIST = 'master.m3u8';

export function assertProbedVideo(streams: ProbedVideoStream[]) {
  const video = streams.find((stream) => stream.codec_type === 'video');
  if (!video || !Number.isSafeInteger(video.width) || !Number.isSafeInteger(video.height) || video.width! <= 0 || video.height! <= 0) {
    throw new Error('LOCAL_VIDEO_STREAM_INVALID');
  }
  return { width: video.width!, height: video.height!, hasAudio: streams.some((stream) => stream.codec_type === 'audio') };
}

/**
 * Argumentos do FFmpeg para gerar a escada inteira numa passada, com keyframes alinhados entre as variantes
 * (necessário para o player trocar de qualidade no meio da aula). Saída: <dir>/master.m3u8, <dir>/<nome>/index.m3u8
 * e <dir>/<nome>/segment-NNNN.ts.
 */
export function hlsLadderArgs(input: { sourcePath: string; outputDir: string; hasAudio: boolean; /** Áudio da transcrição na mesma leitura da fonte (evita uma segunda passada em vídeo longo). */ audioPath?: string }): string[] {
  const split = HLS_LADDER.map((_rendition, index) => `[s${index}]`).join('');
  const scales = HLS_LADDER.map((rendition, index) =>
    `[s${index}]scale=w=-2:h='trunc(min(${rendition.maxHeight},ih)/2)*2',setsar=1[v${index}]`);
  const filter = `[0:v:0]split=${HLS_LADDER.length}${split};${scales.join(';')}`;
  const perRendition = HLS_LADDER.flatMap((rendition, index) => [
    '-map', `[v${index}]`,
    ...(input.hasAudio ? ['-map', '0:a:0'] : []),
    `-c:v:${index}`, 'libx264', `-preset:v:${index}`, 'fast', `-profile:v:${index}`, 'main',
    `-crf:v:${index}`, String(rendition.crf), `-maxrate:v:${index}`, rendition.maxrate, `-bufsize:v:${index}`, rendition.bufsize,
    ...(input.hasAudio ? [`-c:a:${index}`, 'aac', `-b:a:${index}`, rendition.audioBitrate, `-ac:a:${index}`, '2'] : []),
  ]);
  const streamMap = HLS_LADDER.map((rendition, index) => `v:${index}${input.hasAudio ? `,a:${index}` : ''},name:${rendition.name}`).join(' ');
  return [
    '-nostdin', '-v', 'error', '-i', input.sourcePath,
    // aresample preenche com silêncio as falhas do áudio da fonte: sem isso os tempos da transcrição adiantam em relação ao vídeo.
    ...(input.audioPath && input.hasAudio ? ['-map', '0:a:0', '-vn', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', '16000', '-c:a', 'flac', input.audioPath] : []),
    '-filter_complex', filter,
    ...perRendition,
    '-pix_fmt', 'yuv420p', '-sc_threshold', '0',
    '-force_key_frames', `expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`,
    '-f', 'hls', '-hls_time', String(HLS_SEGMENT_SECONDS), '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments',
    '-hls_segment_filename', `${input.outputDir}/%v/segment-%04d.ts`,
    '-master_pl_name', HLS_MASTER_PLAYLIST,
    '-var_stream_map', streamMap,
    `${input.outputDir}/%v/index.m3u8`,
  ];
}
