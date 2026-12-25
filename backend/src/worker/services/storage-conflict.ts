/**
 * Upload com `upsert: false` sobre um objeto que já existe. O Supabase Storage responde HTTP 400 e informa
 * o conflito em `statusCode: "409"`; `status: 409` cobre versões que devolvem o código HTTP direto.
 */
export function isStorageObjectConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  return Number(status) === 409 || Number(statusCode) === 409;
}
