'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Captions,
  CircleCheck,
  CloudUpload,
  Eye,
  Gauge,
  GripVertical,
  LoaderCircle,
  RotateCcw,
  SquarePlay,
  TriangleAlert,
} from 'lucide-react';
import { Badge, Button, Card, FieldInput } from '@/components/ui';
import {
  TeacherCourseService,
  formatDuration,
  type CourseLesson,
  type CourseLessonPreview,
} from '../../services/TeacherCourseService';

export type LocalUpload = { percent: number; error?: string };

export const SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

type EffectiveVideo = {
  status: CourseLesson['video']['status'];
  percent: number | null;
  stage: 'UPLOAD' | 'PROCESSING' | null;
  reason: string | null;
};

export function effectiveVideo(lesson: CourseLesson, local?: LocalUpload): EffectiveVideo {
  if (local && !local.error) return { status: 'UPLOADING', percent: local.percent, stage: null, reason: null };
  if (local?.error) return { status: 'FAILED', percent: null, stage: 'UPLOAD', reason: local.error };
  return {
    status: lesson.video.status,
    percent: lesson.video.progressPercent ?? null,
    stage: lesson.video.failureStage ?? (lesson.video.status === 'FAILED' ? 'PROCESSING' : null),
    reason: lesson.video.failureReason ?? null,
  };
}

export function statusLabel(video: EffectiveVideo): string {
  switch (video.status) {
    case 'NONE':
      return 'Sem vídeo';
    case 'UPLOADING':
      return video.percent === null ? 'Enviando' : `Enviando ${video.percent}%`;
    case 'PROCESSING':
      return 'Processando';
    case 'READY':
      return 'Pronto';
    case 'FAILED':
      return video.stage === 'UPLOAD' ? 'Falha no envio' : 'Falha no processamento';
  }
}

export function StatusBadge({ video, tone = 'light' }: { video: EffectiveVideo; tone?: 'light' | 'dark' | 'beige' }) {
  const label = statusLabel(video);
  const isDark = tone === 'dark';
  const common = tone === 'beige'
    ? 'tabular-nums !border-[#795640]/30 !bg-[#ECE1CE] !text-[#2C1E16]'
    : 'tabular-nums';
  switch (video.status) {
    case 'READY':
      return (
        <Badge
          variant="success"
          className={`${common} ${isDark ? '!border-[#76D69B]/45 !bg-[#76D69B]/20 !text-[#A7F3C5]' : ''}`}
        >
          <CircleCheck className="h-3.5 w-3.5" aria-hidden="true" /> {label}
        </Badge>
      );
    case 'UPLOADING':
      return (
        <Badge
          variant="brand"
          className={`${common} ${isDark ? '!border-[#76D69B]/45 !bg-[#76D69B]/20 !text-[#A7F3C5]' : ''}`}
        >
          <CloudUpload className="h-3.5 w-3.5" aria-hidden="true" /> {label}
        </Badge>
      );
    case 'PROCESSING':
      return (
        <Badge
          variant="warning"
          className={`${common} ${isDark ? '!border-[#FCD34D]/45 !bg-[#FEF3C7]/15 !text-[#FDE68A]' : ''}`}
        >
          <LoaderCircle className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> {label}
        </Badge>
      );
    case 'FAILED':
      return (
        <Badge
          variant="danger"
          className={`${common} ${isDark ? '!border-[#FCA5A5]/45 !bg-[#B42318]/35 !text-[#FEE4E2]' : ''}`}
        >
          <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" /> {label}
        </Badge>
      );
    default:
      return (
        <Badge
          variant="neutral"
          className={`${common} ${isDark ? '!border-white/20 !bg-white/10 !text-[#F5F1E8]' : ''}`}
        >
          <SquarePlay className="h-3.5 w-3.5" aria-hidden="true" /> {label}
        </Badge>
      );
  }
}

/** Campo de texto que só confirma a edição ao sair do campo ou pressionar Enter. */
export function InlineTextField({
  value,
  label,
  onSave,
  disabled,
  className,
}: {
  value: string;
  label: string;
  onSave: (next: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  const commit = () => {
    const next = draft.trim();
    if (!next) {
      setDraft(value);
      return;
    }
    if (next !== value) onSave(next);
  };
  return (
    <FieldInput
      aria-label={label}
      value={draft}
      disabled={disabled}
      maxLength={120}
      className={className}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
        if (event.key === 'Escape') setDraft(value);
      }}
    />
  );
}

export function ReorderControls({
  label,
  index,
  total,
  disabled,
  onMove,
}: {
  label: string;
  index: number;
  total: number;
  disabled?: boolean;
  onMove: (direction: -1 | 1) => void;
}) {
  const btn =
    'grid h-11 w-11 place-items-center rounded-lg border border-[#3E2B20]/20 bg-[#F8F5EE] text-[#2C1E16] transition-colors hover:bg-[#E5D9C4] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#2E5B37] disabled:cursor-not-allowed disabled:opacity-40 lg:h-7 lg:w-7';
  return (
    <span className="flex shrink-0 items-center gap-1" role="group" aria-label={`Ordenar ${label}`}>
      <GripVertical className="hidden h-4 w-4 text-[#7D6352] lg:block" aria-hidden="true" />
      <button
        type="button"
        className={btn}
        disabled={disabled || index === 0}
        onClick={() => onMove(-1)}
        aria-label={`Mover ${label} para cima`}
      >
        <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        className={btn}
        disabled={disabled || index === total - 1}
        onClick={() => onMove(1)}
        aria-label={`Mover ${label} para baixo`}
      >
        <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </span>
  );
}

export function LessonVideoPanel({
  courseId,
  lesson,
  local,
  busy,
  tone = 'light',
  onPickFile,
  onRetry,
  onReprocess,
}: {
  courseId: string;
  lesson: CourseLesson;
  local?: LocalUpload;
  busy: boolean;
  tone?: 'light' | 'dark';
  onPickFile: (file: File) => void;
  onRetry: () => void;
  onReprocess: () => void;
}) {
  const isDark = tone === 'dark';
  const video = effectiveVideo(lesson, local);
  const inputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [speed, setSpeed] = useState<number>(1);
  const [preview, setPreview] = useState<{
    state: 'idle' | 'loading' | 'ready' | 'error';
    data?: CourseLessonPreview;
    error?: string;
  }>({ state: 'idle' });

  const playbackUrl = preview.state === 'ready' ? preview.data?.playbackUrl ?? null : null;

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = speed;
  }, [speed, preview.state, playbackUrl]);

  useEffect(() => {
    const media = videoRef.current;
    if (!media || !playbackUrl) return;
    let disposed = false;
    let hls: { destroy: () => void } | null = null;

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
          if (data.fatal) {
            setPreview({ state: 'error', error: 'Não foi possível reproduzir este vídeo agora. Tente novamente.' });
          }
        });
        instance.loadSource(playbackUrl);
        instance.attachMedia(media);
        media.playbackRate = speed;
      } else if (media.canPlayType('application/vnd.apple.mpegurl')) {
        media.crossOrigin = 'use-credentials';
        media.src = playbackUrl;
        media.playbackRate = speed;
      } else {
        setPreview({ state: 'error', error: 'Seu navegador não consegue reproduzir este formato de vídeo.' });
      }
    };

    void attach().catch(() => {
      if (!disposed) setPreview({ state: 'error', error: 'Não foi possível carregar o player de vídeo.' });
    });

    return () => {
      disposed = true;
      hls?.destroy();
      media.removeAttribute('src');
      media.load();
    };
  }, [playbackUrl]);

  const loadPreview = async () => {
    setPreview({ state: 'loading' });
    try {
      const data = await TeacherCourseService.getLessonPreview(courseId, lesson.id);
      setPreview({ state: 'ready', data });
    } catch (error) {
      setPreview({ state: 'error', error: error instanceof Error ? error.message : 'Não foi possível abrir a prévia.' });
    }
  };

  const uploading = video.status === 'UPLOADING';
  const canRetryUpload = video.status === 'FAILED' && video.stage === 'UPLOAD';
  const canReprocess = video.status === 'FAILED' && video.stage === 'PROCESSING';

  return (
    <section aria-label="Vídeo da aula" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={`flex items-center gap-2 text-sm font-extrabold ${isDark ? 'text-white' : 'text-[#2C1E16]'}`}>
          <CloudUpload className={`h-4 w-4 ${isDark ? 'text-[#76D69B]' : 'text-[#5A4233]'}`} aria-hidden="true" /> Vídeo da aula
        </h3>
        <StatusBadge video={video} tone={isDark ? tone : 'beige'} />
      </div>

      {uploading && (
        <div className="space-y-1">
          <div
            role="progressbar"
            aria-label={`Envio do vídeo da aula ${lesson.title}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={video.percent ?? undefined}
            aria-valuetext={statusLabel(video)}
            className={`h-2 overflow-hidden rounded-full ${isDark ? 'bg-white/15' : 'bg-[#795640]/20'}`}
          >
            <div
              className={`h-full rounded-full transition-[width] motion-reduce:transition-none ${
                isDark ? 'bg-[#76D69B]' : 'bg-[#795640]'
              }`}
              style={{ width: `${video.percent ?? 8}%` }}
            />
          </div>
          <p className={`text-xs ${isDark ? 'text-[#F5F1E8]/75' : 'text-[#5A4233]'}`}>
            Mantenha esta página aberta até o envio terminar.
          </p>
        </div>
      )}

      {video.status === 'PROCESSING' && (
        <p role="status" className={`text-xs ${isDark ? 'text-[#F5F1E8]/80' : 'text-[#5A4233]'}`}>
          Gerando o vídeo para reprodução e as legendas. Você pode continuar editando; atualizamos o status sozinhos.
        </p>
      )}

      {video.status === 'FAILED' && (
        <div
          role="alert"
          className={`space-y-2 rounded-xl border p-3 ${
            isDark
              ? 'border-[#FCA5A5]/35 bg-[#B42318]/25'
              : 'border-[#795640]/40 bg-[#ECE1CE]'
          }`}
        >
          <p className={`flex items-start gap-2 text-xs font-semibold ${isDark ? 'text-[#FEE4E2]' : 'text-[#2C1E16]'}`}>
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{video.reason || 'O vídeo não pôde ser concluído. Nenhuma outra aula foi afetada.'}</span>
          </p>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={canReprocess ? onReprocess : onRetry}
            className={isDark ? 'border-[#FCA5A5]/40 bg-[#FEE4E2] text-[#912018] hover:bg-white' : 'border-[#795640]/35 bg-[#FFFAF1] text-[#2C1E16] hover:bg-[#E5D9C4]'}
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            {canReprocess ? 'Repetir processamento' : canRetryUpload ? 'Repetir envio' : 'Repetir'}
          </Button>
        </div>
      )}

      {video.status === 'READY' && (
        <p className={`text-xs ${isDark ? 'text-[#F5F1E8]/75' : 'text-[#5A4233]'}`}>
          {lesson.video.fileName ?? 'Vídeo'} {lesson.video.hasCaptions ? '· legendas disponíveis' : '· sem legendas ainda'}
          {lesson.durationSeconds ? ` · ${formatDuration(lesson.durationSeconds)}` : ''}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <input
          ref={inputRef}
          type="file"
          accept="video/mp4,video/quicktime,video/webm"
          className="sr-only"
          tabIndex={-1}
          aria-label={`Selecionar vídeo para a aula ${lesson.title}`}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) onPickFile(file);
          }}
        />
        <Button
          variant={isDark ? 'onDark' : 'secondary'}
          className={isDark ? undefined : 'border-[#795640]/40 bg-[#E5D9C4] text-[#2C1E16] hover:bg-[#DAC9AF]'}
          size="sm"
          disabled={busy || uploading}
          onClick={() => inputRef.current?.click()}
        >
          <CloudUpload className="h-4 w-4" aria-hidden="true" />
          {video.status === 'NONE' ? 'Enviar vídeo' : 'Substituir vídeo'}
        </Button>
        <Button
          variant={isDark ? 'onDark' : 'secondary'}
          size="sm"
          disabled={video.status !== 'READY' || preview.state === 'loading'}
          onClick={() => void loadPreview()}
          className={
            isDark && video.status === 'READY'
              ? 'border-[#76D69B] bg-[#76D69B] font-extrabold text-[#132E20] hover:bg-[#8EE0AD]'
              : 'border-[#795640]/30 bg-[#FFFAF1] text-[#2C1E16] hover:bg-[#E5D9C4]'
          }
        >
          <Eye className="h-4 w-4" aria-hidden="true" /> Prévia como aluno
        </Button>
      </div>

      {preview.state === 'loading' && (
        <p role="status" className={`text-xs ${isDark ? 'text-[#D2E8DA]' : 'text-[#5A4233]'}`}>
          Abrindo prévia...
        </p>
      )}
      {preview.state === 'error' && (
        <p role="alert" className={`text-xs font-semibold ${isDark ? 'text-[#FCA5A5]' : 'text-[#5A4233]'}`}>
          {preview.error}
        </p>
      )}
      {preview.state === 'ready' && preview.data && (
        <Card padding="sm" className="space-y-2 border-[#3E2B20]/20 bg-[#ECE1CE]">
          <p className="flex items-center gap-2 text-xs font-bold text-[#5A4233]">
            <Eye className="h-4 w-4" aria-hidden="true" /> Prévia como aluno
          </p>
          <video
            ref={videoRef}
            controls
            playsInline
            preload="metadata"
            className="aspect-video w-full rounded-xl bg-black"
            aria-label={`Prévia da aula ${lesson.title}`}
          >
            {preview.data.captions.map((caption, index) => (
              <track
                key={caption.language}
                kind="captions"
                srcLang={caption.language}
                label={caption.label}
                src={caption.url}
                default={index === 0}
              />
            ))}
          </video>
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#5A4233]">
            <span className="flex items-center gap-1 font-bold">
              <Gauge className="h-4 w-4" aria-hidden="true" /> Velocidade
            </span>
            <div role="group" aria-label="Velocidade de reprodução" className="flex flex-wrap gap-1">
              {SPEEDS.map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={speed === option}
                  onClick={() => setSpeed(option)}
                  className={`min-h-9 min-w-11 rounded-lg border px-2 text-xs font-bold tabular-nums focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#795640] ${
                    speed === option
                      ? 'border-[#795640] bg-[#DAC9AF] text-[#2C1E16]'
                      : 'border-[#795640]/30 bg-[#FFFAF1] text-[#2C1E16]'
                  }`}
                >
                  {option}x
                </button>
              ))}
            </div>
            <span className="flex items-center gap-1">
              <Captions className="h-4 w-4" aria-hidden="true" />
              {preview.data.captions.length > 0
                ? `Legendas: ${preview.data.captions.map((c) => c.label).join(', ')} (menu do player)`
                : 'Esta aula ainda não tem legendas.'}
            </span>
          </div>
        </Card>
      )}
    </section>
  );
}
