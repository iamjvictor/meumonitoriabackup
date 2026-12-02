'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AlertCircle, ArrowLeft, ImageIcon, LoaderCircle, MonitorPlay, Plus, RefreshCw } from 'lucide-react';
import { Badge, Button, Card, FieldInput } from '@/components/ui';
import { TeacherSessionError } from '../../services/TeacherSessionError';
import { TeacherCourseService, type CourseSummary } from '../../services/TeacherCourseService';

function errorMessage(error: unknown): string {
  if (error instanceof TeacherSessionError) return 'Sua sessão expirou. Entre novamente para ver seus cursos.';
  return error instanceof Error ? error.message : 'Não foi possível carregar seus cursos.';
}

export function TeacherCoursesPage() {
  const router = useRouter();
  const [courses, setCourses] = useState<CourseSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [visibilityBusy, setVisibilityBusy] = useState(false);
  const [visibilityError, setVisibilityError] = useState<string | null>(null);

  const setHidden = async (id: string, hidden: boolean) => {
    setVisibilityBusy(true); setVisibilityError(null);
    try {
      const result = await TeacherCourseService.setVisibility(id, hidden);
      setCourses((current) => current?.map((item) => item.id === id ? { ...item, hidden: result.hidden } : item) ?? null);
    } catch (err) { setVisibilityError(errorMessage(err)); }
    finally { setVisibilityBusy(false); }
  };

  const load = useCallback(() => {
    setError(null);
    return TeacherCourseService.list()
      .then(setCourses)
      .catch((err) => {
        setCourses(null);
        setError(errorMessage(err));
      });
  }, []);

  useEffect(() => {
    let active = true;
    TeacherCourseService.list()
      .then((data) => active && setCourses(data))
      .catch((err) => active && setError(errorMessage(err)));
    return () => {
      active = false;
    };
  }, []);

  const createDraft = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) {
      setCreateError('Informe o título do curso para criar o rascunho.');
      return;
    }
    setSaving(true);
    setCreateError(null);
    try {
      const created = await TeacherCourseService.create({ title: trimmed });
      router.push(`/professor/cursos/${encodeURIComponent(created.id)}`);
    } catch (err) {
      setCreateError(errorMessage(err));
      setSaving(false);
    }
  };

  const loading = courses === null && !error;

  const createForm = creating ? (
    <form onSubmit={createDraft} className="mt-4 flex w-full max-w-xl flex-col gap-3 sm:flex-row sm:items-end" noValidate>
      <div className="min-w-0 flex-1 text-left">
        <label htmlFor="new-course-title" className="mb-1 block text-xs font-bold text-[#5A4233]">
          Título do curso
        </label>
        <FieldInput
          id="new-course-title"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Ex.: Pré-ENEM de Biologia"
          maxLength={120}
          autoFocus
          aria-invalid={Boolean(createError)}
          aria-describedby={createError ? 'new-course-error' : undefined}
        />
        {createError && (
          <p id="new-course-error" role="alert" className="mt-1 text-xs font-semibold text-[#B42318]">
            {createError}
          </p>
        )}
      </div>
      <Button type="submit" variant="accent" size="md" disabled={saving}>
        {saving ? <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Plus className="h-4 w-4" aria-hidden="true" />}
        Criar rascunho
      </Button>
    </form>
  ) : null;

  return (
    <div className="bg-forest-beige-mesh min-h-screen overflow-x-clip text-[#2C1E16]">
      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:space-y-8 sm:px-6 sm:py-8 lg:px-8">
        <header className="flex flex-wrap items-center justify-between gap-2 rounded-[20px] border border-[#3E2B20]/18 bg-gradient-to-r from-[#F2E9DA] to-[#ECE1CE] px-4 py-3 text-[#2C1E16] shadow-[0_12px_28px_-16px_rgba(44,30,22,0.28)] sm:flex-nowrap sm:px-5">
          <h1 className="sr-only">Meus cursos</h1>
          <Link
            href="/professor"
            className="inline-flex min-h-10 shrink-0 items-center gap-2 rounded-xl px-3 text-sm font-semibold text-[#5A4233] transition-colors hover:bg-[#E5D9C4] hover:text-[#2C1E16] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#5A4233]"
          >
            <ArrowLeft className="h-4 w-4 shrink-0 text-[#5A4233]" aria-hidden="true" />
            <span>Voltar ao painel</span>
          </Link>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void load()}
              disabled={loading}
              className="border-[#3E2B20]/20 bg-[#F8F2E7] text-[#3E2B20] hover:bg-[#E5D9C4] hover:text-[#2C1E16]"
            >
              <RefreshCw className="h-4 w-4 text-[#5A4233]" aria-hidden="true" /> Atualizar
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setCreating(true)}
              className="border-[#3E2B20]/25 bg-[#E6D7BE] font-extrabold text-[#2C1E16] hover:bg-[#DCC8A8]"
            >
              <Plus className="h-4 w-4 text-[#2C1E16]" aria-hidden="true" /> Novo curso
            </Button>
          </div>
        </header>

        <div aria-live="polite">
          {loading && (
            <Card variant="glass" className="flex items-center gap-3 text-sm font-semibold text-[#5A4233]" role="status">
              <LoaderCircle className="h-5 w-5 animate-spin text-[#132E20] motion-reduce:animate-none" aria-hidden="true" />
              Carregando seus cursos...
            </Card>
          )}

          {error && (
            <Card variant="glass" className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between" role="alert">
              <p className="flex items-start gap-2 text-sm font-semibold text-[#B42318]">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                {error}
              </p>
              <Button variant="secondary" size="sm" onClick={() => void load()}>
                <RefreshCw className="h-4 w-4" aria-hidden="true" /> Tentar novamente
              </Button>
            </Card>
          )}
        </div>

        {creating && courses !== null && courses.length > 0 && <Card variant="glass">{createForm}</Card>}

        {courses !== null && courses.length === 0 && (
          <Card variant="glass" className="flex flex-col items-center gap-3 py-10 text-center">
            <span className="grid h-14 w-14 place-items-center rounded-2xl border border-[#2E5B37]/25 bg-[#E8F3EC] text-[#2E5B37]">
              <MonitorPlay className="h-7 w-7" aria-hidden="true" />
            </span>
            <h2 className="max-w-xl font-heading text-lg font-extrabold text-[#0F2942]">
              Transforme suas aulas gravadas em um pacote anual com monitor de IA
            </h2>
            <p className="max-w-xl text-sm leading-relaxed text-[#5A4233]">
              Crie um rascunho, organize módulos e videoaulas, vincule seu monitor próprio e revise a oferta antes de publicar.
            </p>
            {creating ? (
              createForm
            ) : (
              <Button variant="primary" size="md" onClick={() => setCreating(true)}>
                <Plus className="h-4 w-4" aria-hidden="true" /> Criar primeiro curso
              </Button>
            )}
          </Card>
        )}

        {visibilityError && <p role="alert" className="text-sm text-[#B42318]">{visibilityError}</p>}
        {courses !== null && courses.some((course) => course.hidden) && (
          <button type="button" onClick={() => setShowHidden(!showHidden)} className="text-sm font-semibold underline">
            {showHidden ? 'Esconder cursos ocultos' : 'Mostrar cursos ocultos'}
          </button>
        )}

        {courses !== null && courses.length > 0 && (
          <ul className="space-y-3" aria-label="Lista de cursos">
            {courses.filter((course) => showHidden || !course.hidden).map((course) => (
              <li key={course.id}>
                <Card variant="glass" padding="md" className="flex flex-col gap-4 sm:flex-row sm:items-center">
                  <div className="grid h-20 w-full shrink-0 place-items-center overflow-hidden rounded-xl border border-[#132E20]/20 bg-[#132E20] text-[#76D69B] sm:w-36">
                    {course.coverUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element -- URL assinada de capa vinda da API
                      <img src={course.coverUrl} alt={`Capa do curso ${course.title}`} className="h-full w-full object-cover" />
                    ) : (
                      <ImageIcon className="h-6 w-6" aria-label="Curso sem capa" role="img" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={course.status === 'PUBLISHED' ? 'success' : 'warning'} dot>
                        {course.status === 'PUBLISHED' ? 'Publicado' : 'Rascunho'}
                      </Badge>
                      {course.pendingCount > 0 && (
                        <Badge variant="danger">
                          {course.pendingCount} {course.pendingCount === 1 ? 'pendência' : 'pendências'}
                        </Badge>
                      )}
                      <Badge variant={course.monitorId ? 'brand' : 'neutral'}>
                        {course.monitorId ? `Monitor: ${course.monitorName ?? 'vinculado'}` : 'Sem monitor vinculado'}
                      </Badge>
                    </div>
                    <h2 className="truncate font-heading text-base font-extrabold text-[#0F2942]">{course.title}</h2>
                    <p className="text-xs text-[#5A4233] tabular-nums">
                      {course.moduleCount} módulos · {course.lessonCount} aulas · {course.readyLessonCount} prontas
                    </p>
                  </div>
                  <button type="button" className="text-sm font-semibold underline" disabled={visibilityBusy} aria-label={`${course.hidden ? 'Restaurar' : 'Ocultar'} ${course.title}`} onClick={() => void setHidden(course.id, !course.hidden)}>
                    {course.hidden ? 'Restaurar' : 'Ocultar'}
                  </button>
                  <Link
                    href={`/professor/cursos/${encodeURIComponent(course.id)}`}
                    className="inline-flex min-h-11 items-center justify-center rounded-xl bg-[#132E20] px-4 text-sm font-bold text-white transition-colors hover:bg-[#1B4332] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2E5B37]"
                    aria-label={`${course.status === 'PUBLISHED' ? 'Gerenciar' : 'Continuar edição de'} ${course.title}`}
                  >
                    {course.status === 'PUBLISHED' ? 'Gerenciar' : 'Continuar edição'}
                  </Link>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}
