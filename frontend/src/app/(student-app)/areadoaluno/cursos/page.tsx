'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, BookOpen, Clock3, GraduationCap, LoaderCircle, PlayCircle, RefreshCw } from 'lucide-react';
import { StudentAppShell, StudentHeader, useStudent } from '@/modules/student';
import { StudentCourseService, type StudentCourseSummary } from '@/modules/student/services/student-course.service';

function formatDuration(seconds: number) {
  if (!seconds) return 'Duração a informar';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  if (hours) return `${hours}h${minutes ? ` ${minutes}min` : ''}`;
  return `${Math.max(1, minutes)} min`;
}

function formatAccessEndsAt(value: string | null) {
  if (!value) return 'Acesso anual ativo';
  return `Acesso até ${new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(value))}`;
}

export default function StudentCoursesPage() {
  const { status } = useStudent();
  const [courses, setCourses] = useState<StudentCourseSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const data = await StudentCourseService.list();
      if (!signal?.aborted) setCourses(data);
    } catch (cause) {
      if (!signal?.aborted) setError(cause instanceof Error ? cause.message : 'Não foi possível carregar seus cursos.');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (status !== 'authenticated') return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, status]);

  return (
    <StudentAppShell activeNav="courses" showMobileNavigation={false} header={<StudentHeader title="Meus cursos" breadcrumbs={[{ label: 'Área do aluno', href: '/areadoaluno' }, { label: 'Meus cursos' }]} />}>
      <div className="mx-auto max-w-6xl py-8">
        <div className="mb-7">
          <h1 className="font-heading text-2xl font-bold lg:hidden">Meus cursos</h1>
          <p className="mt-2 max-w-2xl text-sm text-slate-500">Cursos em vídeo adquiridos com acesso anual. Escolha um curso para continuar assistindo às aulas.</p>
        </div>

        {error && (
          <div role="alert" className="mb-5 flex flex-col gap-3 rounded-2xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900 sm:flex-row sm:items-center sm:justify-between">
            <span>{error}</span>
            <button type="button" onClick={() => void load()} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-white px-4 font-bold text-rose-900 shadow-sm ring-1 ring-rose-200 hover:bg-rose-100">
              <RefreshCw className="h-4 w-4" aria-hidden="true" /> Tentar novamente
            </button>
          </div>
        )}

        {loading ? (
          <div className="flex items-center gap-2 py-12 text-sm text-slate-500" role="status">
            <LoaderCircle className="h-5 w-5 animate-spin" aria-hidden="true" /> Carregando seus cursos...
          </div>
        ) : courses.length === 0 ? (
          <div className="rounded-3xl border border-[#0F2942]/10 bg-white p-10 text-center">
            <GraduationCap className="mx-auto h-11 w-11 text-[#2E5B37]/60" aria-hidden="true" />
            <h2 className="mt-4 font-heading text-lg font-bold">Nenhum curso adquirido ainda</h2>
            <p className="mx-auto mt-2 max-w-lg text-sm text-slate-500">Quando você adquirir um curso em vídeo de um professor, ele aparecerá aqui com todas as aulas liberadas.</p>
          </div>
        ) : (
          <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-3">
            {courses.map((course) => (
              <article key={course.id} className="group flex flex-col overflow-hidden rounded-3xl border border-[#0F2942]/10 bg-white shadow-sm transition hover:-translate-y-0.5 hover:shadow-md">
                <Link href={`/areadoaluno/cursos/${course.id}`} className="relative block aspect-video overflow-hidden bg-[#0F2942]" aria-label={`Abrir curso ${course.title}`}>
                  {course.coverUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={course.coverUrl} alt="" className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]" />
                  ) : (
                    <div className="flex h-full items-center justify-center bg-gradient-to-br from-[#0F2942] to-[#2E5B37]">
                      <PlayCircle className="h-12 w-12 text-white/80" aria-hidden="true" />
                    </div>
                  )}
                  <span className="absolute bottom-3 right-3 inline-flex items-center gap-1.5 rounded-full bg-black/70 px-3 py-1 text-[11px] font-bold text-white backdrop-blur-sm">
                    <BookOpen className="h-3.5 w-3.5" aria-hidden="true" /> {course.lessonCount} {course.lessonCount === 1 ? 'aula' : 'aulas'}
                  </span>
                </Link>
                <div className="flex flex-1 flex-col p-5">
                  <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-[#2E5B37]">{course.monitorName || 'Curso em vídeo'}</p>
                  <h2 className="mt-1.5 line-clamp-2 font-heading text-lg font-bold leading-snug">{course.title}</h2>
                  {course.description && <p className="mt-2 line-clamp-2 text-sm text-slate-500">{course.description}</p>}
                  <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-semibold text-slate-500">
                    <span className="inline-flex items-center gap-1.5"><Clock3 className="h-3.5 w-3.5" aria-hidden="true" /> {formatDuration(course.totalDurationSeconds)}</span>
                    <span>{formatAccessEndsAt(course.accessEndsAt)}</span>
                  </div>
                  {course.teacherName && <p className="mt-2 text-xs text-slate-500">Professor(a): {course.teacherName}</p>}
                  <Link href={`/areadoaluno/cursos/${course.id}`} className="mt-5 inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#2E5B37] px-4 text-sm font-bold text-white transition hover:bg-[#1B4332] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2E5B37]">
                    Assistir aulas <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </StudentAppShell>
  );
}
