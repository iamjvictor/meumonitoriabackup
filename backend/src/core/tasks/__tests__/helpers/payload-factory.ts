import type { TaskPayloads } from '../../task-queue.js';

export const taskPayloadFixtures: { [Q in keyof TaskPayloads]: TaskPayloads[Q] } = {
  'payments-webhooks': { eventId: 'evt_test_001' },
  'monitor-documents': { documentId: 'doc_test_001' },
  'monitor-question-bank-materialization': { runId: 'materialization_test_001' },
  'monitor-weekly-simulations': { simulationId: 'simulation_test_001' },
  'video-processing': { videoId: 'video_test_001', version: 1, dispatchKey: 'video:video_test_001:v1:req_001' },
};

export function makeTaskPayload<Q extends keyof TaskPayloads>(queue: Q): TaskPayloads[Q] {
  return { ...taskPayloadFixtures[queue] } as TaskPayloads[Q];
}
