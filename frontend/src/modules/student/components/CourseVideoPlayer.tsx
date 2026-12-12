'use client';

import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, PlayCircle } from 'lucide-react';
import { HLS_ABR_CONFIG, hlsXhrSetup, levelLabel } from '../lib/hlsAuth';
import { StudentCourseService } from '../services/student-course.service';

const HEARTBEAT_INTERVAL_MS = 60_000;

interface CourseVideoPlayerProps {
  playbackUrl: string | null;
  title: string;
  posterUrl?: string | null;
  loading?: boolean;
  error?: string;
  courseId?: string;
  lessonId?: string;
}

export function CourseVideoPlayer({ playbackUrl, title, posterUrl, loading = false, error, courseId, lessonId }: CourseVideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playerError, setPlayerError] = useState('');

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playbackUrl) return;
    let disposed = false;
    let hls: { destroy: () => void } | null = null;
    let levelHeight: () => number | undefined = () => undefined;
    setPlayerError('');

    // Heartbeat de observabilidade: a cada 60 s tocando, ao pausar e ao sair. watchedSeconds e bufferingMs são DELTA desde o último heartbeat enviado.
    let watchedMs = 0;
    let bufferingMs = 0;
    let playingSince: number | null = null;
    let waitingSince: number | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    const closePlaying = () => { if (playingSince !== null) { watchedMs += Date.now() - playingSince; playingSince = null; } };
    const closeWaiting = () => { if (waitingSince !== null) { bufferingMs += Date.now() - waitingSince; waitingSince = null; } };
    let sentWatchedMs = 0;
    let sentBufferingMs = 0;
    const beat = () => {
      if (!courseId || !lessonId) return;
      const totalWatched = watchedMs + (playingSince !== null ? Date.now() - playingSince : 0);
      const totalBuffering = bufferingMs + (waitingSince !== null ? Date.now() - waitingSince : 0);
      const deltaWatched = Math.max(0, totalWatched - sentWatchedMs);
      const deltaBuffering = Math.max(0, totalBuffering - sentBufferingMs);
      // zera o contador no disparo; se o envio falhar, a perda é aceita
      sentWatchedMs = totalWatched;
      sentBufferingMs = totalBuffering;
      StudentCourseService.heartbeat(courseId, lessonId, {
        positionSeconds: Math.round(video.currentTime || 0),
        watchedSeconds: Math.round(deltaWatched / 1000),
        level: levelLabel(levelHeight() ?? video.videoHeight),
        bufferingMs: Math.round(deltaBuffering),
      });
    };
    const onPlaying = () => {
      closeWaiting();
      if (playingSince === null) playingSince = Date.now();
      if (!timer) timer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
    };
    const onWaiting = () => { if (waitingSince === null) waitingSince = Date.now(); };
    const onStop = () => {
      closeWaiting();
      beat();
      closePlaying();
      if (timer) { clearInterval(timer); timer = null; }
    };
    const onHidden = () => { if (document.visibilityState === 'hidden' && playingSince !== null) beat(); };
    video.addEventListener('playing', onPlaying);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('pause', onStop);
    video.addEventListener('ended', onStop);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onStop);

    const attach = async () => {
      const { default: Hls } = await import('hls.js');
      if (disposed) return;
      if (Hls.isSupported()) {
        const instance = new Hls({
          ...HLS_ABR_CONFIG,
          xhrSetup: (xhr: XMLHttpRequest, url: string) => hlsXhrSetup(xhr, url),
        });
        hls = instance;
        levelHeight = () => instance.levels?.[instance.currentLevel]?.height;
        instance.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) setPlayerError('Não foi possível reproduzir este vídeo agora. Tente novamente.');
        });
        instance.loadSource(playbackUrl);
        instance.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.crossOrigin = 'use-credentials';
        video.src = playbackUrl;
      } else {
        setPlayerError('Seu navegador não consegue reproduzir este formato de vídeo.');
      }
    };

    void attach().catch(() => setPlayerError('Não foi possível carregar o player de vídeo.'));

    return () => {
      disposed = true;
      if (playingSince !== null) onStop();
      else if (timer) clearInterval(timer);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('pause', onStop);
      video.removeEventListener('ended', onStop);
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onStop);
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
    };
  }, [playbackUrl, courseId, lessonId]);

  const message = error || playerError;

  return (
    <div className="overflow-hidden rounded-3xl border border-[#0F2942]/10 bg-[#0F2942] shadow-sm">
      <div className="relative aspect-video w-full">
        {playbackUrl ? (
          <video
            ref={videoRef}
            controls
            controlsList="nodownload"
            playsInline
            preload="metadata"
            poster={posterUrl ?? undefined}
            aria-label={title}
            className="h-full w-full bg-black object-contain"
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-white/80">
            {loading ? <LoaderCircle aria-hidden="true" className="h-8 w-8 animate-spin" /> : <PlayCircle aria-hidden="true" className="h-10 w-10" />}
            <p className="text-sm font-semibold">{loading ? 'Preparando a aula...' : 'Selecione uma aula disponível para assistir.'}</p>
          </div>
        )}
      </div>
      {message && <p role="alert" className="bg-rose-950/70 px-5 py-3 text-sm font-semibold text-rose-100">{message}</p>}
    </div>
  );
}
