'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowLeft,
  Camera,
  Globe,
  ImageIcon,
  LoaderCircle,
  Plug,
  RefreshCw,
  Unplug,
  X,
} from 'lucide-react';
import { Badge, Button, Card, FieldSelect } from '@/components/ui';
import { TeacherMonitorService } from '../../services/TeacherMonitorService';
import { TeacherSessionError } from '../../services/TeacherSessionError';
import {
  TeacherCourseApiError,
  TeacherCourseService,
  lessonNeedsAttention,
  moveItem,
  type CourseDetail,
  type CourseLesson,
} from '../../services/TeacherCourseService';
import { InlineTextField, LessonVideoPanel, effectiveVideo, type LocalUpload } from './CourseLessonParts';
import { CourseOfferPanel, CoursePublishPanel, type MonitorOption, type OfferState } from './CourseOfferPublishPanels';
import { CourseMaterialsTab } from './CourseMaterialsTab';
import { CourseFolderExplorer } from './CourseFolderExplorer';
import { moveFolderInto, reorderFolder } from './courseModuleTree';

type Tab = 'studio' | 'materials' | 'offer' | 'publish';
type Notice = { kind: 'success' | 'error'; text: string } | null;

const POLL_MS = 5000;

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof TeacherSessionError) return 'Sua sessão expirou. Entre novamente para continuar.';
  return error instanceof Error && error.message ? error.message : fallback;
}

function firstLessonId(course: CourseDetail): string | null {
  const lessons = course.modules.flatMap((module) => module.lessons);
  return (lessons.find(lessonNeedsAttention) ?? lessons[0])?.id ?? null;
}

export function CourseStudio({ courseId }: { courseId: string }) {
  const [course, setCourse] = useState<CourseDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('studio');
  const [filter, setFilter] = useState<'all' | 'pending'>('all');
  const [selectedLessonId, setSelectedLessonId] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<'tree' | 'lesson'>('lesson');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [localUploads, setLocalUploads] = useState<Record<string, LocalUpload>>({});
  const [monitors, setMonitors] = useState<MonitorOption[] | null>(null);
  const [monitorsError, setMonitorsError] = useState<string | null>(null);
  const [offer, setOffer] = useState<OfferState>({ status: 'idle' });
  const [confirmingPublish, setConfirmingPublish] = useState(false);
  const [monitorModalOpen, setMonitorModalOpen] = useState(false);
  const files = useRef<Record<string, File>>({});
  const coverInput = useRef<HTMLInputElement>(null);

  const apply = useCallback((next: CourseDetail) => {
    setCourse(next);
    setSelectedLessonId((current) => {
      const ids = next.modules.flatMap((module) => module.lessons.map((lesson) => lesson.id));
      return current && ids.includes(current) ? current : firstLessonId(next);
    });
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      apply(await TeacherCourseService.get(courseId));
    } catch (error) {
      setLoadError(messageOf(error, 'Não foi possível carregar o curso.'));
    }
  }, [apply, courseId]);

  useEffect(() => {
    let active = true;
    TeacherCourseService.get(courseId)
      .then((data) => active && apply(data))
      .catch((error) => active && setLoadError(messageOf(error, 'Não foi possível carregar o curso.')));
    TeacherMonitorService.listMine()
      .then((list) => active && setMonitors(list.map((m) => ({ id: m.id, name: m.name, status: m.status }))))
      .catch((error) => active && setMonitorsError(messageOf(error, 'Não foi possível carregar seus monitores.')));
    return () => {
      active = false;
    };
  }, [apply, courseId]);

  useEffect(() => {
    if (!monitorModalOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) setMonitorModalOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [monitorModalOpen, busy]);

  const hasActiveVideo = useMemo(
    () =>
      Boolean(
        course?.modules.some((module) =>
          module.lessons.some((lesson) => lesson.video.status === 'PROCESSING' || lesson.video.status === 'UPLOADING'),
        ),
      ),
    [course],
  );

  useEffect(() => {
    if (!hasActiveVideo) return;
    const timer = window.setInterval(() => {
      TeacherCourseService.get(courseId)
        .then(apply)
        .catch(() => undefined);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [apply, courseId, hasActiveVideo]);

  const run = useCallback(
    async (action: () => Promise<CourseDetail>, success?: string) => {
      setBusy(true);
      setNotice(null);
      try {
        apply(await action());
        if (success) setNotice({ kind: 'success', text: success });
        return true;
      } catch (error) {
        if (error instanceof TeacherCourseApiError && error.pending && course) {
          setCourse({ ...course, readiness: { canPublish: false, pending: error.pending } });
        }
        setNotice({ kind: 'error', text: messageOf(error, 'Não foi possível concluir a operação.') });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [apply, course],
  );

  const loadOffer = useCallback(async () => {
    setOffer({ status: 'loading' });
    try {
      setOffer({ status: 'ready', data: await TeacherCourseService.getOfferPreview(courseId) });
    } catch (error) {
      setOffer({ status: 'error', message: messageOf(error, 'Não foi possível calcular a oferta.') });
    }
  }, [courseId]);

  const openTab = (next: Tab) => {
    setTab(next);
    setConfirmingPublish(false);
    if (next === 'offer') void loadOffer();
  };

  const selectLesson = (lessonId: string) => {
    setSelectedLessonId(lessonId);
    setMobilePane('lesson');
  };

  const startUpload = useCallback(
    async (lesson: CourseLesson, file: File) => {
      const allowedTypes = new Set(['video/mp4', 'video/quicktime', 'video/webm']);
      if (!allowedTypes.has(file.type)) {
        setNotice({ kind: 'error', text: 'Escolha um vídeo MP4, MOV ou WebM válido.' });
        return;
      }
      if (file.size <= 0 || file.size > 2_147_483_647) {
        setNotice({ kind: 'error', text: 'O vídeo deve ter entre 1 byte e 2 GB.' });
        return;
      }
      files.current[lesson.id] = file;
      setNotice(null);
      setLocalUploads((state) => ({ ...state, [lesson.id]: { percent: 0 } }));
      try {
        const next = await TeacherCourseService.uploadLessonVideo(courseId, lesson.id, file, (percent) =>
          setLocalUploads((state) => ({ ...state, [lesson.id]: { percent } })),
        );
        delete files.current[lesson.id];
        setLocalUploads((state) => {
          const { [lesson.id]: _removed, ...rest } = state;
          void _removed;
          return rest;
        });
        apply(next);
        setNotice({ kind: 'success', text: `Vídeo de “${lesson.title}” enviado. Agora ele está sendo processado.` });
      } catch (error) {
        setLocalUploads((state) => ({
          ...state,
          [lesson.id]: { percent: 0, error: messageOf(error, 'O envio falhou.') },
        }));
      }
    },
    [apply, courseId],
  );

  const retryUpload = (lesson: CourseLesson) => {
    const file = files.current[lesson.id];
    if (file) void startUpload(lesson, file);
    else
      setNotice({
        kind: 'error',
        text: 'Para repetir o envio, selecione o arquivo novamente (botão “Substituir vídeo”).',
      });
  };

  const moveLesson = (moduleId: string, from: number, to: number) => {
    if (!course) return;
    const target = course.modules.find((m) => m.id === moduleId);
    if (!target) return;
    const ordered = moveItem(target.lessons, from, to);
    if (ordered === target.lessons) return;
    void run(
      () => TeacherCourseService.reorderLessons(courseId, moduleId, ordered.map((l) => l.id)),
      'Ordem das aulas atualizada.',
    );
  };

  const saveModuleTree = (modules: NonNullable<typeof course>['modules']) => {
    void run(() => TeacherCourseService.updateModuleTree(courseId, modules.map((module) => ({ id: module.id, parentId: module.parentId ?? null }))), 'Estrutura das pastas atualizada.');
  };
  const moveModule = (from: number, to: number) => {
    if (!course || !course.modules[from] || from === to) return;
    const source = course.modules[from];
    const target = course.modules[to];
    if (!target || (source.parentId ?? null) !== (target.parentId ?? null)) return;
    const siblings = course.modules.filter((m) => (m.parentId ?? null) === (source.parentId ?? null));
    const fromSibling = siblings.findIndex((m) => m.id === source.id);
    const toSibling = siblings.findIndex((m) => m.id === target.id);
    const direction = toSibling < fromSibling ? -1 : 1;
    let ordered = course.modules;
    for (let step = 0; step < Math.abs(toSibling - fromSibling); step++) ordered = reorderFolder(ordered, source.id, direction) ?? ordered;
    if (ordered !== course.modules) saveModuleTree(ordered);
  };
  const reparentModule = (id: string, parentId: string | null) => {
    if (!course) return;
    const ordered = moveFolderInto(course.modules, id, parentId);
    if (!ordered) { setNotice({ kind: 'error', text: 'Uma pasta não pode ser movida para dentro de si ou de suas subpastas.' }); return; }
    saveModuleTree(ordered);
  };

  const selectedLesson = useMemo(() => {
    for (const group of course?.modules ?? []) {
      const found = group.lessons.find((lesson) => lesson.id === selectedLessonId);
      if (found) return found;
    }
    return null;
  }, [course, selectedLessonId]);

  if (loadError) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-10">
        <Card variant="glass" role="alert" className="space-y-3">
          <p className="flex items-start gap-2 text-sm font-semibold text-[#B42318]">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {loadError}
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" onClick={() => void load()}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" /> Tentar novamente
            </Button>
            <Link
              href="/professor/cursos"
              className="inline-flex min-h-9 items-center rounded-[10px] px-3 text-xs font-bold text-[#0F2942] hover:bg-[#0F2942]/5"
            >
              Voltar aos cursos
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  if (!course) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-10">
        <Card variant="glass" role="status" className="flex items-center gap-3 text-sm font-semibold text-[#5A4233]">
          <LoaderCircle className="h-5 w-5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Carregando o curso...
        </Card>
      </div>
    );
  }

  const lessons = course.modules.flatMap((module) => module.lessons);
  const counts = lessons.reduce(
    (acc, lesson) => {
      const status = effectiveVideo(lesson, localUploads[lesson.id]).status;
      acc[status] += 1;
      return acc;
    },
    { NONE: 0, UPLOADING: 0, PROCESSING: 0, READY: 0, FAILED: 0 },
  );
  const pendingCount = course.readiness.pending.length;
  const isMonitorConnected = Boolean(course.monitorId);

  const tabs: { id: Tab; label: string }[] = [
    { id: 'studio', label: 'Vídeos' },
    { id: 'materials', label: 'Materiais' },
    { id: 'offer', label: 'Monitor e oferta' },
    { id: 'publish', label: pendingCount > 0 ? `Publicar (${pendingCount})` : 'Publicar' },
  ];

  return (
    <div className="mx-auto w-full max-w-7xl space-y-3.5 px-4 py-5 sm:px-6 sm:py-6 lg:px-8">
      {/* Minimalist Header: ONLY Course Profile Image, Publication Status, and Actionable Monitor Plug Badge */}
      <header
        data-testid="course-minimal-header"
        className="flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-white/75 bg-gradient-to-r from-[#FFFDF8]/72 to-[#F2E9DA]/56 px-4 py-3 shadow-[inset_0_1.5px_0_rgba(255,255,255,0.85),0_14px_30px_rgba(8,22,14,0.18)] backdrop-blur-2xl"
      >
        <div className="flex items-center gap-3">
          <input
            ref={coverInput}
            type="file"
            accept="image/*"
            className="sr-only"
            tabIndex={-1}
            aria-label="Selecionar imagem de perfil do curso"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void run(() => TeacherCourseService.uploadCover(courseId, file), 'Capa atualizada.');
            }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => coverInput.current?.click()}
            aria-label={course.coverUrl ? 'Trocar imagem do curso' : 'Enviar imagem do curso'}
            title={course.coverUrl ? 'Trocar imagem do curso' : 'Enviar imagem do curso'}
            className="group relative grid h-12 w-12 shrink-0 cursor-pointer place-items-center overflow-hidden rounded-2xl border border-[#132E20]/25 bg-[#132E20] text-[#76D69B] shadow-xs transition-transform hover:scale-[1.02] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2E5B37] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {course.coverUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- URL assinada de capa vinda da API
              <img src={course.coverUrl} alt={`Imagem do curso ${course.title}`} className="h-full w-full object-cover" />
            ) : (
              <ImageIcon className="h-5 w-5" aria-hidden="true" />
            )}
            <span className="absolute inset-0 grid place-items-center bg-[#132E20]/65 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
              <Camera className="h-4 w-4" aria-hidden="true" />
            </span>
          </button>

          <Badge variant={course.status === 'PUBLISHED' ? 'success' : 'warning'} dot>
            {course.status === 'PUBLISHED' ? 'Publicado' : 'Rascunho'}
          </Badge>
        </div>

        <button
          type="button"
          data-testid="course-monitor-badge"
          onClick={() => setMonitorModalOpen(true)}
          aria-label={
            isMonitorConnected
              ? `Monitor conectado: ${course.monitorName ?? 'vinculado'}. Gerenciar monitor de apoio`
              : 'Monitor desconectado. Conectar monitor de apoio ao curso'
          }
          className={`inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3.5 text-xs font-extrabold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2E5B37] ${
            isMonitorConnected
              ? 'border-[#2E5B37]/35 bg-[#E8F3EC] text-[#132E20] hover:bg-[#DCECE0]'
              : 'border-[#B54708]/35 bg-[#FEF3C7]/90 text-[#9A3412] hover:bg-[#FDE68A]/80'
          }`}
        >
          {isMonitorConnected ? (
            <>
              <Plug className="h-4 w-4 shrink-0 text-[#2E5B37]" aria-hidden="true" />
              <span>Monitor conectado{course.monitorName ? `: ${course.monitorName}` : ''}</span>
            </>
          ) : (
            <>
              <Unplug className="h-4 w-4 shrink-0 text-[#B54708]" aria-hidden="true" />
              <span>Monitor desconectado · Conectar</span>
            </>
          )}
        </button>
      </header>

      {/* Secondary Workspace Bar (Relocated: Back link, Editable Course Title, and Section Tabs) */}
      <div className="flex flex-col gap-2.5 rounded-[18px] border border-[#3E2B20]/14 bg-[#F5EFE4]/88 px-3.5 py-2.5 backdrop-blur-md lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Link
            href="/professor/cursos"
            className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-bold text-[#5A4233] transition-colors hover:bg-[#E5D9C4] hover:text-[#2C1E16] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2E5B37]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> Meus cursos
          </Link>
          <span aria-hidden="true" className="h-4 w-px bg-[#3E2B20]/20" />
          <div className="min-w-0 flex-1 max-w-md">
            <InlineTextField
              key={`${course.id}:${course.title}`}
              label="Título do curso"
              value={course.title}
              disabled={busy}
              className="!min-h-9 border-transparent bg-transparent px-2 font-heading text-sm font-extrabold text-[#2C1E16] hover:border-[#3E2B20]/15 hover:bg-white/70 focus:border-[#2E5B37] focus:bg-white sm:text-base"
              onSave={(title) => void run(() => TeacherCourseService.update(courseId, { title }), 'Título atualizado.')}
            />
          </div>
        </div>

        <div
          role="tablist"
          aria-label="Seções do curso"
          className="flex shrink-0 gap-1 overflow-x-auto rounded-xl bg-[#132E20]/95 p-1"
        >
          {tabs.map((item) => (
            <button
              key={item.id}
              id={`course-tab-${item.id}`}
              role="tab"
              type="button"
              aria-selected={tab === item.id}
              aria-controls={`course-panel-${item.id}`}
              onClick={() => openTab(item.id)}
              className={`min-h-9 shrink-0 cursor-pointer rounded-lg px-3 text-xs font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#76D69B] ${
                tab === item.id ? 'bg-[#F5EFE4] font-extrabold text-[#132E20]' : 'text-[#D2E8DA] hover:bg-white/10'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div aria-live="polite" className="min-h-0">
        {notice && (
          <p
            role={notice.kind === 'error' ? 'alert' : 'status'}
            className={`rounded-xl border px-3 py-2 text-sm font-semibold ${
              notice.kind === 'error'
                ? 'border-[#B42318]/30 bg-[#FEE4E2] text-[#912018]'
                : 'border-[#2E5B37]/30 bg-[#E8F3EC] text-[#1B4332]'
            }`}
          >
            {notice.text}
          </p>
        )}
      </div>

      {tab === 'studio' && (
        <div
          id="course-panel-studio"
          role="tabpanel"
          aria-labelledby="course-tab-studio"
          className="grid min-w-0 gap-4 lg:grid-cols-[330px_minmax(0,1fr)]"
        >
          <div className={mobilePane === 'lesson' ? 'hidden min-w-0 lg:block' : 'block min-w-0'}>
            <CourseFolderExplorer
              course={course}
              selectedLessonId={selectedLessonId}
              filter={filter}
              busy={busy}
              localUploads={localUploads}
              onFilterChange={setFilter}
              onSelectLesson={selectLesson}
              onCreateModule={(title) => run(() => TeacherCourseService.createModule(courseId, title), 'Pasta criada.')}
              onRenameModule={(moduleId, title) =>
                run(() => TeacherCourseService.updateModule(courseId, moduleId, title), 'Pasta renomeada.')
              }
              onMoveModule={moveModule}
              onReparentModule={reparentModule}
              onCreateLesson={(moduleId, title) =>
                run(() => TeacherCourseService.createLesson(courseId, moduleId, title), 'Aula criada.')
              }
              onMoveLesson={moveLesson}
            />
          </div>

          {/* Right: Deep Emerald Liquid Glass Lesson Inspector */}
          <div className={`${mobilePane === 'tree' ? 'hidden lg:flex' : 'flex'} min-w-0 flex-col gap-4`}>
            <button
              type="button"
              onClick={() => setMobilePane('tree')}
              className="inline-flex min-h-11 items-center gap-2 self-start rounded-xl border border-white/60 bg-[#FFFCF7]/80 px-3 text-sm font-semibold text-[#2C1E16] hover:bg-white lg:hidden"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Voltar às pastas
            </button>

            <section
              aria-label="Editor da aula selecionada"
              className="flex flex-1 flex-col justify-between gap-6 rounded-[24px] border border-white/25 bg-gradient-to-br from-[#0D2418]/88 to-[#091911]/94 p-5 text-[#F5F1E8] shadow-[inset_0_1.5px_0_rgba(255,255,255,0.22),0_24px_48px_rgba(6,18,12,0.42)] backdrop-blur-2xl sm:p-6"
            >
              <div className="space-y-3 rounded-2xl border border-white/15 bg-white/5 p-4">
                <div>
                  <h2 className="text-base font-extrabold text-[#F5F1E8]">Vídeos do curso</h2>
                  <p className="text-xs text-[#D2E8DA]">Selecione uma aula para editar o vídeo e abrir a prévia.</p>
                </div>
                {lessons.length === 0 ? (
                  <p className="text-sm text-[#D2E8DA]">Crie uma pasta e adicione uma aula para começar.</p>
                ) : (
                  <ul aria-label="Vídeos do curso" className="grid gap-2 sm:grid-cols-2">
                    {course.modules.flatMap((module) => module.lessons.filter((lesson) => filter === 'all' || lessonNeedsAttention(lesson)).map((lesson) => {
                      const state = effectiveVideo(lesson, localUploads[lesson.id]);
                      const labels = { NONE: 'Sem vídeo', UPLOADING: 'Enviando', PROCESSING: 'Processando', READY: 'Pronto', FAILED: 'Falha' };
                      return (
                        <li key={lesson.id}>
                          <button type="button" onClick={() => selectLesson(lesson.id)} aria-label={`Selecionar vídeo ${lesson.title}, ${module.title}, ${labels[state.status]}`} aria-pressed={selectedLessonId === lesson.id}
                            className={`flex min-h-14 w-full items-center gap-3 rounded-xl border px-3 py-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#76D69B] ${selectedLessonId === lesson.id ? 'border-[#76D69B] bg-[#E8F3EC] text-[#132E20]' : 'border-white/20 bg-white/5 text-white hover:bg-white/10'}`}>
                            <span aria-hidden="true" className="grid h-9 w-12 shrink-0 place-items-center rounded-lg bg-[#132E20] text-[#76D69B]">▶</span>
                            <span className="min-w-0 flex-1"><span className="block truncate text-sm font-bold">{lesson.title}</span><span className="block truncate text-xs opacity-80">{module.title} · {labels[state.status]}</span></span>
                          </button>
                        </li>
                      );
                    }))}
                  </ul>
                )}
              </div>

              {selectedLesson ? (
                <div className="space-y-5 rounded-2xl border border-[#3E2B20]/20 bg-[#F5EFE4] p-4 text-[#2C1E16] sm:p-5">
                  <div>
                    <p className="text-[10.5px] font-extrabold uppercase tracking-[0.11em] text-[#5A4233]">
                      Aula selecionada
                    </p>
                    <InlineTextField
                      key={`${selectedLesson.id}:${selectedLesson.title}`}
                      label="Título da aula"
                      value={selectedLesson.title}
                      disabled={busy}
                      className="mt-1.5 border-[#3E2B20]/25 bg-[#FFFAF1] font-heading text-base font-extrabold text-[#2C1E16] focus:border-[#795640]"
                      onSave={(title) =>
                        void run(() => TeacherCourseService.updateLesson(courseId, selectedLesson.id, title), 'Aula atualizada.')
                      }
                    />
                  </div>
                  <LessonVideoPanel
                    key={selectedLesson.id}
                    courseId={courseId}
                    lesson={selectedLesson}
                    local={localUploads[selectedLesson.id]}
                    busy={busy}
                    onPickFile={(file) => void startUpload(selectedLesson, file)}
                    onRetry={() => retryUpload(selectedLesson)}
                    onReprocess={() =>
                      void run(
                        () => TeacherCourseService.retryVideoProcessing(courseId, selectedLesson.id),
                        'Reprocessamento solicitado.',
                      )
                    }
                  />
                </div>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-[#3E2B20]/25 bg-[#F5EFE4] px-6 py-12 text-center">
                  <p className="font-heading text-base font-extrabold text-[#2C1E16]">Nenhuma aula selecionada</p>
                  <p className="mt-1 max-w-md text-xs leading-relaxed text-[#5A4233]">
                    Selecione uma aula nas pastas ao lado ou clique no “+” de uma pasta para adicionar a primeira aula.
                  </p>
                </div>
              )}

              <div
                aria-label="Fila de vídeos"
                className="flex flex-col gap-3 rounded-none border border-[#3E2B20]/20 bg-[#ECE1CE] px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="space-y-1">
                  <p className="text-[10px] font-extrabold uppercase tracking-[0.11em] text-[#5A4233]">Fila de vídeos</p>
                  <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs font-semibold tabular-nums text-[#2C1E16]">
                    <span>{counts.READY}/{lessons.length} prontas</span>
                    <span>{counts.UPLOADING} enviando</span>
                    <span>{counts.PROCESSING} processando</span>
                    <span className={counts.FAILED > 0 ? 'font-extrabold text-[#5A4233]' : ''}>{counts.FAILED} com falha</span>
                    <span>{counts.NONE} sem vídeo</span>
                  </p>
                </div>
                {pendingCount > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => openTab('publish')}
                    className="border-[#3E2B20]/20 bg-[#F5EFE4] text-[#2C1E16] hover:bg-[#E5D9C4]"
                  >
                    <Globe className="h-4 w-4" aria-hidden="true" /> Ver {pendingCount} {pendingCount === 1 ? 'pendência' : 'pendências'} de publicação
                  </Button>
                )}
              </div>
            </section>
          </div>
        </div>
      )}

      {tab === 'materials' && (
        <div id="course-panel-materials" role="tabpanel" aria-labelledby="course-tab-materials">
          <CourseMaterialsTab courseId={courseId} />
        </div>
      )}

      {tab === 'offer' && (
        <div id="course-panel-offer" role="tabpanel" aria-labelledby="course-tab-offer">
          <CourseOfferPanel
            course={course}
            monitors={monitors}
            monitorsError={monitorsError}
            offer={offer}
            busy={busy}
            onSelectMonitor={(monitorId) =>
              void run(() => TeacherCourseService.update(courseId, { monitorId }), 'Monitor atualizado.').then((ok) => {
                if (ok) void loadOffer();
              })
            }
            onSavePrice={(priceCents) =>
              void run(() => TeacherCourseService.update(courseId, { priceCents }), 'Preço salvo.').then((ok) => {
                if (ok) void loadOffer();
              })
            }
            onReloadOffer={() => void loadOffer()}
          />
        </div>
      )}

      {tab === 'publish' && (
        <div id="course-panel-publish" role="tabpanel" aria-labelledby="course-tab-publish">
          <CoursePublishPanel
            course={course}
            busy={busy}
            confirming={confirmingPublish}
            onGoToLesson={(lessonId) => {
              setTab('studio');
              selectLesson(lessonId);
            }}
            onRequestPublish={() => setConfirmingPublish(true)}
            onCancelConfirm={() => setConfirmingPublish(false)}
            onConfirmPublish={() =>
              void run(() => TeacherCourseService.publish(courseId), 'Curso publicado.').then((ok) => {
                if (ok) setConfirmingPublish(false);
              })
            }
          />
        </div>
      )}

      {/* Beige with Brown Text Modal: Connect / Manage Support Monitor */}
      {monitorModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1510]/60 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="course-monitor-modal-title"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busy) setMonitorModalOpen(false);
          }}
        >
          <div className="w-full max-w-md rounded-[22px] border border-[#3E2B20]/25 bg-gradient-to-b from-[#F5EFE4] to-[#ECE1CE] p-6 text-[#2C1E16] shadow-2xl">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <span className="grid h-10 w-10 place-items-center rounded-xl border border-[#3E2B20]/15 bg-[#F8F2E7] text-[#2E5B37]">
                  {isMonitorConnected ? <Plug className="h-5 w-5" aria-hidden="true" /> : <Unplug className="h-5 w-5 text-[#B54708]" aria-hidden="true" />}
                </span>
                <div>
                  <h3 id="course-monitor-modal-title" className="font-heading text-lg font-extrabold text-[#2C1E16]">
                    {isMonitorConnected ? 'Gerenciar monitor conectado' : 'Conectar monitor de apoio'}
                  </h3>
                  <p className="text-xs text-[#5A4233]">
                    {isMonitorConnected
                      ? `Conectado a ${course.monitorName ?? 'monitor vinculado'}`
                      : 'Associe um monitor próprio ao pacote anual do curso'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Fechar"
                disabled={busy}
                onClick={() => setMonitorModalOpen(false)}
                className="grid h-9 w-9 cursor-pointer place-items-center rounded-xl border border-[#3E2B20]/15 bg-[#F8F2E7] text-[#5A4233] hover:bg-[#E5D9C4] hover:text-[#2C1E16]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-4 space-y-3">
              <label htmlFor="modal-course-monitor" className="block text-xs font-bold text-[#3E2B20]">
                Monitor de IA próprio
              </label>
              <FieldSelect
                id="modal-course-monitor"
                value={course.monitorId ?? ''}
                disabled={busy || monitors === null}
                onChange={(event) => {
                  const nextId = event.target.value || null;
                  void run(
                    () => TeacherCourseService.update(courseId, { monitorId: nextId }),
                    nextId ? 'Monitor conectado ao curso.' : 'Monitor desconectado do curso.',
                  ).then((ok) => {
                    if (ok && tab === 'offer') void loadOffer();
                  });
                }}
              >
                <option value="">Sem monitor conectado</option>
                {(monitors ?? []).map((monitor) => (
                  <option key={monitor.id} value={monitor.id}>
                    {monitor.name}
                  </option>
                ))}
              </FieldSelect>

              {monitorsError && (
                <p role="alert" className="text-xs font-semibold text-[#B42318]">
                  {monitorsError}
                </p>
              )}
              {monitors !== null && monitors.length === 0 && (
                <p className="text-xs font-semibold text-[#9A3412]">
                  Você ainda não tem monitores criados. Crie um monitor no painel principal para conectá-lo aqui.
                </p>
              )}
            </div>

            <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setMonitorModalOpen(false);
                  openTab('offer');
                }}
                className="border-[#3E2B20]/25 bg-[#F8F2E7] text-[#3E2B20] hover:bg-[#E5D9C4]"
              >
                Ver oferta e preço
              </Button>
              <Button variant="primary" size="sm" onClick={() => setMonitorModalOpen(false)}>
                Concluir
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
