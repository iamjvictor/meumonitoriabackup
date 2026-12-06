// Valores fictícios só para carregar config/env.ts em testes unitários (sem rede, sem banco).
const defaults: Record<string, string> = {
  NODE_ENV: 'test',
  ASAAS_ENV: 'sandbox',
  SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_ANON_KEY: 'test-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test',
  REDIS_URL: 'redis://127.0.0.1:1',
  SUPABASE_PUBLISHABLE_KEY: 'test-publishable',
  OPENROUTER_EMBEDDING_MODEL: 'test/embedding',
  OPENROUTER_QUESTION_MODEL: 'test/question',
  ASAAS_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
};
for (const [key, value] of Object.entries(defaults)) process.env[key] ??= value;
