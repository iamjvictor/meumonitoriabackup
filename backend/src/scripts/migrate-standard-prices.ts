/**
 * Migração de DADOS: leva os preços GRAVADOS (espelho) de monitores, cursos e combos à tabela padrão (standard-pricing.ts).
 *
 * - Só atualiza monitors.price_cents, video_courses.price_cents e video_courses.combo_extra_annual_cents (esta só nos cursos com combo ligado).
 * - NÃO toca em assinaturas, compras, ordens, cobranças ou matrículas, nem na recorrência no Asaas: quem já contratou mantém o valor.
 * - Idempotente: reexecutar não muda nada.
 * - Dry-run por padrão. `--apply` grava, numa transação. Em banco que não seja local exige também
 *   STANDARD_PRICES_CONFIRM_SHARED_DB=sim — e só deve ser usado com aprovação do usuário (o banco hmg é o mesmo de produção).
 *
 * Uso:  DATABASE_URL=... node --import tsx src/scripts/migrate-standard-prices.ts [--apply] [--json]
 */
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { STANDARD_COURSE_ANNUAL_CENTS, STANDARD_MONITOR_MONTHLY_CENTS, STANDARD_PRICING } from '../modules/payments/domain/standard-pricing.js';

export const STANDARD_COMBO_MIRROR_CENTS = STANDARD_PRICING.COMBO.annual.totalCents - STANDARD_PRICING.COURSE.annual.totalCents;

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }> };

export type PriceChange = { target: 'monitors.price_cents' | 'video_courses.price_cents' | 'video_courses.combo_extra_annual_cents'; from: number; to: number; rows: number };
export type MigrationPlan = { changes: PriceChange[]; totalRows: number };

const TARGETS = [
  { target: 'monitors.price_cents' as const, table: 'monitors', column: 'price_cents', to: STANDARD_MONITOR_MONTHLY_CENTS, extra: '' },
  { target: 'video_courses.price_cents' as const, table: 'video_courses', column: 'price_cents', to: STANDARD_COURSE_ANNUAL_CENTS, extra: '' },
  // Só combos já ligados (coluna não nula); curso sem combo continua sem combo.
  { target: 'video_courses.combo_extra_annual_cents' as const, table: 'video_courses', column: 'combo_extra_annual_cents', to: STANDARD_COMBO_MIRROR_CENTS, extra: ' AND combo_extra_annual_cents IS NOT NULL' },
];

export async function planStandardPrices(db: Queryable): Promise<MigrationPlan> {
  const changes: PriceChange[] = [];
  for (const t of TARGETS) {
    const result = await db.query(`SELECT ${t.column} AS value, count(*)::int AS rows FROM ${t.table} WHERE ${t.column} <> $1${t.extra} GROUP BY 1 ORDER BY 1`, [t.to]);
    for (const row of result.rows) changes.push({ target: t.target, from: Number(row.value), to: t.to, rows: Number(row.rows) });
  }
  return { changes, totalRows: changes.reduce((sum, change) => sum + change.rows, 0) };
}

/** Aplica o plano dentro de uma transação já aberta pelo chamador (BEGIN/COMMIT). */
export async function applyStandardPrices(db: Queryable): Promise<MigrationPlan> {
  const applied: PriceChange[] = [];
  for (const t of TARGETS) {
    const before = await db.query(`SELECT ${t.column} AS value, count(*)::int AS rows FROM ${t.table} WHERE ${t.column} <> $1${t.extra} GROUP BY 1 ORDER BY 1`, [t.to]);
    await db.query(`UPDATE ${t.table} SET ${t.column} = $1 WHERE ${t.column} <> $1${t.extra}`, [t.to]);
    for (const row of before.rows) applied.push({ target: t.target, from: Number(row.value), to: t.to, rows: Number(row.rows) });
  }
  return { changes: applied, totalRows: applied.reduce((sum, change) => sum + change.rows, 0) };
}

export function isLocalDatabase(url: string): boolean {
  try { return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname); } catch { return false; }
}

export function formatPlan(plan: MigrationPlan): string {
  if (!plan.changes.length) return 'Nenhuma mudança: todos os preços gravados já estão na tabela padrão.';
  const lines = plan.changes.map((c) => `${c.target}: ${c.rows} linha(s) de ${c.from} → ${c.to}`);
  return [...lines, `Total: ${plan.totalRows} linha(s)`].join('\n');
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL é obrigatória.');
  const apply = process.argv.includes('--apply');
  const json = process.argv.includes('--json');
  const host = new URL(url).host;
  if (apply && !isLocalDatabase(url) && process.env.STANDARD_PRICES_CONFIRM_SHARED_DB !== 'sim') {
    throw new Error(`Banco ${host} não é local: a gravação exige aprovação do usuário e STANDARD_PRICES_CONFIRM_SHARED_DB=sim.`);
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    let plan: MigrationPlan;
    if (apply) {
      await client.query('BEGIN');
      try { plan = await applyStandardPrices(client); await client.query('COMMIT'); } catch (error) { await client.query('ROLLBACK'); throw error; }
    } else {
      await client.query('BEGIN READ ONLY');
      plan = await planStandardPrices(client);
      await client.query('ROLLBACK');
    }
    if (json) console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', host, ...plan }));
    else console.log(`${apply ? 'APLICADO' : 'DRY-RUN (nada foi gravado)'} em ${host}\n${formatPlan(plan)}`);
  } finally { await client.end(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
}
