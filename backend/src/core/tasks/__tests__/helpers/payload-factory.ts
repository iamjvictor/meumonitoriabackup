import type { TaskPayloads } from '../../task-queue.js';

export const taskPayloadFixtures: { [Q in keyof TaskPayloads]: TaskPayloads[Q] } = {
  'payments-webhooks': { eventId: 'evt_test_001' },
  'monitor-documents': { documentId: 'doc_test_001' },
  'monitor-question-bank-materialization': { runId: 'materialization_test_001' },
  'monitor-weekly-simulations': { simulationId: 'simulation_test_001' },
  'document-reading-copy': { documentId: '00000000-0000-4000-8000-000000000003' },
  'document-stage-check': { jobId: '00000000-0000-4000-8000-000000000001', documentId: '00000000-0000-4000-8000-000000000002', attempts: 1, stage: 'DOC_CHUNKER_HTTP' },
  'video-processing': { videoId: 'video_test_001', version: 1, dispatchKey: 'video:video_test_001:v1:req_001' },
  'email-outbox': { outboxId: '00000000-0000-4000-8000-0000000000e1' },
};

export function makeTaskPayload<Q extends keyof TaskPayloads>(queue: Q): TaskPayloads[Q] {
  return { ...taskPayloadFixtures[queue] } as TaskPayloads[Q];
}
