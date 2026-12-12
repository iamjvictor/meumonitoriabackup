import '../core/tasks/register-queues.js';
import { getTaskQueue } from '../core/tasks/index.js';
import { enqueueQuestionBank } from '../core/tasks/producer.js';
import type { AddMonitorSubjectsInput, CreateMonitorInput } from '../models/monitor.model.js';
import { normalizeQuestionBankSelection } from '../modules/question-bank/services/question-bank-selection.service.js';
import { QuestionBankMaterializationService } from '../modules/question-bank/services/question-bank-materialization.service.js';
import { MonitorRepository } from '../repositories/monitor.repository.js';
import type { PublicTeacherProfileCache } from '../cache/public-teacher-profile.cache.js';

export type QuestionBankMaterializationEnqueuer = { enqueue(runId: string, generation?: number): Promise<unknown> };
const defaultMaterializationEnqueuer: QuestionBankMaterializationEnqueuer = {
  async enqueue(runId, generation) { return enqueueQuestionBank(getTaskQueue(), runId, generation); },
};

export class MonitorService {
  constructor(
    private readonly repository: MonitorRepository,
    private readonly materializationService: QuestionBankMaterializationService = new QuestionBankMaterializationService(),
    private readonly publicProfileCache?: PublicTeacherProfileCache,
    private readonly materializationEnqueuer: QuestionBankMaterializationEnqueuer = defaultMaterializationEnqueuer,
  ) {}

  async createDraft(userId: string, input: CreateMonitorInput) {
    console.log('Criacao de Monitor de IA iniciada', {
      event: 'monitor.create_started',
      userId,
      subjectCount: input.subjects.length,
      topicCount: input.subjects.reduce((total, subject) => total + subject.topics.length, 0),
      questionBankSelectionCount: input.questionBankSelections?.length ?? 0,
    });

    const result = await this.repository.createDraft(userId, input);
    if (result.kind !== 'CREATED') return result;

    console.log('Árvore do Monitor e seleções persistidas', {
      event: 'monitor.create_tree_persisted',
      userId,
      monitorId: result.monitor.id,
      status: result.monitor.status,
      subjects: result.monitor.subjects.map((subject) => ({
        id: subject.id,
        name: subject.name,
        topics: subject.topics.map((topic) => ({
          id: topic.id,
          name: topic.name,
          questionBankSelections: topic.questionBankSelections,
        })),
      })),
    });

    const materializationRun = result.materializationRun;
    if (!materializationRun) {
      console.log('Monitor sem seleções do acervo; materialização não executada', {
        event: 'monitor.question_bank_materialization_skipped',
        monitorId: result.monitor.id,
        reason: 'NO_QUESTION_BANK_SELECTIONS',
      });
      return { ...result, materialization: null };
    }

    console.log('Materialização do acervo registrada para processamento assíncrono', {
      event: 'monitor.question_bank_materialization_queued',
      monitorId: result.monitor.id,
      runId: materializationRun.id,
      totalSelected: materializationRun.totalSelected,
    });

    try {
      void this.materializationEnqueuer.enqueue(materializationRun.id).catch((error) => {
        console.error('Falha ao publicar materialização; execução será recuperada pelo worker', {
          event: 'monitor.question_bank_materialization_enqueue_failed',
          monitorId: result.monitor.id,
          runId: materializationRun.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    } catch (error) {
      console.error('Falha ao iniciar publicação; execução será recuperada pelo worker', {
        event: 'monitor.question_bank_materialization_enqueue_failed',
        monitorId: result.monitor.id,
        runId: materializationRun.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return { ...result, materialization: materializationRun };
  }

  async findAllOwnedByUserId(userId: string) {
    return this.repository.findAllOwnedByUserId(userId);
  }

  async findOwnedByUserId(userId: string, monitorId: string) {
    return this.repository.findOwnedByUserId(userId, monitorId);
  }

  async getQuestionBankMaterialization(userId: string, monitorId: string) {
    return this.repository.findQuestionBankMaterializationRunOwnedByUser(userId, monitorId);
  }

  async retryQuestionBankMaterialization(userId: string, monitorId: string) {
    const current = await this.repository.findQuestionBankMaterializationRunOwnedByUser(userId, monitorId);
    if (!current) return null;
    if (current.status !== 'FAILED') return { kind: 'NOT_RETRYABLE' as const, run: current };

    const run = await this.repository.reserveQuestionBankMaterializationRetry(userId, monitorId);
    if (!run) {
      const latest = await this.repository.findQuestionBankMaterializationRunOwnedByUser(userId, monitorId);
      return latest ? { kind: 'NOT_RETRYABLE' as const, run: latest } : null;
    }
    try {
      void this.materializationEnqueuer.enqueue(run.id, Math.floor(run.attempts / 3)).catch((error) => {
        console.error('Falha ao publicar retry; execução será recuperada pelo worker', {
          event: 'monitor.question_bank_materialization_retry_enqueue_failed',
          monitorId,
          runId: run.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    } catch (error) {
      console.error('Falha ao iniciar publicação de retry; execução será recuperada pelo worker', {
        event: 'monitor.question_bank_materialization_retry_enqueue_failed',
        monitorId,
        runId: run.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { kind: 'QUEUED' as const, run };
  }

  async addSubject(userId: string, monitorId: string, name: string, topics: string[] = [], examProfiles: Array<{ subject: string; examType: string; board?: string | null }> = []) {
    const result = await this.repository.addSubject(userId, monitorId, name, topics, examProfiles);
    await this.invalidatePublicProfile(monitorId);
    return result;
  }

  async addSubjectsFromDraft(userId: string, monitorId: string, input: AddMonitorSubjectsInput) {
    const monitor = await this.repository.addSubjectsFromDraft(userId, monitorId, input);
    if (!monitor) return null;

    const selections = monitor.subjects
      .flatMap((subject) => subject.topics.flatMap((topic) => topic.questionBankSelections.map((selection) => {
        const [topicName] = topic.name.split(' > ');
        return {
          monitorTopicId: topic.id,
          monitorSubjectId: subject.id,
          monitorSubtopicId: selection.monitorSubtopicId ?? null,
          monitorSubsubtopicId: selection.monitorSubsubtopicId ?? null,
          selection: normalizeQuestionBankSelection({
            subject: subject.name,
            topic: topicName ?? topic.name,
            examType: selection.examType,
            board: selection.board,
            subtopic: selection.subtopic,
            subsubtopic: selection.subsubtopic,
          }),
        };
      })));

    const materialization = selections.length > 0
      ? await this.materializationService.materialize({
          teacherId: monitor.teacher.id,
          monitorId,
          selections,
        })
      : null;
    const refreshedMonitor = materialization ? await this.repository.findOwnedByUserId(userId, monitorId) : monitor;
    await this.invalidatePublicProfile(monitorId);
    return { monitor: refreshedMonitor ?? monitor, materialization };
  }

  async deleteSubject(userId: string, monitorId: string, subjectId: string) {
    const result = await this.repository.deleteSubject(userId, monitorId, subjectId);
    await this.invalidatePublicProfile(monitorId);
    return result;
  }

  async addTopic(userId: string, monitorId: string, subjectId: string, name: string, definition?: string) {
    const result = await this.repository.addTopic(userId, monitorId, subjectId, name, definition);
    await this.invalidatePublicProfile(monitorId);
    return result;
  }

  async deleteTopic(userId: string, monitorId: string, subjectId: string, topicId: string) {
    const result = await this.repository.deleteTopic(userId, monitorId, subjectId, topicId);
    await this.invalidatePublicProfile(monitorId);
    return result;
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
    const result = await this.repository.update(userId, monitorId, data);
    if (result) await this.invalidatePublicProfile(monitorId);
    return result;
  }

  private async invalidatePublicProfile(monitorId: string) {
    if (!this.publicProfileCache) return;
    const pageSlug = await this.repository.findTeacherPageSlugByMonitorId(monitorId);
    if (!pageSlug) return;
    try {
      await this.publicProfileCache.invalidate(pageSlug);
      console.log('Cache Redis do perfil público invalidado após alteração de monitor', {
        event: 'teacher.public_profile_cache_invalidated_by_monitor_change',
        pageSlug,
        monitorId,
      });
    } catch (error) {
      console.warn('Falha ao invalidar cache público após alteração de monitor', {
        event: 'teacher.public_profile_cache_monitor_invalidation_failed',
        pageSlug,
        monitorId,
        errorType: error instanceof Error ? error.name : 'UnknownError',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  setPublicationException(adminUserId: string, monitorId: string, allowed: boolean) {
    void adminUserId;
    return this.repository.setPublicationException(monitorId, allowed);
  }

  async getQuestionBankCatalog() {
    return this.repository.getQuestionBankCatalog();
  }
}
