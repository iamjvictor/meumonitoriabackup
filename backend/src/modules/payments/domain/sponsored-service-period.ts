/** Período de serviço: começa no fim do período vigente (se ainda não venceu) ou em `start`. */
export function calculateServicePeriod(start: Date, existingPeriodEnd: Date | null, serviceMonths: number) {
  if (!Number.isInteger(serviceMonths) || serviceMonths <= 0) throw new Error('SERVICE_MONTHS_MUST_BE_POSITIVE');
  const startsAt = existingPeriodEnd && existingPeriodEnd > start ? new Date(existingPeriodEnd) : new Date(start);
  return { startsAt, endsAt: addMonths(startsAt, serviceMonths) };
}

export function addMonths(date: Date, months: number) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}
