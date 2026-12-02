import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, ArrowLeft, BookOpen, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, FolderTree, GripVertical, Plus, Trash2, X } from 'lucide-react';
import type { TeacherMonitor } from '@/modules/teacher/services/TeacherMonitorService';
import type { MonitorLeafMoveInput, MonitorStructureKind, MonitorStructureMoveInput, MonitorStructureReorderInput } from '@/modules/teacher/services/TeacherMonitorService';
import { isTeacherDocumentProcessing, isTeacherDocumentValid, type TeacherDocumentStatus } from '@/modules/teacher/models/document-status';

type SidebarItem = { subjectId?: string; subjectName?: string; topicId?: string; topicName?: string; status: TeacherDocumentStatus | string };
type PublishValidation = { canPublish: boolean; reason: string; completedTopics: number; totalTopics: number };
export interface MonitorStructureSidebarProps {
  monitor: TeacherMonitor;
  selectedSubject: TeacherMonitor['subjects'][number] | null;
  selectedSubjectId: string | null;
  selectedTopic: string | null;
  selectedTopicId?: string;
  sidebarView: 'structure' | 'settings';
  publishValidation?: PublishValidation;
  documents: SidebarItem[];
  questions: SidebarItem[];
  flashcards: SidebarItem[];
  activeTopicInputSubjectId: string | null;
  newTopicName: string;
  newTopicDefinition: string;
  openAddSubjectModal: () => void;
  selectSubject: (subjectId: string) => void;
  setActiveTopicInputSubjectId: (subjectId: string | null) => void;
  setNewTopicName: (value: string) => void;
  setNewTopicDefinition: (value: string) => void;
  handleDeleteSubject: (subjectId: string) => void;
  handleAddTopic: (subjectId: string, nameOverride?: string) => void;
  setSelectedSubjectId: (subjectId: string) => void;
  setSelectedTopic: (topic: string | null) => void;
  handleDeleteTopic: (subjectId: string, topicId: string | undefined, topic: string) => void;
  onReorderStructure: (input: MonitorStructureReorderInput) => Promise<boolean>;
  onMoveStructureFolder: (input: MonitorStructureMoveInput) => Promise<boolean>;
  onMoveLeafFolder: (input: MonitorLeafMoveInput) => Promise<boolean>;
  structureNotice: string | null;
  isSavingStructure: boolean;
}

export function MonitorStructureSidebar({
  monitor, selectedSubject, selectedSubjectId, selectedTopic, selectedTopicId, sidebarView,
  documents, questions, flashcards, activeTopicInputSubjectId, newTopicName, newTopicDefinition,
  openAddSubjectModal, selectSubject, setActiveTopicInputSubjectId, setNewTopicName, setNewTopicDefinition,
  handleDeleteSubject, handleAddTopic, setSelectedSubjectId, setSelectedTopic, handleDeleteTopic,
  onReorderStructure, onMoveStructureFolder, onMoveLeafFolder, structureNotice, isSavingStructure,
}: MonitorStructureSidebarProps) {
  void selectedSubjectId;
  void selectedTopicId;

  const [isCollapsed, setIsCollapsed] = useState<boolean>(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  useEffect(() => {
    const resetForMobile = () => {
      if (window.innerWidth < 1024) setIsCollapsed(false);
    };
    window.addEventListener('resize', resetForMobile);
    return () => window.removeEventListener('resize', resetForMobile);
  }, []);
  const [expandedTopics, setExpandedTopics] = useState<Record<string, boolean>>({});
  const [expandedSubtopics, setExpandedSubtopics] = useState<Record<string, boolean>>({});
  const [activeChildInputKey, setActiveChildInputKey] = useState<string | null>(null);
  const [newChildName, setNewChildName] = useState('');
  const [keyboardMove, setKeyboardMove] = useState<{ id: string; target: number; position: number } | null>(null);
  const [dragKind, setDragKind] = useState<MonitorStructureKind | null>(null);
  const [dropHint, setDropHint] = useState<{ id: string; mode: 'inside' | 'before' | 'after' } | null>(null);
  const [dragAnnouncement, setDragAnnouncement] = useState('');

  const announceMutation = (mutation: Promise<boolean>, success: string) => {
    setDragAnnouncement('Salvando alteração…');
    void mutation.then((saved) => {
      setDragAnnouncement(saved ? success : 'Não foi possível salvar a nova ordem.');
    });
  };

  const siblingsFor = (kind: MonitorStructureKind, parentId: string) => {
    if (kind === 'subject') return monitor.subjects;
    if (kind === 'topic') return monitor.subjects.find((subject) => subject.id === parentId)?.topicRefs ?? [];
    if (kind === 'subtopic') return monitor.subjects.flatMap((subject) => subject.topicRefs).find((topic) => topic.id === parentId)?.subtopics ?? [];
    return monitor.subjects.flatMap((subject) => subject.topicRefs).flatMap((topic) => topic.subtopics).find((subtopic) => subtopic.id === parentId)?.subsubtopics ?? [];
  };

  const parentFor = (kind: MonitorStructureKind, nodeId: string) => {
    if (kind === 'subject') return monitor.id;
    if (kind === 'topic') return monitor.subjects.find((subject) => subject.topicRefs.some((topic) => topic.id === nodeId))?.id ?? '';
    if (kind === 'subtopic') return monitor.subjects.flatMap((subject) => subject.topicRefs).find((topic) => topic.subtopics.some((subtopic) => subtopic.id === nodeId))?.id ?? '';
    return monitor.subjects.flatMap((subject) => subject.topicRefs).flatMap((topic) => topic.subtopics).find((subtopic) => subtopic.subsubtopics.some((leaf) => leaf.id === nodeId))?.id ?? '';
  };

  const handleDragStart = (event: React.DragEvent, kind: MonitorStructureKind, id: string) => {
    if (isSavingStructure) { event.preventDefault(); return; }
    event.stopPropagation();
    setDragKind(kind);
    const parentId = parentFor(kind, id);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-monitor-structure-node', JSON.stringify({ kind, id, parentId }));
    setDragAnnouncement(`Movendo ${kind}. Escolha uma pasta de mesmo nível ou um pai compatível.`);
  };

  const insertionIndex = (event: React.DragEvent, index: number) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientY > rect.top + rect.height / 2 ? index + 1 : index;
  };

  const performDrop = (event: React.DragEvent, targetKind: MonitorStructureKind, targetParentId: string, targetIndex: number) => {
    event.preventDefault();
    event.stopPropagation();
    setDropHint(null);
    setDragKind(null);
    if (isSavingStructure) return;
    let dragged: { kind: MonitorStructureKind; id: string; parentId: string } | null = null;
    try { dragged = JSON.parse(event.dataTransfer.getData('application/x-monitor-structure-node')); } catch { return; }
    if (!dragged || dragged.kind !== targetKind) {
      setDragAnnouncement('Este destino aceita apenas pastas do mesmo nível.');
      return;
    }
    const sourceNodes = siblingsFor(dragged.kind, dragged.parentId);
    const targetNodes = siblingsFor(targetKind, targetParentId);
    const expectedSourceIds = sourceNodes.map((node) => node.id);
    const expectedTargetIds = targetNodes.map((node) => node.id);
    if (!expectedSourceIds.includes(dragged.id) || !targetParentId) {
      setDragAnnouncement('Não foi possível identificar a pasta de origem ou destino.');
      return;
    }
    if (dragged.parentId === targetParentId) {
      const reordered = expectedSourceIds.filter((id) => id !== dragged!.id);
      const sourceIndex = expectedSourceIds.indexOf(dragged.id);
      const adjustedIndex = Math.max(0, Math.min(reordered.length, targetIndex - (sourceIndex < targetIndex ? 1 : 0)));
      reordered.splice(adjustedIndex, 0, dragged.id);
      if (reordered.every((id, index) => id === expectedSourceIds[index])) return;
      announceMutation(
        onReorderStructure({ kind: targetKind, parentId: targetParentId, expectedIds: expectedSourceIds, orderedIds: reordered }),
        'Nova ordem salva.',
      );
      return;
    }
    if (dragged.kind === 'topic' || dragged.kind === 'subtopic') {
      announceMutation(
        onMoveStructureFolder({ kind: dragged.kind, nodeId: dragged.id, expectedSourceParentId: dragged.parentId, targetParentId, expectedSourceIds, expectedTargetIds, targetIndex }),
        'Pasta movida. Questões e classificações vinculadas acompanham a pasta.',
      );
    } else if (dragged.kind === 'subsubtopic') {
      announceMutation(
        onMoveLeafFolder({ leafId: dragged.id, expectedSourceParentId: dragged.parentId, targetParentId, expectedSourceIds, expectedTargetIds, targetIndex }),
        'Pasta movida. Questões e classificações vinculadas acompanham a pasta.',
      );
    } else {
      setDragAnnouncement('Matérias só podem ser reordenadas dentro do monitor.');
      return;
    }
  };

  const draggedFrom = (event: React.DragEvent): { kind: MonitorStructureKind; id: string; parentId: string } | null => {
    try { return JSON.parse(event.dataTransfer.getData('application/x-monitor-structure-node')); } catch { return null; }
  };

  const handleDropOnNode = (event: React.DragEvent, kind: MonitorStructureKind, parentId: string, nodeId: string, targetIndex: number) => {
    const dragged = draggedFrom(event);
    if (!dragged) return;
    if (dragged.kind === kind) {
      performDrop(event, kind, parentId, targetIndex);
      return;
    }
    const childKind: Partial<Record<MonitorStructureKind, MonitorStructureKind>> = { subject: 'topic', topic: 'subtopic', subtopic: 'subsubtopic' };
    if (childKind[kind] === dragged.kind) {
      performDrop(event, dragged.kind, nodeId, siblingsFor(dragged.kind, nodeId).length);
      return;
    }
    setDragAnnouncement('Esse destino não aceita pastas desse nível.');
  };

  const getMoveTargets = (kind: MonitorStructureKind, nodeId: string) => {
    const sourceParentId = parentFor(kind, nodeId);
    if (kind === 'topic') return monitor.subjects.filter((subject) => subject.id !== sourceParentId).map((subject) => ({ id: subject.id, label: subject.name }));
    if (kind === 'subtopic') return monitor.subjects.flatMap((subject) => subject.topicRefs.map((topic) => ({ id: topic.id, label: `${subject.name} / ${topic.name}` }))).filter((target) => target.id !== sourceParentId);
    if (kind === 'subsubtopic') return monitor.subjects.flatMap((subject) => subject.topicRefs.flatMap((topic) => topic.subtopics.map((subtopic) => ({ id: subtopic.id, label: `${subject.name} / ${topic.name} / ${subtopic.name}` })))).filter((target) => target.id !== sourceParentId);
    return [];
  };

  const renderHandle = (kind: MonitorStructureKind, parentId: string, nodeId: string, nodeName: string) => {
    const ids = siblingsFor(kind, parentId).map((node) => node.id);
    const index = ids.indexOf(nodeId);
    const targets = getMoveTargets(kind, nodeId);
    const active = keyboardMove?.id === nodeId;
    return <button type="button" draggable={!isSavingStructure} disabled={isSavingStructure}
      aria-label={`Organizar ${nodeName}`} title="Espaço inicia; setas organizam; Enter confirma; Escape cancela"
      onClick={(event) => event.stopPropagation()}
      onDragStart={(event) => handleDragStart(event, kind, nodeId)}
      onDragEnd={() => { setDropHint(null); setDragKind(null); }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape' && active) { event.preventDefault(); setKeyboardMove(null); setDragAnnouncement('Movimento cancelado.'); return; }
        if ((event.key === ' ' || event.key === 'Enter') && !active) { event.preventDefault(); setKeyboardMove({ id: nodeId, target: -1, position: index }); setDragAnnouncement(`${nodeName} selecionada. Setas para cima e baixo escolhem posição; direita e esquerda escolhem destino; Enter confirma; Escape cancela.`); return; }
        if (!active || !keyboardMove) return;
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault(); const next = keyboardMove.position + (event.key === 'ArrowUp' ? -1 : 1);
          if (next < 0 || next >= ids.length) { setDragAnnouncement('Limite da lista.'); return; }
          setKeyboardMove({ id: nodeId, target: -1, position: next });
          setDragAnnouncement(`Posição ${next + 1} de ${ids.length}. Enter confirma; Escape cancela.`); return;
        }
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault(); if (!targets.length) { setDragAnnouncement('Não há outro destino compatível.'); return; }
          const next = keyboardMove.target < 0 ? (event.key === 'ArrowRight' ? 0 : targets.length - 1) : (keyboardMove.target + (event.key === 'ArrowRight' ? 1 : -1) + targets.length) % targets.length;
          setKeyboardMove({ id: nodeId, target: next, position: index }); setDragAnnouncement(`Destino: ${targets[next].label}. Enter confirma.`); return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault(); const target = targets[keyboardMove.target];
          if (!target) {
            setKeyboardMove(null);
            if (keyboardMove.position === index || index < 0) { setDragAnnouncement('Nenhuma alteração.'); return; }
            const orderedIds = [...ids]; orderedIds.splice(index, 1); orderedIds.splice(keyboardMove.position, 0, nodeId);
            announceMutation(onReorderStructure({ kind, parentId, expectedIds: ids, orderedIds }), `${nodeName} reordenada.`); return;
          }
          const expectedTargetIds = siblingsFor(kind, target.id).map((node) => node.id);
          const mutation = kind === 'topic' || kind === 'subtopic'
            ? onMoveStructureFolder({ kind, nodeId, expectedSourceParentId: parentId, targetParentId: target.id, expectedSourceIds: ids, expectedTargetIds, targetIndex: expectedTargetIds.length })
            : kind === 'subsubtopic' ? onMoveLeafFolder({ leafId: nodeId, expectedSourceParentId: parentId, targetParentId: target.id, expectedSourceIds: ids, expectedTargetIds, targetIndex: expectedTargetIds.length }) : null;
          setKeyboardMove(null); if (mutation) announceMutation(mutation, `${nodeName} movida para ${target.label}.`);
        }
      }} className="shrink-0 rounded p-1 text-slate-500 hover:bg-emerald-50 focus-visible:outline-2 cursor-grab active:cursor-grabbing disabled:opacity-40">
      <GripVertical className="h-4 w-4" aria-hidden="true" />
    </button>;
  };

  const dragOver = (event: React.DragEvent, kind: MonitorStructureKind, nodeId: string, index: number) => {
    event.stopPropagation();
    const child: Partial<Record<MonitorStructureKind, MonitorStructureKind>> = { subject: 'topic', topic: 'subtopic', subtopic: 'subsubtopic' };
    if (!dragKind || (dragKind !== kind && child[kind] !== dragKind)) { event.dataTransfer.dropEffect = 'none'; setDropHint(null); return; }
    event.preventDefault(); event.dataTransfer.dropEffect = 'move';
    const mode = dragKind === child[kind] ? 'inside' : insertionIndex(event, index) === index ? 'before' : 'after';
    setDropHint((old) => old?.id === nodeId && old.mode === mode ? old : { id: nodeId, mode });
  };
  const dropClass = (id: string) => dropHint?.id !== id ? '' : dropHint.mode === 'inside' ? ' ring-2 ring-emerald-500 bg-emerald-50' : dropHint.mode === 'before' ? ' border-t-4 border-t-emerald-500' : ' border-b-4 border-b-emerald-500';

  const handleSelectSubject = (subjectId: string) => {
    selectSubject(subjectId);
    setMobileOpen(false);
  };

  const handleSelectTopic = (subjectId: string, topic: string) => {
    setSelectedSubjectId(subjectId);
    setSelectedTopic(topic);
    setMobileOpen(false);
  };

  const renderStatus = (topicDocs: SidebarItem[], topicQuestions: SidebarItem[]) => {
    const hasReported = topicQuestions.some((question) => question.status === 'reported');
    if (hasReported) {
      return <span className="text-[9px] font-extrabold text-rose-700 bg-rose-100 px-1.5 py-0.5 rounded border border-rose-300 shrink-0 ml-1.5">Reportada</span>;
    }
    if (topicDocs.length > 0 && topicQuestions.length > 0) {
      return <span title="Tópico pronto: Base de Conhecimento e Questões verificadas"><CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 shrink-0 ml-1.5" aria-label="Tópico pronto: Base de Conhecimento e Questões verificadas" /></span>;
    }
    if (topicDocs.length === 0 && topicQuestions.length === 0) {
      return <span className="text-[9px] font-bold text-rose-600 bg-rose-50 px-1.5 py-0.5 rounded border border-rose-200 shrink-0 ml-1.5" title="Tópico sem Base de Conhecimento e sem Questões">Vazio</span>;
    }
    return topicDocs.length === 0
      ? <span className="text-[9px] font-bold text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200 shrink-0 ml-1.5">Falta Base</span>
      : <span className="text-[9px] font-bold text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200 shrink-0 ml-1.5">Falta Questões</span>;
  };

  // Render quando a sidebar está recolhida (Compact Mode)
  if (isCollapsed) {
    return (
      <aside className={`w-full shrink-0 bg-white border-b border-slate-200 flex flex-col overflow-hidden shadow-2xs z-10 lg:h-full lg:w-16 lg:border-b-0 lg:border-r transition-all duration-300 ${sidebarView === 'settings' ? 'hidden' : ''}`}>
        {/* Header Recolhido (Botão para Expandir) */}
        <div className="p-3 border-b border-slate-100 flex items-center justify-between bg-slate-50/80 shrink-0">
          <Link href="/professor" aria-label="Voltar ao painel do professor" title="Voltar ao painel do professor" className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-500 hover:text-emerald-800">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          </Link>
          <button
            type="button"
            onClick={() => setIsCollapsed(false)}
            className="p-2 rounded-xl bg-emerald-50 text-emerald-800 hover:bg-emerald-100 transition-colors cursor-pointer border border-emerald-200/80 shadow-2xs flex items-center justify-center"
            title="Expandir Estrutura do Monitor"
          >
            <ChevronRight className="h-5 w-5 stroke-[2.5px]" />
          </button>
        </div>

        {/* Adicionar Matéria - Botão Compacto */}
        <div className="p-2 border-b border-slate-100 bg-slate-50/40 shrink-0 flex justify-center">
          <button
            type="button"
            onClick={openAddSubjectModal}
            className="p-2 rounded-xl border border-dashed border-emerald-300 bg-emerald-50/50 text-emerald-800 hover:bg-emerald-100 transition-all cursor-pointer"
            title="Adicionar Nova Matéria"
          >
            <Plus className="h-4 w-4 text-emerald-700" />
          </button>
        </div>

        {/* Lista Compacta de Matérias (Atalhos) */}
        <div className="flex-1 overflow-y-auto p-2 space-y-2.5 flex flex-col items-center">
          {monitor.subjects.map((subject, subjectIndex) => {
            const isCurrentSubject = selectedSubject?.id === subject.id;

            const subjectDocuments = documents.filter(
              (d) => d.subjectId === subject.id || d.subjectName === subject.name || (d.topicName && subject.topics.includes(d.topicName))
            );
            const subjectDocs = subjectDocuments.filter((document) => isTeacherDocumentValid(document.status as TeacherDocumentStatus));
            const subjectQuestions = questions.filter(
              (q) => q.subjectId === subject.id || q.subjectName === subject.name || (q.topicName && subject.topics.includes(q.topicName))
            );
            const subjectFlashcards = flashcards.filter(
              (fc) => fc.subjectId === subject.id || fc.subjectName === subject.name || (fc.topicName && subject.topics.includes(fc.topicName))
            );

            const hasSubjectPending =
              subjectQuestions.some((q) => q.status === 'pending_review') ||
              subjectFlashcards.some((fc) => fc.status === 'pending_review') ||
              subjectDocuments.some((d) => isTeacherDocumentProcessing(d.status as TeacherDocumentStatus));
            const hasSubjectReported = subjectQuestions.some((q) => q.status === 'reported');
            const isSubjectEmpty =
              subject.topics.length === 0 ||
              subjectDocs.length + subjectQuestions.length + subjectFlashcards.length === 0;

            return (
              <button
                key={subject.id}
                type="button"
                onDragOver={(event) => dragOver(event, 'subject', subject.id, subjectIndex)}
                onDrop={(event) => handleDropOnNode(event, 'subject', monitor.id, subject.id, insertionIndex(event, subjectIndex))}
                onClick={() => {
                  handleSelectSubject(subject.id);
                  setIsCollapsed(false);
                }}
                className={`relative p-2.5 rounded-xl border transition-all cursor-pointer flex flex-col items-center justify-center ${
                  isCurrentSubject
                    ? 'bg-emerald-800 text-white border-emerald-900 shadow-xs'
                    : hasSubjectReported
                    ? 'bg-rose-50 border-rose-300 text-rose-900'
                    : hasSubjectPending
                    ? 'bg-amber-50 border-amber-300 text-amber-900'
                    : isSubjectEmpty
                    ? 'bg-white border-rose-200 text-slate-700 hover:bg-slate-50'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
                title={`Matéria: ${subject.name} (${subject.topics.length} tópicos) - Clique para expandir`}
              >
                <BookOpen className={`h-4 w-4 ${isCurrentSubject ? 'text-emerald-200' : hasSubjectReported ? 'text-rose-700' : 'text-emerald-700'}`} />
                <span className="text-[9px] font-extrabold mt-0.5">{subject.topics.length}</span>

                {/* Dot Indicador */}
                {hasSubjectReported ? (
                  <span className="absolute -top-1 -right-1 flex h-2.5 w-2.5">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-rose-600"></span>
                  </span>
                ) : hasSubjectPending ? (
                  <span className="absolute -top-1 -right-1 flex h-2 w-2">
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </aside>
    );
  }

  return (
    <aside className={`${mobileOpen ? 'h-[40vh]' : 'h-auto'} w-full shrink-0 bg-white border-b border-slate-200 flex flex-col overflow-hidden shadow-2xs z-10 lg:h-full lg:w-80 lg:border-b-0 lg:border-r transition-all duration-300 ${sidebarView === 'settings' ? 'hidden' : ''}`}>
      <div className="px-4 py-3.5 border-b border-slate-100 flex items-center justify-between bg-slate-50/70 shrink-0">
        <div className="flex min-w-0 items-center gap-2">
          <Link href="/professor" aria-label="Voltar ao painel do professor" title="Voltar ao painel do professor" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-50 hover:text-emerald-800">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          </Link>
          <FolderTree className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700 truncate">Estrutura do Monitor</h2>
        </div>
        
        <div className="flex items-center gap-2 shrink-0">
          <button type="button" onClick={() => setMobileOpen((open) => !open)} aria-expanded={mobileOpen} aria-controls="monitor-structure-list" className="rounded-lg px-3 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-50 lg:hidden">
            {mobileOpen ? 'Fechar' : 'Abrir estrutura'}
          </button>
          {/* Botão de Recolher Sidebar */}
          <button
            type="button"
            onClick={() => setIsCollapsed(true)}
            className="hidden p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-200/70 transition-colors cursor-pointer lg:block"
            title="Recolher Estrutura do Monitor"
          >
            <ChevronLeft className="h-4 w-4 stroke-[2.5px]" />
          </button>
        </div>
      </div>

      {structureNotice && <p role="alert" className="border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs font-semibold text-rose-800">{structureNotice}</p>}
      <p aria-live="polite" className="sr-only">{dragAnnouncement}</p>

          <div id="monitor-structure-list" className={`${mobileOpen ? 'flex' : 'hidden'} min-h-0 flex-1 flex-col lg:flex`}>
          {/* Adicionar Nova Matéria Button (Abre o Modal) */}
          <div className="p-3 border-b border-slate-100 bg-slate-50/40 shrink-0">
            <button
              type="button"
              onClick={openAddSubjectModal}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-emerald-300 bg-emerald-50/50 py-2 text-xs font-bold text-emerald-900 hover:bg-emerald-100/70 transition-all cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5 text-emerald-700" />
              <span>Adicionar Nova Matéria</span>
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-3.5">
            {monitor.subjects.map((subject, subjectIndex) => {
              const isCurrentSubject = selectedSubject?.id === subject.id;
              const isDirectSubjectSelected = isCurrentSubject && selectedTopic === null;
              const isParentSubjectOfActiveTopic = isCurrentSubject && selectedTopic !== null;

              // Status de conteúdo da Matéria
              const subjectDocuments = documents.filter(
                (d) => d.subjectId === subject.id || d.subjectName === subject.name || (d.topicName && subject.topics.includes(d.topicName))
              );
              const subjectDocs = subjectDocuments.filter((document) => isTeacherDocumentValid(document.status as TeacherDocumentStatus));
              const subjectQuestions = questions.filter(
                (q) => q.subjectId === subject.id || q.subjectName === subject.name || (q.topicName && subject.topics.includes(q.topicName))
              );
              const subjectFlashcards = flashcards.filter(
                (fc) => fc.subjectId === subject.id || fc.subjectName === subject.name || (fc.topicName && subject.topics.includes(fc.topicName))
              );

              const hasSubjectPending =
                subjectQuestions.some((q) => q.status === 'pending_review') ||
                subjectFlashcards.some((fc) => fc.status === 'pending_review') ||
                subjectDocuments.some((d) => isTeacherDocumentProcessing(d.status as TeacherDocumentStatus));
              const hasSubjectReported = subjectQuestions.some((q) => q.status === 'reported');

              const isSubjectEmpty =
                subject.topics.length === 0 ||
                subjectDocs.length + subjectQuestions.length + subjectFlashcards.length === 0;

              return (
                <div
                  key={subject.id}
                  onDragOver={(event) => dragOver(event, 'subject', subject.id, subjectIndex)}
                  onDrop={(event) => handleDropOnNode(event, 'subject', monitor.id, subject.id, insertionIndex(event, subjectIndex))}
                  className={`rounded-xl border overflow-hidden shadow-2xs group transition-all ${dropClass(subject.id)} ${
                    hasSubjectReported
                      ? 'border-rose-400/90 bg-rose-50/30 ring-2 ring-rose-200/70 animate-pulse'
                      : hasSubjectPending
                      ? 'border-amber-300/80 bg-white ring-1 ring-amber-200/50'
                      : isSubjectEmpty
                      ? 'border-rose-200/90 bg-white'
                      : isDirectSubjectSelected
                      ? 'border-emerald-600 bg-white ring-2 ring-emerald-200/60'
                      : isParentSubjectOfActiveTopic
                      ? 'border-emerald-300/80 bg-white ring-1 ring-emerald-200/40'
                      : 'border-slate-200/90 bg-white'
                  }`}
                >
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => handleSelectSubject(subject.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectSubject(subject.id);
                      }
                    }}
                    className={`flex w-full items-center justify-between px-3.5 py-3 text-left text-sm font-semibold transition-all cursor-pointer select-none ${
                      isDirectSubjectSelected
                        ? 'bg-emerald-800 text-white shadow-xs hover:bg-emerald-700'
                        : isParentSubjectOfActiveTopic
                        ? 'bg-emerald-50/90 text-emerald-950 font-bold border-b border-emerald-100 hover:bg-emerald-100/80'
                        : hasSubjectReported
                        ? 'bg-rose-50/80 text-rose-950 border-b border-rose-200 hover:bg-rose-100/80'
                        : 'text-slate-800 hover:bg-slate-50'
                    }`}
                    title={`Matéria: ${subject.name} - Clique para selecionar somente esta matéria`}
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1 text-left">
                      <BookOpen className={`h-4 w-4 shrink-0 ${isDirectSubjectSelected ? 'text-emerald-200' : hasSubjectReported ? 'text-rose-700' : 'text-emerald-700'}`} aria-hidden="true" />
                      <span className="truncate">{subject.name}</span>
                      <span className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full ${
                        isDirectSubjectSelected ? 'bg-emerald-900 text-emerald-100' : 'bg-slate-100 text-slate-600'
                      }`}>
                        {subject.topics.length}
                      </span>

                      {/* Indicador Flashing Orange (Pendente) ou Red (Vazio) */}
                      {hasSubjectReported ? (
                        <span className="relative ml-1 flex h-2.5 w-2.5 shrink-0" title="Matéria possui questões reportadas para revisão">
                          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-75" />
                          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-600" />
                        </span>
                      ) : hasSubjectPending ? (
                        <span className="relative flex h-2.5 w-2.5 shrink-0 ml-1" title="Matéria possui conteúdos pendentes de revisão">
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                          <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-500"></span>
                        </span>
                      ) : isSubjectEmpty ? (
                        <span className="relative flex h-2.5 w-2.5 shrink-0 ml-1" title="Matéria vazia (sem tópicos ou sem conteúdos cadastrados)">
                          <span className="animate-pulse absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75"></span>
                          <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-rose-600"></span>
                        </span>
                      ) : null}
                    </div>

                    <div
                      className="flex items-center gap-1 opacity-80 group-hover:opacity-100 transition-opacity"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {renderHandle('subject', monitor.id, subject.id, subject.name)}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTopicInputSubjectId(activeTopicInputSubjectId === subject.id ? null : subject.id);
                          setNewTopicName('');
                          setNewTopicDefinition('');
                        }}
                        className={`p-1 rounded-md transition-colors cursor-pointer ${
                          isDirectSubjectSelected
                            ? 'text-emerald-100 hover:bg-emerald-700'
                            : 'text-slate-400 hover:text-emerald-700 hover:bg-slate-100'
                        }`}
                        title="Adicionar Tópico"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={monitor.subjects.length <= 1}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteSubject(subject.id);
                        }}
                        className={`p-1 rounded-md transition-colors cursor-pointer ${
                          isDirectSubjectSelected
                            ? 'text-emerald-200 hover:text-rose-200 hover:bg-emerald-700'
                            : 'text-slate-400 hover:text-rose-600 hover:bg-slate-100'
                        }`}
                        title={monitor.subjects.length <= 1 ? 'O monitor precisa manter pelo menos uma matéria' : 'Remover Matéria'}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Input inline de Adicionar Tópico */}
                  {activeTopicInputSubjectId === subject.id && (
                    <div className="p-2 bg-emerald-50/70 border-b border-emerald-100 space-y-1.5 animate-in fade-in">
                      <input
                        type="text"
                        placeholder="Nome do Tópico..."
                        value={newTopicName}
                        onChange={(e) => setNewTopicName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleAddTopic(subject.id);
                          else if (e.key === 'Escape') {
                            setActiveTopicInputSubjectId(null);
                            setNewTopicName('');
                          }
                        }}
                        className="flex-1 rounded-md border border-emerald-300 bg-white px-2 py-1 text-xs text-slate-800 focus:border-emerald-600 focus:outline-hidden"
                        autoFocus
                      />
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleAddTopic(subject.id)}
                          className="rounded-md bg-emerald-700 p-1 text-white hover:bg-emerald-800 transition-colors cursor-pointer"
                          title="Salvar Tópico"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveTopicInputSubjectId(null);
                            setNewTopicName('');
                            setNewTopicDefinition('');
                          }}
                          className="rounded-md bg-slate-200 p-1 text-slate-600 hover:bg-slate-300 transition-colors cursor-pointer"
                          title="Cancelar"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <textarea
                        value={newTopicDefinition}
                        onChange={(event) => setNewTopicDefinition(event.target.value)}
                        placeholder="Definição do tópico (opcional)"
                        maxLength={4000}
                        className="min-h-16 w-full rounded-md border border-emerald-300 bg-white px-2 py-1.5 text-xs text-slate-800 focus:border-emerald-600 focus:outline-hidden"
                      />
                    </div>
                  )}

                  {/* Árvore de Tópicos: tópico raiz → subtópico → subsubtópico */}
                  <div className="p-2 space-y-1 bg-slate-50/40">
                    {subject.topicRefs.map((topicRef, topicIndex) => {
                      const topic = topicRef.name;
                      const topicId = topicRef.id;
                      const topicKey = `${subject.id}:${topicId}`;
                      const isExpanded = expandedTopics[topicKey] ?? false;
                      const isTopicSelected = selectedTopic === topic && isCurrentSubject;
                      const topicDocs = documents.filter((item) =>
                        (item.topicName === topic || item.topicId === topicId)
                        && isTeacherDocumentValid(item.status as TeacherDocumentStatus)
                      );
                      const topicQuestions = questions.filter((item) => item.topicName === topic || item.topicId === topicId);
                      const hasTopicReported = topicQuestions.some((question) => question.status === 'reported');
                      const subtopics = topicRef.subtopics ?? [];

                      return (
                        <div
                          key={topicKey}
                          className={`space-y-0.5 ${dropClass(topicId)}`}
                          onDragOver={(event) => dragOver(event, 'topic', topicId, topicIndex)}
                          onDrop={(event) => handleDropOnNode(event, 'topic', subject.id, topicId, insertionIndex(event, topicIndex))}
                        >
                          <div className={`flex items-center rounded-lg text-xs transition-all group/topic ${hasTopicReported ? 'border border-rose-300 bg-rose-50 text-rose-950 font-bold shadow-2xs animate-pulse' : isTopicSelected ? 'bg-emerald-100 text-emerald-950 font-bold shadow-2xs border border-emerald-200' : 'text-slate-700 hover:bg-white hover:text-slate-900 hover:shadow-2xs'}`}>
                            <button type="button" onClick={() => setExpandedTopics((current) => ({ ...current, [topicKey]: !isExpanded }))} className="p-1.5 text-slate-400 hover:text-emerald-700 cursor-pointer" aria-label={`${isExpanded ? 'Recolher' : 'Expandir'} ${topic}`}>
                              {subtopics.length > 0 ? (isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />) : <span className="inline-block w-3.5" />}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                if (isTopicSelected) {
                                  handleSelectSubject(subject.id);
                                } else {
                                  handleSelectTopic(subject.id, topic);
                                }
                              }}
                              className={`flex min-w-0 flex-1 items-center justify-between py-1.5 pr-1 text-left cursor-pointer ${hasTopicReported ? 'border-l-2 border-rose-500 pl-2' : 'border-l-2 border-slate-300 pl-2'}`}
                            >
                              <span className="truncate">{topic}</span>
                              {renderStatus(topicDocs, topicQuestions)}
                            </button>
                            <button type="button" onClick={() => handleDeleteTopic(subject.id, topicId, topic)} className="mr-1 p-0.5 text-slate-400 opacity-0 group-hover/topic:opacity-100 hover:text-rose-600 rounded transition-all cursor-pointer" title="Remover Tópico"><X className="h-3.5 w-3.5" /></button>
                            <button type="button" onClick={() => { setActiveChildInputKey(topicKey); setNewChildName(''); setExpandedTopics((current) => ({ ...current, [topicKey]: true })); }} className="mr-1 p-0.5 text-slate-400 opacity-0 group-hover/topic:opacity-100 hover:text-emerald-700 rounded transition-all cursor-pointer" title="Adicionar subtópico"><Plus className="h-3.5 w-3.5" /></button>
                            {renderHandle('topic', subject.id, topicId, topic)}
                          </div>

                          {activeChildInputKey === topicKey && (
                            <div className="ml-5 flex items-center gap-1.5 rounded-md bg-emerald-50 p-1.5">
                              <input value={newChildName} onChange={(event) => setNewChildName(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { handleAddTopic(subject.id, `${topic} > ${newChildName}`); setActiveChildInputKey(null); } }} placeholder="Nome do subtópico" className="min-w-0 flex-1 rounded border border-emerald-200 px-2 py-1 text-xs" autoFocus />
                              <button type="button" onClick={() => { handleAddTopic(subject.id, `${topic} > ${newChildName}`); setActiveChildInputKey(null); }} className="rounded bg-emerald-700 p-1 text-white" aria-label="Salvar subtópico"><CheckCircle2 className="h-3.5 w-3.5" /></button>
                              <button type="button" onClick={() => setActiveChildInputKey(null)} className="rounded bg-slate-200 p-1 text-slate-600" aria-label="Cancelar"><X className="h-3.5 w-3.5" /></button>
                            </div>
                          )}

                          {isExpanded && subtopics.length > 0 && (
                            <div className="ml-4 space-y-0.5 border-l border-slate-200 pl-1.5">
                              {subtopics.map((subtopic, subtopicIndex) => {
                                const subtopicKey = `${topicKey}:${subtopic.id}`;
                                const subtopicExpanded = expandedSubtopics[subtopicKey] ?? false;
                                const subsubtopics = subtopic.subsubtopics ?? [];
                                const selectionName = `${topic} > ${subtopic.name}`;
                                const isSubtopicSelected = selectedTopic === selectionName && isCurrentSubject;
                                return (
                                  <div
                                    key={subtopicKey}
                                    className={dropClass(subtopic.id)}
                                    onDragOver={(event) => dragOver(event, 'subtopic', subtopic.id, subtopicIndex)}
                                    onDrop={(event) => handleDropOnNode(event, 'subtopic', topicId, subtopic.id, insertionIndex(event, subtopicIndex))}
                                  >
                                    <div className={`flex items-center rounded-md text-xs ${isSubtopicSelected ? 'bg-emerald-100 text-emerald-950 font-semibold' : 'text-slate-600 hover:bg-white'}`}>
                                      <button type="button" onClick={() => setExpandedSubtopics((current) => ({ ...current, [subtopicKey]: !subtopicExpanded }))} className="p-1.5 text-slate-400 hover:text-emerald-700 cursor-pointer" aria-label={`${subtopicExpanded ? 'Recolher' : 'Expandir'} ${subtopic.name}`}>
                                        {subsubtopics.length > 0 ? (subtopicExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />) : <span className="inline-block w-3.5" />}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (isSubtopicSelected) {
                                            handleSelectSubject(subject.id);
                                          } else {
                                            handleSelectTopic(subject.id, selectionName);
                                          }
                                        }}
                                        className="flex min-w-0 flex-1 items-center justify-between py-1.5 pr-1 text-left cursor-pointer"
                                      >
                                        <span className="truncate">{subtopic.name}</span>
                                      </button>
                                      <button type="button" onClick={() => { setActiveChildInputKey(subtopicKey); setNewChildName(''); setExpandedTopics((current) => ({ ...current, [topicKey]: true })); setExpandedSubtopics((current) => ({ ...current, [subtopicKey]: true })); }} className="mr-1 p-0.5 text-slate-400 opacity-0 hover:opacity-100 hover:text-emerald-700 rounded cursor-pointer" title="Adicionar sub-subtópico"><Plus className="h-3.5 w-3.5" /></button>
                                      {renderHandle('subtopic', topicId, subtopic.id, subtopic.name)}
                                    </div>
                                    {activeChildInputKey === subtopicKey && (
                                      <div className="ml-5 flex items-center gap-1.5 rounded-md bg-emerald-50 p-1.5">
                                        <input value={newChildName} onChange={(event) => setNewChildName(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { handleAddTopic(subject.id, `${topic} > ${subtopic.name} > ${newChildName}`); setActiveChildInputKey(null); } }} placeholder="Nome do sub-subtópico" className="min-w-0 flex-1 rounded border border-emerald-200 px-2 py-1 text-xs" autoFocus />
                                        <button type="button" onClick={() => { handleAddTopic(subject.id, `${topic} > ${subtopic.name} > ${newChildName}`); setActiveChildInputKey(null); }} className="rounded bg-emerald-700 p-1 text-white" aria-label="Salvar sub-subtópico"><CheckCircle2 className="h-3.5 w-3.5" /></button>
                                        <button type="button" onClick={() => setActiveChildInputKey(null)} className="rounded bg-slate-200 p-1 text-slate-600" aria-label="Cancelar"><X className="h-3.5 w-3.5" /></button>
                                      </div>
                                    )}
                                    {subtopicExpanded && subsubtopics.length > 0 && (
                                      <div className="ml-5 space-y-0.5 border-l border-slate-200 pl-2">
                                        {subsubtopics.map((subsubtopic, leafIndex) => {
                                          const leafName = `${selectionName} > ${subsubtopic.name}`;
                                          const isLeafSelected = selectedTopic === leafName && isCurrentSubject;
                                          return (
                                            <div
                                              key={subsubtopic.id}
                                              onDragOver={(event) => dragOver(event, 'subsubtopic', subsubtopic.id, leafIndex)}
                                              onDrop={(event) => handleDropOnNode(event, 'subsubtopic', subtopic.id, subsubtopic.id, insertionIndex(event, leafIndex))}
                                              className={`flex min-w-0 items-center rounded-md ${dropClass(subsubtopic.id)}`}
                                            >
                                            <button
                                              type="button"
                                              onClick={() => {
                                                if (isLeafSelected) {
                                                  handleSelectSubject(subject.id);
                                                } else {
                                                  handleSelectTopic(subject.id, leafName);
                                                }
                                              }}
                                              className={`flex w-full items-center justify-between rounded-md py-1.5 pl-2 pr-1 text-left text-xs cursor-pointer ${isLeafSelected ? 'bg-emerald-100 text-emerald-950 font-semibold' : 'text-slate-600 hover:bg-white hover:text-slate-900'}`}
                                            >
                                              <span className="truncate">{subsubtopic.name}</span>
                                            </button>
                                            {renderHandle('subsubtopic', subtopic.id, subsubtopic.id, subsubtopic.name)}
                                            </div>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
          </div>
    </aside>
  );
}
