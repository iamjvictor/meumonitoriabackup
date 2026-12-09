/** Cria o registro; se outra confirmação simultânea já o criou (Prisma P2002), devolve o existente em vez de falhar. */
export async function createOrExisting<T>(create: () => Promise<T>, findExisting: () => Promise<T | null>): Promise<T> {
  try {
    return await create();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'P2002') {
      const existing = await findExisting();
      if (existing) return existing;
    }
    throw error;
  }
}
