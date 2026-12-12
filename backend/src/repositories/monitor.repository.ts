import { quoteGrossPricing, requireGrossPrice } from '../modules/payments/domain/gross-pricing.js';
import { prisma } from '../lib/prisma.js';
import { calculateAnnualPriceCents } from '../modules/payments/domain/annual-plan-price.js';
import type { AddMonitorSubjectsInput, CreateMonitorInput } from '../models/monitor.model.js';
import {
  buildMonitorTopicName,
  buildMonitorTopicHierarchy,
  normalizeQuestionBankSelection,
  normalizeTaxonomyName,
} from '../modules/question-bank/services/question-bank-selection.service.js';
import { canPublishMonitor } from '../modules/payments/application/queries/get-payout-eligibility.use-case.js';
import { acquireEntityFence, withEntityFence } from '../core/tasks/domain-fence.js';

export class MonitorContentPublicationBlockedError extends Error {
  constructor() { super('MONITOR_CONTENT_INCOMPLETE'); }
}

export class MonitorPublicationBlockedError extends Error {
  constructor() {
    super('PAYMENT_ACCOUNT_REQUIRED_FOR_PUBLICATION');
  }
}

export class TeacherProfilePublicationBlockedError extends Error {
  constructor() {
    super('TEACHER_PROFILE_REQUIRED_FOR_PUBLICATION');
  }
}

export class MonitorSubjectAlreadyExistsError extends Error {
  constructor() {
    super('MONITOR_SUBJECT_ALREADY_EXISTS');
    this.name = 'MonitorSubjectAlreadyExistsError';
  }
}

export class MonitorRepository {
  async findTeacherPageSlugByMonitorId(monitorId: string) {
    const monitor = await prisma.monitor.findUnique({
      where: { id: monitorId },
      select: { teacher: { select: { pageSlug: true } } },
    });
    return monitor?.teacher.pageSlug ?? null;
  }

  private readonly monitorTree = {
    teacher: true,
    subjects: {
      orderBy: { position: 'asc' as const },
      include: {
        topics: {
          orderBy: { position: 'asc' as const },
          include: {
            questionBankSelections: { orderBy: { createdAt: 'asc' as const } },
            subtopics: {
              orderBy: { position: 'asc' as const },
              include: {
                questionBankSelections: { orderBy: { createdAt: 'asc' as const } },
                subsubtopics: {
                  orderBy: { position: 'asc' as const },
                  include: { questionBankSelections: { orderBy: { createdAt: 'asc' as const } } },
                },
              },
            },
          },
        },
      },
    },
    _count: {
      select: {
        questions: { where: { status: 'APPROVED' as const } },
        flashcards: { where: { status: 'APPROVED' as const } },
        documents: true,
      },
    },
    questions: {
      where: { status: 'REPORTED' as const },
      select: { id: true },
    },
  };

  async createDraft(userId: string, input: CreateMonitorInput) {
    const teacher = await prisma.teacher.findUnique({
      where: { userId },
      select: {
        id: true,
        teacherPercentage: true,
      },
    });

    if (!teacher) return { kind: 'TEACHER_NOT_FOUND' as const };

    if (input.priceCents !== undefined) requireGrossPrice(quoteGrossPricing({
      type: 'MONITOR', priceCents: input.priceCents, monitorTeacherPercentage: teacher.teacherPercentage?.toString(),
    }));

    const normalizedSelections = Array.from(
      new Map(
        (input.questionBankSelections ?? [])
          .map(normalizeQuestionBankSelection)
          .map((selection) => [selection.selectionKey, selection] as const),
      ).values(),
    );

    console.log('Preparando criação transacional do Monitor', {
      event: 'monitor.create_transaction_started',
      userId,
      teacherId: teacher.id,
      monitorInput: {
        name: input.name,
        description: input.description ?? null,
        subjects: input.subjects,
      },
      normalizedSelections,
    });

    const result = await prisma.$transaction(async (transaction) => {
        const createdMonitor = await transaction.monitor.create({
          data: {
            teacherId: teacher.id,
            name: input.name,
            description: input.description || null,
            ...(input.priceCents !== undefined ? { priceCents: input.priceCents } : {}),
            status: 'DRAFT',
            subjects: {
              create: input.subjects.map((subject, subjectIndex) => ({
                name: subject.name,
                position: subjectIndex,
                topics: {
                  create: buildMonitorTopicHierarchy(subject.topics).map((topic) => ({
                    name: topic.name,
                    definition: topic.definition || null,
                    definitionOrigin: topic.definition ? 'TEACHER' : null,
                    definitionUpdatedAt: topic.definition ? new Date() : null,
                    position: topic.position,
                    subtopics: {
                      create: topic.subtopics.map((subtopic) => ({
                        name: subtopic.name,
                        position: subtopic.position,
                        subsubtopics: {
                          create: subtopic.subsubtopics.map((subsubtopic) => ({
                            name: subsubtopic.name,
                            position: subsubtopic.position,
                          })),
                        },
                      })),
                    },
                  })),
                },
              })),
            },
          },
        });

        if (normalizedSelections.length > 0) {
          const localSubjects = await transaction.monitorSubject.findMany({
            where: { monitorId: createdMonitor.id },
            include: { topics: { include: { subtopics: { include: { subsubtopics: true } } } } },
          });
          const subjectMap = new Map(localSubjects.map((subject) => [normalizeTaxonomyName(subject.name), subject]));

          const selectionRows = normalizedSelections.map((selection) => {
            const localSubject = subjectMap.get(normalizeTaxonomyName(selection.subject));
            const localTopicName = buildMonitorTopicName(selection);
            const localTopic = localSubject?.topics.find(
              (topic) => normalizeTaxonomyName(topic.name) === normalizeTaxonomyName(selection.topic),
            );
            const localSubtopic = selection.subtopic
              ? localTopic?.subtopics.find((subtopic) => normalizeTaxonomyName(subtopic.name) === normalizeTaxonomyName(selection.subtopic))
              : null;
            const localSubsubtopic = selection.subsubtopic
              ? localSubtopic?.subsubtopics.find((subsubtopic) => normalizeTaxonomyName(subsubtopic.name) === normalizeTaxonomyName(selection.subsubtopic))
              : null;

            if (!localSubject || !localTopic || (selection.subtopic && !localSubtopic) || (selection.subsubtopic && !localSubsubtopic)) {
              throw new Error(`QUESTION_BANK_SELECTION_TOPIC_NOT_FOUND: ${selection.subject} / ${localTopicName}`);
            }

            return {
              monitorTopicId: localTopic.id,
              monitorSubtopicId: localSubtopic?.id ?? null,
              monitorSubsubtopicId: localSubsubtopic?.id ?? null,
              examType: selection.examType,
              board: selection.board,
              subtopic: selection.subtopic,
              subsubtopic: selection.subsubtopic,
              selectionKey: selection.selectionKey,
            };
          });

          await transaction.monitorQuestionBankSelection.createMany({ data: selectionRows });
          console.log('Seleções do acervo associadas aos tópicos locais', {
            event: 'monitor.question_bank_selections_persisted',
            monitorId: createdMonitor.id,
            selectionCount: selectionRows.length,
            selections: selectionRows,
          });
        }

        const materializationRun = normalizedSelections.length > 0
          ? await transaction.questionBankMaterializationRun.create({
              data: {
                monitorId: createdMonitor.id,
                totalSelected: input.totalSelectedQuestions ?? 0,
                status: 'QUEUED',
              },
              select: { id: true, status: true, totalSelected: true },
            })
          : null;

        const monitor = await transaction.monitor.findUniqueOrThrow({
          where: { id: createdMonitor.id },
          include: this.monitorTree,
        });
        return { monitor, materializationRun };
    }, { maxWait: 10_000, timeout: 60_000 });

    const { monitor, materializationRun } = result;

    console.log('Criação transacional do Monitor concluída', {
      event: 'monitor.create_transaction_completed',
      monitorId: monitor.id,
      status: monitor.status,
      subjectCount: monitor.subjects.length,
      topicCount: monitor.subjects.reduce((total, subject) => total + subject.topics.length, 0),
      selectionCount: monitor.subjects.reduce(
        (total, subject) => total + subject.topics.reduce((topicTotal, topic) => topicTotal + topic.questionBankSelections.length, 0),
        0,
      ),
    });

    return { kind: 'CREATED' as const, monitor, materializationRun };
  }

  async findQuestionBankMaterializationRunOwnedByUser(userId: string, monitorId: string) {
    return prisma.questionBankMaterializationRun.findFirst({
      where: { monitorId, monitor: { teacher: { userId } } },
    });
  }

  async findRecoverableQuestionBankMaterializationRuns(limit?: number) {
    return prisma.questionBankMaterializationRun.findMany({
      where: {
        OR: [
          { status: { in: ['QUEUED', 'RETRYING'] } },
          { status: 'PROCESSING', updatedAt: { lt: new Date(Date.now() - 2 * 60_000) } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      ...(limit ? { take: limit } : {}),
      select: { id: true, attempts: true },
    });
  }

  /** Fencing (R1): adquire o token em status elegível e marca PROCESSING sob o token. */
  async claimQuestionBankMaterialization(runId: string, token: string): Promise<{ count: number }> {
    if (!(await acquireEntityFence(prisma, 'question_bank_materialization_runs', runId, token, ['QUEUED', 'RETRYING', 'PROCESSING']))) return { count: 0 };
    return withEntityFence(prisma, 'question_bank_materialization_runs', runId, token, (tx) => tx.questionBankMaterializationRun.updateMany({
      where: { id: runId }, data: { status: 'PROCESSING', attempts: { increment: 1 }, startedAt: new Date(), completedAt: null, errorMessage: null },
    }));
  }

  async markQuestionBankMaterializationProcessing(runId: string) {
    return prisma.questionBankMaterializationRun.updateMany({
      where: { id: runId, status: { in: ['QUEUED', 'RETRYING', 'PROCESSING'] } },
      data: { status: 'PROCESSING', attempts: { increment: 1 }, startedAt: new Date(), completedAt: null, errorMessage: null },
    });
  }

  async findQuestionBankMaterializationWork(runId: string) {
    return prisma.questionBankMaterializationRun.findUnique({
      where: { id: runId },
      include: {
        monitor: {
          include: {
            subjects: {
              orderBy: { position: 'asc' },
              include: {
                topics: {
                  orderBy: { position: 'asc' },
                  include: { questionBankSelections: { orderBy: { createdAt: 'asc' } } },
                },
              },
            },
          },
        },
      },
    });
  }

  async updateQuestionBankMaterializationProgress(runId: string, data: {
    totalEligible?: number; processed?: number; created?: number; updated?: number; skipped?: number; failed?: number;
  }, fenceToken?: string) {
    if (fenceToken) return withEntityFence(prisma, 'question_bank_materialization_runs', runId, fenceToken, (tx) => tx.questionBankMaterializationRun.update({ where: { id: runId }, data }));
    return prisma.questionBankMaterializationRun.update({ where: { id: runId }, data });
  }

  async finishQuestionBankMaterialization(runId: string, data: {
    status: 'COMPLETED' | 'COMPLETED_WITH_WARNINGS' | 'FAILED';
    processed?: number; created?: number; updated?: number; skipped?: number; failed?: number; errorMessage?: string | null;
  }, fenceToken?: string) {
    if (fenceToken) return withEntityFence(prisma, 'question_bank_materialization_runs', runId, fenceToken, (tx) => tx.questionBankMaterializationRun.update({ where: { id: runId }, data: { ...data, completedAt: new Date() } }));
    return prisma.questionBankMaterializationRun.update({
      where: { id: runId },
      data: { ...data, completedAt: new Date() },
    });
  }

  async markQuestionBankMaterializationRetrying(runId: string, errorMessage: string, fenceToken?: string) {
    if (fenceToken) return withEntityFence(prisma, 'question_bank_materialization_runs', runId, fenceToken, (tx) => tx.questionBankMaterializationRun.update({ where: { id: runId }, data: { status: 'RETRYING', errorMessage } }));
    return prisma.questionBankMaterializationRun.update({
      where: { id: runId },
      data: { status: 'RETRYING', errorMessage },
    });
  }

  async reserveQuestionBankMaterializationRetry(userId: string, monitorId: string) {
    return prisma.$transaction(async (transaction) => {
      const owned = await transaction.questionBankMaterializationRun.findFirst({
        where: { monitorId, monitor: { teacher: { userId } }, status: 'FAILED' },
        select: { id: true },
      });
      if (!owned) return null;
      const changed = await transaction.questionBankMaterializationRun.updateMany({
        where: { id: owned.id, status: 'FAILED' },
        data: {
          status: 'QUEUED', totalEligible: null, processed: 0, created: 0, updated: 0, skipped: 0, failed: 0,
          errorMessage: null, startedAt: null, completedAt: null,
        },
      });
      if (changed.count !== 1) return null;
      return transaction.questionBankMaterializationRun.findUnique({ where: { id: owned.id } });
    });
  }

  async findAllOwnedByUserId(userId: string) {
    console.log('[MonitorRepository.findAllOwnedByUserId] Iniciando busca de monitores para userId:', userId);
    const teacher = await prisma.teacher.findUnique({ where: { userId } });
    console.log('[MonitorRepository.findAllOwnedByUserId] Registro de professor encontrado:', {
      userId,
      teacherFound: Boolean(teacher),
      teacherId: teacher?.id,
      teacherEmail: teacher?.email,
    });

    if (!teacher) return [];

    const monitors = await prisma.monitor.findMany({
      where: { teacherId: teacher.id },
      select: {
        id: true,
        teacherId: true,
        name: true,
        description: true,
        detailedDescription: true,
        priceCents: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (monitors.length === 0) return [];

    const monitorIds = monitors.map((monitor) => monitor.id);
    const [subjects, counts, reportedQuestions] = await Promise.all([
      prisma.monitorSubject.findMany({
        where: { monitorId: { in: monitorIds } },
        select: {
          id: true,
          monitorId: true,
          name: true,
          position: true,
          topics: {
            select: {
              id: true,
              name: true,
              definition: true,
              classificationGuidance: true,
              position: true,
              subtopics: { select: { id: true, name: true, position: true }, orderBy: { position: 'asc' } },
            },
          },
        },
      }),
      prisma.monitor.findMany({
        where: { id: { in: monitorIds } },
        select: {
          id: true,
          _count: {
            select: {
              questions: { where: { status: 'APPROVED' } },
              flashcards: { where: { status: 'APPROVED' } },
              documents: true,
            },
          },
        },
      }),
      prisma.question.findMany({
        where: { monitorId: { in: monitorIds }, status: 'REPORTED' },
        select: { id: true, monitorId: true },
      }),
    ]);

    const subjectsByMonitor = new Map<string, typeof subjects>();
    for (const subject of subjects) {
      const current = subjectsByMonitor.get(subject.monitorId) ?? [];
      current.push(subject);
      subjectsByMonitor.set(subject.monitorId, current);
    }
    const countsByMonitor = new Map(counts.map((item) => [item.id, item._count]));
    const reportedByMonitor = new Map<string, Array<{ id: string }>>();
    for (const question of reportedQuestions) {
      const current = reportedByMonitor.get(question.monitorId) ?? [];
      current.push({ id: question.id });
      reportedByMonitor.set(question.monitorId, current);
    }

    monitors.sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime());
    const monitorsWithSummary = monitors.map((monitor) => ({
      ...monitor,
      annualPriceCents: monitor.priceCents > 0 ? calculateAnnualPriceCents(monitor.priceCents) : null,
      subjects: (subjectsByMonitor.get(monitor.id) ?? [])
        .sort((left, right) => left.position - right.position)
        .map((subject) => ({
          ...subject,
          topics: subject.topics.sort((left, right) => left.position - right.position).map((topic) => ({
            ...topic,
            subtopics: topic.subtopics.sort((left, right) => left.position - right.position),
          })),
        })),
      _count: countsByMonitor.get(monitor.id) ?? { questions: 0, flashcards: 0, documents: 0 },
      questions: reportedByMonitor.get(monitor.id) ?? [],
    }));

    console.log('[MonitorRepository.findAllOwnedByUserId] Monitores retornados do DB:', {
      userId,
      count: monitorsWithSummary.length,
      monitors: monitorsWithSummary.map((m) => ({ id: m.id, name: m.name, status: m.status })),
    });

    return monitorsWithSummary;
  }

  async findOwnedByUserId(userId: string, monitorId: string) {
    return prisma.monitor.findFirst({
      where: { id: monitorId, teacher: { userId } },
      include: this.monitorTree,
    });
  }

  async addSubject(userId: string, monitorId: string, name: string, topics: string[] = [], examProfiles: Array<{ subject: string; examType: string; board?: string | null }> = []) {
    const monitor = await prisma.monitor.findFirst({
      where: { id: monitorId, teacher: { userId } },
      include: { subjects: { orderBy: { position: 'asc' } } },
    });
    if (!monitor) return null;

    const nextPosition = monitor.subjects.length > 0
      ? Math.max(...monitor.subjects.map((s) => s.position)) + 1
      : 0;

    const validTopics = topics.map((t) => t.trim()).filter((t) => t.length > 0);

    const createdSubject = await prisma.monitorSubject.create({
      data: {
        monitorId,
        name: name.trim(),
        position: nextPosition,
        topics: {
          create: buildMonitorTopicHierarchy(validTopics.map((topicName) => ({ name: topicName }))).map((topic) => ({
            name: topic.name,
            position: topic.position,
            subtopics: {
              create: topic.subtopics.map((subtopic) => ({
                name: subtopic.name,
                position: subtopic.position,
                subsubtopics: {
                  create: subtopic.subsubtopics.map((subsubtopic) => ({
                    name: subsubtopic.name,
                    position: subsubtopic.position,
                  })),
                },
              })),
            },
          })),
        },
      },
      include: { topics: true },
    });

    const profiles = Array.from(new Map(examProfiles.map((profile) => {
      const normalized = normalizeQuestionBankSelection({ subject: profile.subject, topic: validTopics[0] ?? name, examType: profile.examType, board: profile.board });
      return [normalized.subject + '|' + normalized.examType + '|' + (normalized.board ?? ''), { subject: normalized.subject, examType: normalized.examType, board: normalized.board }];
    })).values());
    const selections = createdSubject.topics.flatMap((topic) => profiles.map((profile) => {
      const selection = normalizeQuestionBankSelection({ subject: profile.subject, topic: topic.name, examType: profile.examType, board: profile.board });
      return {
        monitorTopicId: topic.id,
        examType: selection.examType,
        board: selection.board,
        subtopic: null,
        subsubtopic: null,
        selectionKey: selection.selectionKey,
      };
    }));
    if (selections.length > 0) await prisma.monitorQuestionBankSelection.createMany({ data: selections, skipDuplicates: true });

    return this.findOwnedByUserId(userId, monitorId);
  }

  async addSubjectsFromDraft(userId: string, monitorId: string, input: AddMonitorSubjectsInput) {
    const monitor = await prisma.monitor.findFirst({
      where: { id: monitorId, teacher: { userId } },
      include: {
        subjects: {
          orderBy: { position: 'asc' },
          include: { topics: { include: { subtopics: { include: { subsubtopics: true } } } } },
        },
      },
    });
    if (!monitor) return null;

    const incomingNames = input.subjects.map((subject) => normalizeTaxonomyName(subject.name));
    if (new Set(incomingNames).size !== incomingNames.length) {
      throw new MonitorSubjectAlreadyExistsError();
    }
    const existingById = new Map(monitor.subjects.map((subject) => [subject.id, subject]));
    if (input.subjects.some((subject) => subject.id && !existingById.has(subject.id))) throw new Error('MONITOR_SUBJECT_NOT_OWNED');
    if (input.subjects.some((subject) => {
      const normalizedName = normalizeTaxonomyName(subject.name);
      return monitor.subjects.some((existing) =>
        existing.id !== subject.id && normalizeTaxonomyName(existing.name) === normalizedName,
      );
    })) throw new MonitorSubjectAlreadyExistsError();

    const normalizedSelections = Array.from(new Map(
      (input.questionBankSelections ?? [])
        .map(normalizeQuestionBankSelection)
        .map((selection) => [selection.selectionKey, selection] as const),
    ).values());
    const nextSubjectPosition = monitor.subjects.reduce((max, subject) => Math.max(max, subject.position), -1) + 1;

    return prisma.$transaction(async (transaction) => {
      if (input.name !== undefined || input.description !== undefined) {
        await transaction.monitor.update({
          where: { id: monitorId },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
          },
        });
      }
      const retainedSubjectIds = input.subjects.flatMap((subject) => subject.id ? [subject.id] : []);
      await transaction.monitorSubject.deleteMany({
        where: { monitorId, ...(retainedSubjectIds.length ? { id: { notIn: retainedSubjectIds } } : {}) },
      });

      for (const [subjectIndex, subject] of input.subjects.entries()) {
        const topicHierarchy = buildMonitorTopicHierarchy(subject.topics);
        const oldSubject = subject.id ? existingById.get(subject.id) : undefined;
        if (!oldSubject) {
          await transaction.monitorSubject.create({
            data: {
              monitorId,
              name: subject.name,
              position: nextSubjectPosition + subjectIndex,
              topics: { create: topicHierarchy.map((topic) => ({
                name: topic.name,
                definition: topic.definition,
                definitionOrigin: topic.definition ? 'TEACHER' : null,
                definitionUpdatedAt: topic.definition ? new Date() : null,
                position: topic.position,
                subtopics: { create: topic.subtopics.map((subtopic) => ({
                  name: subtopic.name,
                  position: subtopic.position,
                  subsubtopics: { create: subtopic.subsubtopics.map((subsubtopic) => ({ name: subsubtopic.name, position: subsubtopic.position })) },
                })) },
              })) },
            },
          });
          continue;
        }

        await transaction.monitorSubject.update({ where: { id: oldSubject.id }, data: { name: subject.name } });
        const desiredTopicNames = new Set(topicHierarchy.map((topic) => normalizeTaxonomyName(topic.name)));
        const removedTopics = oldSubject.topics.filter((topic) => !desiredTopicNames.has(normalizeTaxonomyName(topic.name)));
        if (removedTopics.length) await transaction.monitorTopic.deleteMany({ where: { id: { in: removedTopics.map((topic) => topic.id) }, subjectId: oldSubject.id } });

        for (const [topicIndex, desiredTopic] of topicHierarchy.entries()) {
          const oldTopic = oldSubject.topics.find((topic) => normalizeTaxonomyName(topic.name) === normalizeTaxonomyName(desiredTopic.name));
          if (!oldTopic) {
            await transaction.monitorTopic.create({
              data: {
                subjectId: oldSubject.id,
                name: desiredTopic.name,
                definition: desiredTopic.definition,
                definitionOrigin: desiredTopic.definition ? 'TEACHER' : null,
                definitionUpdatedAt: desiredTopic.definition ? new Date() : null,
                position: oldSubject.topics.reduce((max, topic) => Math.max(max, topic.position), -1) + 1 + topicIndex,
                subtopics: { create: desiredTopic.subtopics.map((subtopic) => ({
                  name: subtopic.name,
                  position: subtopic.position,
                  subsubtopics: { create: subtopic.subsubtopics.map((subsubtopic) => ({ name: subsubtopic.name, position: subsubtopic.position })) },
                })) },
              },
            });
            continue;
          }

          await transaction.monitorTopic.update({ where: { id: oldTopic.id }, data: {
            definition: desiredTopic.definition,
            definitionOrigin: desiredTopic.definition ? 'TEACHER' : null,
            definitionUpdatedAt: desiredTopic.definition ? new Date() : null,
          } });
          const desiredSubtopicNames = new Set(desiredTopic.subtopics.map((subtopic) => normalizeTaxonomyName(subtopic.name)));
          const removedSubtopics = oldTopic.subtopics.filter((subtopic) => !desiredSubtopicNames.has(normalizeTaxonomyName(subtopic.name)));
          if (removedSubtopics.length) await transaction.monitorSubtopic.deleteMany({ where: { id: { in: removedSubtopics.map((subtopic) => subtopic.id) }, monitorTopicId: oldTopic.id } });

          for (const [subtopicIndex, desiredSubtopic] of desiredTopic.subtopics.entries()) {
            const oldSubtopic = oldTopic.subtopics.find((subtopic) => normalizeTaxonomyName(subtopic.name) === normalizeTaxonomyName(desiredSubtopic.name));
            if (!oldSubtopic) {
              await transaction.monitorSubtopic.create({ data: {
                monitorTopicId: oldTopic.id,
                name: desiredSubtopic.name,
                position: oldTopic.subtopics.reduce((max, subtopic) => Math.max(max, subtopic.position), -1) + 1 + subtopicIndex,
                subsubtopics: { create: desiredSubtopic.subsubtopics.map((subsubtopic) => ({ name: subsubtopic.name, position: subsubtopic.position })) },
              } });
              continue;
            }

            const desiredSubsubtopicNames = new Set(desiredSubtopic.subsubtopics.map((subsubtopic) => normalizeTaxonomyName(subsubtopic.name)));
            const removedSubsubtopics = oldSubtopic.subsubtopics.filter((subsubtopic) => !desiredSubsubtopicNames.has(normalizeTaxonomyName(subsubtopic.name)));
            if (removedSubsubtopics.length) await transaction.monitorSubsubtopic.deleteMany({ where: { id: { in: removedSubsubtopics.map((subsubtopic) => subsubtopic.id) }, monitorSubtopicId: oldSubtopic.id } });
            for (const [subsubtopicIndex, desiredSubsubtopic] of desiredSubtopic.subsubtopics.entries()) {
              if (oldSubtopic.subsubtopics.some((subsubtopic) => normalizeTaxonomyName(subsubtopic.name) === normalizeTaxonomyName(desiredSubsubtopic.name))) continue;
              await transaction.monitorSubsubtopic.create({ data: {
                monitorSubtopicId: oldSubtopic.id,
                name: desiredSubsubtopic.name,
                position: oldSubtopic.subsubtopics.reduce((max, subsubtopic) => Math.max(max, subsubtopic.position), -1) + 1 + subsubtopicIndex,
              } });
            }
          }
        }
      }

      const refreshedSubjects = await transaction.monitorSubject.findMany({
        where: { monitorId },
        include: { topics: { include: { subtopics: { include: { subsubtopics: true } } } } },
      });
      const topicIds = refreshedSubjects.flatMap((subject) => subject.topics.map((topic) => topic.id));
      if (topicIds.length > 0) {
        await transaction.monitorQuestionBankSelection.deleteMany({ where: { monitorTopicId: { in: topicIds } } });
      }

      if (normalizedSelections.length > 0) {
        const subjectAliases = new Map<string, string>();
        for (const subject of input.subjects) {
          if (subject.id) {
            const oldName = existingById.get(subject.id)?.name;
            if (oldName) subjectAliases.set(normalizeTaxonomyName(oldName), normalizeTaxonomyName(subject.name));
          }
        }
        const selectionRows = normalizedSelections.map((selection) => {
          const selectionSubjectName = subjectAliases.get(normalizeTaxonomyName(selection.subject)) ?? normalizeTaxonomyName(selection.subject);
          const localSubject = refreshedSubjects.find((subject) => normalizeTaxonomyName(subject.name) === selectionSubjectName);
          const localTopic = localSubject?.topics.find((topic) => normalizeTaxonomyName(topic.name) === normalizeTaxonomyName(selection.topic));
          const localSubtopic = selection.subtopic
            ? localTopic?.subtopics.find((subtopic) => normalizeTaxonomyName(subtopic.name) === normalizeTaxonomyName(selection.subtopic))
            : null;
          const localSubsubtopic = selection.subsubtopic
            ? localSubtopic?.subsubtopics.find((subsubtopic) => normalizeTaxonomyName(subsubtopic.name) === normalizeTaxonomyName(selection.subsubtopic))
            : null;

          if (!localSubject || !localTopic || (selection.subtopic && !localSubtopic) || (selection.subsubtopic && !localSubsubtopic)) {
            throw new Error(`QUESTION_BANK_SELECTION_TOPIC_NOT_FOUND: ${selection.subject} / ${selection.topic}`);
          }
          return {
            monitorTopicId: localTopic.id,
            monitorSubtopicId: localSubtopic?.id ?? null,
            monitorSubsubtopicId: localSubsubtopic?.id ?? null,
            examType: selection.examType,
            board: selection.board,
            subtopic: selection.subtopic,
            subsubtopic: selection.subsubtopic,
            selectionKey: selection.selectionKey,
          };
        });
        await transaction.monitorQuestionBankSelection.createMany({ data: selectionRows, skipDuplicates: true });
      }

      return transaction.monitor.findUniqueOrThrow({ where: { id: monitorId }, include: this.monitorTree });
    }, { maxWait: 10_000, timeout: 60_000 });
  }

  async deleteSubject(userId: string, monitorId: string, subjectId: string) {
    const monitor = await prisma.monitor.findFirst({
      where: { id: monitorId, teacher: { userId } },
      include: { subjects: { select: { id: true } } },
    });
    if (!monitor) return null;
    if (!monitor.subjects.some((subject) => subject.id === subjectId)) return null;
    if (monitor.subjects.length <= 1) return { kind: 'MINIMUM_SUBJECT_REQUIRED' as const };

    await prisma.monitorSubject.deleteMany({
      where: { id: subjectId, monitorId },
    });

    return this.findOwnedByUserId(userId, monitorId);
  }

  async addTopic(userId: string, monitorId: string, subjectId: string, name: string, definition?: string) {
    const subject = await prisma.monitorSubject.findFirst({
      where: { id: subjectId, monitorId, monitor: { teacher: { userId } } },
      include: {
        topics: {
          orderBy: { position: 'asc' },
          include: { subtopics: { orderBy: { position: 'asc' }, include: { subsubtopics: { orderBy: { position: 'asc' } } } } },
        },
      },
    });
    if (!subject) return null;

    const hierarchy = buildMonitorTopicHierarchy([{ name, definition }]);
    const root = hierarchy[0];
    if (!root) return this.findOwnedByUserId(userId, monitorId);

    const existingTopic = subject.topics.find((topic) => normalizeTaxonomyName(topic.name) === normalizeTaxonomyName(root.name));
    if (!existingTopic) {
      const nextPosition = subject.topics.length > 0
        ? Math.max(...subject.topics.map((topic) => topic.position)) + 1
        : 0;
      await prisma.monitorTopic.create({
        data: {
          subjectId,
          name: root.name,
          definition: root.definition,
          definitionOrigin: root.definition ? 'TEACHER' : null,
          definitionUpdatedAt: root.definition ? new Date() : null,
          position: nextPosition,
          subtopics: {
            create: root.subtopics.map((subtopic) => ({
              name: subtopic.name,
              position: subtopic.position,
              subsubtopics: {
                create: subtopic.subsubtopics.map((subsubtopic) => ({ name: subsubtopic.name, position: subsubtopic.position })),
              },
            })),
          },
        },
      });
    } else {
      const localTopic = existingTopic;
      for (const subtopic of root.subtopics) {
        const existingSubtopic = localTopic.subtopics.find((candidate) => normalizeTaxonomyName(candidate.name) === normalizeTaxonomyName(subtopic.name));
        let localSubtopicId: string;
        let existingSubsubtopicNames: string[];
        if (!existingSubtopic) {
          const createdSubtopic = await prisma.monitorSubtopic.create({
            data: {
              monitorTopicId: localTopic.id,
              name: subtopic.name,
              position: localTopic.subtopics.length,
            },
          });
          localSubtopicId = createdSubtopic.id;
          existingSubsubtopicNames = [];
        } else {
          localSubtopicId = existingSubtopic.id;
          existingSubsubtopicNames = existingSubtopic.subsubtopics.map((candidate) => normalizeTaxonomyName(candidate.name));
        }
        for (const subsubtopic of subtopic.subsubtopics) {
          if (!existingSubsubtopicNames.includes(normalizeTaxonomyName(subsubtopic.name))) {
            await prisma.monitorSubsubtopic.create({
              data: {
                monitorSubtopicId: localSubtopicId,
                name: subsubtopic.name,
                position: existingSubsubtopicNames.length,
              },
            });
            existingSubsubtopicNames.push(normalizeTaxonomyName(subsubtopic.name));
          }
        }
      }
    }

    return this.findOwnedByUserId(userId, monitorId);
  }

  async deleteTopic(userId: string, monitorId: string, subjectId: string, topicId: string) {
    const subject = await prisma.monitorSubject.findFirst({
      where: { id: subjectId, monitorId, monitor: { teacher: { userId } } },
    });
    if (!subject) return null;

    await prisma.monitorTopic.deleteMany({
      where: { id: topicId, subjectId },
    });

    return this.findOwnedByUserId(userId, monitorId);
  }

  async update(
    userId: string,
    monitorId: string,
    data: {
      name?: string;
      description?: string | null;
      avatarUrl?: string | null;
      detailedDescription?: string | null;
      priceCents?: number;
      status?: 'DRAFT' | 'READY_TO_PUBLISH' | 'PUBLISHED' | 'PAUSED' | 'ARCHIVED';
    }
  ) {
    const monitor = await prisma.monitor.findFirst({
      where: { id: monitorId, teacher: { userId } },
      include: { teacher: { select: { teacherPercentage: true } } },
    });
    if (!monitor) return null;

    if (data.priceCents !== undefined || data.status === 'PUBLISHED') requireGrossPrice(quoteGrossPricing({
      type: 'MONITOR', priceCents: data.priceCents ?? monitor.priceCents, monitorTeacherPercentage: monitor.teacher?.teacherPercentage?.toString(),
    }));

    if (data.status === 'PUBLISHED') {
      const teacher = await prisma.teacher.findUnique({
        where: { id: monitor.teacherId },
        select: {
          status: true,
          paymentAccounts: {
            where: { environment: (process.env.ASAAS_ENV ?? 'SANDBOX').toUpperCase() },
            orderBy: { revision: 'desc' },
            take: 1,
            select: { status: true, generalStatus: true },
          },
        },
      });
      if (teacher?.status !== 'active') throw new TeacherProfilePublicationBlockedError();
      if (!canPublishMonitor({ allowPublishWithoutPaymentAccount: monitor.allowPublishWithoutPaymentAccount, account: teacher.paymentAccounts[0] ?? null })) {
        throw new MonitorPublicationBlockedError();
      }
      const subjects = await prisma.monitorSubject.findMany({
        where: { monitorId },
        select: {
          documents: { where: { status: 'READY' }, select: { topicId: true } },
          topics: { select: { id: true, questions: { take: 1, select: { id: true } } } },
        },
      });
      const topics = subjects.flatMap((subject) => subject.topics.map((topic) => ({ topic, documents: subject.documents })));
      if (topics.length === 0 || topics.some(({ topic, documents }) =>
        !documents.some((document) => document.topicId === null || document.topicId === topic.id) || topic.questions.length === 0
      )) throw new MonitorContentPublicationBlockedError();
    }

    await prisma.monitor.update({
      where: { id: monitorId },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        description: data.description !== undefined ? data.description : undefined,
        avatarUrl: data.avatarUrl !== undefined ? data.avatarUrl : undefined,
        detailedDescription: data.detailedDescription !== undefined ? data.detailedDescription : undefined,
        ...(data.priceCents !== undefined ? { priceCents: data.priceCents } : {}),
        ...(data.status !== undefined ? { status: data.status, publishedAt: data.status === 'PUBLISHED' ? new Date() : undefined } : {}),
      },
    });

    return this.findOwnedByUserId(userId, monitorId);
  }

  async setPublicationException(monitorId: string, allowed: boolean) {
    return prisma.monitor.update({ where: { id: monitorId }, data: { allowPublishWithoutPaymentAccount: allowed } });
  }

  async getQuestionBankCatalog() {
    const rows = await prisma.$queryRaw<Array<{
      board: string | null;
      exam_type: string;
      subject: string;
      topic: string;
      subtopic: string | null;
      subsubtopic: string | null;
      count: number;
    }>>`
      SELECT 
        NULLIF(board, '') as board,
        COALESCE(NULLIF(exam_type, ''), 'ENEM') as exam_type,
        subject,
        topic,
        subtopic,
        subsubtopic,
        COUNT(*)::int as count
      FROM question_bank_items
      WHERE status != 'DELETED'
      GROUP BY NULLIF(board, ''), COALESCE(NULLIF(exam_type, ''), 'ENEM'), subject, topic, subtopic, subsubtopic
      ORDER BY subject, topic, subtopic, subsubtopic
    `;

    return this.buildTaxonomyFromQuestionBank(rows);
  }

  private buildTaxonomyFromQuestionBank(rows: Array<{
    board: string | null;
    exam_type: string;
    subject: string;
    topic: string;
    subtopic: string | null;
    subsubtopic: string | null;
    count: number;
  }>) {
    type ProfileCountAccumulator = {
      examProfileIds: Set<string>;
      questionCountsMap: Map<string, number>;
    };
    const recordProfileCount = (node: ProfileCountAccumulator, profileId: string, rowCount: number) => {
      node.examProfileIds.add(profileId);
      node.questionCountsMap.set(profileId, (node.questionCountsMap.get(profileId) ?? 0) + rowCount);
    };
    const serializeProfileCounts = (counts: Map<string, number>) => Object.fromEntries(
      Array.from(counts.entries()).filter(([, count]) => count > 0),
    );

    let totalQuestions = 0;
    const examProfilesMap = new Map<string, {
      id: string;
      name: string;
      examType: string;
      board: string | null;
      category: string;
      description: string;
      badge: string;
      questionCount: number;
    }>();

    const subjectsMap = new Map<string, {
      id: string;
      name: string;
      category: string;
      totalQuestions: number;
      examProfileIds: Set<string>;
      questionCountsMap: Map<string, number>;
      topicsMap: Map<string, {
        id: string;
        name: string;
        totalQuestions: number;
        examProfileIds: Set<string>;
        questionCountsMap: Map<string, number>;
        subtopicsMap: Map<string, {
          id: string;
          name: string;
          questionCount: number;
          examProfileIds: Set<string>;
          questionCountsMap: Map<string, number>;
          subsubtopicsMap: Map<string, {
            id: string;
            name: string;
            questionCount: number;
            examProfileIds: Set<string>;
            questionCountsMap: Map<string, number>;
          }>;
        }>;
      }>;
    }>();

    for (const row of rows) {
      const rowCount = Number(row.count) || 0;
      totalQuestions += rowCount;

      // Agregação de Perfis de Prova & Bancas
      const rawExamType = (row.exam_type || 'ENEM').trim().toUpperCase();
      const rawBoard = row.board?.trim() || null;
      const rawExamName = rawBoard || rawExamType;
      const examKey = `${rawExamType}|${rawBoard || ''}`;
      const profileId = `${rawExamType}${rawBoard ? `-${rawBoard}` : ''}`.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      if (!examProfilesMap.has(examKey)) {
        examProfilesMap.set(examKey, {
          id: profileId,
          name: rawExamName,
          examType: rawExamType,
          board: rawBoard,
          category: this.inferExamCategory(`${rawExamType} ${rawExamName}`),
          description: this.inferExamDescription(`${rawExamType} ${rawExamName}`),
          badge: this.inferExamBadge(rawExamName),
          questionCount: 0,
        });
      }
      const prof = examProfilesMap.get(examKey)!;
      prof.questionCount += rowCount;

      // Agregação por Matéria (Subject)
      const subjectName = (row.subject || 'Geral').trim();
      if (!subjectsMap.has(subjectName)) {
        subjectsMap.set(subjectName, {
          id: subjectName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          name: subjectName,
          category: this.inferSubjectCategory(subjectName),
          totalQuestions: 0,
          examProfileIds: new Set<string>(),
          questionCountsMap: new Map<string, number>(),
          topicsMap: new Map(),
        });
      }
      const subj = subjectsMap.get(subjectName)!;
      subj.totalQuestions += rowCount;
      recordProfileCount(subj, profileId, rowCount);

      // Agregação por Tópico (Topic)
      // Usa o slug como chave do Map para evitar que variações de nome (acentos/espaços)
      // gerem entradas separadas com IDs duplicados.
      const topicName = (row.topic || 'Geral').trim();
      const topicSlug = topicName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const topicMapKey = `${subj.id}-${topicSlug}`;
      if (!subj.topicsMap.has(topicMapKey)) {
        subj.topicsMap.set(topicMapKey, {
          id: topicMapKey,
          name: topicName,
          totalQuestions: 0,
          examProfileIds: new Set<string>(),
          questionCountsMap: new Map<string, number>(),
          subtopicsMap: new Map(),
        });
      }
      const topicObj = subj.topicsMap.get(topicMapKey)!;
      topicObj.totalQuestions += rowCount;
      recordProfileCount(topicObj, profileId, rowCount);

      // Agregação por Subtópico (Subtopic) e Subsubtópico (Subsubtopic)
      const rawSubtopic = (row.subtopic || '').trim();
      const rawSubsubtopic = (row.subsubtopic || '').trim();

      const subtopicName = rawSubtopic || (rawSubsubtopic ? topicName : 'Geral');
      const subtopicSlug = subtopicName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const subtopicId = `${topicObj.id}-${subtopicSlug}`;
      const subtopicMapKey = subtopicId; // já é único pois inclui o topicId

      if (!topicObj.subtopicsMap.has(subtopicMapKey)) {
        topicObj.subtopicsMap.set(subtopicMapKey, {
          id: subtopicId,
          name: subtopicName,
          questionCount: 0,
          examProfileIds: new Set<string>(),
          questionCountsMap: new Map<string, number>(),
          subsubtopicsMap: new Map(),
        });
      }
      const subtopicObj = topicObj.subtopicsMap.get(subtopicMapKey)!;
      subtopicObj.questionCount += rowCount;
      recordProfileCount(subtopicObj, profileId, rowCount);

      if (rawSubsubtopic) {
        const rawSubsubtopicSlug = rawSubsubtopic.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const subsubtopicId = `${subtopicId}-${rawSubsubtopicSlug}`;
        const subsubtopicMapKey = subsubtopicId;
        if (!subtopicObj.subsubtopicsMap.has(subsubtopicMapKey)) {
          subtopicObj.subsubtopicsMap.set(subsubtopicMapKey, {
            id: subsubtopicId,
            name: rawSubsubtopic,
            questionCount: 0,
            examProfileIds: new Set<string>(),
            questionCountsMap: new Map<string, number>(),
          });
        }
        const subsubObj = subtopicObj.subsubtopicsMap.get(subsubtopicMapKey)!;
        subsubObj.questionCount += rowCount;
        recordProfileCount(subsubObj, profileId, rowCount);
      }
    }

    const examProfiles = Array.from(examProfilesMap.values()).filter((p) => p.questionCount > 0);

    const subjects = Array.from(subjectsMap.values()).map((s) => ({
      id: s.id,
      name: s.name,
      category: s.category,
      totalQuestions: s.totalQuestions,
      examProfileIds: Array.from(s.examProfileIds),
      questionCountsByProfile: serializeProfileCounts(s.questionCountsMap),
      topics: Array.from(s.topicsMap.values()).map((t) => ({
        id: t.id,
        name: t.name,
        totalQuestions: t.totalQuestions,
        examProfileIds: Array.from(t.examProfileIds),
        questionCountsByProfile: serializeProfileCounts(t.questionCountsMap),
        subtopics: Array.from(t.subtopicsMap.values()).map((st) => ({
          id: st.id,
          name: st.name,
          questionCount: st.questionCount,
          examProfileIds: Array.from(st.examProfileIds),
          questionCountsByProfile: serializeProfileCounts(st.questionCountsMap),
          subsubtopics: Array.from(st.subsubtopicsMap.values()).map((sst) => ({
            id: sst.id,
            name: sst.name,
            questionCount: sst.questionCount,
            examProfileIds: Array.from(sst.examProfileIds),
            questionCountsByProfile: serializeProfileCounts(sst.questionCountsMap),
          })),
        })),
      })),
    }));

    return {
      totalQuestions,
      examProfiles,
      subjects,
    };
  }

  private inferExamCategory(name: string): string {
    const s = name.toLowerCase();
    if (s.includes('enem') || s.includes('vestibular') || s.includes('fuvest') || s.includes('unicamp') || s.includes('vunesp') || s.includes('uerj') || s.includes('uf')) {
      return 'Vestibulares & ENEM';
    }
    if (s.includes('cebraspe') || s.includes('cespe') || s.includes('fgv') || s.includes('fcc') || s.includes('cesgranrio') || s.includes('quadrix') || s.includes('concurso')) {
      return 'Concursos Públicos';
    }
    if (s.includes('ita') || s.includes('ime') || s.includes('espcex') || s.includes('afa') || s.includes('militar')) {
      return 'Militares & Técnicos';
    }
    if (s.includes('oab') || s.includes('policia') || s.includes('pf') || s.includes('prf') || s.includes('magistratura') || s.includes('defensoria')) {
      return 'Carreiras Jurídicas & OAB';
    }
    if (s.includes('med') || s.includes('enare') || s.includes('residencia') || s.includes('sus') || s.includes('saude')) {
      return 'Saúde & Residência';
    }
    return 'Geral';
  }

  private inferExamDescription(name: string): string {
    const s = name.toLowerCase();
    if (s.includes('enem')) {
      return 'Exame Nacional do Ensino Médio — Questões oficiais do banco com matriz de habilidades.';
    }
    if (s.includes('fuvest')) {
      return 'Universidade de São Paulo — Questões conceituais clássicas e discursivas.';
    }
    if (s.includes('cebraspe') || s.includes('cespe')) {
      return 'Banca Cebraspe — Padrão Certo/Errado com penalização por erro e múltipla escolha.';
    }
    if (s.includes('fgv')) {
      return 'Fundação Getulio Vargas — Casos práticos, português aprofundado e raciocínio analítico.';
    }
    return `Questões oficiais e catalogadas da banca/exame ${name}.`;
  }

  private inferExamBadge(name: string): string {
    const s = name.toLowerCase();
    if (s.includes('enem')) return 'Nacional';
    if (s.length <= 8) return name.toUpperCase();
    return 'Oficial';
  }

  private inferSubjectCategory(subject: string): string {
    const s = subject.toLowerCase();
    if (s.includes('matemática') || s.includes('física') || s.includes('estatística') || s.includes('raciocínio')) return 'Ciências Exatas';
    if (s.includes('biologia') || s.includes('química') || s.includes('natureza')) return 'Ciências da Natureza';
    if (s.includes('português') || s.includes('literatura') || s.includes('redação') || s.includes('inglês') || s.includes('espanhol')) return 'Linguagens';
    if (s.includes('história') || s.includes('geografia') || s.includes('filosofia') || s.includes('sociologia') || s.includes('humanas')) return 'Ciências Humanas';
    if (s.includes('direito') || s.includes('administração') || s.includes('legislação')) return 'Carreiras & Concursos';
    return 'Geral';
  }
}
