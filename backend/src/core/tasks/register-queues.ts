import { registerBullMqQueue } from './index.js';
import { QUESTION_BANK_MATERIALIZATION_JOB_OPTIONS } from '../../queues/question-bank-materialization.queue-options.js';

registerBullMqQueue('monitor-documents', async () => ({ queue: (await import('../../queues/document.queue.js')).documentQueue, jobName: 'process-document' }));
registerBullMqQueue('monitor-question-bank-materialization', async () => ({ queue: (await import('../../queues/question-bank-materialization.queue.js')).questionBankMaterializationQueue, jobName: 'materialize', jobOptions: QUESTION_BANK_MATERIALIZATION_JOB_OPTIONS }));
registerBullMqQueue('monitor-weekly-simulations', async () => ({ queue: (await import('../../queues/weekly-simulation.queue.js')).weeklySimulationQueue, jobName: 'generate-weekly-simulation' }));
