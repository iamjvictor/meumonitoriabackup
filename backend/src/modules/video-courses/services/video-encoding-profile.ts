export type ProbedVideoStream = {
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  bit_rate?: string | number;
};

export type VideoEncodingPlan = {
  reencodeVideo: boolean;
  videoCodec: 'copy' | 'libx264';
  preset?: 'fast';
  crf?: 20;
  pixelFormat?: 'yuv420p';
  videoFilters: string[];
  audioCodec: 'copy' | 'aac';
  audioBitrate?: '160k';
};

const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1080;

export function buildVideoEncodingPlan(streams: ProbedVideoStream[]): VideoEncodingPlan {
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  if (!video || !Number.isSafeInteger(video.width) || !Number.isSafeInteger(video.height) || video.width! <= 0 || video.height! <= 0) {
    throw new Error('LOCAL_VIDEO_STREAM_INVALID');
  }

  const width = video.width!;
  const height = video.height!;
  const knownBitrate = video.bit_rate === undefined ? undefined : Number(video.bit_rate);
  const bitrateWithinLectureProfile = knownBitrate === undefined || !Number.isFinite(knownBitrate) || knownBitrate <= (height >= 1080 ? 12_000_000 : 6_000_000);
  const isCompatible = video.codec_name === 'h264'
    && video.pix_fmt === 'yuv420p'
    && width <= MAX_WIDTH
    && height <= MAX_HEIGHT
    && (audio === undefined || audio.codec_name === 'aac')
    && bitrateWithinLectureProfile;

  if (isCompatible) {
    return { reencodeVideo: false, videoCodec: 'copy', videoFilters: [], audioCodec: 'copy' };
  }

  const videoFilters = width > MAX_WIDTH || height > MAX_HEIGHT || width % 2 !== 0 || height % 2 !== 0
    ? [`scale=w='min(${MAX_WIDTH},iw)':h='min(${MAX_HEIGHT},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`]
    : [];

  return {
    reencodeVideo: true,
    videoCodec: 'libx264',
    preset: 'fast',
    crf: 20,
    pixelFormat: 'yuv420p',
    videoFilters,
    audioCodec: audio?.codec_name === 'aac' ? 'copy' : 'aac',
    ...(audio?.codec_name === 'aac' ? {} : { audioBitrate: '160k' as const }),
  };
}

export function videoEncodingPlanArgs(plan: VideoEncodingPlan): string[] {
  const videoArgs = plan.videoCodec === 'copy'
    ? ['-c:v', 'copy']
    : [
      '-c:v', 'libx264', '-preset', plan.preset!, '-crf', String(plan.crf!),
      '-pix_fmt', plan.pixelFormat!,
      ...(plan.videoFilters.length > 0 ? ['-vf', plan.videoFilters.join(',')] : []),
    ];
  const audioArgs = plan.audioCodec === 'copy'
    ? ['-c:a', 'copy']
    : ['-c:a', 'aac', '-b:a', plan.audioBitrate!];
  return [...videoArgs, ...audioArgs];
}
