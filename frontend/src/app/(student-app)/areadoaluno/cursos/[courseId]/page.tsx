'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  Clock3,
  Download,
  FileText,
  Image as ImageIcon,
  LoaderCircle,
  LockKeyhole,
  PlayCircle,
  Presentation,
  RefreshCw,
} from 'lucide-react';
import { StudentAppShell, StudentHeader, useStudent } from '@/modules/student';
import { CourseVideoPlayer } from '@/modules/student/components/CourseVideoPlayer';
import {
  StudentCourseService,
  type StudentCourseDetail,
  type StudentCourseMaterial,
  type StudentCourseMaterialKind,
  type StudentPlayback,
} from '@/modules/student/services/student-course.service';

function formatDuration(seconds: number | null) {
  if (!seconds) return null;
  const minutes = Math.max(1, Math.round(seconds / 60));
  return `${minutes} min`;
}

function detectMaterialKind(fileName: string, mimeType: string, explicit?: StudentCourseMaterialKind): StudentCourseMaterialKind {
  if (explicit) return explicit;
  const lower = (fileName || '').toLowerCase();
  const mime = (mimeType || '').toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp)$/.test(lower)) return 'IMAGE';
  if (mime.includes('presentation') || mime.includes('powerpoint') || /\.(pptx?|odp)$/.test(lower)) return 'SLIDES';
  return 'PDF';
}

function materialKindLabel(kind: StudentCourseMaterialKind): string {
  if (kind === 'IMAGE') return 'Imagem';
  if (kind === 'SLIDES') return 'Slides';
  return 'PDF';
}

function formatMaterialSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

function MaterialIcon({ kind }: { kind: StudentCourseMaterialKind }) {
  if (kind === 'IMAGE') return <ImageIcon className="h-4 w-4" aria-hidden="true" />;
  if (kind === 'SLIDES') return <Presentation className="h-4 w-4" aria-hidden="true" />;
  return <FileText className="h-4 w-4" aria-hidden="true" />;
}

export default function StudentCoursePlayerPage() {
  const params = useParams<{ courseId: string }>();
  const courseId = params?.courseId ?? '';
  const { status } = useStudent();
  const [course, setCourse] = useState<StudentCourseDetail | null>(null);
  const [selectedLessonId, setSelectedLessonId] = useState<string | null>(null);
  const [playback, setPlayback] = useState<StudentPlayback | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [playbackLoading, setPlaybackLoading] = useState(false);
  const [playbackError, setPlaybackError] = useState('');
  const [materials, setMaterials] = useState<StudentCourseMaterial[]>([]);
  const [materialsLoading, setMaterialsLoading] = useState(false);
  const [materialsError, setMaterialsError] = useState('');
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!courseId) return;
    setLoading(true);
    setError('');
    setMaterialsLoading(true);
    setMaterialsError('');
    try {
      const [detail, courseMaterials] = await Promise.all([
        StudentCourseService.get(courseId),
        StudentCourseService.listMaterials(courseId, signal).catch((cause) => {
          if (!signal?.aborted) {
            setMaterialsError(cause instanceof Error ? cause.message : 'Não foi possível carregar os materiais do curso.');
          }
          return [] as StudentCourseMaterial[];
        }),
      ]);
      if (signal?.aborted) return;
      setCourse(detail);
      setMaterials(Array.isArray(courseMaterials) ? courseMaterials : []);
      const lessons = detail.modules.flatMap((module) => module.lessons);
      const firstReady = lessons.find((lesson) => lesson.video.status === 'READY') ?? lessons[0];
      setSelectedLessonId((current) => current && lessons.some((lesson) => lesson.id === current) ? current : firstReady?.id ?? null);
    } catch (cause) {
      if (!signal?.aborted) setError(cause instanceof Error ? cause.message : 'Não foi possível carregar este curso.');
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
        setMaterialsLoading(false);
      }
    }
  }, [courseId]);

  const handleDownloadMaterial = useCallback(async (material: StudentCourseMaterial) => {
    if (!courseId || downloadingId) return;
    setDownloadingId(material.id);
    setDownloadError('');
    try {
      await StudentCourseService.downloadMaterial(courseId, material);
    } catch (cause) {
      setDownloadError(cause instanceof Error ? cause.message : 'Não foi possível baixar o material. Tente novamente.');
    } finally {
      setDownloadingId(null);
    }
  }, [courseId, downloadingId]);

  useEffect(() => {
    if (status !== 'authenticated') return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, status]);

  const selectedLesson = useMemo(
    () => course?.modules.flatMap((module) => module.lessons).find((lesson) => lesson.id === selectedLessonId) ?? null,
    [course, selectedLessonId],
  );

  useEffect(() => {
    if (!courseId || !selectedLesson) { setPlayback(null); return; }
    if (selectedLesson.video.status !== 'READY') {
      setPlayback(null);
      setPlaybackError(selectedLesson.video.status === 'FAILED' ? 'Esta aula teve uma falha no processamento. Avise o professor.' : 'Esta aula ainda está sendo preparada. Tente novamente mais tarde.');
      return;
    }
    const controller = new AbortController();
    setPlaybackLoading(true);
    setPlaybackError('');
    StudentCourseService.playback(courseId, selectedLesson.id)
      .then((data) => { if (!controller.signal.aborted) setPlayback(data); })
      .catch((cause) => { if (!controller.signal.aborted) { setPlayback(null); setPlaybackError(cause instanceof Error ? cause.message : 'Não foi possível preparar a reprodução.'); } })
      .finally(() => { if (!controller.signal.aborted) setPlaybackLoading(false); });
    return () => controller.abort();
  }, [courseId, selectedLesson]);

  const lessons = course?.modules.flatMap((module) => module.lessons) ?? [];
  const readyCount = lessons.filter((lesson) => lesson.video.status === 'READY').length;

  return (
    <StudentAppShell
      activeNav="courses"
      showMobileNavigation={false}
      header={<StudentHeader title={course?.title ?? 'Curso'} breadcrumbs={[{ label: 'Área do aluno', href: '/areadoaluno' }, { label: 'Meus cursos', href: '/areadoaluno/cursos' }, { label: course?.title ?? 'Curso' }]} />}
    >
      <div className="mx-auto max-w-6xl py-8">
        <Link href="/areadoaluno/cursos" className="mb-5 inline-flex min-h-11 items-center gap-2 text-sm font-bold text-[#2E5B37] hover:underline">
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Voltar para meus cursos
        </Link>

        {loading ? (
          <div className="flex items-center gap-2 py-12 text-sm text-slate-500" role="status">
            <LoaderCircle className="h-5 w-5 animate-spin" aria-hidden="true" /> Carregando curso...
          </div>
        ) : error ? (
          <div role="alert" className="flex flex-col gap-3 rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-900 sm:flex-row sm:items-center sm:justify-between">
            <span>{error}</span>
            <button type="button" onClick={() => void load()} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-white px-4 font-bold text-rose-900 shadow-sm ring-1 ring-rose-200 hover:bg-rose-100">
              <RefreshCw className="h-4 w-4" aria-hidden="true" /> Tentar novamente
            </button>
          </div>
        ) : course ? (
          <>
            <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-[0.18em] text-[#2E5B37]">{course.monitorName || 'Curso em vídeo'}</p>
                <h1 className="mt-1 font-heading text-2xl font-bold tracking-[-0.03em] lg:text-3xl">{course.title}</h1>
                {course.description && <p className="mt-2 max-w-3xl text-sm text-slate-500">{course.description}</p>}
                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-semibold text-slate-500">
                  <span className="inline-flex items-center gap-1.5"><BookOpen className="h-3.5 w-3.5" aria-hidden="true" /> {course.lessonCount} {course.lessonCount === 1 ? 'aula' : 'aulas'}</span>
                  <span className="inline-flex items-center gap-1.5"><CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" /> {readyCount} disponíveis</span>
                  {course.teacherName && <span>Professor(a): {course.teacherName}</span>}
                </div>
              </div>
            </div>

            <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
              <div className="min-w-0">
                <CourseVideoPlayer
                  playbackUrl={playback?.playbackUrl ?? null}
                  title={selectedLesson?.title ?? course.title}
                  posterUrl={course.coverUrl}
                  loading={playbackLoading}
                  error={playbackError}
                  courseId={courseId}
                  lessonId={selectedLesson?.id}
                />
                {selectedLesson && (
                  <div className="mt-4 rounded-2xl border border-[#0F2942]/10 bg-white p-5">
                    <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-[#2E5B37]">Aula selecionada</p>
                    <h2 className="mt-1 font-heading text-lg font-bold">{selectedLesson.title}</h2>
                    {selectedLesson.durationSeconds && <p className="mt-1 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500"><Clock3 className="h-3.5 w-3.5" aria-hidden="true" /> {formatDuration(selectedLesson.durationSeconds)}</p>}
                  </div>
                )}

                <section
                  aria-label="Materiais do curso"
                  className="mt-4 rounded-2xl border border-[#0F2942]/10 bg-white p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-[#2E5B37]">Complemento de estudo</p>
                      <h2 className="mt-1 font-heading text-lg font-bold">Materiais do curso</h2>
                    </div>
                    {materials.length > 0 && (
                      <span className="rounded-full bg-[#E3F1E4] px-3 py-1 text-xs font-bold text-[#1B4332]">
                        {materials.length} {materials.length === 1 ? 'arquivo' : 'arquivos'}
                      </span>
                    )}
                  </div>

                  {downloadError && (
                    <p role="alert" className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-900">
                      {downloadError}
                    </p>
                  )}

                  {materialsLoading ? (
                    <div className="mt-3 flex items-center gap-2 text-xs font-semibold text-slate-500" role="status">
                      <LoaderCircle className="h-4 w-4 animate-spin text-[#2E5B37]" aria-hidden="true" /> Carregando materiais...
                    </div>
                  ) : materialsError ? (
                    <p role="alert" className="mt-3 text-xs font-semibold text-rose-700">{materialsError}</p>
                  ) : materials.length === 0 ? (
                    <p className="mt-2 text-xs text-slate-500">
                      Nenhum material complementar (PDF, slides ou imagens) publicado para este curso ainda.
                    </p>
                  ) : (
                    <ul className="mt-3 divide-y divide-slate-100">
                      {materials.map((material) => {
                        const kind = detectMaterialKind(material.fileName, material.mimeType, material.kind);
                        const isDownloading = downloadingId === material.id;
                        return (
                          <li key={material.id} className="flex flex-col gap-3 py-3.5 first:pt-1 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex min-w-0 items-center gap-3">
                              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#F5F1E8] text-[#2E5B37]">
                                <MaterialIcon kind={kind} />
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <p className="truncate text-sm font-bold text-slate-900">{material.title}</p>
                                  <span className="rounded-full bg-[#F5F1E8] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[#2E5B37]">
                                    {materialKindLabel(kind)}
                                  </span>
                                </div>
                                <p className="mt-0.5 truncate text-xs text-slate-500">
                                  {material.fileName} · {formatMaterialSize(material.sizeBytes)}
                                </p>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => void handleDownloadMaterial(material)}
                              disabled={downloadingId !== null}
                              aria-label={`Baixar ${material.title}`}
                              className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-xl border border-[#2E5B37]/25 bg-white px-3.5 text-xs font-bold text-[#2E5B37] transition hover:bg-[#E3F1E4]/50 disabled:opacity-50"
                            >
                              {isDownloading ? (
                                <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                              ) : (
                                <Download className="h-4 w-4" aria-hidden="true" />
                              )}
                              <span>{isDownloading ? 'Baixando...' : 'Baixar'}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              </div>

              <aside className="min-w-0 rounded-3xl border border-[#0F2942]/10 bg-white p-4 sm:p-5" aria-label="Aulas do curso">
                <h2 className="px-1 font-heading text-lg font-bold">Conteúdo do curso</h2>
                <div className="mt-3 space-y-4">
                  {course.modules.map((module) => {
                    let depth = 0;
                    let parentId = module.parentId;
                    const visited = new Set([module.id]);
                    while (parentId && !visited.has(parentId)) {
                      visited.add(parentId);
                      const parent = course.modules.find((item) => item.id === parentId);
                      if (!parent) break;
                      depth += 1;
                      parentId = parent.parentId;
                    }
                    return (
                    <section key={module.id} style={{ marginLeft: `${Math.min(depth * 16, 96)}px` }}>
                      <h3 className="px-1 text-[11px] font-bold uppercase tracking-[0.16em] text-slate-500">{module.title}</h3>
                      <ul className="mt-1.5 space-y-1">
                        {module.lessons.map((lesson) => {
                          const ready = lesson.video.status === 'READY';
                          const selected = lesson.id === selectedLessonId;
                          return (
                            <li key={lesson.id}>
                              <button
                                type="button"
                                onClick={() => setSelectedLessonId(lesson.id)}
                                aria-current={selected ? 'true' : undefined}
                                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition ${selected ? 'bg-[#E3F1E4] text-[#1B4332]' : 'hover:bg-[#F8F5EE]'} ${!ready ? 'opacity-70' : ''}`}
                              >
                                <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${selected ? 'bg-[#2E5B37] text-white' : 'bg-[#F5F1E8] text-[#2E5B37]'}`}>
                                  {ready ? <PlayCircle className="h-4 w-4" aria-hidden="true" /> : <LockKeyhole className="h-4 w-4" aria-hidden="true" />}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block text-sm font-bold leading-snug">{lesson.title}</span>
                                  <span className="mt-0.5 block text-[11px] text-slate-500">{ready ? (formatDuration(lesson.durationSeconds) ?? 'Disponível') : 'Em preparação'}</span>

                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                    );
                  })}
                </div>
              </aside>
            </div>
          </>
        ) : null}
      </div>
    </StudentAppShell>
  );
}
