import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';

// Integração em banco LOCAL (VIDEO_TEST_DATABASE_URL). Nunca rodar contra o banco hmg/prod.
const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;

const id = () => randomUUID();
const PAYMENT_TABLES = ['payment_orders', 'payment_order_items', 'payment_subscriptions', 'payment_subscription_items', 'video_course_purchases'];

async function seed(db: pg.Client | pg.PoolClient, over: { monitorPrice?: number; coursePrice?: number; extra?: number | null; pct?: number } = {}) {
  const run = id().slice(0, 8);
  const ids = { tUser: id(), teacher: id(), monitor: id(), course: id(), sUser: id(), student: id(), account: id() };
  await db.query(`INSERT INTO teachers (id, status, user_id, full_name, email, username, area, page_slug, teacher_percentage, terms_accepted_at, updated_at) VALUES ($1::uuid, 'active', $2::uuid, 'Prof', $3, $3, 'a', $3, $4, now(), now())`, [ids.teacher, ids.tUser, `p-${run}`, over.pct ?? 50]);
  await db.query(`INSERT INTO payment_accounts (id, teacher_id, environment, status, general_status, wallet_id, updated_at) VALUES ($1::uuid, $2::uuid, 'SANDBOX', 'APPROVED', 'APPROVED', $3, now())`, [ids.account, ids.teacher, `wallet-${run}`]);
  await db.query(`INSERT INTO monitors (id, teacher_id, name, status, price_cents, updated_at) VALUES ($1::uuid, $2::uuid, 'Monitor T', 'PUBLISHED', $3, now())`, [ids.monitor, ids.teacher, over.monitorPrice ?? 4000]);
  await db.query(`INSERT INTO video_courses (id, teacher_id, monitor_id, title, status, price_cents, combo_extra_annual_cents, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'Curso T', 'PUBLISHED', $4, $5, now())`, [ids.course, ids.teacher, ids.monitor, over.coursePrice ?? 70000, over.extra === undefined ? 19200 : over.extra]);
  await db.query(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, $2::uuid, 'Aluno', $3, now())`, [ids.student, ids.sUser, `a-${run}@exemplo.com`]);
  return ids;
}

async function paymentFingerprint(db: pg.Client) {
  const out: Record<string, string> = {};
  for (const table of PAYMENT_TABLES) {
    const result = await db.query(`SELECT count(*)::int AS n, coalesce(md5(string_agg(t::text, ',' ORDER BY t::text)), '') AS h FROM ${table} t`);
    out[table] = `${result.rows[0].n}:${result.rows[0].h}`;
  }
  return out;
}

test('migração: dry-run lista sem gravar; apply atualiza só os produtos; reexecutar não muda nada; pagamentos intactos', { skip }, async () => {
  const { planStandardPrices, applyStandardPrices, STANDARD_COMBO_MIRROR_CENTS } = await import('../../../scripts/migrate-standard-prices.js');
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    const ids = await seed(db, { monitorPrice: 4000, coursePrice: 70000, extra: 19200 });
    const withoutCombo = await seed(db, { monitorPrice: 9900, coursePrice: 86302, extra: null });
    const already = await seed(db, { monitorPrice: 5990, coursePrice: 86304, extra: 33576 });
    // Compra já existente (pedido real, valor contratado) — não pode mudar.
    const { PrismaCourseCheckoutRepository } = await import('../../video-courses/purchases/course-checkout.repository.js');
    const { CreateCourseCheckoutUseCase } = await import('../../video-courses/purchases/course-checkout.use-case.js');
    const provider = { createHostedCheckout: async () => ({ providerCheckoutId: `chk_${id().slice(0, 8)}`, checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show/x', expiresAt: null }) };
    const bought = await new CreateCourseCheckoutUseCase(new PrismaCourseCheckoutRepository('sandbox'), provider as never, 'sandbox')
      .execute(ids.sUser, { courseId: ids.course, kind: 'COMBO', interval: 'ANNUAL', billingType: 'PIX', idempotencyKey: id(), returnBaseUrl: 'https://app' });
    assert.equal(bought.amountCents, 119880); // já nasce pela tabela, mesmo com o espelho antigo
    const before = await paymentFingerprint(db);

    // DRY-RUN: nada muda
    await db.query('BEGIN READ ONLY');
    const dry = await planStandardPrices(db);
    await db.query('ROLLBACK');
    const rows = (target: string, from: number) => dry.changes.find((c) => c.target === target && c.from === from)?.rows ?? 0;
    assert.ok(rows('monitors.price_cents', 4000) >= 1 && rows('monitors.price_cents', 9900) >= 1);
    assert.ok(rows('video_courses.price_cents', 70000) >= 1 && rows('video_courses.price_cents', 86302) >= 1);
    assert.ok(rows('video_courses.combo_extra_annual_cents', 19200) >= 1);
    assert.ok(dry.changes.every((c) => c.from !== c.to));
    assert.equal((await db.query('SELECT price_cents FROM monitors WHERE id = $1::uuid', [ids.monitor])).rows[0].price_cents, 4000);

    // APPLY
    await db.query('BEGIN');
    const applied = await applyStandardPrices(db);
    await db.query('COMMIT');
    assert.equal(applied.totalRows, dry.totalRows);
    const monitors = await db.query('SELECT id, price_cents FROM monitors WHERE id = ANY($1::uuid[])', [[ids.monitor, withoutCombo.monitor, already.monitor]]);
    assert.deepEqual(monitors.rows.map((r) => r.price_cents), [5990, 5990, 5990]);
    const courses = await db.query('SELECT id, price_cents, combo_extra_annual_cents FROM video_courses WHERE id = ANY($1::uuid[])', [[ids.course, withoutCombo.course, already.course]]);
    const byId = new Map(courses.rows.map((r) => [r.id, r]));
    assert.deepEqual([byId.get(ids.course).price_cents, byId.get(ids.course).combo_extra_annual_cents], [86304, STANDARD_COMBO_MIRROR_CENTS]);
    assert.deepEqual([byId.get(withoutCombo.course).price_cents, byId.get(withoutCombo.course).combo_extra_annual_cents], [86304, null]); // sem combo continua sem combo
    assert.equal(STANDARD_COMBO_MIRROR_CENTS, 33576);

    // Pagamentos, assinaturas, compras e itens: idênticos antes e depois
    assert.deepEqual(await paymentFingerprint(db), before);
    const order = await db.query('SELECT gross_cents FROM payment_orders WHERE id = $1::uuid', [bought.purchaseId]);
    assert.equal(order.rows[0].gross_cents, 119880);

    // IDEMPOTENTE: reexecutar não muda nada
    await db.query('BEGIN READ ONLY');
    const again = await planStandardPrices(db);
    await db.query('ROLLBACK');
    assert.deepEqual(again, { changes: [], totalRows: 0 });
    await db.query('BEGIN');
    assert.equal((await applyStandardPrices(db)).totalRows, 0);
    await db.query('COMMIT');
    assert.deepEqual(await paymentFingerprint(db), before);
  } finally { await db.end(); }
});

test('guarda de segurança: apply em banco não local exige confirmação explícita', { skip }, async () => {
  const { isLocalDatabase } = await import('../../../scripts/migrate-standard-prices.js');
  assert.equal(isLocalDatabase('postgresql://u:p@127.0.0.1:5432/x'), true);
  assert.equal(isLocalDatabase('postgresql://u:p@localhost/x'), true);
  assert.equal(isLocalDatabase('postgresql://u:p@db.exemplo.test:5432/x'), false);
  assert.equal(isLocalDatabase('lixo'), false);
});

test('integração: monitor, curso e combo novos e antigos cobram a tabela e gravam o espelho', { skip }, async () => {
  process.env.DATABASE_URL = url!; process.env.ASAAS_ENV = 'sandbox';
  const { prisma } = await import('../../../lib/prisma.js');
  const { CreateCourseCheckoutUseCase } = await import('../../video-courses/purchases/course-checkout.use-case.js');
  const { PrismaCourseCheckoutRepository } = await import('../../video-courses/purchases/course-checkout.repository.js');
  const { MonitorRepository } = await import('../../../repositories/monitor.repository.js');
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    // produto antigo com preço/percentual diferentes
    const old = await seed(db, { monitorPrice: 1234, coursePrice: 99999, extra: 777, pct: 80 });
    const sent: Array<{ amountCents: number; splits: Array<{ percentage: string }> }> = [];
    const provider = { createHostedCheckout: async (c: any) => { sent.push(c); return { providerCheckoutId: `chk_${id().slice(0, 8)}`, checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show/x', expiresAt: null }; } };
    const checkout = new CreateCourseCheckoutUseCase(new PrismaCourseCheckoutRepository('sandbox'), provider as never, 'sandbox');
    const amounts: number[] = [];
    const orderIds: string[] = [];
    for (const [kind, interval] of [['COURSE', 'MONTHLY'], ['COURSE', 'ANNUAL'], ['COMBO', 'MONTHLY'], ['COMBO', 'ANNUAL']] as const) {
      const result = await checkout.execute(old.sUser, { courseId: old.course, kind, interval, billingType: 'PIX', idempotencyKey: id(), returnBaseUrl: 'https://app' });
      amounts.push(result.amountCents); orderIds.push(result.purchaseId);
    }
    assert.deepEqual(amounts, [8990, 86304, 14990, 119880]);
    assert.deepEqual(sent.map((s) => s.amountCents), amounts);
    // split exato da tabela (% truncado): combo anual 74319/119880
    assert.equal(sent[3]!.splits[0]!.percentage, '61.9944');
    assert.equal(sent[1]!.splits[0]!.percentage, '70.0002');
    const purchases = await db.query('SELECT id, gross_cents, teacher_cents, platform_cents, split_percentage FROM video_course_purchases WHERE id = ANY($1::uuid[])', [orderIds]);
    const row = (index: number) => purchases.rows.find((r) => r.id === orderIds[index])!;
    assert.deepEqual([0, 1, 2, 3].map((i) => [row(i).gross_cents, row(i).teacher_cents, row(i).platform_cents]), [[8990, 6293, 2697], [86304, 60413, 25891], [14990, 9293, 5697], [119880, 74319, 45561]]);

    // monitor novo: preço padrão gravado, sem preço do cliente
    const created = await new MonitorRepository().createDraft(old.tUser, { name: 'Monitor Novo', subjects: [{ name: 'Matemática', topics: [{ name: 'Álgebra' }] }] } as never);
    assert.equal(created.kind, 'CREATED');
    const monitor = await db.query('SELECT price_cents FROM monitors WHERE name = $1 AND teacher_id = $2::uuid', ['Monitor Novo', old.teacher]);
    assert.equal(monitor.rows[0].price_cents, 5990);
  } finally { await db.end(); await prisma.$disconnect(); }
});

test('integração: checkout do monitor (mensal e anual) cobra a tabela e grava split 50% mesmo com preço gravado e % do professor diferentes', { skip }, async () => {
  process.env.DATABASE_URL = url!; process.env.ASAAS_ENV = 'sandbox';
  const { prisma } = await import('../../../lib/prisma.js');
  const { CreateCheckoutUseCase } = await import('../application/commands/create-checkout.use-case.js');
  const { PaymentCheckoutRepository } = await import('../infrastructure/persistence/payment-checkout.repository.js');
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    const old = await seed(db, { monitorPrice: 1234, pct: 80 });
    const sent: Array<{ amountCents: number; splits: Array<{ percentage: string }> }> = [];
    const provider = { createHostedCheckout: async (c: any) => { sent.push(c); return { providerCheckoutId: `chk_${id().slice(0, 8)}`, checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show/x', expiresAt: null }; } };
    const useCase = new CreateCheckoutUseCase(new PaymentCheckoutRepository('sandbox'), provider as never, 'sandbox');
    const monthly = await useCase.execute(old.sUser, { monitorId: old.monitor, interval: 'MONTHLY', billingType: 'PIX', idempotencyKey: id(), returnBaseUrl: 'https://app' });
    assert.equal(monthly.amountCents, 5990);
    // um aluno não compra o mesmo monitor duas vezes enquanto há compra ativa; o anual usa outro aluno
    const other = id(); const otherUser = id();
    await db.query(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, $2::uuid, 'Aluno 2', $3, now())`, [other, otherUser, `b-${other.slice(0, 8)}@exemplo.com`]);
    const annual = await useCase.execute(otherUser, { monitorId: old.monitor, interval: 'ANNUAL', billingType: 'PIX', idempotencyKey: id(), returnBaseUrl: 'https://app' });
    assert.equal(annual.amountCents, 57504);
    assert.deepEqual(sent.map((s) => s.amountCents), [5990, 57504]);
    assert.deepEqual(sent.map((s) => s.splits[0]!.percentage), ['50.0000', '50.0000']);
    const orders = await db.query('SELECT o.id, o.gross_cents, i.teacher_percentage_snapshot::text AS pct, i.price_cents_snapshot FROM payment_orders o JOIN payment_order_items i ON i.order_id = o.id WHERE o.id = ANY($1::uuid[])', [[monthly.orderId, annual.orderId]]);
    const byId = new Map(orders.rows.map((r) => [r.id, r]));
    assert.deepEqual([byId.get(monthly.orderId).gross_cents, byId.get(monthly.orderId).price_cents_snapshot, Number(byId.get(monthly.orderId).pct)], [5990, 5990, 50]);
    assert.deepEqual([byId.get(annual.orderId).gross_cents, byId.get(annual.orderId).price_cents_snapshot, Number(byId.get(annual.orderId).pct)], [57504, 57504, 50]);
  } finally { await db.end(); await prisma.$disconnect(); }
});
