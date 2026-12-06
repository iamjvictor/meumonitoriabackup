/** Log estruturado (uma linha JSON) de falha na renovação de heartbeat/lease. Nunca lança. */
export function logHeartbeatError(event: string, fields: Record<string, unknown>, error: unknown) {
  try {
    console.error(JSON.stringify({
      level: 'error', event, ...fields,
      error: error instanceof Error ? { name: error.name, message: error.message, code: (error as { code?: unknown }).code } : String(error),
      at: new Date().toISOString(),
    }));
  } catch { /* log não pode derrubar o heartbeat */ }
}
