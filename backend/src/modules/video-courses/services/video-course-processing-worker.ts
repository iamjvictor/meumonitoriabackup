import type { PrismaClient } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import { requestVideoProcessing, type VideoProcessorEnv } from './video-course-processor.js';
import { processVideoToGcsHls } from './local-gcs-video-processor.js';
import { createCourseVideoGcsStorage, type CourseVideoStorage } from '../storage/course-video-gcs.storage.js';

type ClaimedJob = { id: string; videoId: string; storageKey: string; providerJobId: string | null; idempotencyKey: string; attempts: number; lessonId: string };
type WorkerDb = Pick<PrismaClient, '$queryRaw' | '$transaction' | 'videoCourseProcessingJob' | 'videoCourseVideo' | 'videoCourseLesson'>;

export class VideoCourseProcessingWorker {
  constructor(
    private readonly db: WorkerDb = prisma,
    private readonly env: VideoProcessorEnv = process.env,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => Date = () => new Date(),
    private readonly videoStorage: CourseVideoStorage = createCourseVideoGcsStorage(env),
  ) {}

  async runOnce(): Promise<boolean> {
    await this.requeueConfiguredFailures();
    const [job] = await this.db.$queryRaw<ClaimedJob[]>`
      WITH next_job AS (
        SELECT id
        FROM video_course_processing_jobs
        WHERE (status = 'PENDING' AND available_at <= NOW())
           OR (status = 'PROCESSING' AND locked_at < NOW() - INTERVAL '5 minutes')
        ORDER BY available_at ASC, created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE video_course_processing_jobs AS job
      SET status = 'PROCESSING', attempts = job.attempts + 1, locked_at = NOW(), updated_at = NOW()
      FROM next_job, video_course_videos AS video, video_course_lessons AS lesson
      WHERE job.id = next_job.id AND video.id = job.video_id AND lesson.id = video.lesson_id
      RETURNING job.id, job.video_id AS "videoId", video.storage_key AS "storageKey",
                job.provider_job_id AS "providerJobId", job.idempotency_key AS "idempotencyKey", job.attempts, lesson.id AS "lessonId"
    `;
    if (!job) return false;

    try {
      const result = this.env.VIDEO_COURSES_PROCESSOR_MODE === 'LOCAL_FFMPEG'
        ? { status: 'READY' as const, ...(await processVideoToGcsHls({ env: this.env, storage: this.videoStorage, videoId: job.videoId, sourceKey: job.storageKey })) }
        : await requestVideoProcessing({ env: this.env, fetcher: this.fetcher, videoId: job.videoId, idempotencyKey: job.idempotencyKey, sourceKey: job.storageKey, providerJobId: job.providerJobId });
      if (result.status === 'PROCESSING') {
        await this.db.$transaction(async (tx) => {
          await tx.videoCourseProcessingJob.update({ where: { id: job.id }, data: { status: 'PENDING', providerJobId: result.providerJobId, availableAt: new Date(this.now().getTime() + 15_000), lockedAt: null, errorCode: null } });
          await tx.videoCourseVideo.update({ where: { id: job.videoId }, data: { processingStatus: 'PROCESSING', errorCode: null } });
        });
      } else if (result.status === 'READY') {
        await this.db.$transaction(async (tx) => {
          await tx.videoCourseVideo.update({ where: { id: job.videoId }, data: { processingStatus: 'READY', outputKey: result.outputKey, errorCode: null } });
          await tx.videoCourseLesson.update({ where: { id: job.lessonId }, data: { durationSeconds: result.durationSeconds } });
          await tx.videoCourseProcessingJob.update({ where: { id: job.id }, data: { status: 'COMPLETED', completedAt: this.now(), lockedAt: null, errorCode: null } });
        });
      } else {
        await this.markFailed(job, result.errorCode);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'VIDEO_PROCESSOR_FAILED';
      if (message.startsWith('VIDEO_PROCESSOR_NOT_CONFIGURED:')) await this.markFailed(job, 'VIDEO_PROCESSOR_NOT_CONFIGURED');
      else if (job.attempts >= 5) await this.markFailed(job, 'VIDEO_PROCESSOR_RETRIES_EXHAUSTED');
      else {
        const delayMs = Math.min(60_000, 2 ** (job.attempts - 1) * 2_000);
        await this.db.$transaction(async (tx) => {
          await tx.videoCourseProcessingJob.update({ where: { id: job.id }, data: { status: 'PENDING', availableAt: new Date(this.now().getTime() + delayMs), lockedAt: null, errorCode: message.replace(/[^A-Z0-9_:-]/gi, '_').slice(0, 80) } });
          await tx.videoCourseVideo.update({ where: { id: job.videoId }, data: { processingStatus: 'PROCESSING', errorCode: null } });
        });
      }
    }
    return true;
  }

  private async markFailed(job: ClaimedJob, errorCode: string) {
    await this.db.$transaction(async (tx) => {
      await tx.videoCourseProcessingJob.update({ where: { id: job.id }, data: { status: 'FAILED', lockedAt: null, errorCode, completedAt: null } });
      await tx.videoCourseVideo.update({ where: { id: job.videoId }, data: { processingStatus: 'FAILED', errorCode } });
    });
  }

  private async requeueConfiguredFailures() {
    if (!this.env.COURSE_VIDEOS_GCS_BUCKET || (this.env.VIDEO_COURSES_PROCESSOR_MODE !== 'LOCAL_FFMPEG' && (!this.env.VIDEO_COURSES_PROCESSOR_URL || !this.env.VIDEO_COURSES_PROCESSOR_TOKEN))) return;
    const failed = await this.db.videoCourseProcessingJob.findMany({ where: { status: 'FAILED', errorCode: 'VIDEO_PROCESSOR_NOT_CONFIGURED' }, select: { id: true, videoId: true } });
    for (const job of failed) {
      await this.db.$transaction(async (tx) => {
        await tx.videoCourseProcessingJob.update({ where: { id: job.id }, data: { status: 'PENDING', attempts: 0, availableAt: this.now(), lockedAt: null, errorCode: null } });
        await tx.videoCourseVideo.update({ where: { id: job.videoId }, data: { processingStatus: 'QUEUED', errorCode: null } });
      });
    }
  }
}
