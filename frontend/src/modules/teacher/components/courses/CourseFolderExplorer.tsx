'use client';

import React, { useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CloudUpload,
  FileVideo,
  Filter,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  GripVertical,
  LoaderCircle,
  Pencil,
  Plus,
  TriangleAlert,
  X,
} from 'lucide-react';
import { Button, FieldInput } from '@/components/ui';
import type { CourseDetail, CourseLesson, CourseModule } from '../../services/TeacherCourseService';
import { effectiveVideo, statusLabel, type LocalUpload } from './CourseLessonParts';
import { moveFolderInto, orderedFolders } from './courseModuleTree';

interface CourseFolderExplorerProps {
  course: CourseDetail;
  selectedLessonId: string | null;
  filter: 'all' | 'pending';
  busy: boolean;
  localUploads: Record<string, LocalUpload>;
  onFilterChange: (next: 'all' | 'pending') => void;
  onSelectLesson: (lessonId: string) => void;
  onCreateModule: (title: string) => Promise<boolean>;
  onRenameModule: (moduleId: string, title: string) => Promise<boolean>;
  onMoveModule: (from: number, to: number) => void;
  onReparentModule: (id: string, parentId: string | null) => void;
  onCreateLesson: (moduleId: string, title: string) => Promise<boolean>;
  onMoveLesson: (moduleId: string, from: number, to: number) => void;
}

function LessonStatusMini({ lesson, local }: { lesson: CourseLesson; local?: LocalUpload }) {
  const video = effectiveVideo(lesson, local);
  const text = statusLabel(video);
  switch (video.status) {
    case 'READY':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-bold text-[#2E5B37]">
          <CircleCheck className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{text}</span>
        </span>
      );
    case 'UPLOADING':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-bold tabular-nums text-[#0F2942]">
          <CloudUpload className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{text}</span>
        </span>
      );
    case 'PROCESSING':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-bold text-[#9A3412]">
          <LoaderCircle className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          <span>{text}</span>
        </span>
      );
    case 'FAILED':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-bold text-[#B42318]">
          <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{text}</span>
        </span>
      );
    default:
      return (
        <span className="shrink-0 text-[10.5px] font-medium text-[#7D6352]">
          {text}
        </span>
      );
  }
}

export function CourseFolderExplorer({
  course,
  selectedLessonId,
  filter,
  busy,
  localUploads,
  onFilterChange,
  onSelectLesson,
  onCreateModule,
  onRenameModule,
  onMoveModule,
  onReparentModule,
  onCreateLesson,
  onMoveLesson,
}: CourseFolderExplorerProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [addingLessonIn, setAddingLessonIn] = useState<string | null>(null);
  const [newLessonName, setNewLessonName] = useState('');
  const [renamingModuleId, setRenamingModuleId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const drag = useRef<{ kind: 'module' | 'lesson'; moduleId: string; index: number } | null>(null);
  const [draggingModuleId, setDraggingModuleId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const lessons = course.modules.flatMap((m) => m.lessons);
  const pendingLessonsCount = lessons.filter((l) => effectiveVideo(l, localUploads[l.id]).status !== 'READY').length;
  const filtering = filter === 'pending';

  const submitNewFolder = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    const ok = await onCreateModule(trimmed);
    if (ok) {
      setNewFolderName('');
      setCreatingFolder(false);
    }
  };

  const submitNewLesson = async (event: React.FormEvent, moduleId: string) => {
    event.preventDefault();
    const trimmed = newLessonName.trim();
    if (!trimmed) return;
    const ok = await onCreateLesson(moduleId, trimmed);
    if (ok) {
      setNewLessonName('');
      setAddingLessonIn(null);
    }
  };

  const commitRename = async (mod: CourseModule) => {
    const trimmed = renameDraft.trim();
    setRenamingModuleId(null);
    if (!trimmed || trimmed === mod.title) return;
    await onRenameModule(mod.id, trimmed);
  };

  const actionIconBtn =
    'grid h-7 w-7 cursor-pointer place-items-center rounded-md text-[#5A4233] transition-colors hover:bg-[#E5D9C4] hover:text-[#2C1E16] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#2E5B37] disabled:cursor-not-allowed disabled:opacity-35';

  return (
    <section
      aria-label="Explorador de pastas e aulas"
      className="flex min-w-0 flex-col gap-3 overflow-hidden rounded-[22px] border border-white/75 bg-gradient-to-br from-[#FFFDF8]/78 to-[#F2E9DA]/64 p-3.5 text-[#2C1E16] shadow-[inset_0_1.5px_0_rgba(255,255,255,0.82),0_18px_38px_rgba(8,22,14,0.2)] backdrop-blur-2xl"
    >
      {/* Compact Explorer Header (inspired by MonitorStructureSidebar) */}
      <div className="flex items-center justify-between gap-2 border-b border-[#3E2B20]/12 pb-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <FolderTree className="h-4 w-4 shrink-0 text-[#2E5B37]" aria-hidden="true" />
          <h2 className="truncate text-xs font-extrabold uppercase tracking-[0.09em] text-[#2C1E16]">
            Pastas
          </h2>
          <span className="shrink-0 rounded-full bg-[#3E2B20]/10 px-2 py-0.5 text-[10px] font-extrabold tabular-nums text-[#5A4233]">
            {course.modules.length}
          </span>
        </div>

        <button
          type="button"
          onClick={() => {
            setCreatingFolder((open) => !open);
            setNewFolderName('');
          }}
          className="inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg border border-[#2E5B37]/25 bg-[#E8F3EC]/85 px-2.5 text-[11px] font-extrabold text-[#132E20] transition-colors hover:bg-[#DCECE0] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#2E5B37]"
        >
          <FolderPlus className="h-3.5 w-3.5 shrink-0 text-[#2E5B37]" aria-hidden="true" />
          <span>Nova pasta</span>
        </button>
      </div>

      {/* On-demand New Folder Inline Input */}
      {creatingFolder && (
        <form onSubmit={(e) => void submitNewFolder(e)} className="flex items-center gap-1.5 rounded-xl border border-[#2E5B37]/25 bg-[#FFFCF7] p-2">
          <FieldInput
            aria-label="Nome da nova pasta"
            placeholder="Nome da pasta (módulo)..."
            value={newFolderName}
            maxLength={120}
            autoFocus
            fieldSize="sm"
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setCreatingFolder(false);
                setNewFolderName('');
              }
            }}
          />
          <Button type="submit" variant="primary" size="sm" disabled={busy || !newFolderName.trim()}>
            Criar
          </Button>
          <button
            type="button"
            aria-label="Cancelar nova pasta"
            onClick={() => setCreatingFolder(false)}
            className={actionIconBtn}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </form>
      )}

      {/* Compact Filter Pills */}
      <div role="group" aria-label="Filtrar aulas" className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          aria-pressed={!filtering}
          onClick={() => onFilterChange('all')}
          className={`min-h-8 cursor-pointer rounded-lg px-2.5 text-[11px] font-extrabold tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#2E5B37] ${
            !filtering
              ? 'bg-[#132E20] text-[#76D69B]'
              : 'border border-[#3E2B20]/12 bg-[#FFFCF7]/75 text-[#5A4233] hover:bg-white'
          }`}
        >
          Todas ({lessons.length})
        </button>
        <button
          type="button"
          aria-pressed={filtering}
          onClick={() => onFilterChange('pending')}
          className={`flex min-h-8 cursor-pointer items-center justify-center gap-1 rounded-lg px-2.5 text-[11px] font-extrabold tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#2E5B37] ${
            filtering
              ? 'bg-[#132E20] text-[#76D69B]'
              : 'border border-[#3E2B20]/12 bg-[#FFFCF7]/75 text-[#5A4233] hover:bg-white'
          }`}
        >
          <Filter className="h-3 w-3" aria-hidden="true" /> Com pendência ({pendingLessonsCount})
        </button>
      </div>

      {/* Empty State */}
      {course.modules.length === 0 && (
        <div className="rounded-xl border border-dashed border-[#3E2B20]/25 bg-[#FFFCF7]/55 px-4 py-6 text-center">
          <Folder className="mx-auto h-6 w-6 text-[#7D6352]" aria-hidden="true" />
          <p className="mt-2 text-xs font-bold text-[#2C1E16]">Nenhuma pasta criada</p>
          <p className="mt-0.5 text-[11px] text-[#5A4233]">
            Use “Nova pasta” acima para organizar seus módulos e aulas.
          </p>
        </div>
      )}

      {draggingModuleId && (
        <div role="status" onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
          event.preventDefault();
          if (drag.current?.kind === 'module') onReparentModule(drag.current.moduleId, null);
          drag.current = null;
          setDraggingModuleId(null);
          setDropTargetId(null);
        }} className="rounded-lg border border-dashed border-[#2E5B37] bg-emerald-50 px-3 py-2 text-xs font-semibold text-[#2E5B37]">
          Solte aqui para mover a pasta para a raiz
        </div>
      )}
      {/* Minimalist Folder Tree */}
      <ul className="space-y-1" aria-label="Árvore de pastas do curso">
        {orderedFolders(course.modules).map((mod) => {
          const moduleIndex = course.modules.findIndex((item) => item.id === mod.id);
          const siblings = course.modules.filter((item) => (item.parentId ?? null) === (mod.parentId ?? null));
          const siblingIndex = siblings.findIndex((item) => item.id === mod.id);
          let ancestor = mod.parentId ?? null;
          while (ancestor) {
            if (collapsed[ancestor]) return null;
            ancestor = course.modules.find((item) => item.id === ancestor)?.parentId ?? null;
          }
          const visibleLessons = filtering
            ? mod.lessons.filter((l) => effectiveVideo(l, localUploads[l.id]).status !== 'READY')
            : mod.lessons;
          if (filtering && visibleLessons.length === 0) return null;
          const isCollapsed = collapsed[mod.id] === true;
          const isRenaming = renamingModuleId === mod.id;

          return (
            <li
              key={mod.id}
              draggable={!filtering && !busy}
              onDragStart={(event) => {
                if ((event.target as HTMLElement).closest('[data-lesson-row]')) return;
                drag.current = { kind: 'module', moduleId: mod.id, index: moduleIndex };
                setDraggingModuleId(mod.id);
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', mod.id);
              }}
              onDragOver={(event) => {
                if (drag.current?.kind === 'module') { event.preventDefault(); setDropTargetId(mod.id); }
              }}
              onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation();
                const dragged = drag.current;
                if (dragged?.kind === 'module' && dragged.moduleId !== mod.id) {
                  const source = course.modules[dragged.index];
                  const bounds = event.currentTarget.getBoundingClientRect();
                  const nearEdge = event.clientY - bounds.top < 12 || bounds.bottom - event.clientY < 12;
                  if (nearEdge && (source?.parentId ?? null) === (mod.parentId ?? null)) onMoveModule(dragged.index, moduleIndex);
                  else { setCollapsed((state) => ({ ...state, [mod.id]: false })); onReparentModule(dragged.moduleId, mod.id); }
                }
                drag.current = null;
                setDraggingModuleId(null);
                setDropTargetId(null);
              }}
              onDragEnd={() => { drag.current = null; setDraggingModuleId(null); setDropTargetId(null); }}
              style={{ marginLeft: `${Math.min(mod.depth * 16, 96)}px` }}
              className={`rounded-xl border transition-colors ${dropTargetId === mod.id && draggingModuleId !== mod.id ? 'border-[#2E5B37] bg-emerald-50' : 'border-transparent'}`}
            >
              {/* Compact Folder Row */}
              <div className="group flex items-center gap-1 rounded-xl px-1.5 py-1.5 transition-colors hover:bg-[#FFFCF7]/80">
                <button type="button" draggable={!filtering && !busy} disabled={busy || filtering} aria-label={`Arrastar pasta ${mod.title}`} title="Arraste para reorganizar ou mover para outra pasta" className="grid h-7 w-6 shrink-0 cursor-grab place-items-center rounded text-[#7D6352] active:cursor-grabbing disabled:opacity-40">
                  <GripVertical className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  aria-label={`${isCollapsed ? 'Expandir' : 'Recolher'} pasta ${mod.title}`}
                  onClick={() => setCollapsed((state) => ({ ...state, [mod.id]: !isCollapsed }))}
                  className="grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-md text-[#5A4233] hover:bg-[#E5D9C4]"
                >
                  {isCollapsed ? (
                    <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </button>

                {isCollapsed ? (
                  <Folder className="h-4 w-4 shrink-0 text-[#2E5B37]" aria-hidden="true" />
                ) : (
                  <FolderOpen className="h-4 w-4 shrink-0 text-[#2E5B37]" aria-hidden="true" />
                )}

                {isRenaming ? (
                  <input
                    aria-label={`Renomear pasta ${mod.title}`}
                    value={renameDraft}
                    maxLength={120}
                    autoFocus
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={() => void commitRename(mod)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void commitRename(mod);
                      if (e.key === 'Escape') setRenamingModuleId(null);
                    }}
                    className="min-w-0 flex-1 rounded-md border border-[#2E5B37] bg-white px-2 py-0.5 text-xs font-bold text-[#2C1E16] focus:outline-hidden"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => setCollapsed((state) => ({ ...state, [mod.id]: !isCollapsed }))}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                  >
                    <span className="truncate text-xs font-extrabold text-[#2C1E16]">{mod.title}</span>
                    <span className="shrink-0 text-[10px] font-bold tabular-nums text-[#7D6352]">
                      ({mod.lessons.length})
                    </span>
                  </button>
                )}

                {/* Discreet Folder Actions */}
                <div className="flex shrink-0 items-center gap-0.5 opacity-80 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                  <button
                    type="button"
                    title="Adicionar aula nesta pasta"
                    aria-label={`Adicionar aula na pasta ${mod.title}`}
                    disabled={busy}
                    onClick={() => {
                      setCollapsed((s) => ({ ...s, [mod.id]: false }));
                      setAddingLessonIn((curr) => (curr === mod.id ? null : mod.id));
                      setNewLessonName('');
                    }}
                    className={actionIconBtn}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    title="Renomear pasta"
                    aria-label={`Renomear pasta ${mod.title}`}
                    disabled={busy}
                    onClick={() => {
                      setRenamingModuleId(mod.id);
                      setRenameDraft(mod.title);
                    }}
                    className={actionIconBtn}
                  >
                    <Pencil className="h-3 w-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    title="Mover pasta para cima"
                    aria-label={`Mover pasta ${mod.title} para cima`}
                    disabled={busy || filtering || siblingIndex === 0}
                    onClick={() => onMoveModule(moduleIndex, course.modules.findIndex((item) => item.id === siblings[siblingIndex - 1]?.id))}
                    className={actionIconBtn}
                  >
                    <ArrowUp className="h-3 w-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    title="Mover pasta para baixo"
                    aria-label={`Mover pasta ${mod.title} para baixo`}
                    disabled={busy || filtering || siblingIndex === siblings.length - 1}
                    onClick={() => onMoveModule(moduleIndex, course.modules.findIndex((item) => item.id === siblings[siblingIndex + 1]?.id))}
                    className={actionIconBtn}
                  >
                    <ArrowDown className="h-3 w-3" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <label className="ml-8 flex items-center gap-1 text-[10px] text-[#5A4233]">
                <span>Mover para</span>
                <select aria-label={`Mover pasta ${mod.title} para`} value={mod.parentId ?? ''} disabled={busy || filtering} onChange={(event) => { const parentId = event.target.value || null; if (parentId) setCollapsed((state) => ({ ...state, [parentId]: false })); onReparentModule(mod.id, parentId); }} className="min-w-0 max-w-full rounded border border-[#3E2B20]/20 bg-white px-1 py-1 text-xs">
                  <option value="">Raiz do curso</option>
                  {course.modules.filter((candidate) => candidate.id !== mod.id && moveFolderInto(course.modules, mod.id, candidate.id) !== null).map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.title}</option>)}
                </select>
              </label>

              {/* Indented Lessons inside Folder */}
              {!isCollapsed && (
                <div className="ml-4 mt-0.5 space-y-0.5 border-l border-[#3E2B20]/15 pl-2.5">
                  {addingLessonIn === mod.id && (
                    <form
                      onSubmit={(e) => void submitNewLesson(e, mod.id)}
                      className="mb-1 flex items-center gap-1.5 rounded-lg border border-[#2E5B37]/25 bg-[#FFFCF7] p-1.5"
                    >
                      <FieldInput
                        aria-label={`Título da nova aula em ${mod.title}`}
                        placeholder="Nome da aula..."
                        value={newLessonName}
                        maxLength={120}
                        autoFocus
                        fieldSize="sm"
                        onChange={(e) => setNewLessonName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setAddingLessonIn(null);
                        }}
                      />
                      <Button type="submit" variant="primary" size="sm" disabled={busy || !newLessonName.trim()}>
                        Salvar
                      </Button>
                    </form>
                  )}

                  {visibleLessons.length === 0 && addingLessonIn !== mod.id && (
                    <p className="px-2 py-1.5 text-[11px] italic text-[#7D6352]">Pasta vazia</p>
                  )}

                  <ul className="space-y-0.5" aria-label={`Aulas do módulo ${mod.title}`}>
                    {visibleLessons.map((lesson) => {
                      const lessonIndex = mod.lessons.findIndex((l) => l.id === lesson.id);
                      const active = lesson.id === selectedLessonId;
                      return (
                        <li
                          key={lesson.id}
                          data-lesson-row
                          draggable={!filtering}
                          onDragStart={(event) => {
                            event.stopPropagation();
                            drag.current = { kind: 'lesson', moduleId: mod.id, index: lessonIndex };
                          }}
                          onDragOver={(event) => {
                            if (drag.current?.kind === 'lesson' && drag.current.moduleId === mod.id) {
                              event.preventDefault();
                            }
                          }}
                          onDrop={(event) => {
                            event.stopPropagation();
                            if (drag.current?.kind === 'lesson' && drag.current.moduleId === mod.id) {
                              onMoveLesson(mod.id, drag.current.index, lessonIndex);
                            }
                            drag.current = null;
                          }}
                          className={`group/lesson flex items-center gap-1 rounded-lg px-1.5 py-0.5 transition-colors ${
                            active
                              ? 'border border-[#2E5B37]/35 bg-[#E8F3EC] text-[#132E20]'
                              : 'border border-transparent hover:bg-[#FFFCF7]/80'
                          }`}
                        >
                          <button
                            type="button"
                            aria-current={active ? 'true' : undefined}
                            onClick={() => onSelectLesson(lesson.id)}
                            onKeyDown={(event) => {
                              if (
                                event.altKey &&
                                (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
                                !filtering &&
                                !busy
                              ) {
                                event.preventDefault();
                                onMoveLesson(mod.id, lessonIndex, lessonIndex + (event.key === 'ArrowUp' ? -1 : 1));
                              }
                            }}
                            className="flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1 text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#2E5B37]"
                          >
                            <FileVideo
                              className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-[#2E5B37]' : 'text-[#7D6352]'}`}
                              aria-hidden="true"
                            />
                            <span className={`min-w-0 flex-1 truncate text-xs ${active ? 'font-extrabold' : 'font-semibold'}`}>
                              {lesson.title}
                            </span>
                            <LessonStatusMini lesson={lesson} local={localUploads[lesson.id]} />
                          </button>

                          {/* Discreet Reorder Controls (accessible & compact) */}
                          <div
                            className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
                              active ? 'opacity-100' : 'opacity-60 group-hover/lesson:opacity-100 focus-within:opacity-100'
                            }`}
                          >
                            <button
                              type="button"
                              title="Mover aula para cima (Alt+↑)"
                              aria-label={`Mover aula ${lesson.title} para cima`}
                              disabled={busy || filtering || lessonIndex === 0}
                              onClick={() => onMoveLesson(mod.id, lessonIndex, lessonIndex - 1)}
                              className={actionIconBtn}
                            >
                              <ArrowUp className="h-3 w-3" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              title="Mover aula para baixo (Alt+↓)"
                              aria-label={`Mover aula ${lesson.title} para baixo`}
                              disabled={busy || filtering || lessonIndex === mod.lessons.length - 1}
                              onClick={() => onMoveLesson(mod.id, lessonIndex, lessonIndex + 1)}
                              className={actionIconBtn}
                            >
                              <ArrowDown className="h-3 w-3" aria-hidden="true" />
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
