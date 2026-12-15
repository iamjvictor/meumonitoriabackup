import { createHash } from 'node:crypto';

/**
 * G7 — log estruturado dos guardrails: uma linha JSON por evento, com métrica e contagem. Nunca recebe texto do aluno nem da resposta;
 * os campos aceitos são só números, booleanos, ids de regra e hashes.
 */
export type GuardrailLogValue = string | number | boolean | null;

export function logGuardrail(event: string, fields: Record<string, GuardrailLogValue>) {
  console.log(JSON.stringify({ event, count: 1, ...fields }));
}

/** Hash curto do escopo (monitor + aluno), só para correlacionar logs sem expor ids. */
export function scopeHash(scope: { monitorId: string; studentId: string }) {
  return createHash('sha256').update(`${scope.monitorId}:${scope.studentId}`).digest('hex').slice(0, 12);
}
