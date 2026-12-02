'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertCircle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  FileCheck2,
  Filter,
  FolderTree,
  GraduationCap,
  Layers3,
  Lightbulb,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { TeacherMonitorService, type TeacherMonitor } from '../services/TeacherMonitorService';
import { TeacherSessionError } from '../services/TeacherSessionError';
import {
  buildQuestionBankSelections,
  filterQuestionBankCatalogByProfiles,
  getQuestionCountForProfiles,
  type ExamProfile,
  type QuestionBankSelectionDraft,
  type QuestionBankSubject,
  type QuestionBankSubtopic,
  type QuestionBankTopic,
} from './question-bank-catalog';

type ContentSource = 'MANUAL' | 'QUESTION_BANK' | 'MIXED';

type TopicDraft = {
  name: string;
  definition: string;
  source?: Exclude<ContentSource, 'MIXED'>;
};

type SubjectDraft = {
  id: string;
  name: string;
  source?: ContentSource;
  topics: TopicDraft[];
};

export type MonitorDraft = {
  name: string;
  description: string;
  subjects: Array<{ id?: string; name: string; topics: TopicDraft[] }>;
  questionBankSelections?: QuestionBankSelectionDraft[];
  totalSelectedQuestions?: number;
};

interface TeacherMonitorCreationModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreated: (monitor: MonitorDraft) => Promise<void>;
  mode?: 'create' | 'edit-monitor';
  existingMonitor?: TeacherMonitor;
}

// 5 Etapas Oficiais por Fases
const steps = [
  'Monitor de IA',
  'Perfis & Bancas',
  'Banco de Questões',
  'Matérias & Tópicos',
  'Revisão Final',
];

// Banco de Questões Integrado: Matérias → Tópicos → Subtópicos → Subsubtópicos
const normalizeDraftName = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();

const hydrateExistingMonitorSubjects = (monitor: TeacherMonitor): SubjectDraft[] => monitor.subjects.map((subject) => ({
  id: subject.id,
  name: subject.name,
  source: 'MIXED',
  topics: subject.topicRefs.flatMap((topic) => {
    const selections = topic.questionBankSelections ?? [];
    const hasSelection = (subtopic?: string | null, subsubtopic?: string | null) => selections.some((selection) =>
      normalizeDraftName(selection.subtopic ?? '') === normalizeDraftName(subtopic ?? '')
      && normalizeDraftName(selection.subsubtopic ?? '') === normalizeDraftName(subsubtopic ?? '')
    );
    return [
      { name: topic.name, definition: topic.definition ?? '', source: hasSelection() ? 'QUESTION_BANK' as const : 'MANUAL' as const },
      ...topic.subtopics.flatMap((subtopic) => subtopic.subsubtopics.length === 0
        ? [{ name: `${topic.name} > ${subtopic.name}`, definition: '', source: hasSelection(subtopic.name) ? 'QUESTION_BANK' as const : 'MANUAL' as const }]
        : subtopic.subsubtopics.map((subsubtopic) => ({
          name: `${topic.name} > ${subtopic.name} > ${subsubtopic.name}`,
          definition: '',
          source: hasSelection(subtopic.name, subsubtopic.name) ? 'QUESTION_BANK' as const : 'MANUAL' as const,
        }))),
    ];
  }),
}));

// Helpers para navegação na árvore de 4 níveis
export const getAllSubjectLeafIds = (subject: QuestionBankSubject): string[] => {
  const ids: string[] = [];
  if (!subject?.topics) return ids;
  for (const topic of subject.topics) {
    if (!topic.subtopics) continue;
    for (const subtopic of topic.subtopics) {
      if (subtopic.subsubtopics && subtopic.subsubtopics.length > 0) {
        for (const sst of subtopic.subsubtopics) {
          ids.push(sst.id);
        }
      } else {
        ids.push(subtopic.id);
      }
    }
  }
  return ids;
};

export const getAllTopicLeafIds = (topic: QuestionBankTopic): string[] => {
  const ids: string[] = [];
  if (!topic?.subtopics) return ids;
  for (const subtopic of topic.subtopics) {
    if (subtopic.subsubtopics && subtopic.subsubtopics.length > 0) {
      for (const sst of subtopic.subsubtopics) {
        ids.push(sst.id);
      }
    } else {
      ids.push(subtopic.id);
    }
  }
  return ids;
};

export const getAllSubtopicLeafIds = (subtopic: QuestionBankSubtopic): string[] => {
  if (subtopic?.subsubtopics && subtopic.subsubtopics.length > 0) {
    return subtopic.subsubtopics.map((sst) => sst.id);
  }
  return subtopic ? [subtopic.id] : [];
};

const INITIAL_QUESTION_BANK_CATALOG: QuestionBankSubject[] = [];

export const TeacherMonitorCreationModal: React.FC<TeacherMonitorCreationModalProps> = ({
  isOpen,
  onClose,
  onCreated,
  mode = 'create',
  existingMonitor,
}) => {
  const router = useRouter();
  const isEditMonitorMode = mode === 'edit-monitor';
  const [step, setStep] = useState(isEditMonitorMode ? 2 : 1);
  const [name, setName] = useState(existingMonitor?.name ?? '');
  const [description, setDescription] = useState(existingMonitor?.description ?? '');
  const [subjects, setSubjects] = useState<SubjectDraft[]>([]);
  const [subjectName, setSubjectName] = useState('');
  const [topicName, setTopicName] = useState('');
  const [topicDefinition, setTopicDefinition] = useState('');
  const [selectedSubjectId, setSelectedSubjectId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hasReviewedRecommendations, setHasReviewedRecommendations] = useState(false);
  const [isCreationStarted, setIsCreationStarted] = useState(isEditMonitorMode);
  const [isSaving, setIsSaving] = useState(false);

  // Estados da Etapa 2: Perfis de Prova & Bancas
  const [selectedExamProfiles, setSelectedExamProfiles] = useState<string[]>([]);
  const [examCategoryFilter, setExamCategoryFilter] = useState<string>('Todas');
  const [examSearch, setExamSearch] = useState<string>('');

  // Estados da Etapa 3: Seleção do Banco de Questões (Master-Detail)
  const [activeCatalogSubjectId, setActiveCatalogSubjectId] = useState<string>('matematica');
  const [subjectCategoryFilter, setSubjectCategoryFilter] = useState<string>('Todas');
  const [catalogSearch, setCatalogSearch] = useState<string>('');
  const [catalogLoadError, setCatalogLoadError] = useState<string | null>(null);
  const [selectedCatalogSubjects, setSelectedCatalogSubjects] = useState<string[]>([]);
  const [selectedCatalogSubtopics, setSelectedCatalogSubtopics] = useState<Record<string, string[]>>({});
  const [expandedCatalogTopics, setExpandedCatalogTopics] = useState<Record<string, boolean>>({});
  const [expandedCatalogSubtopics, setExpandedCatalogSubtopics] = useState<Record<string, boolean>>({});

  // Estados para botões expansíveis e adições na Fase 4 (Árvore interativa no corpo principal)
  const [expandedSubjects, setExpandedSubjects] = useState<Record<string, boolean>>({});
  const [expandedTopics, setExpandedTopics] = useState<Record<string, boolean>>({});
  const [expandedSubtopics, setExpandedSubtopics] = useState<Record<string, boolean>>({});

  const [addingTopicSubjectId, setAddingTopicSubjectId] = useState<string | null>(null);
  const [newTopicInput, setNewTopicInput] = useState<string>('');

  const [addingSubtopicKey, setAddingSubtopicKey] = useState<string | null>(null); // `${subjectId}::${topicName}`
  const [newSubtopicInput, setNewSubtopicInput] = useState<string>('');

  const [addingSubsubtopicKey, setAddingSubsubtopicKey] = useState<string | null>(null); // `${subjectId}::${topicName}::${subtopicName}`
  const [newSubsubtopicInput, setNewSubsubtopicInput] = useState<string>('');

  // Catálogo Real vindo da tabela question_bank_items
  const [catalogSubjects, setCatalogSubjects] = useState<QuestionBankSubject[]>(INITIAL_QUESTION_BANK_CATALOG);
  const [examProfilesList, setExamProfilesList] = useState<ExamProfile[]>([]);
  const [isLoadingCatalog, setIsLoadingCatalog] = useState<boolean>(false);

  useEffect(() => {
    if (!isOpen || !isEditMonitorMode || !existingMonitor) return;
    const hydratedSubjects = hydrateExistingMonitorSubjects(existingMonitor);
    setName(existingMonitor.name);
    setDescription(existingMonitor.description);
    setSubjects(hydratedSubjects);
    setSelectedSubjectId(hydratedSubjects[0]?.id ?? null);
    setExpandedSubjects(Object.fromEntries(hydratedSubjects.map((subject) => [subject.id, true])));
  }, [isOpen, isEditMonitorMode, existingMonitor]);

  // Carrega os dados reais da tabela question_bank_items ao abrir o modal
  useEffect(() => {
    if (!isOpen) return;

    let isMounted = true;
    setIsLoadingCatalog(true);
    setCatalogLoadError(null);

    TeacherMonitorService.getQuestionBankCatalog()
      .then((data) => {
        if (!isMounted) return;
        const subjects = data?.subjects || [];
        const profiles = data?.examProfiles || [];
        setCatalogSubjects(subjects);
        setExamProfilesList(profiles);

        if (isEditMonitorMode && existingMonitor) {
          const selectedProfileIds = new Set<string>();
          const selectedLeaves: Record<string, string[]> = {};
          for (const monitorSubject of existingMonitor.subjects) {
            const catalogSubject = subjects.find((candidate) => normalizeDraftName(candidate.name) === normalizeDraftName(monitorSubject.name));

            for (const topic of monitorSubject.topicRefs) {
              const selections = topic.questionBankSelections ?? [];
              for (const selection of selections) {
                const profile = profiles.find((candidate) =>
                  (candidate.examType || candidate.name).toUpperCase() === selection.examType.toUpperCase()
                  && (candidate.board ?? null) === (selection.board ?? null)
                );
                if (profile) selectedProfileIds.add(profile.id);

                const catalogTopic = catalogSubject?.topics.find((candidate) => normalizeDraftName(candidate.name) === normalizeDraftName(topic.name));
                if (!catalogSubject || !catalogTopic) continue;
                const current = new Set(selectedLeaves[catalogSubject.id] ?? []);
                if (!selection.subtopic) {
                  getAllTopicLeafIds(catalogTopic).forEach((id) => current.add(id));
                } else {
                  const catalogSubtopic = catalogTopic.subtopics.find((candidate) => normalizeDraftName(candidate.name) === normalizeDraftName(selection.subtopic || ''));
                  if (catalogSubtopic) {
                    const catalogLeaf = selection.subsubtopic
                      ? catalogSubtopic.subsubtopics.find((candidate) => normalizeDraftName(candidate.name) === normalizeDraftName(selection.subsubtopic || ''))
                      : null;
                    const leafId = catalogLeaf?.id ?? (!selection.subsubtopic ? catalogSubtopic.id : null);
                    if (leafId) current.add(leafId);
                  }
                }
                selectedLeaves[catalogSubject.id] = Array.from(current);
              }
            }
          }
          setSelectedExamProfiles(Array.from(selectedProfileIds));
          setSelectedCatalogSubtopics(selectedLeaves);
          setSelectedCatalogSubjects(Object.keys(selectedLeaves).filter((id) => selectedLeaves[id]?.length));
          const firstSelectedCatalogSubject = Object.keys(selectedLeaves).find((id) => selectedLeaves[id]?.length);
          setActiveCatalogSubjectId(firstSelectedCatalogSubject ?? subjects[0]?.id ?? 'matematica');
        } else if (subjects[0]?.id) {
          setActiveCatalogSubjectId(subjects[0].id);
        }
      })
      .catch((err) => {
        if (err instanceof TeacherSessionError) {
          router.replace('/?login=true&perfil=professor&session=expired');
          return;
        }
        console.warn('Não foi possível carregar o catálogo do banco de questões:', err);
        setCatalogLoadError('Não foi possível carregar as bancas e matérias do banco. Tente novamente mais tarde.');
        setCatalogSubjects([]);
        setExamProfilesList([]);
      })
      .finally(() => {
        if (isMounted) setIsLoadingCatalog(false);
      });

    return () => {
      isMounted = false;
    };
  }, [isOpen, router, isEditMonitorMode, existingMonitor]);

  useEffect(() => {
    if (subjectCategoryFilter !== 'Todas' && !selectedExamProfiles.includes(subjectCategoryFilter)) {
      setSubjectCategoryFilter('Todas');
    }
  }, [selectedExamProfiles, subjectCategoryFilter]);

  const selectedSubject = useMemo(
    () => subjects.find((subject) => subject.id === selectedSubjectId) ?? subjects[0] ?? null,
    [selectedSubjectId, subjects]
  );

  const totalTopics = useMemo(
    () => subjects.reduce((sum, subject) => sum + subject.topics.length, 0),
    [subjects]
  );

  // Categorias disponíveis calculadas dinamicamente a partir dos perfis e matérias reais
  const availableExamCategories = useMemo(() => {
    const cats = Array.from(new Set(examProfilesList.map((p) => p.category).filter(Boolean)));
    return cats.length > 1 ? ['Todas', ...cats] : [];
  }, [examProfilesList]);

  // Opções do filtro da Etapa 3 baseadas exclusivamente nos perfis selecionados na Etapa 2
  const availableProfileFilterOptions = useMemo(() => {
    const list = selectedExamProfiles.map((pId) => {
      const profile = examProfilesList.find((p) => p.id === pId);
      return {
        id: pId,
        label: profile?.name || pId.toUpperCase(),
      };
    });
    return [{ id: 'Todas', label: 'Todas' }, ...list];
  }, [selectedExamProfiles, examProfilesList]);

  const resetAndClose = () => {
    setStep(isEditMonitorMode ? 2 : 1);
    setName(isEditMonitorMode ? existingMonitor?.name ?? '' : '');
    setDescription(isEditMonitorMode ? existingMonitor?.description ?? '' : '');
    setSubjects([]);
    setSubjectName('');
    setTopicName('');
    setTopicDefinition('');
    setSelectedSubjectId(null);
    setSelectedExamProfiles([]);
    setExamCategoryFilter('Todas');
    setExamSearch('');
    setActiveCatalogSubjectId('matematica');
    setSubjectCategoryFilter('Todas');
    setSelectedCatalogSubjects([]);
    setSelectedCatalogSubtopics({});
    setExpandedCatalogTopics({});
    setExpandedCatalogSubtopics({});
    setCatalogSearch('');
    setExpandedSubjects({});
    setExpandedTopics({});
    setExpandedSubtopics({});
    setAddingTopicSubjectId(null);
    setNewTopicInput('');
    setAddingSubtopicKey(null);
    setNewSubtopicInput('');
    setAddingSubsubtopicKey(null);
    setNewSubsubtopicInput('');
    setError(null);
    setHasReviewedRecommendations(false);
    setIsCreationStarted(isEditMonitorMode);
    onClose();
  };

  // Toggle Perfil de Prova / Banca
  const toggleExamProfile = (profileId: string) => {
    setSelectedExamProfiles((prev) => {
      if (prev.includes(profileId)) {
        return prev.filter((id) => id !== profileId);
      }
      return [...prev, profileId];
    });
  };

  // Toggle de seleção de Matéria Inteira (e todos os seus nós folha)
  const toggleCatalogSubject = (subject: QuestionBankSubject) => {
    const allLeafIds = getAllSubjectLeafIds(subject);
    setSelectedCatalogSubtopics((prev) => {
      const currentList = prev[subject.id] || [];
      const allChecked = allLeafIds.length > 0 && allLeafIds.every((id) => currentList.includes(id));
      const copy = { ...prev };
      if (allChecked) {
        delete copy[subject.id];
        setSelectedCatalogSubjects((subjList) => subjList.filter((id) => id !== subject.id));
      } else {
        copy[subject.id] = allLeafIds;
        if (!selectedCatalogSubjects.includes(subject.id)) {
          setSelectedCatalogSubjects((subjList) => [...subjList, subject.id]);
        }
      }
      return copy;
    });
  };

  // Toggle de seleção de Tópico Inteiro
  const toggleCatalogTopic = (subjectId: string, topic: QuestionBankTopic) => {
    const leafIds = getAllTopicLeafIds(topic);
    setSelectedCatalogSubtopics((prev) => {
      const currentList = prev[subjectId] || [];
      const allChecked = leafIds.length > 0 && leafIds.every((id) => currentList.includes(id));
      let updatedList: string[];
      if (allChecked) {
        updatedList = currentList.filter((id) => !leafIds.includes(id));
      } else {
        const set = new Set([...currentList, ...leafIds]);
        updatedList = Array.from(set);
      }

      if (updatedList.length > 0 && !selectedCatalogSubjects.includes(subjectId)) {
        setSelectedCatalogSubjects((subjList) => [...subjList, subjectId]);
      } else if (updatedList.length === 0) {
        setSelectedCatalogSubjects((subjList) => subjList.filter((id) => id !== subjectId));
      }

      return {
        ...prev,
        [subjectId]: updatedList,
      };
    });
  };

  // Toggle de seleção de Subtópico (marca/desmarca seus subsubtópicos ou ele próprio)
  const toggleCatalogSubtopic = (subjectId: string, subtopic: QuestionBankSubtopic) => {
    const leafIds = getAllSubtopicLeafIds(subtopic);
    setSelectedCatalogSubtopics((prev) => {
      const currentList = prev[subjectId] || [];
      const allChecked = leafIds.length > 0 && leafIds.every((id) => currentList.includes(id));
      let updatedList: string[];
      if (allChecked) {
        updatedList = currentList.filter((id) => !leafIds.includes(id));
      } else {
        const set = new Set([...currentList, ...leafIds]);
        updatedList = Array.from(set);
      }

      if (updatedList.length > 0 && !selectedCatalogSubjects.includes(subjectId)) {
        setSelectedCatalogSubjects((subjList) => [...subjList, subjectId]);
      } else if (updatedList.length === 0) {
        setSelectedCatalogSubjects((subjList) => subjList.filter((id) => id !== subjectId));
      }

      return {
        ...prev,
        [subjectId]: updatedList,
      };
    });
  };

  // Toggle de nó folha específico (subsubtópico ou subtópico direto)
  const toggleCatalogLeaf = (subjectId: string, leafId: string) => {
    setSelectedCatalogSubtopics((prev) => {
      const currentList = prev[subjectId] || [];
      const updatedList = currentList.includes(leafId)
        ? currentList.filter((id) => id !== leafId)
        : [...currentList, leafId];

      if (updatedList.length > 0 && !selectedCatalogSubjects.includes(subjectId)) {
        setSelectedCatalogSubjects((subjList) => [...subjList, subjectId]);
      } else if (updatedList.length === 0) {
        setSelectedCatalogSubjects((subjList) => subjList.filter((id) => id !== subjectId));
      }

      return {
        ...prev,
        [subjectId]: updatedList,
      };
    });
  };

  // Sincroniza as seleções do Banco de Questões para o estado `subjects` do Monitor
  const syncCatalogToSubjects = () => {
    const newSubjects: SubjectDraft[] = [];

    const selectedProfileCatalog = filterQuestionBankCatalogByProfiles(catalogSubjects, selectedExamProfiles);
    for (const catalogSubject of selectedProfileCatalog) {
      const selectedIds = selectedCatalogSubtopics[catalogSubject.id] || [];
      if (selectedIds.length === 0 && !selectedCatalogSubjects.includes(catalogSubject.id)) {
        continue;
      }

      const topics: TopicDraft[] = [];

      if (catalogSubject.topics) {
        for (const topic of catalogSubject.topics) {
          if (!topic.subtopics) continue;
          for (const subtopic of topic.subtopics) {
            if (subtopic.subsubtopics && subtopic.subsubtopics.length > 0) {
              for (const sst of subtopic.subsubtopics) {
                if (selectedIds.includes(sst.id)) {
                  topics.push({
                    name: `${topic.name} > ${subtopic.name} > ${sst.name}`,
                    definition: `${catalogSubject.name} • ${topic.name} > ${subtopic.name} > ${sst.name} (${selectedExamProfiles.map((p) => p.toUpperCase()).join(', ') || 'Geral'})`,
                    source: 'QUESTION_BANK',
                  });
                }
              }
            } else {
              if (selectedIds.includes(subtopic.id)) {
                topics.push({
                  name: `${topic.name} > ${subtopic.name}`,
                  definition: `${catalogSubject.name} • ${topic.name} > ${subtopic.name} (${selectedExamProfiles.map((p) => p.toUpperCase()).join(', ') || 'Geral'})`,
                  source: 'QUESTION_BANK',
                });
              }
            }
          }
        }
      }

      if (topics.length > 0) {
        newSubjects.push({
          id: `catalog-subject-${catalogSubject.id}`,
          name: catalogSubject.name,
          source: 'QUESTION_BANK',
          topics,
        });
      }
    }

    // Em edição, mantém o ID de cada matéria existente e preserva os tópicos manuais.
    const previousSubjects = isEditMonitorMode ? subjects : subjects.filter((subject) => subject.source !== 'QUESTION_BANK');
    for (const existing of previousSubjects) {
      const matchingSubject = newSubjects.find(
        (subject) => normalizeDraftName(subject.name) === normalizeDraftName(existing.name),
      );

      if (!matchingSubject) {
        const manualTopics = existing.topics.filter((topic) => topic.source !== 'QUESTION_BANK');
        if (manualTopics.length > 0) newSubjects.push({ ...existing, topics: manualTopics });
        continue;
      }

      const bankTopicNames = new Set(matchingSubject.topics.map((topic) => normalizeDraftName(topic.name)));
      const manualTopics = existing.topics.filter((topic) => topic.source !== 'QUESTION_BANK' && !bankTopicNames.has(normalizeDraftName(topic.name)));
      if (isEditMonitorMode) matchingSubject.id = existing.id;
      matchingSubject.topics = [...matchingSubject.topics, ...manualTopics];
      matchingSubject.source = manualTopics.length > 0 ? 'MIXED' : 'QUESTION_BANK';
    }

    setSubjects(newSubjects);
    if (newSubjects.length > 0) {
      setSelectedSubjectId(newSubjects[0].id);
    }
  };

  const addSubject = () => {
    const normalizedName = subjectName.trim();
    if (!normalizedName) return;
    if (subjects.some((subject) => subject.name.toLowerCase() === normalizedName.toLowerCase())) {
      setError('Essa matéria já foi adicionada.');
      return;
    }

    const subject: SubjectDraft = { id: `subject-${Date.now()}`, name: normalizedName, source: 'MANUAL', topics: [] };
    setSubjects((current) => [...current, subject]);
    setSelectedSubjectId(subject.id);
    setSubjectName('');
    setError(null);
  };

  const removeSubject = (subjectId: string) => {
    if (subjects.length <= 1) {
      setError('O monitor precisa manter pelo menos uma matéria.');
      return;
    }
    setSubjects((current) => current.filter((subject) => subject.id !== subjectId));
    if (selectedSubjectId === subjectId) setSelectedSubjectId(null);
  };

  const addTopic = () => {
    const normalizedName = topicName.trim();
    if (!selectedSubject || !normalizedName) return;
    if (selectedSubject.topics.some((topic) => topic.name.toLowerCase() === normalizedName.toLowerCase())) {
      setError('Esse detalhamento já foi adicionado a esta matéria.');
      return;
    }

    setSubjects((current) =>
      current.map((subject) =>
        subject.id === selectedSubject.id
          ? {
              ...subject,
              source: subject.source === 'QUESTION_BANK' ? 'MIXED' : subject.source,
              topics: [...subject.topics, { name: normalizedName, definition: topicDefinition.trim(), source: 'MANUAL' }],
            }
          : subject
      )
    );
    setTopicName('');
    setTopicDefinition('');
    setError(null);
  };

  const removeTopic = (subjectId: string, topicNameToRemove: string) => {
    setSubjects((current) =>
      current.map((subject) =>
        subject.id === subjectId
          ? { ...subject, topics: subject.topics.filter((topic) => topic.name !== topicNameToRemove) }
          : subject
      )
    );
  };

  // Parser que organiza subject.topics na hierarquia completa de 4 níveis (Tópico -> Subtópico -> Subsubtópico)
  const parseSubjectHierarchy = (subject: SubjectDraft) => {
    type ParsedSubsubtopic = { id: string; name: string; rawName: string };
    type ParsedSubtopic = { id: string; name: string; rawName: string; subsubtopics: ParsedSubsubtopic[] };
    type ParsedTopic = { id: string; name: string; rawName: string; subtopics: ParsedSubtopic[] };

    const topicMap = new Map<string, {
      id: string;
      name: string;
      subtopicMap: Map<string, {
        id: string;
        name: string;
        subsubtopics: ParsedSubsubtopic[];
      }>;
    }>();

    for (const topicItem of subject.topics) {
      const rawName = topicItem.name.trim();
      const separator = rawName.includes(' > ') ? ' > ' : rawName.includes(': ') ? ': ' : null;

      if (separator) {
        const parts = rawName.split(separator).map((p) => p.trim()).filter(Boolean);
        if (parts.length >= 3) {
          const [tName, stName, ...rest] = parts;
          const sstName = rest.join(' - ');

          if (!topicMap.has(tName)) {
            topicMap.set(tName, { id: `${subject.id}-${tName}`, name: tName, subtopicMap: new Map() });
          }
          const tObj = topicMap.get(tName)!;

          if (!tObj.subtopicMap.has(stName)) {
            tObj.subtopicMap.set(stName, { id: `${tObj.id}-${stName}`, name: stName, subsubtopics: [] });
          }
          const stObj = tObj.subtopicMap.get(stName)!;

          if (!stObj.subsubtopics.some((s) => s.name === sstName)) {
            stObj.subsubtopics.push({ id: `${stObj.id}-${sstName}`, name: sstName, rawName });
          }
        } else if (parts.length === 2) {
          const [tName, stName] = parts;

          if (!topicMap.has(tName)) {
            topicMap.set(tName, { id: `${subject.id}-${tName}`, name: tName, subtopicMap: new Map() });
          }
          const tObj = topicMap.get(tName)!;

          if (!tObj.subtopicMap.has(stName)) {
            tObj.subtopicMap.set(stName, { id: `${tObj.id}-${stName}`, name: stName, subsubtopics: [] });
          }
        } else {
          const tName = parts[0] || rawName;
          if (!topicMap.has(tName)) {
            topicMap.set(tName, { id: `${subject.id}-${tName}`, name: tName, subtopicMap: new Map() });
          }
        }
      } else {
        if (!topicMap.has(rawName)) {
          topicMap.set(rawName, { id: `${subject.id}-${rawName}`, name: rawName, subtopicMap: new Map() });
        }
      }
    }

    return Array.from(topicMap.values()).map((t) => ({
      id: t.id,
      name: t.name,
      rawName: t.name,
      subtopics: Array.from(t.subtopicMap.values()).map((st) => ({
        id: st.id,
        name: st.name,
        rawName: st.name,
        subsubtopics: st.subsubtopics,
      })),
    }));
  };

  const toggleSubjectExpanded = (subjectId: string) => {
    setExpandedSubjects((prev) => ({
      ...prev,
      [subjectId]: !prev[subjectId],
    }));
  };

  const toggleTopicExpanded = (key: string) => {
    setExpandedTopics((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const toggleSubtopicExpanded = (key: string) => {
    setExpandedSubtopics((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const expandAllForSubject = (subject: SubjectDraft) => {
    setExpandedSubjects((prev) => ({ ...prev, [subject.id]: true }));
    const parsed = parseSubjectHierarchy(subject);
    const newTop = { ...expandedTopics };
    const newSub = { ...expandedSubtopics };
    for (const t of parsed) {
      newTop[`${subject.id}::${t.name}`] = true;
      for (const st of t.subtopics) {
        newSub[`${subject.id}::${t.name}::${st.name}`] = true;
      }
    }
    setExpandedTopics(newTop);
    setExpandedSubtopics(newSub);
  };

  const collapseAllForSubject = (subject: SubjectDraft) => {
    setExpandedSubjects((prev) => ({ ...prev, [subject.id]: false }));
    const parsed = parseSubjectHierarchy(subject);
    const newTop = { ...expandedTopics };
    const newSub = { ...expandedSubtopics };
    for (const t of parsed) {
      newTop[`${subject.id}::${t.name}`] = false;
      for (const st of t.subtopics) {
        newSub[`${subject.id}::${t.name}::${st.name}`] = false;
      }
    }
    setExpandedTopics(newTop);
    setExpandedSubtopics(newSub);
  };

  const toggleCatalogTopicExpanded = (key: string) => {
    setExpandedCatalogTopics((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const toggleCatalogSubtopicExpanded = (key: string) => {
    setExpandedCatalogSubtopics((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const expandAllCatalogForSubject = (subj: QuestionBankSubject) => {
    const newTop = { ...expandedCatalogTopics };
    const newSub = { ...expandedCatalogSubtopics };
    for (const t of subj.topics || []) {
      newTop[`${subj.id}::${t.id}`] = true;
      for (const st of t.subtopics || []) {
        if (st.subsubtopics && st.subsubtopics.length > 0) {
          newSub[`${subj.id}::${t.id}::${st.id}`] = true;
        }
      }
    }
    setExpandedCatalogTopics(newTop);
    setExpandedCatalogSubtopics(newSub);
  };

  const collapseAllCatalogForSubject = (subj: QuestionBankSubject) => {
    const newTop = { ...expandedCatalogTopics };
    const newSub = { ...expandedCatalogSubtopics };
    for (const t of subj.topics || []) {
      newTop[`${subj.id}::${t.id}`] = false;
      for (const st of t.subtopics || []) {
        if (st.subsubtopics && st.subsubtopics.length > 0) {
          newSub[`${subj.id}::${t.id}::${st.id}`] = false;
        }
      }
    }
    setExpandedCatalogTopics(newTop);
    setExpandedCatalogSubtopics(newSub);
  };

  const handleAddTopicInline = (subjectId: string) => {
    const trimmed = newTopicInput.trim();
    if (!trimmed) return;
    const targetSubject = subjects.find((s) => s.id === subjectId);
    if (!targetSubject) return;

    const exists = targetSubject.topics.some((t) => {
      const rootName = t.name.split(/ > |: /)[0]?.trim().toLowerCase();
      return rootName === trimmed.toLowerCase();
    });

    if (exists) {
      setError(`O tópico "${trimmed}" já existe nesta matéria.`);
      return;
    }

    setSubjects((current) =>
      current.map((s) =>
        s.id === subjectId
          ? {
              ...s,
              source: s.source === 'QUESTION_BANK' ? 'MIXED' : s.source,
              topics: [...s.topics, { name: trimmed, definition: `${s.name} • ${trimmed}`, source: 'MANUAL' }],
            }
          : s
      )
    );

    setNewTopicInput('');
    setAddingTopicSubjectId(null);
    setError(null);
    setExpandedSubjects((prev) => ({ ...prev, [subjectId]: true }));
    setExpandedTopics((prev) => ({ ...prev, [`${subjectId}::${trimmed}`]: true }));
  };

  const handleAddSubtopicInline = (subjectId: string, topicName: string) => {
    const trimmed = newSubtopicInput.trim();
    if (!trimmed) return;
    const targetSubject = subjects.find((s) => s.id === subjectId);
    if (!targetSubject) return;

    const newFullName = `${topicName} > ${trimmed}`;
    const exists = targetSubject.topics.some((t) => {
      const parts = t.name.split(/ > |: /).map((p) => p.trim());
      return parts[0]?.toLowerCase() === topicName.toLowerCase() && parts[1]?.toLowerCase() === trimmed.toLowerCase();
    });

    if (exists) {
      setError(`O subtópico "${trimmed}" já existe dentro de ${topicName}.`);
      return;
    }

    setSubjects((current) =>
      current.map((s) => {
        if (s.id !== subjectId) return s;
        const filtered = s.topics.filter((t) => t.name !== topicName);
        return {
          ...s,
          source: s.source === 'QUESTION_BANK' ? 'MIXED' : s.source,
          topics: [...filtered, { name: newFullName, definition: `${s.name} • ${newFullName}`, source: 'MANUAL' }],
        };
      })
    );

    setNewSubtopicInput('');
    setAddingSubtopicKey(null);
    setError(null);
    setExpandedTopics((prev) => ({ ...prev, [`${subjectId}::${topicName}`]: true }));
    setExpandedSubtopics((prev) => ({ ...prev, [`${subjectId}::${topicName}::${trimmed}`]: true }));
  };

  const handleAddSubsubtopicInline = (subjectId: string, topicName: string, subtopicName: string) => {
    const trimmed = newSubsubtopicInput.trim();
    if (!trimmed) return;
    const targetSubject = subjects.find((s) => s.id === subjectId);
    if (!targetSubject) return;

    const newFullName = `${topicName} > ${subtopicName} > ${trimmed}`;
    const exists = targetSubject.topics.some((t) => {
      const parts = t.name.split(/ > |: /).map((p) => p.trim());
      return (
        parts[0]?.toLowerCase() === topicName.toLowerCase() &&
        parts[1]?.toLowerCase() === subtopicName.toLowerCase() &&
        parts[2]?.toLowerCase() === trimmed.toLowerCase()
      );
    });

    if (exists) {
      setError(`O subsubtópico "${trimmed}" já existe dentro de ${subtopicName}.`);
      return;
    }

    setSubjects((current) =>
      current.map((s) => {
        if (s.id !== subjectId) return s;
        const parentName = `${topicName} > ${subtopicName}`;
        const filtered = s.topics.filter((t) => t.name !== parentName && t.name !== topicName);
        return {
          ...s,
          source: s.source === 'QUESTION_BANK' ? 'MIXED' : s.source,
          topics: [...filtered, { name: newFullName, definition: `${s.name} • ${newFullName}`, source: 'MANUAL' }],
        };
      })
    );

    setNewSubsubtopicInput('');
    setAddingSubsubtopicKey(null);
    setError(null);
    setExpandedSubtopics((prev) => ({ ...prev, [`${subjectId}::${topicName}::${subtopicName}`]: true }));
  };

  const handleRemoveNode = (
    subjectId: string,
    level: 'topic' | 'subtopic' | 'subsubtopic',
    path: { topicName: string; subtopicName?: string; subsubtopicName?: string }
  ) => {
    setSubjects((current) =>
      current.map((s) => {
        if (s.id !== subjectId) return s;

        let remaining = s.topics;
        if (level === 'subsubtopic' && path.subtopicName && path.subsubtopicName) {
          remaining = s.topics.filter((t) => {
            const parts = t.name.split(/ > |: /).map((p) => p.trim().toLowerCase());
            const match =
              parts[0] === path.topicName.toLowerCase() &&
              parts[1] === path.subtopicName!.toLowerCase() &&
              parts[2] === path.subsubtopicName!.toLowerCase();
            return !match;
          });
        } else if (level === 'subtopic' && path.subtopicName) {
          remaining = s.topics.filter((t) => {
            const parts = t.name.split(/ > |: /).map((p) => p.trim().toLowerCase());
            const match =
              parts[0] === path.topicName.toLowerCase() &&
              parts[1] === path.subtopicName!.toLowerCase();
            return !match;
          });
        } else if (level === 'topic') {
          remaining = s.topics.filter((t) => {
            const parts = t.name.split(/ > |: /).map((p) => p.trim().toLowerCase());
            const match = parts[0] === path.topicName.toLowerCase();
            return !match;
          });
        }

        return {
          ...s,
          topics: remaining,
        };
      })
    );
  };

  const continueStep = () => {
    setError(null);

    if (step === 1) {
      if (!name.trim()) {
        setError('Dê um nome para o seu Monitor de IA antes de continuar.');
        return;
      }
      setStep(2);
      return;
    }

    if (step === 2) {
      setStep(3);
      return;
    }

    if (step === 3) {
      // O acervo é opcional; quando usado, seus tópicos entram na árvore local.
      syncCatalogToSubjects();
      setStep(4);
      return;
    }

    if (step === 4) {
      if (subjects.length === 0) {
        setError('Adicione ou selecione pelo menos uma matéria para o monitor.');
        return;
      }
      setStep(5);
      return;
    }

    if (step === 5) {
      if (totalTopics === 0) {
        setError('Adicione pelo menos um detalhamento ou importe tópicos para o monitor.');
        return;
      }
      saveDraft();
    }
  };

  const saveDraft = async () => {
    setIsSaving(true);
    setError(null);
    try {
      const questionBankSelections = buildQuestionBankSelections({
        catalogSubjects,
        selectedCatalogSubtopics,
        selectedExamProfiles,
        examProfilesList,
      });

      console.debug('[TeacherMonitorCreationModal] Rascunho pronto para envio', {
        name: name.trim(),
        subjectCount: subjects.length,
        topicCount: subjects.reduce((total, subject) => total + subject.topics.length, 0),
        subjects,
        questionBankSelections: questionBankSelections,
      });

      if (subjects.length === 0 || subjects.some((subject) => subject.topics.length === 0)) {
        setError('Adicione pelo menos um tópico em cada matéria antes de salvar o monitor.');
        return;
      }

      if (isEditMonitorMode && existingMonitor) {
        const remainingSubjectIds = new Set(subjects.map((subject) => subject.id));
        const removedSubject = existingMonitor.subjects.some((subject) => !remainingSubjectIds.has(subject.id));
        const remainingPaths = new Map(subjects.map((subject) => [subject.id, new Set(subject.topics.map((topic) => normalizeDraftName(topic.name)))]));
        const removedTopic = existingMonitor.subjects.some((subject) => subject.topicRefs.some((topic) => {
          const paths = remainingPaths.get(subject.id);
          const oldPaths = [topic.name, ...topic.subtopics.flatMap((subtopic) => subtopic.subsubtopics.length
            ? subtopic.subsubtopics.map((subsubtopic) => `${topic.name} > ${subtopic.name} > ${subsubtopic.name}`)
            : [`${topic.name} > ${subtopic.name}`])];
          return oldPaths.some((path) => paths && !paths.has(normalizeDraftName(path)));
        }));
        if ((removedSubject || removedTopic) && !window.confirm('Remover matérias ou tópicos também remove questões e flashcards associados. Deseja continuar?')) {
          setIsSaving(false);
          return;
        }
      }

      await onCreated({
        name: name.trim(),
        description: description.trim(),
        subjects: subjects.map((subject) => ({
          id: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(subject.id) ? subject.id : undefined,
          name: subject.name,
          topics: subject.topics.map((topic) => ({
            name: topic.name,
            definition: topic.definition,
          })),
        })),
        questionBankSelections,
        totalSelectedQuestions: totalSelectedQuestionsCount,
      });
      resetAndClose();
    } catch (creationError) {
      setError(creationError instanceof Error ? creationError.message : 'Não foi possível salvar o Monitor de IA.');
    } finally {
      setIsSaving(false);
    }
  };

  const activeCatalogProfileIds = useMemo(
    () => subjectCategoryFilter === 'Todas' ? selectedExamProfiles : [subjectCategoryFilter],
    [selectedExamProfiles, subjectCategoryFilter]
  );
  const profileScopedCatalogSubjects = useMemo(
    () => filterQuestionBankCatalogByProfiles(catalogSubjects, activeCatalogProfileIds),
    [catalogSubjects, activeCatalogProfileIds]
  );

  // Contagem de nós folha selecionados que estão visíveis no filtro atual.
  const totalSelectedSubtopicsCount = useMemo(() => {
    const visibleLeafIds = new Set<string>();
    for (const subject of profileScopedCatalogSubjects) {
      for (const topic of subject.topics) {
        for (const subtopic of topic.subtopics) {
          const leaves = subtopic.subsubtopics?.length ? subtopic.subsubtopics : [subtopic];
          for (const leaf of leaves) visibleLeafIds.add(leaf.id);
        }
      }
    }
    return Object.values(selectedCatalogSubtopics).reduce(
      (count, ids) => count + ids.filter((id) => visibleLeafIds.has(id)).length,
      0
    );
  }, [profileScopedCatalogSubjects, selectedCatalogSubtopics]);

  // Calcula o número de questões selecionadas em uma matéria do catálogo de acordo com os nós marcados
  const getSubjectSelectedQuestionsCount = (catalogSubject: QuestionBankSubject) => {
    const selectedIds = selectedCatalogSubtopics[catalogSubject.id] || [];
    if (selectedIds.length === 0 || !catalogSubject.topics) return 0;
    let total = 0;
    for (const topic of catalogSubject.topics) {
      if (!topic.subtopics) continue;
      for (const subtopic of topic.subtopics) {
        if (subtopic.subsubtopics && subtopic.subsubtopics.length > 0) {
          for (const sst of subtopic.subsubtopics) {
            if (selectedIds.includes(sst.id)) {
              total += getQuestionCountForProfiles(sst, activeCatalogProfileIds);
            }
          }
        } else {
          if (selectedIds.includes(subtopic.id)) {
            total += getQuestionCountForProfiles(subtopic, activeCatalogProfileIds);
          }
        }
      }
    }
    return total;
  };

  const getTopicSelectedQuestionsCount = (subjectId: string, topic: QuestionBankTopic) => {
    const selectedIds = selectedCatalogSubtopics[subjectId] || [];
    if (selectedIds.length === 0 || !topic.subtopics) return 0;
    let total = 0;
    for (const subtopic of topic.subtopics) {
      if (subtopic.subsubtopics && subtopic.subsubtopics.length > 0) {
        for (const sst of subtopic.subsubtopics) {
          if (selectedIds.includes(sst.id)) {
            total += getQuestionCountForProfiles(sst, activeCatalogProfileIds);
          }
        }
      } else {
        if (selectedIds.includes(subtopic.id)) {
          total += getQuestionCountForProfiles(subtopic, activeCatalogProfileIds);
        }
      }
    }
    return total;
  };

  const getSubtopicSelectedQuestionsCount = (subjectId: string, subtopic: QuestionBankSubtopic) => {
    const selectedIds = selectedCatalogSubtopics[subjectId] || [];
    if (selectedIds.length === 0) return 0;
    if (subtopic.subsubtopics && subtopic.subsubtopics.length > 0) {
      return subtopic.subsubtopics
        .filter((sst) => selectedIds.includes(sst.id))
        .reduce((sum, sst) => sum + getQuestionCountForProfiles(sst, activeCatalogProfileIds), 0);
    }
    return selectedIds.includes(subtopic.id) ? getQuestionCountForProfiles(subtopic, activeCatalogProfileIds) : 0;
  };

  // Total de questões selecionadas em todo o catálogo
  const totalSelectedQuestionsCount = useMemo(() => {
    return catalogSubjects.reduce((total, subject) => {
      const selectedIds = new Set(selectedCatalogSubtopics[subject.id] || []);
      return total + subject.topics.reduce((topicTotal, topic) => topicTotal + topic.subtopics.reduce((subtopicTotal, subtopic) => {
        const leaves = subtopic.subsubtopics?.length ? subtopic.subsubtopics : [subtopic];
        return subtopicTotal + leaves.reduce((leafTotal, leaf) => (
          selectedIds.has(leaf.id) ? leafTotal + getQuestionCountForProfiles(leaf, selectedExamProfiles) : leafTotal
        ), 0);
      }, 0), 0);
    }, 0);
  }, [catalogSubjects, selectedCatalogSubtopics, selectedExamProfiles]);

  // Total de questões disponíveis em todo o catálogo real carregado
  const totalAvailableQuestionsCount = useMemo(() => {
    return catalogSubjects.reduce((acc, subject) => {
      return (
        acc +
        (subject.topics || []).reduce(
          (topAcc, topic) =>
            topAcc +
            (topic.subtopics || []).reduce(
              (subAcc, sub) =>
                subAcc +
                (sub.subsubtopics?.length
                  ? sub.subsubtopics.reduce((sstAcc, sst) => sstAcc + sst.questionCount, 0)
                  : sub.questionCount),
              0
            ),
          0
        )
      );
    }, 0);
  }, [catalogSubjects]);

  // Estrutura hierárquica completa em 4 níveis (Matéria -> Tópico -> Subtópico -> Subsubtópico quando houver)
  const monitorTreeStructure = useMemo(() => {
    type TreeSubsubtopic = { id: string; name: string };
    type TreeSubtopic = { id: string; name: string; subsubtopics: TreeSubsubtopic[] };
    type TreeTopic = { id: string; name: string; subtopics: TreeSubtopic[] };
    type TreeSubject = { id: string; name: string; topics: TreeTopic[] };

    const result: TreeSubject[] = [];

    // Matérias a considerar:
    // 1. Matérias do rascunho `subjects` se já preenchidas
    // 2. Ou seleção em tempo real no banco de questões (etapa <= 3)
    const activeSubjectsList = subjects.length > 0
      ? subjects
      : catalogSubjects
          .filter((catSubj) => {
            const selectedIds = selectedCatalogSubtopics[catSubj.id] || [];
            return selectedIds.length > 0 || selectedCatalogSubjects.includes(catSubj.id);
          })
          .map((catSubj) => ({
            id: `catalog-subject-${catSubj.id}`,
            name: catSubj.name,
            topics: [] as Array<{ name: string; definition: string }>,
          }));

    for (const subj of activeSubjectsList) {
      const catSubj = catalogSubjects.find(
        (c) => c.name.trim().toLowerCase() === subj.name.trim().toLowerCase()
      );

      const topicMap = new Map<string, {
        id: string;
        name: string;
        subtopicMap: Map<string, {
          id: string;
          name: string;
          subsubtopics: TreeSubsubtopic[];
        }>;
      }>();

      // 1. Extração fiel da hierarquia a partir do catálogo oficial
      if (catSubj && catSubj.topics) {
        const selectedIds = selectedCatalogSubtopics[catSubj.id] || [];

        for (const t of catSubj.topics) {
          if (!t.subtopics) continue;

          for (const st of t.subtopics) {
            if (st.subsubtopics && st.subsubtopics.length > 0) {
              for (const sst of st.subsubtopics) {
                const isSelectedInCatalog = selectedIds.includes(sst.id);
                const isPresentInDraft = subj.topics.some(
                  (top) =>
                    top.name === `${t.name} > ${st.name} > ${sst.name}` ||
                    top.name.includes(sst.name) ||
                    top.definition?.includes(sst.name)
                );

                if (isSelectedInCatalog || isPresentInDraft) {
                  if (!topicMap.has(t.name)) {
                    topicMap.set(t.name, { id: t.id, name: t.name, subtopicMap: new Map() });
                  }
                  const topNode = topicMap.get(t.name)!;

                  if (!topNode.subtopicMap.has(st.name)) {
                    topNode.subtopicMap.set(st.name, { id: st.id, name: st.name, subsubtopics: [] });
                  }
                  const subNode = topNode.subtopicMap.get(st.name)!;
                  if (!subNode.subsubtopics.some((item) => item.name === sst.name)) {
                    subNode.subsubtopics.push({ id: sst.id, name: sst.name });
                  }
                }
              }
            } else {
              const isSelectedInCatalog = selectedIds.includes(st.id);
              const isPresentInDraft = subj.topics.some(
                (top) =>
                  top.name === `${t.name} > ${st.name}` ||
                  top.name.includes(st.name) ||
                  top.definition?.includes(st.name)
              );

              if (isSelectedInCatalog || isPresentInDraft) {
                if (!topicMap.has(t.name)) {
                  topicMap.set(t.name, { id: t.id, name: t.name, subtopicMap: new Map() });
                }
                const topNode = topicMap.get(t.name)!;

                if (!topNode.subtopicMap.has(st.name)) {
                  topNode.subtopicMap.set(st.name, { id: st.id, name: st.name, subsubtopics: [] });
                }
              }
            }
          }
        }
      }

      // 2. Processa tópicos manuais ou customizados que não vieram diretamente do catálogo
      for (const draftTopic of subj.topics) {
        let isAlreadyMapped = false;
        for (const tNode of topicMap.values()) {
          for (const stNode of tNode.subtopicMap.values()) {
            if (draftTopic.name.includes(stNode.name)) {
              isAlreadyMapped = true;
              break;
            }
            for (const sstNode of stNode.subsubtopics) {
              if (draftTopic.name.includes(sstNode.name)) {
                isAlreadyMapped = true;
                break;
              }
            }
          }
          if (isAlreadyMapped) break;
        }

        if (!isAlreadyMapped) {
          const separator = draftTopic.name.includes(' > ') ? ' > ' : draftTopic.name.includes(': ') ? ': ' : null;
          if (separator) {
            const parts = draftTopic.name.split(separator).map((p) => p.trim()).filter(Boolean);
            if (parts.length >= 3) {
              const [tName, stName, ...rest] = parts;
              const sstName = rest.join(' - ');
              if (!topicMap.has(tName)) topicMap.set(tName, { id: tName, name: tName, subtopicMap: new Map() });
              const topNode = topicMap.get(tName)!;
              if (!topNode.subtopicMap.has(stName)) topNode.subtopicMap.set(stName, { id: stName, name: stName, subsubtopics: [] });
              const subNode = topNode.subtopicMap.get(stName)!;
              if (!subNode.subsubtopics.some((item) => item.name === sstName)) {
                subNode.subsubtopics.push({ id: `${stName}-${sstName}`, name: sstName });
              }
            } else if (parts.length === 2) {
              const [tName, stName] = parts;
              if (!topicMap.has(tName)) topicMap.set(tName, { id: tName, name: tName, subtopicMap: new Map() });
              const topNode = topicMap.get(tName)!;
              if (!topNode.subtopicMap.has(stName)) topNode.subtopicMap.set(stName, { id: stName, name: stName, subsubtopics: [] });
            } else {
              const tName = parts[0] || draftTopic.name;
              if (!topicMap.has(tName)) topicMap.set(tName, { id: tName, name: tName, subtopicMap: new Map() });
            }
          } else {
            const tName = draftTopic.name.trim();
            if (!topicMap.has(tName)) topicMap.set(tName, { id: tName, name: tName, subtopicMap: new Map() });
          }
        }
      }

      const treeTopics: TreeTopic[] = Array.from(topicMap.values()).map((top) => ({
        id: top.id,
        name: top.name,
        subtopics: Array.from(top.subtopicMap.values()).map((sub) => ({
          id: sub.id,
          name: sub.name,
          subsubtopics: sub.subsubtopics,
        })),
      }));

      result.push({
        id: subj.id,
        name: subj.name,
        topics: treeTopics,
      });
    }

    return result;
  }, [subjects, catalogSubjects, selectedCatalogSubtopics, selectedCatalogSubjects]);

  // Filtro de Perfis de Prova por Categoria e Busca
  const filteredExamProfiles = useMemo(() => {
    return examProfilesList.filter((profile) => {
      const matchCategory =
        examCategoryFilter === 'Todas' || profile.category === examCategoryFilter;
      const query = examSearch.toLowerCase().trim();
      const matchQuery =
        !query ||
        profile.name.toLowerCase().includes(query) ||
        profile.description.toLowerCase().includes(query) ||
        profile.badge.toLowerCase().includes(query);
      return matchCategory && matchQuery;
    });
  }, [examProfilesList, examCategoryFilter, examSearch]);

  // Filtro de Matérias do Catálogo pelos Perfis Selecionados na Etapa Anterior e Busca
  const filteredCatalogSubjects = useMemo(() => {
    return profileScopedCatalogSubjects.filter((subject) => {
      const query = catalogSearch.toLowerCase().trim();
      const matchQuery =
        !query ||
        subject.name.toLowerCase().includes(query) ||
        (subject.topics || []).some(
          (t) =>
            t.name.toLowerCase().includes(query) ||
            (t.subtopics || []).some(
              (st) =>
                st.name.toLowerCase().includes(query) ||
                (st.subsubtopics || []).some((sst) => sst.name.toLowerCase().includes(query))
            )
        );

      return matchQuery;
    });
  }, [profileScopedCatalogSubjects, catalogSearch]);

  // Matéria ativa no painel de detalhe do Banco de Questões
  const activeSubject = useMemo(() => {
    if (!filteredCatalogSubjects.length) return null;
    const found = filteredCatalogSubjects.find((s) => s.id === activeCatalogSubjectId);
    if (found) return found;
    return filteredCatalogSubjects[0] || null;
  }, [activeCatalogSubjectId, filteredCatalogSubjects]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-[#120D0A]/75 p-3 backdrop-blur-md sm:p-5"
      role="dialog"
      aria-modal="true"
    >
      <div className="flex max-h-[94vh] w-full max-w-6xl flex-col overflow-hidden rounded-[24px] border border-[#4D3B2F] bg-[#241B15] text-[#F5F1E8] shadow-[0_32px_72px_-16px_rgba(10,6,3,0.78)]">
        {/* Top Header */}
        <div className="flex items-center justify-between border-b border-[#3E2F25] bg-[#1C1510] px-5 py-4 text-[#F5F1E8] sm:px-7">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-emerald-300">
              {isEditMonitorMode ? 'Editar monitor' : 'Novo produto'}
            </p>
            <h2 className="mt-1 font-heading text-lg font-extrabold uppercase tracking-wide text-[#F5F1E8]">
              {isEditMonitorMode ? 'Editar estrutura do Monitor de IA' : 'Estruture seu Monitor de IA'}
            </h2>
          </div>
          <button
            type="button"
            onClick={resetAndClose}
            className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl border border-[#4D3B2F] bg-[#32261E] text-[#D2C2AE] transition-all hover:bg-[#47362A] hover:text-white"
            title="Fechar"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className={`grid min-h-0 flex-1 ${step >= 4 ? 'grid-cols-1' : 'lg:grid-cols-[minmax(0,1fr)_340px]'}`}>
          <section className="min-h-0 overflow-y-auto px-5 py-6 sm:px-7">
            {!isCreationStarted ? (
              <div className="mx-auto max-w-2xl space-y-7 py-2">
                <div>
                  <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-2xl border border-emerald-400/30 bg-emerald-500/15 text-emerald-300">
                    <Lightbulb className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <p className="text-xs font-semibold uppercase tracking-[0.16em] text-emerald-300">Antes de começar</p>
                  <h3 className="mt-2 font-heading text-2xl font-bold text-[#F5F1E8] sm:text-3xl">
                    Um monitor especialista gera um produto melhor.
                  </h3>
                  <p className="mt-3 max-w-xl text-sm leading-6 text-[#D2C2AE]">
                    Escolha um recorte claro para que o aluno saiba exatamente o que vai aprender e a IA responda com mais profundidade e alinhamento com provas reais.
                  </p>
                </div>

                <div className="rounded-2xl border border-[#4D3B2F] bg-[#32261E] px-4">
                  <div className="flex gap-4 py-4">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#2E5B37] text-xs font-bold text-white">01</span>
                    <div>
                      <h4 className="text-sm font-bold text-[#F5F1E8]">Selecione os Perfis de Prova &amp; Bancas</h4>
                      <p className="mt-1 text-sm leading-6 text-[#D2C2AE]">Escolha bancas e exames como ENEM, FGV, CEBRASPE, FUVEST, ITA, OAB ou ENARE.</p>
                    </div>
                  </div>
                  <div className="flex gap-4 border-t border-[#4D3B2F] py-4">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#2E5B37] text-xs font-bold text-white">02</span>
                    <div>
                      <h4 className="text-sm font-bold text-[#F5F1E8]">Selecione Matérias &amp; Tópicos do Banco</h4>
                      <p className="mt-1 text-sm leading-6 text-[#D2C2AE]">Navegue de forma limpa pelas matérias e marque os tópicos e detalhamentos oficiais.</p>
                    </div>
                  </div>
                  <div className="flex gap-4 border-t border-[#4D3B2F] py-4">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#2E5B37] text-xs font-bold text-white">03</span>
                    <div>
                      <h4 className="text-sm font-bold text-[#F5F1E8]">Personalize e revise a árvore</h4>
                      <p className="mt-1 text-sm leading-6 text-[#D2C2AE]">Adicione conteúdos complementares e revise tudo antes de publicar.</p>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <label className="flex cursor-pointer select-none items-center gap-3 text-sm text-[#E6D9C6]">
                    <input
                      type="checkbox"
                      checked={hasReviewedRecommendations}
                      onChange={(event) => setHasReviewedRecommendations(event.target.checked)}
                      className="h-4 w-4 rounded border-[#6A5243] bg-[#1C1510] text-[#2E5B37] focus:ring-[#6BB57F]"
                    />
                    <span>Entendi a importância de escolher um tema específico</span>
                  </label>
                  <button
                    type="button"
                    disabled={!hasReviewedRecommendations}
                    onClick={() => {
                      setIsCreationStarted(true);
                      setStep(1);
                    }}
                    className={`inline-flex h-11 cursor-pointer items-center justify-center rounded-xl px-5 text-sm font-semibold transition ${
                      hasReviewedRecommendations
                        ? 'bg-[#2E5B37] text-white shadow-xs hover:bg-[#3A7045]'
                        : 'cursor-not-allowed border border-[#4D3B2F] bg-[#32261E] text-[#9A8472]'
                    }`}
                  >
                    Começar estruturação
                  </button>
                </div>
              </div>
            ) : null}

            {isCreationStarted ? (
              <>
                {/* Stepper Progress Bar (5 Passos por Fases) */}
                <div className="mb-6 flex items-center gap-1.5 overflow-x-auto rounded-2xl border border-[#3E2F25] bg-[#1C1510] px-3 py-2.5">
                  {steps.map((label, index) => {
                    const position = index + 1;
                    const isCurrent = position === step;
                    const isComplete = position < step;
                    return (
                      <React.Fragment key={label}>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <span
                            className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-bold transition-all ${
                              isCurrent
                                ? 'bg-[#47362A] text-[#F5F1E8] ring-2 ring-[#6BB57F]/60'
                                : isComplete
                                  ? 'bg-[#2E5B37] text-white shadow-xs'
                                  : 'bg-[#32261E] text-[#9A8472]'
                            }`}
                          >
                            {isComplete ? <Check className="h-3 w-3 stroke-[3px]" /> : position}
                          </span>
                          <span
                            className={`whitespace-nowrap text-xs ${
                              isCurrent ? 'font-bold text-[#F5F1E8]' : isComplete ? 'font-semibold text-emerald-300' : 'font-medium text-[#9A8472]'
                            }`}
                          >
                            {label}
                          </span>
                        </div>
                        {position < steps.length ? (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#6A5243]" aria-hidden="true" />
                        ) : null}
                      </React.Fragment>
                    );
                  })}
                </div>

                {/* FASE 1: ESCOPO GERAL */}
                {step === 1 ? (
                  <div className="max-w-xl space-y-6">
                    <div>
                      <h3 className="font-heading text-2xl font-bold text-[#F5F1E8]">Qual é o escopo geral?</h3>
                      <p className="mt-2 text-sm leading-6 text-[#D2C2AE]">
                        Comece definindo o nome e a proposta do seu Monitor de IA. Nas próximas etapas você selecionará as bancas e as matérias do banco de questões.
                      </p>
                    </div>
                    <label className="block">
                      <span className="text-sm font-semibold text-[#E6D9C6]">Nome do Monitor de IA</span>
                      <input
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        placeholder="Ex.: Monitor de Física & Matemática — ENEM & Vestibulares"
                        className="mt-2 h-12 w-full rounded-xl border border-[#4D3B2F] bg-[#1C1510] px-3.5 text-sm text-[#F5F1E8] placeholder:text-[#9A8472] outline-none transition focus:border-[#6BB57F] focus:ring-2 focus:ring-[#2E5B37]/40"
                        autoFocus
                      />
                    </label>
                    <label className="block">
                      <span className="text-sm font-semibold text-[#E6D9C6]">
                        Descrição curta <span className="font-normal text-[#9A8472]">(opcional)</span>
                      </span>
                      <textarea
                        value={description}
                        onChange={(event) => setDescription(event.target.value)}
                        placeholder="Ex.: Preparação direcionada com teoria aplicada, resolução de questões oficiais e banco de desafios diários."
                        className="mt-2 min-h-28 w-full resize-y rounded-xl border border-[#4D3B2F] bg-[#1C1510] p-3.5 text-sm text-[#F5F1E8] placeholder:text-[#9A8472] outline-none transition focus:border-[#6BB57F] focus:ring-2 focus:ring-[#2E5B37]/40"
                      />
                    </label>
                  </div>
                ) : null}

                {/* FASE 2: PERFIS DE PROVA & BANCAS (Fase Isolada com Filtros e Busca) */}
                {step === 2 ? (
                  <div className="max-w-3xl space-y-5">
                    <div>
                      <div className="mb-2 inline-flex items-center space-x-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-3 py-1 text-xs font-bold text-emerald-300">
                        <Database className="h-3.5 w-3.5" />
                        <span>Fase 1 de Conteúdo • Perfis de Prova &amp; Bancas</span>
                      </div>
                      <h3 className="font-heading text-2xl font-bold text-[#F5F1E8]">
                        Selecione as Bancas e Perfis de Questões
                      </h3>
                      <p className="mt-1.5 text-sm leading-6 text-[#D2C2AE]">
                        Escolha as bancas examinadoras e perfis de prova que alimentarão as questões do seu monitor. Você pode selecionar múltiplos perfis.
                      </p>
                    </div>

                    {/* Filtros de Categoria (se houver mais de uma) e Barra de Busca */}
                    {(availableExamCategories.length > 1 || examProfilesList.length > 2) && (
                      <div className="flex flex-col gap-3 border-y border-[#3E2F25] py-3 sm:flex-row sm:items-center sm:justify-between">
                        {/* Abas de Categorias */}
                        {availableExamCategories.length > 1 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {availableExamCategories.map((cat) => (
                              <button
                                key={cat}
                                type="button"
                                onClick={() => setExamCategoryFilter(cat)}
                                className={`cursor-pointer whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                                  examCategoryFilter === cat
                                    ? 'bg-[#47362A] text-[#F5F1E8] ring-1 ring-[#6A5243]'
                                    : 'bg-[#32261E] text-[#D2C2AE] hover:bg-[#3E2F25]'
                                }`}
                              >
                                {cat}
                              </button>
                            ))}
                          </div>
                        )}

                        {/* Busca */}
                        {examProfilesList.length > 2 && (
                          <div className="relative min-w-[220px]">
                            <Search className="absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[#9A8472]" />
                            <input
                              type="text"
                              placeholder="Buscar banca ou perfil..."
                              value={examSearch}
                              onChange={(e) => setExamSearch(e.target.value)}
                              className="w-full rounded-xl border border-[#4D3B2F] bg-[#1C1510] py-2 pr-3 pl-8 text-xs text-[#F5F1E8] placeholder:text-[#9A8472] focus:border-[#6BB57F] focus:outline-none"
                            />
                          </div>
                        )}
                      </div>
                    )}

                    {/* Contador de Seleção */}
                    <div className="flex items-center justify-between rounded-xl border border-[#4D3B2F] bg-[#32261E] px-3.5 py-2.5 text-xs font-semibold text-[#E6D9C6]">
                      <span>
                        {selectedExamProfiles.length} perfil de prova selecionado
                      </span>
                      {selectedExamProfiles.length > 0 && (
                        <span className="text-[11px] font-bold text-emerald-300">
                          ✓ Integrado com o banco oficial
                        </span>
                      )}
                    </div>

                    {/* Grid de Cards de Bancas */}
                    {isLoadingCatalog ? (
                      <div className="flex flex-col items-center justify-center p-12 text-[#D2C2AE]">
                        <Loader2 className="mb-2 h-8 w-8 animate-spin text-emerald-400" />
                        <p className="text-xs font-semibold">Carregando bancas e questões do banco oficial...</p>
                      </div>
                    ) : catalogLoadError ? (
                      <div role="alert" className="rounded-2xl border border-amber-500/40 bg-amber-500/15 p-8 text-center text-amber-200">
                        <p className="text-sm font-semibold">{catalogLoadError}</p>
                      </div>
                    ) : filteredExamProfiles.length === 0 ? (
                      <div className="rounded-2xl border border-[#4D3B2F] bg-[#32261E] p-8 text-center text-[#D2C2AE]">
                        <p className="text-sm font-semibold">Nenhuma banca encontrada com os filtros selecionados.</p>
                      </div>
                    ) : (
                      <div className="grid max-h-[460px] grid-cols-1 gap-3 overflow-y-auto pr-1 sm:grid-cols-2">
                        {filteredExamProfiles.map((profile) => {
                          const isSelected = selectedExamProfiles.includes(profile.id);
                          return (
                            <label
                              key={profile.id}
                              className={`flex cursor-pointer items-start gap-3.5 rounded-2xl border p-4 transition-all ${
                                isSelected
                                  ? 'border-[#6BB57F] bg-[#3A2D23] ring-1 ring-[#6BB57F]/40'
                                  : 'border-[#4D3B2F] bg-[#32261E] hover:border-[#6A5243] hover:bg-[#3A2D23]'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleExamProfile(profile.id)}
                                className="mt-1 h-4 w-4 cursor-pointer rounded border-[#6A5243] bg-[#1C1510] text-[#2E5B37] focus:ring-[#6BB57F]"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center justify-between gap-1">
                                  <span className="text-sm font-bold text-[#F5F1E8]">{profile.name}</span>
                                  <span className="rounded border border-emerald-400/30 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-extrabold uppercase text-emerald-300">
                                    {profile.badge}
                                  </span>
                                </div>
                                <p className="mt-1 text-xs leading-relaxed text-[#D2C2AE]">
                                  {profile.description}
                                </p>
                                <div className="mt-3 flex items-center justify-between gap-2">
                                  <span className="rounded-lg border border-emerald-400/25 bg-emerald-500/12 px-2.5 py-1 text-xs font-bold text-emerald-300">
                                    {profile.questionCount.toLocaleString('pt-BR')} questões no banco
                                  </span>
                                  <span className="text-[11px] font-medium text-[#9A8472]">
                                    {profile.category}
                                  </span>
                                </div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    )}

                    {/* Aviso informativo */}
                    <div className="flex items-start gap-2.5 rounded-xl border border-emerald-400/25 bg-emerald-500/10 p-3.5 text-xs text-emerald-200">
                      <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-emerald-300" />
                      <p className="leading-5">
                        <span className="font-bold text-emerald-100">Banco em tempo real:</span> As opções acima refletem diretamente as questões indexadas na plataforma. Conforme novas provas forem adicionadas ao sistema, elas ficarão disponíveis automaticamente nesta etapa.
                      </p>
                    </div>
                  </div>
                ) : null}

                {/* FASE 3: BANCO DE QUESTÕES (Layout Master-Detail: Matéria Ativa à Esquerda, Tópicos à Direita) */}
                {step === 3 ? (
                  <div className="max-w-4xl space-y-4">
                    <div>
                      <div className="mb-1.5 inline-flex items-center space-x-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-3 py-1 text-xs font-bold text-emerald-300">
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>Fase 3 • Acervo de Questões Pré-Salvas</span>
                      </div>
                      <h3 className="font-heading text-2xl font-bold text-[#F5F1E8]">
                        Aproveite nosso Banco de Questões
                      </h3>
                      <p className="text-sm leading-6 text-[#D2C2AE]">
                        Disponibilizamos uma ampla seleção de matérias e tópicos com questões oficiais já cadastradas para você aproveitar e agilizar o lançamento do seu monitor. Esta etapa serve para você explorar e selecionar os conteúdos pré-salvos — em breve, você também poderá personalizar totalmente e fazer upload dos seus próprios bancos de questões.
                      </p>
                    </div>

                    {/* Barra Superior: Filtro pelos Perfis Selecionados na Fase Anterior e Busca */}
                    <div className="flex flex-col gap-2.5 border-y border-[#3E2F25] py-2.5 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {availableProfileFilterOptions.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setSubjectCategoryFilter(opt.id)}
                            className={`cursor-pointer whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                              subjectCategoryFilter === opt.id
                                ? 'bg-[#47362A] text-[#F5F1E8] ring-1 ring-[#6A5243]'
                                : 'bg-[#32261E] text-[#D2C2AE] hover:bg-[#3E2F25]'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>

                      <div className="relative min-w-[200px]">
                        <Search className="absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[#9A8472]" />
                        <input
                          type="text"
                          placeholder="Buscar matéria ou tópico..."
                          value={catalogSearch}
                          onChange={(e) => setCatalogSearch(e.target.value)}
                          className="w-full rounded-xl border border-[#4D3B2F] bg-[#1C1510] py-2 pr-3 pl-8 text-xs text-[#F5F1E8] placeholder:text-[#9A8472] focus:border-[#6BB57F] focus:outline-none"
                        />
                      </div>
                    </div>

                    {/* Resumo consolidado de seleção */}
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#4D3B2F] bg-[#32261E] px-3.5 py-2.5 text-xs font-semibold text-[#E6D9C6]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span>
                          {selectedCatalogSubjects.length} matéria{selectedCatalogSubjects.length === 1 ? '' : 's'} • {totalSelectedSubtopicsCount} tópico{totalSelectedSubtopicsCount === 1 ? '' : 's'}
                        </span>
                        <span className="inline-flex items-center rounded-full bg-[#2E5B37] px-2.5 py-0.5 text-[11px] font-bold text-white">
                          {totalSelectedQuestionsCount.toLocaleString('pt-BR')} questões selecionadas
                        </span>
                      </div>
                      {totalSelectedSubtopicsCount > 0 && (
                        <span className="text-[11px] font-bold text-emerald-300">✓ Prontos para importar</span>
                      )}
                    </div>

                    {/* Master-Detail: Coluna de Matérias (Esquerda) + Coluna de Tópicos e Árvore da Matéria Ativa (Direita) */}
                    <div className="grid min-h-[380px] grid-cols-1 gap-3 rounded-2xl border border-[#4D3B2F] bg-[#1C1510] p-3 md:grid-cols-[260px_minmax(0,1fr)]">
                      {/* Menu de Matérias (Master) */}
                      <div className="max-h-[460px] space-y-1.5 overflow-y-auto md:border-r md:border-[#3E2F25] md:pr-3">
                        <span className="block px-2 pb-1 text-[11px] font-bold uppercase tracking-wider text-[#9A8472]">
                          Matérias Disponíveis
                        </span>
                        {filteredCatalogSubjects.map((subject) => {
                          const isSelected = selectedCatalogSubjects.includes(subject.id);
                          const isActive = activeSubject?.id === subject.id;
                          const selectedQuestions = getSubjectSelectedQuestionsCount(subject);

                          return (
                            <div
                              key={subject.id}
                              onClick={() => setActiveCatalogSubjectId(subject.id)}
                              className={`flex cursor-pointer items-center justify-between rounded-xl border p-2.5 transition-all ${
                                isActive
                                  ? 'border-[#6BB57F] bg-[#47362A]'
                                  : 'border-[#4D3B2F] bg-[#32261E] hover:bg-[#3A2D23]'
                              }`}
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={(e) => {
                                    e.stopPropagation();
                                    toggleCatalogSubject(subject);
                                  }}
                                  className="h-4 w-4 cursor-pointer rounded border-[#6A5243] bg-[#1C1510] text-[#2E5B37] focus:ring-[#6BB57F]"
                                />
                                <div className="min-w-0">
                                  <span className={`block truncate text-xs font-bold ${isActive ? 'text-[#F5F1E8]' : 'text-[#E6D9C6]'}`}>
                                    {subject.name}
                                  </span>
                                  <span className="block truncate text-[10px] text-[#9A8472]">
                                    {subject.category}
                                  </span>
                                </div>
                              </div>

                              {/* Badge de Questões da Matéria de acordo com nós selecionados */}
                              <span
                                className={`ml-1.5 shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-bold transition-all ${
                                  selectedQuestions > 0
                                    ? 'border border-emerald-400/35 bg-emerald-500/20 text-emerald-200'
                                    : 'bg-[#241B15] text-[#9A8472]'
                                }`}
                              >
                                {selectedQuestions.toLocaleString('pt-BR')} q.
                              </span>
                            </div>
                          );
                        })}
                      </div>

                      {/* Painel de Tópicos e Árvore da Matéria Ativa (Detail) */}
                      <div className="max-h-[460px] space-y-3.5 overflow-y-auto pr-1 md:pl-2">
                        {!activeSubject ? (
                          <div className="flex h-full min-h-[220px] flex-col items-center justify-center p-6 text-center text-[#9A8472]">
                            <BookOpen className="mb-2 h-8 w-8 text-[#6A5243]" />
                            {selectedExamProfiles.length === 0 ? (
                              <>
                                <p className="text-sm font-semibold text-[#E6D9C6]">O banco de questões é opcional</p>
                                <p className="mt-1 text-xs text-[#9A8472]">Selecione uma banca para importar questões ou continue para criar as matérias manualmente.</p>
                              </>
                            ) : (
                              <>
                                <p className="text-sm font-semibold text-[#E6D9C6]">Nenhuma matéria selecionada</p>
                                <p className="mt-1 text-xs text-[#9A8472]">Selecione uma matéria na lista ao lado para ver seus tópicos.</p>
                              </>
                            )}
                          </div>
                        ) : (
                          <>
                            {/* Header da Matéria Ativa */}
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#3E2F25] pb-2.5">
                              <div className="flex items-center gap-2">
                                <BookOpen className="h-4 w-4 text-emerald-400" />
                                <h4 className="text-sm font-bold text-[#F5F1E8]">{activeSubject.name}</h4>
                                <span className="text-[11px] font-normal text-[#9A8472]">
                                  ({activeSubject.category})
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-2.5">
                                <div className="flex items-center gap-1.5 text-[11px] text-[#9A8472]">
                                  <button
                                    type="button"
                                    onClick={() => expandAllCatalogForSubject(activeSubject)}
                                    className="cursor-pointer font-semibold text-emerald-300 hover:underline"
                                  >
                                    Expandir todos
                                  </button>
                                  <span>•</span>
                                  <button
                                    type="button"
                                    onClick={() => collapseAllCatalogForSubject(activeSubject)}
                                    className="cursor-pointer font-semibold text-[#D2C2AE] hover:underline"
                                  >
                                    Recolher todos
                                  </button>
                                </div>
                                <span className="text-[#4D3B2F]">|</span>
                                <button
                                  type="button"
                                  onClick={() => toggleCatalogSubject(activeSubject)}
                                  className="cursor-pointer text-xs font-bold text-emerald-300 underline hover:text-emerald-200"
                                >
                                  {(() => {
                                    const allLeafIds = getAllSubjectLeafIds(activeSubject);
                                    const selected = selectedCatalogSubtopics[activeSubject.id] || [];
                                    const allChecked = allLeafIds.length > 0 && allLeafIds.every((id) => selected.includes(id));
                                    return allChecked ? 'Desmarcar matéria' : 'Selecionar todos os tópicos';
                                  })()}
                                </button>
                              </div>
                            </div>

                            {/* Lista de Tópicos em Árvore (recolhidos por padrão) */}
                            <div className="space-y-3">
                              {(activeSubject.topics || []).map((topic) => {
                                const topicKey = `${activeSubject.id}::${topic.id}`;
                                const isCatalogTopicExpanded = !!expandedCatalogTopics[topicKey];
                                const topicLeafIds = getAllTopicLeafIds(topic);
                                const selectedInSubject = selectedCatalogSubtopics[activeSubject.id] || [];
                                const checkedTopicLeaves = topicLeafIds.filter((id) => selectedInSubject.includes(id));
                                const isTopicFullyChecked = topicLeafIds.length > 0 && checkedTopicLeaves.length === topicLeafIds.length;
                                const isTopicIndeterminate = checkedTopicLeaves.length > 0 && checkedTopicLeaves.length < topicLeafIds.length;
                                const topicSelectedQuestions = getTopicSelectedQuestionsCount(activeSubject.id, topic);

                                return (
                                  <div
                                    key={topic.id}
                                    className="overflow-hidden rounded-xl border border-[#4D3B2F] bg-[#241B15]"
                                  >
                                    {/* Cabeçalho do Tópico Mestre com Botão Expansível */}
                                    <div className="flex items-center justify-between gap-2 border-b border-[#3E2F25] bg-[#32261E] px-3.5 py-2">
                                      <div className="flex min-w-0 flex-1 items-center gap-2">
                                        <input
                                          type="checkbox"
                                          checked={isTopicFullyChecked}
                                          ref={(el) => {
                                            if (el) el.indeterminate = isTopicIndeterminate;
                                          }}
                                          onChange={() => toggleCatalogTopic(activeSubject.id, topic)}
                                          className="h-4 w-4 shrink-0 cursor-pointer rounded border-[#6A5243] bg-[#1C1510] text-[#2E5B37] focus:ring-[#6BB57F]"
                                        />
                                        <button
                                          type="button"
                                          onClick={() => toggleCatalogTopicExpanded(topicKey)}
                                          className="group flex min-w-0 cursor-pointer items-center gap-1.5 py-0.5 text-left"
                                        >
                                          {isCatalogTopicExpanded ? (
                                            <ChevronDown className="h-4 w-4 shrink-0 text-emerald-300 transition-transform" />
                                          ) : (
                                            <ChevronRight className="h-4 w-4 shrink-0 text-[#9A8472] transition-transform group-hover:text-emerald-300" />
                                          )}
                                          <span className="truncate text-xs font-bold uppercase tracking-wider text-[#F5F1E8] group-hover:text-emerald-200">
                                            {topic.name}
                                          </span>
                                        </button>
                                      </div>

                                      <div className="ml-2 flex shrink-0 items-center gap-1.5">
                                        <span
                                          className={`rounded-md border px-2 py-0.5 text-[10px] font-bold transition-all ${
                                            topicSelectedQuestions > 0
                                              ? 'border-emerald-400/35 bg-emerald-500/20 text-emerald-200'
                                              : 'border-[#4D3B2F] bg-[#241B15] text-[#D2C2AE]'
                                          }`}
                                        >
                                          {topicSelectedQuestions > 0
                                            ? `${topicSelectedQuestions.toLocaleString('pt-BR')} / ${topic.totalQuestions.toLocaleString('pt-BR')} q.`
                                            : `${topic.totalQuestions.toLocaleString('pt-BR')} questões`}
                                        </span>
                                        <span className="rounded-md border border-[#4D3B2F] bg-[#241B15] px-1.5 py-0.5 text-[10px] font-bold text-[#9A8472]">
                                          {checkedTopicLeaves.length}/{topicLeafIds.length}
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() => toggleCatalogTopicExpanded(topicKey)}
                                          className="cursor-pointer rounded p-1 text-[#9A8472] transition hover:bg-[#47362A] hover:text-emerald-300"
                                          title={isCatalogTopicExpanded ? 'Recolher subtópicos' : 'Expandir subtópicos'}
                                        >
                                          {isCatalogTopicExpanded ? (
                                            <ChevronDown className="h-3.5 w-3.5" />
                                          ) : (
                                            <ChevronRight className="h-3.5 w-3.5" />
                                          )}
                                        </button>
                                      </div>
                                    </div>

                                    {/* Árvore de Subtópicos e Subsubtópicos (recolhida por padrão) */}
                                    {isCatalogTopicExpanded && (
                                      <div className="space-y-2.5 p-2.5 animate-in fade-in duration-150">
                                        {(topic.subtopics || []).map((subtopic) => {
                                          const hasSubsub = subtopic.subsubtopics && subtopic.subsubtopics.length > 0;
                                          const subtopicKey = `${activeSubject.id}::${topic.id}::${subtopic.id}`;
                                          const isCatalogSubExpanded = !!expandedCatalogSubtopics[subtopicKey];
                                          const subtopicLeafIds = getAllSubtopicLeafIds(subtopic);
                                          const checkedSubLeaves = subtopicLeafIds.filter((id) => selectedInSubject.includes(id));
                                          const isSubFullyChecked = subtopicLeafIds.length > 0 && checkedSubLeaves.length === subtopicLeafIds.length;
                                          const isSubIndeterminate = checkedSubLeaves.length > 0 && checkedSubLeaves.length < subtopicLeafIds.length;
                                          const subtopicTotalQuestions = subtopic.subsubtopics?.length
                                            ? subtopic.subsubtopics.reduce((acc, sst) => acc + sst.questionCount, 0)
                                            : subtopic.questionCount;
                                          const subtopicSelectedQuestions = getSubtopicSelectedQuestionsCount(activeSubject.id, subtopic);

                                          if (hasSubsub) {
                                            return (
                                              <div
                                                key={subtopic.id}
                                                className="space-y-2 rounded-lg border border-[#4D3B2F] bg-[#32261E] p-2.5"
                                              >
                                                {/* Nó Pai: Subtópico com botão expansível */}
                                                <div className="flex items-center justify-between gap-2">
                                                  <div className="flex min-w-0 flex-1 items-center gap-2">
                                                    <input
                                                      type="checkbox"
                                                      checked={isSubFullyChecked}
                                                      ref={(el) => {
                                                        if (el) el.indeterminate = isSubIndeterminate;
                                                      }}
                                                      onChange={() => toggleCatalogSubtopic(activeSubject.id, subtopic)}
                                                      className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-[#6A5243] bg-[#1C1510] text-[#2E5B37] focus:ring-[#6BB57F]"
                                                    />
                                                    <button
                                                      type="button"
                                                      onClick={() => toggleCatalogSubtopicExpanded(subtopicKey)}
                                                      className="group flex min-w-0 cursor-pointer items-center gap-1.5 py-0.5 text-left"
                                                    >
                                                      {isCatalogSubExpanded ? (
                                                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-emerald-300 transition-transform" />
                                                      ) : (
                                                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#9A8472] transition-transform group-hover:text-emerald-300" />
                                                      )}
                                                      <FolderTree className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                                                      <span className="truncate text-xs font-bold text-[#F5F1E8] group-hover:text-emerald-200">
                                                        {subtopic.name}
                                                      </span>
                                                    </button>
                                                  </div>

                                                  <div className="ml-2 flex shrink-0 items-center gap-1.5">
                                                    <span
                                                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                                                        subtopicSelectedQuestions > 0
                                                          ? 'border border-emerald-400/35 bg-emerald-500/20 text-emerald-200'
                                                          : 'border border-[#4D3B2F] bg-[#241B15] text-[#D2C2AE]'
                                                      }`}
                                                    >
                                                      {subtopicTotalQuestions.toLocaleString('pt-BR')} q.
                                                    </span>
                                                    <span className="text-[10px] font-semibold text-[#9A8472]">
                                                      {checkedSubLeaves.length}/{subtopic.subsubtopics.length}
                                                    </span>
                                                    <button
                                                      type="button"
                                                      onClick={() => toggleCatalogSubtopicExpanded(subtopicKey)}
                                                      className="cursor-pointer rounded p-1 text-[#9A8472] transition hover:bg-[#47362A] hover:text-emerald-300"
                                                    >
                                                      {isCatalogSubExpanded ? (
                                                        <ChevronDown className="h-3 w-3" />
                                                      ) : (
                                                        <ChevronRight className="h-3 w-3" />
                                                      )}
                                                    </button>
                                                  </div>
                                                </div>

                                                {/* Galho da Árvore: Subsubtópicos identados (recolhidos por padrão) */}
                                                {isCatalogSubExpanded && (
                                                  <div className="ml-3 grid grid-cols-1 gap-1.5 border-l-2 border-emerald-400/30 pt-0.5 pl-3.5 animate-in fade-in duration-150 sm:grid-cols-2">
                                                    {subtopic.subsubtopics.map((sst) => {
                                                      const isSstChecked = selectedInSubject.includes(sst.id);
                                                      return (
                                                        <label
                                                          key={sst.id}
                                                          className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg border p-2 text-xs transition ${
                                                            isSstChecked
                                                              ? 'border-[#6BB57F] bg-[#2E5B37]/25 font-semibold text-[#F5F1E8]'
                                                              : 'border-[#4D3B2F] bg-[#1C1510] text-[#D2C2AE] hover:bg-[#2B2019]'
                                                          }`}
                                                        >
                                                          <div className="flex min-w-0 flex-1 items-center gap-2">
                                                            <input
                                                              type="checkbox"
                                                              checked={isSstChecked}
                                                              onChange={() => toggleCatalogLeaf(activeSubject.id, sst.id)}
                                                              className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-[#6A5243] bg-[#1C1510] text-[#2E5B37] focus:ring-[#6BB57F]"
                                                            />
                                                            <span className="truncate" title={sst.name}>{sst.name}</span>
                                                          </div>
                                                          <span
                                                            className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                                                              isSstChecked
                                                                ? 'border border-emerald-400/35 bg-emerald-500/20 text-emerald-200'
                                                                : 'bg-[#32261E] text-[#9A8472]'
                                                            }`}
                                                          >
                                                            {sst.questionCount} q.
                                                          </span>
                                                        </label>
                                                      );
                                                    })}
                                                  </div>
                                                )}
                                              </div>
                                            );
                                          }

                                          {/* Subtópico sem subsubtópicos: nó folha direto */}
                                          const isChecked = selectedInSubject.includes(subtopic.id);
                                          return (
                                            <label
                                              key={subtopic.id}
                                              className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg border p-2.5 text-xs transition ${
                                                isChecked
                                                  ? 'border-[#6BB57F] bg-[#2E5B37]/25 font-semibold text-[#F5F1E8]'
                                                  : 'border-[#4D3B2F] bg-[#32261E] text-[#D2C2AE] hover:bg-[#3A2D23]'
                                              }`}
                                            >
                                              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                                <input
                                                  type="checkbox"
                                                  checked={isChecked}
                                                  onChange={() => toggleCatalogLeaf(activeSubject.id, subtopic.id)}
                                                  className="h-3.5 w-3.5 shrink-0 cursor-pointer rounded border-[#6A5243] bg-[#1C1510] text-[#2E5B37] focus:ring-[#6BB57F]"
                                                />
                                                <span className="truncate font-semibold text-[#F5F1E8]" title={subtopic.name}>
                                                  {subtopic.name}
                                                </span>
                                              </div>
                                              <span
                                                className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                                                  isChecked
                                                    ? 'border border-emerald-400/35 bg-emerald-500/20 text-emerald-200'
                                                    : 'bg-[#241B15] text-[#9A8472]'
                                                }`}
                                              >
                                                {subtopic.questionCount} q.
                                              </span>
                                            </label>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* FASE 4: MATÉRIAS, TÓPICOS & SUBTÓPICOS HIERÁRQUICOS */}
                {step === 4 ? (
                  <div className="max-w-4xl space-y-6">
                    <div>
                      <div className="mb-1.5 inline-flex items-center space-x-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-3 py-1 text-xs font-bold text-emerald-300">
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>Fase 4 • Estrutura do Monitor em Botões Expansíveis</span>
                      </div>
                      <h3 className="font-heading text-2xl font-bold text-[#F5F1E8]">
                        Estrutura de Matérias, Tópicos e Subtópicos
                      </h3>
                      <p className="mt-1 text-sm leading-6 text-[#D2C2AE]">
                        Explore e personalize a árvore taxonômica usando os botões expansíveis. Você pode adicionar novas matérias, detalhar tópicos e subtópicos ou excluir itens diretamente abaixo.
                      </p>
                    </div>

                    {/* Barra de Adicionar Nova Matéria Manual */}
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <input
                        value={subjectName}
                        onChange={(event) => setSubjectName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            addSubject();
                          }
                        }}
                        placeholder="Adicionar outra matéria manual (Ex.: Revisão Final, Legislação, Redação)..."
                        className="h-11 min-w-0 flex-1 rounded-xl border border-[#4D3B2F] bg-[#1C1510] px-3.5 text-sm text-[#F5F1E8] placeholder:text-[#9A8472] outline-none focus:border-[#6BB57F] focus:ring-2 focus:ring-[#2E5B37]/40"
                      />
                      <button
                        type="button"
                        onClick={addSubject}
                        className="inline-flex h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-[#2E5B37] px-4 text-sm font-semibold text-white shadow-2xs transition hover:bg-[#3A7045]"
                      >
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        Adicionar Matéria
                      </button>
                    </div>

                    {/* Lista de Matérias com Botões Expansíveis e Gestão de Tópicos/Subtópicos */}
                    <div className="space-y-4">
                      {subjects.length === 0 ? (
                        <div className="rounded-2xl border border-dashed border-[#4D3B2F] bg-[#32261E]/60 p-8 text-center text-sm text-[#D2C2AE]">
                          Nenhuma matéria adicionada ainda. Adicione uma matéria acima ou retorne ao banco de questões para importar.
                        </div>
                      ) : null}

                      {subjects.map((subject, index) => {
                        const isSubjExpanded = !!expandedSubjects[subject.id];
                        const parsedTopics = parseSubjectHierarchy(subject);
                        const totalTopics = parsedTopics.length;

                        return (
                          <div
                            key={subject.id}
                            className="overflow-hidden rounded-2xl border border-[#4D3B2F] bg-[#32261E] transition-all"
                          >
                            {/* Header da Matéria (Nível 1) */}
                            <div className="flex items-center justify-between gap-3 border-b border-[#3E2F25] bg-[#2B2019] p-3.5 sm:p-4">
                              <button
                                type="button"
                                onClick={() => toggleSubjectExpanded(subject.id)}
                                className="group flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
                              >
                                {isSubjExpanded ? (
                                  <ChevronDown className="h-4 w-4 shrink-0 text-emerald-300 transition-transform" />
                                ) : (
                                  <ChevronRight className="h-4 w-4 shrink-0 text-[#9A8472] transition-transform group-hover:text-emerald-300" />
                                )}
                                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[#2E5B37] text-xs font-bold text-white">
                                  {String(index + 1).padStart(2, '0')}
                                </span>
                                <BookOpen className="h-4 w-4 shrink-0 text-emerald-400" />
                                <span className="truncate font-heading text-sm font-bold text-[#F5F1E8]">
                                  {subject.name}
                                </span>
                                <span className="shrink-0 rounded-full border border-[#4D3B2F] bg-[#1C1510] px-2 py-0.5 text-[11px] font-bold text-[#D2C2AE]">
                                  {totalTopics} {totalTopics === 1 ? 'tópico' : 'tópicos'}
                                </span>
                              </button>

                              <div className="flex shrink-0 items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setAddingTopicSubjectId(addingTopicSubjectId === subject.id ? null : subject.id);
                                    setNewTopicInput('');
                                  }}
                                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
                                  title="Adicionar novo tópico nesta matéria"
                                >
                                  <Plus className="h-3.5 w-3.5" />
                                  <span className="hidden sm:inline">Adicionar Tópico</span>
                                  <span className="sm:hidden">Tópico</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => removeSubject(subject.id)}
                                  className="cursor-pointer rounded-lg p-1.5 text-[#9A8472] transition hover:bg-rose-500/15 hover:text-rose-300"
                                  title={`Remover matéria ${subject.name}`}
                                >
                                  <Trash2 className="h-4 w-4" />
                                </button>
                              </div>
                            </div>

                            {/* Conteúdo Expansível da Matéria */}
                            {isSubjExpanded && (
                              <div className="space-y-3 bg-[#241B15] p-4 animate-in fade-in duration-200">
                                {/* Botões auxiliares de expansão */}
                                {parsedTopics.length > 1 && (
                                  <div className="flex items-center justify-between border-b border-[#3E2F25] pb-1.5 text-xs text-[#9A8472]">
                                    <span>Tópicos da matéria ({parsedTopics.length}):</span>
                                    <div className="flex gap-2">
                                      <button
                                        type="button"
                                        onClick={() => expandAllForSubject(subject)}
                                        className="cursor-pointer text-[11px] font-semibold text-emerald-300 hover:underline"
                                      >
                                        Expandir todos
                                      </button>
                                      <span>•</span>
                                      <button
                                        type="button"
                                        onClick={() => collapseAllForSubject(subject)}
                                        className="cursor-pointer text-[11px] font-semibold text-[#D2C2AE] hover:underline"
                                      >
                                        Recolher todos
                                      </button>
                                    </div>
                                  </div>
                                )}

                                {/* Input inline para adicionar Tópico nesta Matéria */}
                                {addingTopicSubjectId === subject.id && (
                                  <div className="space-y-2 rounded-xl border border-emerald-400/30 bg-[#32261E] p-3">
                                    <span className="text-xs font-bold text-emerald-200">Novo Tópico em {subject.name}:</span>
                                    <div className="flex flex-wrap gap-2">
                                      <input
                                        type="text"
                                        autoFocus
                                        value={newTopicInput}
                                        onChange={(e) => setNewTopicInput(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') {
                                            e.preventDefault();
                                            handleAddTopicInline(subject.id);
                                          } else if (e.key === 'Escape') {
                                            setAddingTopicSubjectId(null);
                                            setNewTopicInput('');
                                          }
                                        }}
                                        placeholder="Ex: Álgebra, Geometria, Termodinâmica..."
                                        className="h-9 min-w-0 flex-1 rounded-lg border border-[#4D3B2F] bg-[#1C1510] px-3 text-xs text-[#F5F1E8] placeholder:text-[#9A8472] focus:border-[#6BB57F] focus:outline-hidden"
                                      />
                                      <button
                                        type="button"
                                        onClick={() => handleAddTopicInline(subject.id)}
                                        className="cursor-pointer rounded-lg bg-[#2E5B37] px-3 py-1 text-xs font-semibold text-white transition hover:bg-[#3A7045]"
                                      >
                                        Adicionar
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setAddingTopicSubjectId(null);
                                          setNewTopicInput('');
                                        }}
                                        className="cursor-pointer rounded-lg border border-[#4D3B2F] bg-[#241B15] px-3 py-1 text-xs font-semibold text-[#D2C2AE] transition hover:bg-[#47362A]"
                                      >
                                        Cancelar
                                      </button>
                                    </div>
                                  </div>
                                )}

                                {parsedTopics.length === 0 ? (
                                  <p className="py-2 text-xs text-[#9A8472]">
                                    Nenhum tópico adicionado nesta matéria ainda. Clique em &quot;+ Adicionar Tópico&quot; acima.
                                  </p>
                                ) : null}

                                {/* Lista de Tópicos em Botões Expansíveis */}
                                <div className="space-y-2.5">
                                  {parsedTopics.map((topic) => {
                                    const topicKey = `${subject.id}::${topic.name}`;
                                    const isTopExpanded = !!expandedTopics[topicKey];
                                    const totalSubtopics = topic.subtopics.length;

                                    return (
                                      <div
                                        key={topic.id}
                                        className="overflow-hidden rounded-xl border border-[#4D3B2F] bg-[#32261E]"
                                      >
                                        {/* Header do Tópico (Nível 2) */}
                                        <div className="flex items-center justify-between gap-2 border-b border-[#3E2F25] bg-[#2B2019] p-2.5 sm:px-3 sm:py-2">
                                          <button
                                            type="button"
                                            onClick={() => toggleTopicExpanded(topicKey)}
                                            className="group flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                                          >
                                            {isTopExpanded ? (
                                              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
                                            ) : (
                                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#9A8472] group-hover:text-emerald-300" />
                                            )}
                                            <FolderTree className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                                            <span className="truncate text-xs font-bold text-[#F5F1E8]">
                                              {topic.name}
                                            </span>
                                            {totalSubtopics > 0 && (
                                              <span className="shrink-0 rounded-md border border-[#4D3B2F] bg-[#1C1510] px-1.5 py-0.2 text-[10px] font-bold text-[#D2C2AE]">
                                                {totalSubtopics} {totalSubtopics === 1 ? 'subtópico' : 'subtópicos'}
                                              </span>
                                            )}
                                          </button>

                                          <div className="flex shrink-0 items-center gap-1">
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setAddingSubtopicKey(addingSubtopicKey === topicKey ? null : topicKey);
                                                setNewSubtopicInput('');
                                              }}
                                              className="cursor-pointer rounded-md border border-emerald-400/30 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
                                              title={`Adicionar subtópico em ${topic.name}`}
                                            >
                                              + Subtópico
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => handleRemoveNode(subject.id, 'topic', { topicName: topic.name })}
                                              className="cursor-pointer rounded p-1 text-[#9A8472] transition hover:bg-rose-500/15 hover:text-rose-300"
                                              title={`Remover tópico ${topic.name}`}
                                            >
                                              <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                          </div>
                                        </div>

                                        {/* Conteúdo Expansível do Tópico */}
                                        {isTopExpanded && (
                                          <div className="space-y-2 bg-[#1C1510]/60 p-2.5 sm:p-3">
                                            {/* Input inline para adicionar Subtópico */}
                                            {addingSubtopicKey === topicKey && (
                                              <div className="space-y-1.5 rounded-lg border border-emerald-400/30 bg-[#32261E] p-2.5">
                                                <span className="text-[11px] font-bold text-emerald-200">Novo Subtópico em {topic.name}:</span>
                                                <div className="flex flex-wrap gap-2">
                                                  <input
                                                    type="text"
                                                    autoFocus
                                                    value={newSubtopicInput}
                                                    onChange={(e) => setNewSubtopicInput(e.target.value)}
                                                    onKeyDown={(e) => {
                                                      if (e.key === 'Enter') {
                                                        e.preventDefault();
                                                        handleAddSubtopicInline(subject.id, topic.name);
                                                      } else if (e.key === 'Escape') {
                                                        setAddingSubtopicKey(null);
                                                        setNewSubtopicInput('');
                                                      }
                                                    }}
                                                    placeholder="Ex: Funções, Logaritmo, Matrizes..."
                                                    className="h-8 min-w-0 flex-1 rounded border border-[#4D3B2F] bg-[#1C1510] px-2.5 text-xs text-[#F5F1E8] placeholder:text-[#9A8472] focus:border-[#6BB57F] focus:outline-hidden"
                                                  />
                                                  <button
                                                    type="button"
                                                    onClick={() => handleAddSubtopicInline(subject.id, topic.name)}
                                                    className="cursor-pointer rounded bg-[#2E5B37] px-2.5 py-1 text-xs font-semibold text-white transition hover:bg-[#3A7045]"
                                                  >
                                                    Adicionar
                                                  </button>
                                                  <button
                                                    type="button"
                                                    onClick={() => {
                                                      setAddingSubtopicKey(null);
                                                      setNewSubtopicInput('');
                                                    }}
                                                    className="cursor-pointer rounded border border-[#4D3B2F] bg-[#241B15] px-2.5 py-1 text-xs font-semibold text-[#D2C2AE] transition hover:bg-[#47362A]"
                                                  >
                                                    Cancelar
                                                  </button>
                                                </div>
                                              </div>
                                            )}

                                            {topic.subtopics.length === 0 ? (
                                              <p className="py-1 pl-1 text-[11px] text-[#9A8472]">
                                                Nenhum subtópico adicionado. Clique em &quot;+ Subtópico&quot; para detalhar este tópico.
                                              </p>
                                            ) : null}

                                            {/* Lista de Subtópicos */}
                                            <div className="space-y-1.5 pl-1 sm:pl-2">
                                              {topic.subtopics.map((subtopic) => {
                                                const subtopicKey = `${subject.id}::${topic.name}::${subtopic.name}`;
                                                const isSubExpanded = !!expandedSubtopics[subtopicKey];
                                                const hasSubsub = subtopic.subsubtopics && subtopic.subsubtopics.length > 0;

                                                if (hasSubsub) {
                                                  return (
                                                    <div
                                                      key={subtopic.id}
                                                      className="overflow-hidden rounded-lg border border-[#4D3B2F] bg-[#241B15]"
                                                    >
                                                      {/* Header do Subtópico com Subsubtópicos (Nível 3) */}
                                                      <div className="flex items-center justify-between gap-2 border-b border-[#3E2F25] bg-[#32261E] px-2.5 py-1.5">
                                                        <button
                                                          type="button"
                                                          onClick={() => toggleSubtopicExpanded(subtopicKey)}
                                                          className="group flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                                                        >
                                                          {isSubExpanded ? (
                                                            <ChevronDown className="h-3 w-3 shrink-0 text-emerald-300" />
                                                          ) : (
                                                            <ChevronRight className="h-3 w-3 shrink-0 text-[#9A8472] group-hover:text-emerald-300" />
                                                          )}
                                                          <span className="truncate text-xs font-semibold text-[#F5F1E8]">
                                                            {subtopic.name}
                                                          </span>
                                                          <span className="rounded bg-[#1C1510] px-1.5 py-0.2 text-[9px] font-bold text-[#D2C2AE]">
                                                            {subtopic.subsubtopics.length} itens
                                                          </span>
                                                        </button>

                                                        <div className="flex shrink-0 items-center gap-1">
                                                          <button
                                                            type="button"
                                                            onClick={() => {
                                                              setAddingSubsubtopicKey(addingSubsubtopicKey === subtopicKey ? null : subtopicKey);
                                                              setNewSubsubtopicInput('');
                                                            }}
                                                            className="cursor-pointer rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
                                                            title={`Adicionar subsubtópico em ${subtopic.name}`}
                                                          >
                                                            + Subsubtópico
                                                          </button>
                                                          <button
                                                            type="button"
                                                            onClick={() => handleRemoveNode(subject.id, 'subtopic', { topicName: topic.name, subtopicName: subtopic.name })}
                                                            className="cursor-pointer rounded p-1 text-[#9A8472] transition hover:text-rose-300"
                                                            title={`Remover subtópico ${subtopic.name}`}
                                                          >
                                                            <Trash2 className="h-3 w-3" />
                                                          </button>
                                                        </div>
                                                      </div>

                                                      {/* Conteúdo Expansível de Subsubtópicos (Nível 4) */}
                                                      {isSubExpanded && (
                                                        <div className="space-y-1 bg-[#1C1510]/50 p-2">
                                                          {/* Input inline para adicionar subsubtópico */}
                                                          {addingSubsubtopicKey === subtopicKey && (
                                                            <div className="mb-1.5 space-y-1 rounded-md border border-emerald-400/30 bg-[#32261E] p-2">
                                                              <span className="text-[10px] font-bold text-emerald-200">Novo nó em {subtopic.name}:</span>
                                                              <div className="flex flex-wrap gap-1.5">
                                                                <input
                                                                  type="text"
                                                                  autoFocus
                                                                  value={newSubsubtopicInput}
                                                                  onChange={(e) => setNewSubsubtopicInput(e.target.value)}
                                                                  onKeyDown={(e) => {
                                                                    if (e.key === 'Enter') {
                                                                      e.preventDefault();
                                                                      handleAddSubsubtopicInline(subject.id, topic.name, subtopic.name);
                                                                    } else if (e.key === 'Escape') {
                                                                      setAddingSubsubtopicKey(null);
                                                                      setNewSubsubtopicInput('');
                                                                    }
                                                                  }}
                                                                  placeholder="Ex: Função Afim (1º grau)..."
                                                                  className="h-7 min-w-0 flex-1 rounded border border-[#4D3B2F] bg-[#1C1510] px-2 text-xs text-[#F5F1E8] placeholder:text-[#9A8472] focus:border-[#6BB57F] focus:outline-hidden"
                                                                />
                                                                <button
                                                                  type="button"
                                                                  onClick={() => handleAddSubsubtopicInline(subject.id, topic.name, subtopic.name)}
                                                                  className="cursor-pointer rounded bg-[#2E5B37] px-2 py-0.5 text-[11px] font-semibold text-white transition hover:bg-[#3A7045]"
                                                                >
                                                                  Salvar
                                                                </button>
                                                                <button
                                                                  type="button"
                                                                  onClick={() => {
                                                                    setAddingSubsubtopicKey(null);
                                                                    setNewSubsubtopicInput('');
                                                                  }}
                                                                  className="cursor-pointer rounded border border-[#4D3B2F] bg-[#241B15] px-2 py-0.5 text-[11px] font-semibold text-[#D2C2AE] transition hover:bg-[#47362A]"
                                                                >
                                                                  Cancelar
                                                                </button>
                                                              </div>
                                                            </div>
                                                          )}

                                                          <div className="space-y-0.5 border-l border-[#4D3B2F] pl-2">
                                                            {subtopic.subsubtopics.map((sst) => (
                                                              <div
                                                                key={sst.id}
                                                                className="group/sst flex items-center justify-between rounded-md px-2 py-1 text-xs text-[#D2C2AE] transition hover:bg-[#32261E]"
                                                              >
                                                                <span className="flex-1 truncate pr-2" title={sst.name}>
                                                                  {sst.name}
                                                                </span>
                                                                <button
                                                                  type="button"
                                                                  onClick={() => handleRemoveNode(subject.id, 'subsubtopic', { topicName: topic.name, subtopicName: subtopic.name, subsubtopicName: sst.name })}
                                                                  className="cursor-pointer p-0.5 text-[#9A8472] opacity-0 transition hover:text-rose-300 group-hover/sst:opacity-100"
                                                                  title={`Remover ${sst.name}`}
                                                                >
                                                                  <Trash2 className="h-3 w-3" />
                                                                </button>
                                                              </div>
                                                            ))}
                                                          </div>
                                                        </div>
                                                      )}
                                                    </div>
                                                  );
                                                }

                                                // Subtópico sem subsubtópicos (folha direta)
                                                return (
                                                  <div
                                                    key={subtopic.id}
                                                    className="group/st flex items-center justify-between gap-2 rounded-lg border border-[#4D3B2F] bg-[#241B15] p-2 transition hover:border-[#6A5243]"
                                                  >
                                                    <span className="truncate pl-1 text-xs font-medium text-[#E6D9C6]" title={subtopic.name}>
                                                      {subtopic.name}
                                                    </span>

                                                    <div className="flex shrink-0 items-center gap-1">
                                                      <button
                                                        type="button"
                                                        onClick={() => {
                                                          setAddingSubsubtopicKey(addingSubsubtopicKey === subtopicKey ? null : subtopicKey);
                                                          setNewSubsubtopicInput('');
                                                        }}
                                                        className="cursor-pointer rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 opacity-85 transition hover:bg-emerald-500/25 group-hover/st:opacity-100"
                                                        title={`Detalhar ${subtopic.name} em subsubtópicos`}
                                                      >
                                                        + Detalhar
                                                      </button>
                                                      <button
                                                        type="button"
                                                        onClick={() => handleRemoveNode(subject.id, 'subtopic', { topicName: topic.name, subtopicName: subtopic.name })}
                                                        className="cursor-pointer rounded p-0.5 text-[#9A8472] opacity-70 transition hover:text-rose-300 group-hover/st:opacity-100"
                                                        title={`Remover subtópico ${subtopic.name}`}
                                                      >
                                                        <Trash2 className="h-3 w-3" />
                                                      </button>
                                                    </div>
                                                  </div>
                                                );
                                              })}
                                            </div>
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {/* FASE 5: REVISÃO FINAL */}
                {step === 5 ? (
                  <div className="max-w-3xl space-y-6">
                    <div>
                      <div className="mb-1.5 inline-flex items-center space-x-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-3 py-1 text-xs font-bold text-emerald-300">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>{isEditMonitorMode ? 'Edição da Estrutura • Revisão Final' : 'Fase 5 • Revisão Final & Criação'}</span>
                      </div>
                      <h3 className="font-heading text-2xl font-bold text-[#F5F1E8]">
                        {isEditMonitorMode ? 'Revise as alterações na estrutura' : 'Revise seu Monitor de IA antes de criar'}
                      </h3>
                      <p className="mt-1 text-sm leading-6 text-[#D2C2AE]">
                        {isEditMonitorMode
                          ? 'Confira as matérias e os tópicos. Ao salvar, as alterações serão aplicadas ao monitor atual.'
                          : 'Confira os dados principais e a composição de matérias e tópicos configurados. Após criar o rascunho, você poderá publicar e gerenciar materiais.'}
                      </p>
                    </div>

                    {/* Resumo do Monitor */}
                    <div className="space-y-4 rounded-2xl border border-[#4D3B2F] bg-[#32261E] p-5">
                      <div className="flex items-start justify-between gap-4 border-b border-[#4D3B2F]/70 pb-4">
                        <div>
                          <p className="text-xs font-bold uppercase tracking-wider text-emerald-300">Nome do Monitor</p>
                          <h4 className="mt-0.5 font-heading text-xl font-extrabold text-[#F5F1E8]">
                            {name.trim() || 'Sem nome'}
                          </h4>
                          {description.trim() && (
                            <p className="mt-1 max-w-xl text-xs text-[#D2C2AE]">{description.trim()}</p>
                          )}
                        </div>
                        <span className="shrink-0 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-1 text-xs font-bold text-emerald-300">
                          Rascunho
                        </span>
                      </div>

                      {/* Perfis de Prova */}
                      <div>
                        <p className="mb-2 text-xs font-bold uppercase tracking-wider text-[#9A8472]">
                          Perfis de Prova &amp; Bancas Selecionados
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {selectedExamProfiles.map((pId) => {
                            const prof = examProfilesList.find((p) => p.id === pId);
                            return (
                              <span
                                key={pId}
                                className="rounded-lg bg-[#2E5B37] px-2.5 py-1 text-xs font-bold text-white shadow-2xs"
                              >
                                {prof?.name || pId.toUpperCase()}
                              </span>
                            );
                          })}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-400/25 bg-emerald-500/10 px-3.5 py-3">
                        <span className="text-xs font-bold text-emerald-200">Questões selecionadas no acervo</span>
                        <span className="rounded-full border border-emerald-400/35 bg-[#1C1510] px-2.5 py-1 text-xs font-extrabold text-emerald-300">
                          {totalSelectedQuestionsCount.toLocaleString('pt-BR')} questões
                        </span>
                      </div>

                      {/* Resumo Estrutural */}
                      <div className="border-t border-[#4D3B2F]/70 pt-3">
                        <p className="mb-3 text-xs font-bold uppercase tracking-wider text-[#9A8472]">
                          Matérias e Detalhamentos ({subjects.length} matérias, {totalTopics} tópicos cadastrados)
                        </p>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          {subjects.map((s, idx) => (
                            <div key={s.id} className="space-y-1 rounded-xl border border-[#4D3B2F] bg-[#1C1510] p-3">
                              <div className="flex items-center justify-between">
                                <span className="text-xs font-bold text-[#F5F1E8]">
                                  {String(idx + 1).padStart(2, '0')}. {s.name}
                                </span>
                                <span className="rounded border border-[#4D3B2F] bg-[#32261E] px-1.5 py-0.5 text-[10px] font-extrabold text-[#E6D9C6]">
                                  {s.topics.length} itens
                                </span>
                              </div>
                              <p className="text-[11px] text-[#9A8472]">
                                Estrutura configurada e pronta para publicação.
                              </p>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-3 rounded-xl border border-emerald-400/25 bg-emerald-500/10 p-4 text-xs font-medium text-emerald-200">
                      <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-400" />
                      <span>
                        {isEditMonitorMode
                          ? <>Tudo pronto! Ao clicar em <strong className="text-white">&quot;Salvar alterações&quot;</strong>, a estrutura deste monitor será atualizada.</>
                          : <>Tudo pronto! Ao clicar em <strong className="text-white">&quot;Criar Monitor de IA&quot;</strong> abaixo, seu monitor será salvo no painel do professor e você será direcionado para o workspace de gestão.</>}
                      </span>
                    </div>
                  </div>
                ) : null}

                {error ? (
                  <div className="mt-5 flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-950/60 p-3 text-sm font-medium text-rose-200">
                    <AlertCircle className="h-4 w-4 shrink-0 text-rose-300" />
                    <span>{error}</span>
                  </div>
                ) : null}
              </>
            ) : null}
          </section>

          {/* ASIDE: ESTRUTURA DO MONITOR EM ÁRVORE (Fases 1, 2 e 3) */}
          <aside className={`min-h-0 border-t border-[#3E2F25] bg-[#1C1510] p-5 lg:overflow-y-auto lg:border-t-0 lg:border-l ${step >= 4 ? 'hidden' : ''}`}>
            <div className="mb-5 flex items-center gap-2 text-[#F5F1E8]">
              <FolderTree className="h-5 w-5 text-emerald-400" aria-hidden="true" />
              <h3 className="text-sm font-bold">Estrutura do monitor</h3>
            </div>
            {!isCreationStarted ? (
              <div className="space-y-5 text-sm text-[#D2C2AE]">
                <div className="flex items-center gap-3 font-bold text-[#F5F1E8]">
                  <Layers3 className="h-5 w-5 text-emerald-400" aria-hidden="true" />
                  <span>Criação guiada em 5 fases</span>
                </div>
                <div className="border-l border-[#4D3B2F] pl-4 text-xs leading-6">
                  <p className="font-semibold text-[#F5F1E8]">1. Monitor de IA</p>
                  <div className="ml-1 border-l border-[#3E2F25] pl-4">
                    <p className="font-semibold text-emerald-300">2. Perfis &amp; Bancas</p>
                    <div className="ml-1 border-l border-[#3E2F25] pl-4">
                      <p className="font-semibold text-emerald-300">3. Banco de Questões</p>
                      <div className="ml-1 border-l border-[#3E2F25] pl-4">
                        <p>4. Matérias</p>
                        <div className="ml-1 border-l border-[#3E2F25] pl-4">5. Detalhamentos</div>
                      </div>
                    </div>
                  </div>
                </div>
                <div className="flex gap-2 border-t border-[#3E2F25] pt-4 text-xs leading-5 text-[#D2C2AE]">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                  <span>O rascunho só será salvo depois da sua revisão final.</span>
                </div>
              </div>
            ) : name.trim() ? (
              <div className="text-sm">
                <div className="flex items-center gap-2 font-bold text-[#F5F1E8]">
                  <GraduationCap className="h-5 w-5 text-emerald-400" aria-hidden="true" />
                  <span className="truncate">{name.trim()}</span>
                </div>
                {selectedExamProfiles.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {selectedExamProfiles.map((p) => {
                      const profile = examProfilesList.find((ep) => ep.id === p);
                      return (
                        <span key={p} className="rounded border border-emerald-400/30 bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-extrabold uppercase text-emerald-200">
                          {profile?.name || p}
                        </span>
                      );
                    })}
                  </div>
                )}
                <div className="mt-3.5 ml-2 border-l border-[#4D3B2F] pl-3.5">
                  {monitorTreeStructure.length === 0 ? (
                    <p className="text-xs text-[#9A8472]">As matérias selecionadas aparecerão aqui.</p>
                  ) : null}
                  <div className="space-y-3.5">
                    {monitorTreeStructure.map((subject) => (
                      <div key={subject.id} className="space-y-1.5">
                        {/* Nível 1: Matéria */}
                        <div className="relative flex items-center gap-2 font-bold text-[#F5F1E8]">
                          <span className="absolute top-1/2 -left-3.5 h-px w-3 bg-[#4D3B2F]" />
                          <BookOpen className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                          <span className="truncate text-xs font-bold text-[#F5F1E8]">{subject.name}</span>
                        </div>

                        {/* Nível 2: Tópicos */}
                        {subject.topics.length > 0 ? (
                          <div className="ml-2.5 space-y-2 border-l border-[#3E2F25] pl-3">
                            {subject.topics.map((topic) => (
                              <div key={topic.id} className="space-y-1">
                                <div className="relative flex items-center gap-1.5 text-xs font-semibold text-emerald-200">
                                  <span className="absolute top-2 -left-3 h-px w-2.5 bg-[#4D3B2F]" />
                                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                                  <span className="truncate">{topic.name}</span>
                                </div>

                                {/* Nível 3: Subtópicos */}
                                {topic.subtopics.length > 0 ? (
                                  <div className="ml-2 space-y-1 border-l border-emerald-400/25 pl-2.5">
                                    {topic.subtopics.map((subtopic, subtopicIdx) => (
                                      <div key={`${subtopic.id}-${subtopicIdx}`} className="space-y-0.5">
                                        <div className="relative flex items-center gap-1.5 text-[11px] font-medium text-[#D2C2AE]">
                                          <span className="absolute top-2 -left-2.5 h-px w-2 bg-emerald-400/30" />
                                          <span className="truncate">{subtopic.name}</span>
                                        </div>

                                        {/* Nível 4: Subsubtópicos (quando tiver!) */}
                                        {subtopic.subsubtopics && subtopic.subsubtopics.length > 0 ? (
                                          <div className="ml-2 space-y-0.5 border-l border-[#3E2F25] pl-2">
                                            {subtopic.subsubtopics.map((sst) => (
                                              <div key={sst.id} className="relative flex items-center gap-1 truncate text-[10px] text-[#9A8472]">
                                                <span className="absolute top-2 -left-2 h-px w-1.5 bg-[#4D3B2F]" />
                                                <span className="truncate pl-0.5">{sst.name}</span>
                                              </div>
                                            ))}
                                          </div>
                                        ) : null}
                                      </div>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <p className="text-sm leading-6 text-[#9A8472]">Dê um nome ao monitor para visualizar a estrutura em árvore.</p>
            )}
          </aside>
        </div>

        {/* Modal Footer Controls */}
        <div className="flex items-center justify-between border-t border-[#3E2F25] bg-[#1C1510] px-5 py-4 sm:px-7">
          <button
            type="button"
            onClick={() => (!isCreationStarted || step === 1 ? resetAndClose() : setStep((current) => current - 1))}
            className="min-h-11 cursor-pointer rounded-xl border border-[#4D3B2F] bg-[#32261E] px-4 py-2 text-sm font-semibold text-[#E6D9C6] transition hover:bg-[#47362A]"
          >
            {!isCreationStarted || step === 1 ? 'Cancelar' : 'Voltar'}
          </button>
          {!isCreationStarted ? (
            <button
              type="button"
              disabled={!hasReviewedRecommendations}
              onClick={() => {
                setIsCreationStarted(true);
                setStep(1);
              }}
              className={`min-h-11 cursor-pointer rounded-xl px-5 py-2 text-sm font-semibold transition ${
                hasReviewedRecommendations
                  ? 'bg-[#2E5B37] text-white shadow-xs hover:bg-[#3A7045]'
                  : 'cursor-not-allowed border border-[#4D3B2F] bg-[#32261E] text-[#9A8472]'
              }`}
            >
              Começar estruturação
            </button>
          ) : (
            <button
              type="button"
              disabled={isSaving}
              onClick={continueStep}
              className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl bg-[#2E5B37] px-5 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-[#3A7045] disabled:opacity-50"
            >
              {isSaving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Salvando...
                </>
              ) : step === 5 ? (
                <>
                  <FileCheck2 className="h-4 w-4" />
                  {isEditMonitorMode ? 'Salvar alterações' : 'Criar Monitor de IA'}
                </>
              ) : (
                'Continuar'
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
