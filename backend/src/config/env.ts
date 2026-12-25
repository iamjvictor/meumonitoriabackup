import dotenv from 'dotenv';
import { z } from 'zod';
import { databasePoolConfigSchema } from './db-pool-config.js';
import { directUploadTicketSecretSchema } from './direct-upload-ticket-secret.js';

// No desenvolvimento, o .env do projeto prevalece sobre variáveis antigas do
// terminal. Testes e produção preservam valores injetados, como URLs isoladas.
dotenv.config({ override: process.env.NODE_ENV === 'development' });

export function isValidAsaasCredentialEncryptionKey(value: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return false;
  try {
    return Buffer.from(value, 'base64').length === 32;
  } catch {
    return false;
  }
}

const envSchema = z.object({
  ...databasePoolConfigSchema.shape,
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  SUPABASE_URL: z.string().url().refine((value) => !value.includes('/rest/v1'), {
    message: 'SUPABASE_URL deve ser a URL raiz do projeto, sem /rest/v1',
  }),
  SUPABASE_PUBLISHABLE_KEY: z.string().min(1),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  // Segredo próprio do ticket HMAC do upload direto (não reutilizar a service_role). Opcional: sem ela, há fallback com aviso.
  DIRECT_UPLOAD_TICKET_SECRET: directUploadTicketSecretSchema,
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  PUBLIC_API_URL: z.string().url().optional(),
  PUBLIC_FRONT_URL: z.string().url().optional(),
  DOCUMENT_INGESTION_V3_ENABLED: z.preprocess((value) => value === 'true', z.boolean()).default(false),
  DOCUMENT_PARSER_TRANSPORT: z.enum(['http', 'cloud_run_job']).default('http'),
  DOCUMENT_PARSER_BASE_URL: z.string().url().optional(),
  GOOGLE_CLOUD_PROJECT: z.string().optional(),
  CLOUD_RUN_JOB_PROJECT: z.string().min(1).optional(),
  CLOUD_RUN_JOB_REGION: z.string().min(1).optional(),
  CLOUD_RUN_JOB_NAME: z.string().min(1).optional(),
  CLOUD_RUN_JOB_INPUT_BUCKET: z.string().min(3).optional(),
  CLOUD_RUN_JOB_OUTPUT_BUCKET: z.string().min(3).optional(),
  CLOUD_RUN_JOB_IMAGE_DIGEST: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
  CLOUD_RUN_JOB_ENABLE_OCR: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  CLOUD_RUN_JOB_POLL_INTERVAL_MS: z.coerce.number().int().positive().max(30_000).default(2_000),
  // Prefixo privado opcional (ex.: canary-20261130/) para as chaves de objetos GCS do
  // adaptador; vazio preserva o comportamento existente (inputs/, outputs/).
  CLOUD_RUN_JOB_KEY_PREFIX: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}\/?$/).optional()),
  DOCUMENT_PARSER_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  // Limite de reprocessamentos MANUAIS por documento (botão "Tentar novamente"); 0 desliga o reprocesso manual.
  DOCUMENT_REPROCESS_LIMIT: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.coerce.number().int().min(0).max(100).default(3)),
  DOCUMENT_TEXT_SOURCE: z.enum(['pdfjs', 'docling', 'auto']).default('pdfjs'),
  DOCUMENT_EXTRACTION_CONTENT_LOG_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  DOCUMENT_EXTRACTION_CONTENT_LOG_MAX_CHARS: z.coerce.number().int().positive().max(50_000).default(2_000),
  DOCUMENT_CHUNKER_BASE_URL: z.string().url().optional(),
  DOCUMENT_CHUNKER_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  DOCUMENT_CHUNKER_MAX_RESPONSE_BYTES: z.coerce.number().int().positive().default(20 * 1024 * 1024),
  LARGE_DOCUMENT_UPLOAD_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  LARGE_DOCUMENT_UPLOAD_MAX_BYTES: z.coerce.number().int().min(50 * 1024 * 1024).default(200 * 1024 * 1024),
  LARGE_DOCUMENT_UPLOAD_MIN_BYTES: z.coerce.number().int().positive().max(50 * 1024 * 1024).default(50 * 1024 * 1024),
  LARGE_DOCUMENT_UPLOAD_TICKET_TTL_MS: z.coerce.number().int().min(15 * 60_000).default(24 * 60 * 60_000),
  LARGE_DOCUMENT_UPLOAD_ALLOW_QUESTIONS: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  DOCUMENT_ORIGINALS_BUCKET: z.string().trim().min(1).optional(),
  DOCUMENT_READING_COPY_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KNOWLEDGE_BATCH_PROCESSING_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  // PDFs comuns (sem original por referência) em lotes: opção separada. KNOWLEDGE_BATCH_PROCESSING_ENABLED sozinha só atende livros grandes.
  KNOWLEDGE_SMALL_PDF_BATCH_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  // Word, PowerPoint, texto e foto viram PDF antes do leitor. Exige LibreOffice e qpdf na imagem (Dockerfile.cloudrun).
  DOCUMENT_CONVERSION_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  // Todo material de estudo (PDF comum, Word, slide, foto) segue o caminho em lotes dos livros, com o original no GCS.
  KNOWLEDGE_ALL_DOCUMENTS_IN_BATCHES: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  // Lotes simultâneos de um mesmo documento e figuras descritas ao mesmo tempo na etapa final.
  KNOWLEDGE_DOCUMENT_PARALLEL_BATCHES: z.coerce.number().int().min(1).max(8).default(1),
  KNOWLEDGE_VISUAL_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  KNOWLEDGE_BATCH_SIZE: z.coerce.number().int().min(1).max(20).default(10),
  KNOWLEDGE_BATCH_MIN_PAGES: z.coerce.number().int().min(1).default(1),
  KNOWLEDGE_BATCH_TIMEOUT_MS: z.coerce.number().int().min(2_000).max(7_200_000).default(600_000),
  KNOWLEDGE_DOC_TIMEOUT_SECONDS: z.coerce.number().positive().max(7200).default(540),
  KNOWLEDGE_DO_OCR: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  KNOWLEDGE_FORMULA_ENRICHMENT: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  // Leitura das fórmulas por modelo de visão (o job do parser precisa do segredo OPENROUTER_API_KEY). Ausente = modelo local do Docling.
  KNOWLEDGE_FORMULA_STAGE: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['openrouter-v1']).optional()),
  KNOWLEDGE_TABLE_STRUCTURE: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  KNOWLEDGE_OCR_SCALE: z.coerce.number().positive().max(8).default(3),
  KNOWLEDGE_OCR_CONFIDENCE_POLICY: z.enum(['required-v1']).optional(),
  KNOWLEDGE_OCR_REVIEW_THRESHOLD: z.coerce.number().min(0).max(1).default(0.85),
  KNOWLEDGE_IMAGES_SCALE: z.coerce.number().positive().max(8).default(1),
  KNOWLEDGE_NUM_THREADS: z.coerce.number().int().min(1).max(64).default(4),
  KNOWLEDGE_DOCUMENT_BUDGET_SECONDS: z.coerce.number().int().positive().default(14_400),
  KNOWLEDGE_BATCH_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(2).default(2),
  KNOWLEDGE_BATCH_RETRY_DELAY_MS: z.coerce.number().int().positive().default(30_000),
  KNOWLEDGE_BATCH_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(660_000),
  KNOWLEDGE_BATCH_SERVICE_TOKEN: z.string().optional(),
  // Livros grandes: o worker lê o original por referência (sem baixar), planeja lotes pela inspeção leve
  // e processa em fatias curtas com continuação na fila. Desligado por padrão.
  KNOWLEDGE_ORIGINAL_REF_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KNOWLEDGE_LARGE_SCANNED_PAGES_PER_BATCH: z.coerce.number().int().min(1).max(20).default(10),
  KNOWLEDGE_LARGE_MAX_BATCHES_PER_SLICE: z.coerce.number().int().min(1).max(50).default(5),
  KNOWLEDGE_LARGE_SLICE_MAX_MS: z.coerce.number().int().min(60_000).max(25 * 60_000).default(15 * 60_000),
  // Menor que as 2 vagas da fila monitor-documents: um livro nunca impede os PDFs comuns de andar.
  KNOWLEDGE_LARGE_GLOBAL_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(1),
  KNOWLEDGE_LARGE_THROTTLE_DELAY_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
  DOCUMENT_VISUAL_ASSETS_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  DOCUMENT_VISUAL_DESCRIPTION_MODEL: z.string().min(1).default('deepseek/deepseek-v4.1-flash'),
  CHAT_IMAGE_INPUT_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  CHAT_IMAGE_MODEL: z.string().min(1).default('deepseek/deepseek-v4.1-flash'),
  DOCUMENT_PARSER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(1),
  OPENROUTER_API_KEY: z.string().min(1).optional(),
  AI_REASONING_EFFORT: z.enum(['none', 'low', 'medium', 'high']).default('low'),
  OPENROUTER_EMBEDDING_MODEL: z.string().min(1),
  OPENROUTER_EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(2048),
  // Fornecedor do embedding (texto da busca do aluno e trechos de documento): sempre ZDR + data_collection=deny. Padrão da Infra (15/12/2026):
  // primeintellect (mediana 0,76 s) e deepinfra (1,09 s), ambos ZDR para qwen3-embedding-8b; fica fora o nebius (picos de 9,2 s). Vazio = só ZDR, sem ordem.
  OPENROUTER_EMBEDDING_PROVIDER_ORDER: z.string().default('primeintellect,deepinfra').transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  OPENROUTER_EMBEDDING_PROVIDER_FALLBACKS: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  // Timeout da 1ª tentativa do embedding no chat (as seguintes usam 3 s e 2,5 s). Antes: 6 s.
  CHAT_RAG_EMBEDDING_TIMEOUT_MS: z.coerce.number().int().min(500).max(10_000).default(3_000),
  EMBEDDING_BATCH_SIZE: z.coerce.number().int().positive().max(256).default(64),
  RAG_PARENT_CHUNK_TARGET_TOKENS: z.coerce.number().int().positive().default(900),
  RAG_PARENT_CHUNK_MAX_TOKENS: z.coerce.number().int().positive().default(1200),
  RAG_CHILD_CHUNK_TARGET_TOKENS: z.coerce.number().int().positive().default(350),
  RAG_CHILD_CHUNK_MAX_TOKENS: z.coerce.number().int().positive().default(500),
  RAG_CHILD_CHUNK_OVERLAP_TOKENS: z.coerce.number().int().positive().default(50),
  EMBEDDING_MIN_TOKENS: z.coerce.number().int().positive().default(40),
  EMBEDDING_MIN_CHARS: z.coerce.number().int().positive().default(180),
  OPENROUTER_QUESTION_MODEL: z.string().min(1),
  OPENROUTER_STRUCTURED_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  CHAT_AI_MODEL: z.string().min(1).optional(),
  // Pergunta sem evidência e fora do tema do monitor: 'redirect' responde curto sem chamar o modelo; 'allow' mantém o comportamento antigo.
  // Pontuação máxima da melhor evidência abaixo da qual ela é considerada fraca na checagem de tema (calibrado no hmg: perguntas do tema ≥ 0,03; fora do tema ≤ -0,02).
  // Domínios de e-mail de contas de teste/seed que não entram em ranking (separados por vírgula). O banco compartilhado tem 89 contas @exemplo.test (seed de 19/11/2026).
  TEST_ACCOUNT_EMAIL_DOMAINS: z.string().default('exemplo.test'),
  CHAT_OFF_TOPIC_WEAK_SCORE_MAX: z.coerce.number().default(0.02),
  // Só desempata quando o classificador falha: evidência com pontuação ≥ este valor não é redirecionada. Medido no hmg: fora do tema chegou a 0,23, então o padrão é acima disso.
  CHAT_OFF_TOPIC_STRONG_SCORE_MIN: z.coerce.number().default(0.25),
  // Classificador de escopo + injeção (R5: JSON, política versionada). Roda em paralelo com a busca. Padrão escolhido no eval de 15/12/2026:
  // mistral-small-3.2 acertou 46-47/47 com p50 ~0,9 s; gpt-5-nano acertou 41/47 com p50 ~1,7 s (raciocínio mínimo). Sempre com ZDR (retenção zero).
  CHAT_TOPIC_CLASSIFIER_MODEL: z.string().min(1).default('mistralai/mistral-small-3.2-24b-instruct'),
  // Esforço de raciocínio do classificador: vazio = automático ('minimal' para openai/gpt-5*, omitido nos demais).
  // Fornecedor do classificador e da checagem de saída (R7). Sempre ZDR + data_collection=deny; vazio = sem ordem fixa (o OpenRouter escolhe entre os ZDR).
  // ZDR do mistral-small-3.2 em 15/12/2026 (/api/v1/endpoints/zdr): DeepInfra (fp8, fp8/flex, fp8/priority) e Parasail (bf16).
  CHAT_TOPIC_CLASSIFIER_PROVIDER_ORDER: z.string().default('').transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  CHAT_TOPIC_CLASSIFIER_PROVIDER_FALLBACKS: z.enum(['true', 'false']).optional().transform((value) => (value === undefined ? undefined : value === 'true')),
  CHAT_TOPIC_CLASSIFIER_REASONING_EFFORT: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.enum(['none', 'minimal', 'low']).optional()),
  CHAT_TOPIC_CLASSIFIER_MAX_TOKENS: z.coerce.number().int().positive().default(128),
  CHAT_TOPIC_CLASSIFIER_TIMEOUT_MS: z.coerce.number().int().positive().default(3_000),
  // Preço estimado em USD por 1 milhão de tokens (entrada/saída) só para o log de custo; padrão = mistral-small-3.2 (OpenRouter, 15/12/2026).
  CHAT_TOPIC_CLASSIFIER_PRICE_IN_PER_M: z.coerce.number().min(0).default(0.075),
  CHAT_TOPIC_CLASSIFIER_PRICE_OUT_PER_M: z.coerce.number().min(0).default(0.2),
  CHAT_OFF_TOPIC_POLICY: z.enum(['redirect', 'allow']).default('redirect'),
  // Teto de saída do chat. Resposta cortada por este limite (finish_reason=length) gera log chat.generation_truncated.
  CHAT_AI_MAX_TOKENS: z.coerce.number().int().positive().default(1200),
  // Fornecedor fixo no OpenRouter (o cache de prompt só vale dentro do mesmo fornecedor). Lista separada por vírgula, ex.: "deepinfra/fp8". Vazio = comportamento atual (sem campo provider).
  // Com valor: body leva provider.order, allow_fallbacks (padrão false), data_collection=deny, zdr=true (só endpoints de retenção zero) e usage.include.
  CHAT_AI_PROVIDER_ORDER: z.string().default('').transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  CHAT_AI_PROVIDER_FALLBACKS: z.enum(['true', 'false']).optional().transform((value) => (value === undefined ? undefined : value === 'true')),
  // Esforço de raciocínio só do chat (ex.: "none" para DeepSeek sem thinking). Vazio = AI_REASONING_EFFORT global, como hoje.
  CHAT_AI_REASONING_EFFORT: z.enum(['none', 'low', 'medium', 'high']).optional(),
  // Histórico em blocos: cresce até CHAT_HISTORY_MAX e, ao passar, corta de uma vez para as últimas CHAT_HISTORY_KEEP (o início só muda a cada corte, preservando o cache de prompt).
  CHAT_HISTORY_MAX: z.coerce.number().int().min(2).max(200).default(40),
  CHAT_HISTORY_KEEP: z.coerce.number().int().min(1).max(199).default(20),
  CHAT_AI_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.2),
  CHAT_AI_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // Guardrails do chat (spec chat-guardrails-injection-20261215). 'enforce' bloqueia; 'monitor' só registra (rollback sem deploy).
  CHAT_GUARDRAIL_MODE: z.enum(['enforce', 'monitor']).default('enforce'),
  // Sessão única do aluno (spec sessao-unica-aluno-20261215): enforce = derruba a sessão antiga; monitor = só loga; off = desliga.
  STUDENT_SINGLE_SESSION_MODE: z.enum(['enforce', 'monitor', 'off']).default('enforce'),
  // Ao derrubar, revoga também as outras sessões do aluno no Supabase (refresh tokens antigos). Só age em enforce.
  STUDENT_SINGLE_SESSION_REVOKE_OTHERS: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  // Tamanho máximo da mensagem do aluno depois da normalização (a rota ainda corta em 4.000 por segurança).
  CHAT_MESSAGE_MAX_CHARS: z.coerce.number().int().min(100).max(4_000).default(2_000),
  // Token-canário do system prompt (segredo, fixo por deploy, ≥ 12 caracteres). Vazio = derivado por HMAC do segredo do Supabase.
  CHAT_CANARY_TOKEN: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.string().min(12).optional()),
  // Limite por trecho do material no prompt (o total continua 12k).
  CHAT_GUARDRAIL_CHUNK_MAX_CHARS: z.coerce.number().int().min(200).max(12_000).default(2_000),
  // Tempo máximo da busca no material (depois do embedding). Estourou = fail-open, a resposta avisa que não usou o material.
  CHAT_GUARDRAIL_RETRIEVAL_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),
  // Relevância mínima do trecho (fusedScore/similaridade). Vazio = sem corte (comportamento atual).
  CHAT_GUARDRAIL_RETRIEVAL_MIN_SCORE: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.coerce.number().optional()),
  // R3: o que fazer com trecho marcado como suspeito na ingestão: neutralize (padrão, assembler trata) ou exclude (descarta).
  CHAT_GUARDRAIL_SUSPICIOUS_CHUNKS: z.enum(['neutralize', 'exclude']).default('neutralize'),
  // R2: datamarking dos trechos do material (espaços → caractere raro sorteado por requisição). 'off' só para rollback/medição.
  CHAT_GUARDRAIL_DATAMARKING: z.enum(['on', 'off']).default('on'),
  // Cache de prefixo: reenvia no histórico o RAG montado de cada turno (cada pedido contém o anterior). Proposta 15/12; padrão off.
  CHAT_PROMPT_CACHE_EXTEND: z.enum(['on', 'off']).default('off'),
  FLASHCARD_GENERATION_MODEL: z.string().min(1).default('openai/gpt-5-mini'),
  FLASHCARD_GENERATION_FALLBACK_MODEL: z.string().min(1).nullable().optional().default('google/gemini-3.7-flash'),
  QUESTION_EXTRACTION_MODEL: z.string().min(1).optional(),
  QUESTION_EXTRACTION_INPUT_MAX_TOKENS: z.coerce.number().int().positive().default(100000),
  QUESTION_EXTRACTION_MAX_TOKENS: z.coerce.number().int().positive().default(16000),
  QUESTION_EXTRACTION_TIMEOUT_MS: z.coerce.number().int().positive().default(180000),
  QUESTION_EXTRACTION_REASONING_EFFORT: z.enum(['none', 'low', 'medium', 'high']).default('none'),
  QUESTION_EXTRACTION_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.1),
  QUESTION_SOURCE_RECONSTRUCTION_MODEL: z.string().min(1).optional(),
  QUESTION_SOURCE_RECONSTRUCTION_MAX_TOKENS: z.coerce.number().int().positive().default(1200),
  QUESTION_SOURCE_RECONSTRUCTION_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.1),
  QUESTION_COMPLETION_MODEL: z.string().min(1).default('gpt-5.4-mini'),
  QUESTION_CATEGORIZE_MODEL: z.string().min(1).optional(),
  QUESTION_CATEGORIZE_MAX_TOKENS: z.coerce.number().int().positive().default(256),
  QUESTION_CATEGORIZE_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.1),
  TOPIC_PROFILE_MODEL: z.string().min(1).optional(),
  TOPIC_PROFILE_MAX_TOKENS: z.coerce.number().int().positive().default(1200),
  TOPIC_PROFILE_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.2),
  QUESTION_ALTERNATIVES_MODEL: z.string().min(1).optional(),
  QUESTION_ALTERNATIVES_MAX_TOKENS: z.coerce.number().int().positive().default(300),
  QUESTION_ALTERNATIVES_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.6),
  QUESTION_ANSWER_MODEL: z.string().min(1).optional(),
  QUESTION_ANSWER_MAX_TOKENS: z.coerce.number().int().positive().default(400),
  QUESTION_ANSWER_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.2),
  QUESTION_EXPLANATION_MODEL: z.string().min(1).optional(),
  QUESTION_EXPLANATION_MAX_TOKENS: z.coerce.number().int().positive().default(350),
  QUESTION_EXPLANATION_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.4),
  QUESTION_QUALITY_REVIEW_MODEL: z.string().min(1).optional(),
  QUESTION_QUALITY_REVIEW_MAX_TOKENS: z.coerce.number().int().positive().default(800),
  QUESTION_QUALITY_REVIEW_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.1),
  DOCUMENT_BLOCK_TOPIC_CLASSIFICATION_MODEL: z.string().min(1).optional(),
  QUESTION_COMPLETION_TEMPERATURE: z.coerce.number().min(0).max(2).default(0),
  QUESTION_COMPLETION_MAX_TOKENS: z.coerce.number().int().positive().default(700),
  QUESTION_COMPLETION_FALLBACK_MODEL: z.string().optional().default(''),
  ENABLE_PAID_STRUCTURED_FALLBACK: z.enum(['true', 'false']).default('true'),
  BLOCK_TOPIC_CLASSIFICATION_MAX_TOKENS: z.coerce.number().int().positive().default(3000),
  DOCUMENT_BLOCK_TOPIC_CLASSIFICATION_MAX_TOKENS: z.coerce.number().int().positive().optional(),
  DOCUMENT_BLOCK_TOPIC_CLASSIFICATION_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.1),
  BLOCK_TOPIC_CLASSIFICATION_BATCH_SIZE: z.coerce.number().int().positive().max(20).default(20),
  QUESTION_CANDIDATE_CONCURRENCY: z.coerce.number().int().positive().max(8).default(3),
  FLASHCARD_GENERATION_CONCURRENCY: z.coerce.number().int().positive().max(8).default(3),
  CORS_ORIGINS: z.string().default(''),
  // Saltos de proxy confiáveis à frente da API (Cloud Run = 1). Define qual item do X-Forwarded-For é o IP do cliente; "true" deixaria o cliente forjar o IP.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  LOAD_TEST_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  PAYMENTS_PROVIDER: z.enum(['SIMULATED', 'ASAAS']).default('SIMULATED'),
  ASAAS_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
  ASAAS_API_KEY_SANDBOX: z.string().min(1).optional(),
  ASAAS_API_KEY: z.string().min(1).optional(),
  ASAAS_CREDENTIAL_ENCRYPTION_KEY: z.string().min(1).optional(),
  ASAAS_DASHBOARD_URL: z.string().url().default('https://www.asaas.com/login'),
  ASAAS_WEBHOOK_AUTH_TOKEN: z.string().min(32).max(255).optional(),
  ASAAS_WEBHOOK_URL: z.string().url().optional(),
  ASAAS_WEBHOOK_EMAIL: z.string().email().optional(),
  ASAAS_WEBHOOK_ID: z.string().optional(),
  PAYMENTS_RETURN_BASE_URL: z.string().url().optional(),
  ASAAS_HTTP_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  PAYMENTS_SIMULATION_ENABLED: z.preprocess((value) => value === 'true', z.boolean()).default(false),
  PAYMENTS_TEST_PRICE_CENTS: z.coerce.number().int().positive().default(1990),
  EMAIL_RECONCILE_SINCE: z.iso.datetime({ offset: true }).optional(),
  EMAIL_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  RESEND_API_KEY: z.string().min(1).optional(),
  RESEND_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/).optional(),
  EMAIL_FROM: z.string().min(1).optional(),
  EMAIL_OUTBOX_ENCRYPTION_KEY: z.string().optional(),
  EMAIL_SANDBOX_ALLOWED_RECIPIENTS: z.string().default(''),
}).superRefine((value, context) => {
  if (value.DOCUMENT_PARSER_TRANSPORT === 'cloud_run_job') {
    for (const key of ['CLOUD_RUN_JOB_PROJECT', 'CLOUD_RUN_JOB_REGION', 'CLOUD_RUN_JOB_NAME', 'CLOUD_RUN_JOB_INPUT_BUCKET', 'CLOUD_RUN_JOB_OUTPUT_BUCKET', 'CLOUD_RUN_JOB_IMAGE_DIGEST'] as const) {
      if (!value[key] && !(key === 'CLOUD_RUN_JOB_PROJECT' && value.GOOGLE_CLOUD_PROJECT)) context.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} é obrigatória com DOCUMENT_PARSER_TRANSPORT=cloud_run_job` });
    }
  }
  if (value.KNOWLEDGE_SMALL_PDF_BATCH_ENABLED && !value.KNOWLEDGE_BATCH_PROCESSING_ENABLED) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['KNOWLEDGE_BATCH_PROCESSING_ENABLED'], message: 'KNOWLEDGE_BATCH_PROCESSING_ENABLED precisa estar ativo quando KNOWLEDGE_SMALL_PDF_BATCH_ENABLED=true' });
  }
  if (value.KNOWLEDGE_ALL_DOCUMENTS_IN_BATCHES) {
    for (const [key, ok] of [
      // Os lotes só leem PDF: sem a conversão, Word e TXT seriam recusados.
      ['DOCUMENT_CONVERSION_ENABLED', value.DOCUMENT_CONVERSION_ENABLED],
      ['DOCUMENT_ORIGINALS_BUCKET', Boolean(value.DOCUMENT_ORIGINALS_BUCKET)],
      ['KNOWLEDGE_ORIGINAL_REF_ENABLED', value.KNOWLEDGE_ORIGINAL_REF_ENABLED],
      ['KNOWLEDGE_BATCH_PROCESSING_ENABLED', value.KNOWLEDGE_BATCH_PROCESSING_ENABLED],
      ['DOCUMENT_PARSER_TRANSPORT', value.DOCUMENT_PARSER_TRANSPORT === 'cloud_run_job'],
    ] as const) {
      if (!ok) context.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} precisa estar configurado quando KNOWLEDGE_ALL_DOCUMENTS_IN_BATCHES=true` });
    }
  }
  if (value.LARGE_DOCUMENT_UPLOAD_ENABLED && value.DOCUMENT_ORIGINALS_BUCKET) {
    // Livro aceito precisa de quem o processe por referência; nunca pela cópia de leitura.
    for (const [key, ok] of [
      ['KNOWLEDGE_ORIGINAL_REF_ENABLED', value.KNOWLEDGE_ORIGINAL_REF_ENABLED],
      ['KNOWLEDGE_BATCH_PROCESSING_ENABLED', value.KNOWLEDGE_BATCH_PROCESSING_ENABLED],
      ['DOCUMENT_PARSER_TRANSPORT', value.DOCUMENT_PARSER_TRANSPORT === 'cloud_run_job'],
    ] as const) {
      if (!ok) context.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} precisa estar ativo (cloud_run_job) quando LARGE_DOCUMENT_UPLOAD_ENABLED=true` });
    }
  }
  if (value.LARGE_DOCUMENT_UPLOAD_ENABLED && !value.DOCUMENT_ORIGINALS_BUCKET) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['DOCUMENT_ORIGINALS_BUCKET'], message: 'DOCUMENT_ORIGINALS_BUCKET é obrigatória quando LARGE_DOCUMENT_UPLOAD_ENABLED=true' });
  }
  if (value.EMAIL_ENABLED) {
    if (!value.RESEND_API_KEY) context.addIssue({ code: z.ZodIssueCode.custom, path: ['RESEND_API_KEY'], message: 'RESEND_API_KEY é obrigatória quando EMAIL_ENABLED=true' });
    if (!value.RESEND_WEBHOOK_SECRET) context.addIssue({ code: z.ZodIssueCode.custom, path: ['RESEND_WEBHOOK_SECRET'], message: 'RESEND_WEBHOOK_SECRET é obrigatória quando EMAIL_ENABLED=true' });
    if (!value.EMAIL_FROM) context.addIssue({ code: z.ZodIssueCode.custom, path: ['EMAIL_FROM'], message: 'EMAIL_FROM é obrigatória quando EMAIL_ENABLED=true' });
    if (!value.EMAIL_OUTBOX_ENCRYPTION_KEY) context.addIssue({ code: z.ZodIssueCode.custom, path: ['EMAIL_OUTBOX_ENCRYPTION_KEY'], message: 'EMAIL_OUTBOX_ENCRYPTION_KEY é obrigatória quando EMAIL_ENABLED=true' });
    else if (!isValidAsaasCredentialEncryptionKey(value.EMAIL_OUTBOX_ENCRYPTION_KEY)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['EMAIL_OUTBOX_ENCRYPTION_KEY'], message: 'EMAIL_OUTBOX_ENCRYPTION_KEY deve ser Base64 de exatamente 32 bytes' });
    if (!value.PUBLIC_FRONT_URL) context.addIssue({ code: z.ZodIssueCode.custom, path: ['PUBLIC_FRONT_URL'], message: 'PUBLIC_FRONT_URL é obrigatória quando EMAIL_ENABLED=true' });
    if (value.ASAAS_ENV === 'sandbox' && !value.EMAIL_SANDBOX_ALLOWED_RECIPIENTS.split(',').map((item) => item.trim()).filter(Boolean).length) context.addIssue({ code: z.ZodIssueCode.custom, path: ['EMAIL_SANDBOX_ALLOWED_RECIPIENTS'], message: 'EMAIL_SANDBOX_ALLOWED_RECIPIENTS é obrigatória quando EMAIL_ENABLED=true e ASAAS_ENV=sandbox' });
  }
  const cloudRunJobConfigured = value.DOCUMENT_PARSER_TRANSPORT === 'cloud_run_job';
  if (value.DOCUMENT_TEXT_SOURCE !== 'pdfjs' && !cloudRunJobConfigured && !value.DOCUMENT_CHUNKER_BASE_URL && !value.DOCUMENT_PARSER_BASE_URL) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['DOCUMENT_CHUNKER_BASE_URL'], message: 'DOCUMENT_CHUNKER_BASE_URL é obrigatória para DOCUMENT_TEXT_SOURCE=docling|auto' });
  }
  if (value.DOCUMENT_VISUAL_ASSETS_ENABLED && !cloudRunJobConfigured && !value.DOCUMENT_CHUNKER_BASE_URL && !value.DOCUMENT_PARSER_BASE_URL) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['DOCUMENT_CHUNKER_BASE_URL'], message: 'DOCUMENT_CHUNKER_BASE_URL é obrigatória quando DOCUMENT_VISUAL_ASSETS_ENABLED=true' });
  }
  if (!value.ASAAS_CREDENTIAL_ENCRYPTION_KEY) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['ASAAS_CREDENTIAL_ENCRYPTION_KEY'], message: 'ASAAS_CREDENTIAL_ENCRYPTION_KEY é obrigatória' });
  } else if (!isValidAsaasCredentialEncryptionKey(value.ASAAS_CREDENTIAL_ENCRYPTION_KEY)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['ASAAS_CREDENTIAL_ENCRYPTION_KEY'], message: 'ASAAS_CREDENTIAL_ENCRYPTION_KEY deve ser Base64 de exatamente 32 bytes' });
  }
  const configuredAsaasApiKey = value.ASAAS_ENV === 'sandbox' ? value.ASAAS_API_KEY_SANDBOX : value.ASAAS_API_KEY;
  if (value.PAYMENTS_PROVIDER === 'ASAAS' && !configuredAsaasApiKey) {
    const keyName = value.ASAAS_ENV === 'sandbox' ? 'ASAAS_API_KEY_SANDBOX' : 'ASAAS_API_KEY';
    context.addIssue({ code: z.ZodIssueCode.custom, path: [keyName], message: `${keyName} é obrigatória quando PAYMENTS_PROVIDER=ASAAS e ASAAS_ENV=${value.ASAAS_ENV}` });
  }
  if (value.PAYMENTS_PROVIDER === 'ASAAS') {
    const returnBaseUrl = value.PAYMENTS_RETURN_BASE_URL ?? value.PUBLIC_FRONT_URL;
    if (!returnBaseUrl) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['PUBLIC_FRONT_URL'], message: 'PUBLIC_FRONT_URL ou PAYMENTS_RETURN_BASE_URL é obrigatória quando PAYMENTS_PROVIDER=ASAAS' });
    } else if (!returnBaseUrl.startsWith('https://')) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['PUBLIC_FRONT_URL'], message: 'A URL de retorno do checkout Asaas deve usar HTTPS' });
    }
  }
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  const missingVariables = parsedEnv.error.issues
    .filter((issue) => issue.code === 'invalid_type')
    .map((issue) => issue.path.join('.'));

  throw new Error(
    missingVariables.length > 0
      ? `Configuracao incompleta. Crie backend/.env a partir de .env.example e preencha: ${missingVariables.join(', ')}`
      : `Configuracao invalida: ${parsedEnv.error.issues.map((issue) => issue.path.join('.')).join(', ')}`,
  );
}

export const env = parsedEnv.data;

const configuredCorsOrigins = env.CORS_ORIGINS.split(',')
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const publicFrontOrigin = env.PUBLIC_FRONT_URL?.trim().replace(/\/+$/, '');

export function normalizeCorsOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

export const corsOrigins = [...new Set([
  ...configuredCorsOrigins,
  ...(publicFrontOrigin ? [publicFrontOrigin] : []),
])];

export const corsAllowedHeaders = [
  'Content-Type',
  'Authorization',
  'X-Requested-With',
  'Accept',
  'Cookie',
  'Idempotency-Key',
  'X-Sponsored-Invitation-Token',
  'X-Simulated-Session',
  'ngrok-skip-browser-warning',
];

export function isCorsOriginAllowed(origin: string): boolean {
  const normalized = normalizeCorsOrigin(origin);
  // localhost só em desenvolvimento/teste: em produção/hmg um site local não pode ser origem com credenciais.
  return (
    corsOrigins.includes(normalized) ||
    (env.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized))
  );
}
