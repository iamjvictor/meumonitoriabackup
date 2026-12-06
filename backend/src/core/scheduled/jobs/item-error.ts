/** Converts only non-infrastructure item errors. Lease/database failures must propagate to the route. */
export class ScheduledItemError extends Error {
  constructor(readonly cause: unknown) { super('Scheduled item failed'); this.name = 'ScheduledItemError'; }
}

export function asItemError(error: unknown): ScheduledItemError {
  if (error instanceof Error) {
    const code = 'code' in error ? String(error.code) : '';
    if (error.name === 'ScheduledLeaseLostError' || error.name === 'AbortError' || error.name.startsWith('Prisma') || /database|postgres|connection|pool/i.test(error.message) || /^(P\d{4}|08\w{3}|53\w{3}|57\w{3}|ECONN|ETIMEDOUT|EPIPE)/.test(code)) throw error;
  }
  return new ScheduledItemError(error);
}
