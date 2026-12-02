'use client';

import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, PlayCircle } from 'lucide-react';

interface CourseVideoPlayerProps {
  playbackUrl: string | null;
  title: string;
  posterUrl?: string | null;
  loading?: boolean;
  error?: string;
}

export function CourseVideoPlayer({ playbackUrl, title, posterUrl, loading = false, error }: CourseVideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playerError, setPlayerError] = useState('');

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playbackUrl) return;
    let disposed = false;
    let hls: { destroy: () => void } | null = null;
    setPlayerError('');

    const attach = async () => {
      const { default: Hls } = await import('hls.js');
      if (disposed) return;
      if (Hls.isSupported()) {
        const instance = new Hls({
          xhrSetup: (xhr) => {
            xhr.withCredentials = true;
            const accessToken = window.localStorage.getItem('mm_access_token');
            if (accessToken) xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);
          },
        });
        hls = instance;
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
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
    };
  }, [playbackUrl]);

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
