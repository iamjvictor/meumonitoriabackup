/** Sessão única do aluno — regra do guard (unitário, Redis em memória). A integração com Redis real está em student-single-session.integration.test.ts. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readSessionClaims, StudentSessionGuard, userHash } from '../student-active-session.js';
import { FakeSessionRedis, fakeJwt } from './session-test-helpers.js';

const T0 = 1_765_800_000; // segundos
function guard(options: Partial<ConstructorParameters<typeof StudentSessionGuard>[0]> = {}) {
  const logs: Array<Record<string, unknown>> = [];
  const redis = (options.redis as FakeSessionRedis | undefined) ?? new FakeSessionRedis();
  const clock = { now: 1_000_000 };
  const instance = new StudentSessionGuard({ redis, environment: 'sandbox', now: () => clock.now, log: (_m, details) => logs.push(details), ...options });
  return { guard: instance, redis, logs, clock };
}
const student = (sid: string, authTime: number, sub = 'aluno-1') => fakeJwt({ sub, sessionId: sid, authTime, role: 'student' });

test('claims: session_id + hora do login (maior amr.timestamp) + papel do app_metadata; sem session_id ou sem amr → null', () => {
  const token = fakeJwt({ sub: 'u1', sessionId: 's1', role: 'student', iat: T0, exp: T0 + 3600, amr: [{ method: 'password', timestamp: T0 }, { method: 'otp', timestamp: T0 + 9 }] });
  assert.deepEqual(readSessionClaims(token), { userId: 'u1', sessionId: 's1', authTime: T0 + 9, role: 'student', expiresAtMs: (T0 + 3600) * 1000 });
  assert.equal(readSessionClaims(fakeJwt({ sub: 'u1', authTime: T0 })), null);
  assert.equal(readSessionClaims(fakeJwt({ sub: 'u1', sessionId: 's1' })), null);
  assert.equal(readSessionClaims('lixo'), null);
  assert.equal(readSessionClaims(undefined), null);
});

test('último login vence: B (login mais novo) derruba A; A não volta; B segue; sem pingue-pongue', async () => {
  const replaced: string[] = [];
  const { guard: g, logs } = guard({ onReplaced: async (claims) => { replaced.push(claims.sessionId); } });
  assert.deepEqual(await g.check(student('A', T0)), { allowed: true, decision: 'registered' });
  assert.deepEqual(await g.check(student('B', T0 + 60)), { allowed: true, decision: 'replaced_previous' });
  assert.deepEqual(await g.check(student('A', T0)), { allowed: false, decision: 'rejected' });
  assert.deepEqual(await g.check(student('B', T0 + 60)), { allowed: true, decision: 'active' });
  assert.deepEqual(await g.check(student('A', T0)), { allowed: false, decision: 'rejected' });
  assert.deepEqual(replaced, ['B'], 'revogação das outras sessões só uma vez, com o token novo');
  assert.equal(logs.filter((log) => log.metric === 'session_replaced').length, 1);
  assert.ok(logs.every((log) => !JSON.stringify(log).includes('aluno-1')), 'log só com hash do userId');
  assert.ok(logs.some((log) => log.user === userHash('aluno-1')));
});

test('empate no segundo (amr.timestamp igual): o login (freshLogin) que chega por último ao registro vence; pedido comum no empate não troca (sem pingue-pongue)', async () => {
  const { guard: g, redis } = guard();
  assert.equal((await g.check(student('A', T0), null, { freshLogin: true })).decision, 'registered');
  assert.deepEqual(await g.check(student('B', T0), null, { freshLogin: true }), { allowed: true, decision: 'replaced_previous' });
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(await g.check(student('A', T0)), { allowed: false, decision: 'rejected' }, 'A no empate não retoma a vaga');
    assert.equal((await g.check(student('B', T0))).allowed, true);
  }
  assert.equal(JSON.parse(redis.store.get(g.key('aluno-1'))!).sid, 'B');
  assert.equal(await g.wasReplaced(student('A', T0)), true, 'A revogado no Supabase também vira SESSION_REPLACED');
  // sem freshLogin (pedido comum ou login direto no Supabase), o empate mantém a sessão registrada: estável
  const other = guard();
  await other.guard.check(student('X', T0));
  assert.equal((await other.guard.check(student('Y', T0))).decision, 'rejected');
  assert.equal((await other.guard.check(student('X', T0))).decision, 'active');
});

test('migração suave (A9) e ordem de chegada: sem registro, a primeira sessão vista registra; a de login mais novo vence mesmo chegando depois', async () => {
  const { guard: g } = guard();
  assert.equal((await g.check(student('NOVA', T0 + 100))).decision, 'registered');
  assert.deepEqual(await g.check(student('VELHA', T0)), { allowed: false, decision: 'rejected' }, 'login mais antigo não toma a vaga');
});

test('professor, admin e papel ausente: nunca checados (várias sessões)', async () => {
  const { guard: g, redis } = guard();
  for (const role of ['teacher', 'admin', undefined]) {
    const a = fakeJwt({ sub: `u-${role}`, sessionId: 'A', authTime: T0, role });
    const b = fakeJwt({ sub: `u-${role}`, sessionId: 'B', authTime: T0 + 10, role });
    assert.equal((await g.check(b)).allowed, true);
    assert.equal((await g.check(a)).allowed, true);
  }
  assert.equal(redis.calls, 0);
  // papel vem do servidor (getUser): token que diz "teacher" mas usuário é aluno → checado como aluno
  const fake = fakeJwt({ sub: 'u-x', sessionId: 'A', authTime: T0, role: 'teacher' });
  assert.equal((await g.check(fake, 'student')).decision, 'registered');
});

test('cache positivo ≤ 5 s: mesma sessão não vai ao Redis a cada pedido; troca nesta instância vale na hora', async () => {
  const { guard: g, redis, clock } = guard();
  await g.check(student('A', T0));
  await g.check(student('A', T0));
  assert.equal(redis.calls, 1);
  clock.now += 5_001;
  await g.check(student('A', T0));
  assert.equal(redis.calls, 2);
  await g.check(student('B', T0 + 1));
  assert.equal((await g.check(student('A', T0))).allowed, false, 'cache de A não esconde a troca');
});

test('Redis fora (A4): fail-open com métrica; disjuntor evita bater no Redis a cada pedido', async () => {
  const redis = new FakeSessionRedis();
  redis.failWith = Object.assign(new Error('Command timed out'), { name: 'TimeoutError' });
  const { guard: g, logs, clock } = guard({ redis: redis as never });
  assert.deepEqual(await g.check(student('A', T0)), { allowed: true, decision: 'fail_open' });
  assert.deepEqual(await g.check(student('B', T0)), { allowed: true, decision: 'fail_open' });
  assert.equal(redis.calls, 1, 'segundo pedido nem tenta (disjuntor aberto)');
  assert.equal(logs.filter((log) => log.metric === 'session_check_fail_open').length, 2);
  assert.equal(await g.isActiveSession('aluno-1', 'X'), true);
  clock.now += 5_001; redis.failWith = null;
  assert.equal((await g.check(student('A', T0))).decision, 'registered', 'Redis de volta: volta a checar');
});

test('modo monitor só registra/loga; modo off não toca no Redis', async () => {
  const monitor = guard({ mode: 'monitor' });
  await monitor.guard.check(student('A', T0)); await monitor.guard.check(student('B', T0 + 1));
  assert.deepEqual(await monitor.guard.check(student('A', T0)), { allowed: true, decision: 'rejected' });
  const off = guard({ mode: 'off' });
  assert.equal((await off.guard.check(student('A', T0))).decision, 'skipped');
  assert.equal(off.redis.calls, 0);
});

test('link de vídeo (pt): só confere, nunca registra; logout apaga só a própria sessão (R7)', async () => {
  const { guard: g, redis } = guard();
  assert.equal(await g.isActiveSession('aluno-1', 'A'), true, 'sem registro: passa');
  assert.equal(redis.store.size, 0, 'pt não registra');
  await g.check(student('A', T0)); await g.check(student('B', T0 + 1));
  assert.equal(await g.isActiveSession('aluno-1', 'A'), false);
  assert.equal(await g.isActiveSession('aluno-1', 'B'), true);
  await g.clear(student('A', T0));
  assert.equal(redis.store.size, 1, 'logout da sessão derrubada não apaga a ativa');
  await g.clear(student('B', T0 + 1));
  assert.equal(redis.store.size, 0);
  assert.equal(g.key('aluno-1'), 'sandbox:auth:active_session:v1:aluno-1');
  assert.equal(new StudentSessionGuard({ redis, environment: 'production' }).key('aluno-1'), 'auth:active_session:v1:aluno-1');
});

test('token RECUSADO pelo Supabase (revogado pelo login novo): wasReplaced = true em toda chamada até o JWT vencer; nunca para sessão ativa, alheia ou forjada', async () => {
  const { guard: g, redis, clock, logs } = guard();
  const tokenA = fakeJwt({ sub: 'aluno-1', sessionId: 'A', authTime: T0, role: 'student', iat: 1_000, exp: 1_000 + 3600 }); // vence em clock 4_600_000
  const tokenB = fakeJwt({ sub: 'aluno-1', sessionId: 'B', authTime: T0 + 60, role: 'student', iat: 1_000, exp: 1_000 + 3600 });
  assert.equal(await g.wasReplaced(tokenA), false, 'sem troca registrada: 401 genérico');
  await g.check(tokenA); await g.check(tokenB);
  for (let i = 0; i < 3; i += 1) assert.equal(await g.wasReplaced(tokenA), true, `chamada sequencial ${i + 1}`);
  assert.deepEqual(await Promise.all([g.wasReplaced(tokenA), g.wasReplaced(tokenA)]), [true, true], 'chamadas paralelas');
  assert.equal(await g.wasReplaced(tokenB), false, 'sessão ativa nunca vira SESSION_REPLACED');
  // 3ª sessão nunca registrada, revogada junto pelo signOut('others'): login mais antigo que o ativo → também SESSION_REPLACED
  assert.equal(await g.wasReplaced(fakeJwt({ sub: 'aluno-1', sessionId: 'C', authTime: T0 + 30, role: 'student', iat: 1_000, exp: 1_000 + 3600 })), true);
  // token forjado com login MAIS NOVO que o ativo, ou de outro aluno sem troca: 401 genérico
  assert.equal(await g.wasReplaced(fakeJwt({ sub: 'aluno-1', sessionId: 'X', authTime: T0 + 999, role: 'student', iat: 1_000, exp: 1_000 + 3600 })), false);
  assert.equal(await g.wasReplaced(fakeJwt({ sub: 'aluno-2', sessionId: 'A', authTime: T0, role: 'student', iat: 1_000, exp: 1_000 + 3600 })), false);
  assert.equal(await g.wasReplaced('lixo'), false);
  assert.ok(logs.some((log) => log.channel === 'revoked_token' && log.metric === 'session_replaced_request'));
  clock.now = 4_600_000; // o JWT antigo venceu
  assert.equal(await g.wasReplaced(tokenA), false, 'JWT vencido: 401 genérico de sessão expirada');
  assert.equal(redis.replaced.get(g.replacedKey('aluno-1'))?.has('A'), true);
  assert.equal(g.replacedKey('aluno-1'), 'sandbox:auth:replaced_sessions:v1:aluno-1');
});

test('wasReplaced: monitor/off nunca; Redis fora → false (401 genérico) com disjuntor', async () => {
  const tokenA = fakeJwt({ sub: 'aluno-1', sessionId: 'A', authTime: T0, role: 'student', iat: 1_000, exp: 1_000 + 3600 });
  const tokenB = fakeJwt({ sub: 'aluno-1', sessionId: 'B', authTime: T0 + 60, role: 'student', iat: 1_000, exp: 1_000 + 3600 });
  const monitor = guard({ mode: 'monitor' });
  await monitor.guard.check(tokenA); await monitor.guard.check(tokenB);
  assert.equal(await monitor.guard.wasReplaced(tokenA), false);
  const { guard: g, redis } = guard();
  await g.check(tokenA); await g.check(tokenB);
  redis.failWith = new Error('down');
  const before = redis.calls;
  assert.equal(await g.wasReplaced(tokenA), false);
  assert.equal(await g.wasReplaced(tokenA), false);
  assert.equal(redis.calls, before + 1, 'segunda chamada não tenta (disjuntor aberto)');
});

test('lock do login por e-mail: serializa logins da mesma conta, libera só o próprio; outra conta não espera; Redis fora → segue sem lock', async () => {
  const { guard: g, redis } = guard();
  const order: string[] = [];
  const slow = (name: string) => async () => { order.push(`${name}:in`); await new Promise((resolve) => setTimeout(resolve, 30)); order.push(`${name}:out`); return name; };
  const results = await Promise.all([g.withLoginLock('Aluno@Exemplo.test', slow('a')), g.withLoginLock('aluno@exemplo.test ', slow('b')), g.withLoginLock('outro@exemplo.test', slow('c'))]);
  assert.deepEqual(results, ['a', 'b', 'c']);
  const ab = order.filter((item) => !item.startsWith('c'));
  assert.ok(ab.join() === 'a:in,a:out,b:in,b:out' || ab.join() === 'b:in,b:out,a:in,a:out', `mesma conta em série: ${ab.join()}`);
  assert.ok(order.indexOf('c:in') < order.indexOf('b:out') || order.indexOf('c:in') < order.indexOf('a:out'), 'outra conta não espera');
  assert.equal(redis.locks.size, 0, 'lock liberado');
  await assert.rejects(g.withLoginLock('aluno@exemplo.test', async () => { throw new Error('senha errada'); }));
  assert.equal(redis.locks.size, 0, 'lock liberado mesmo com erro');
  assert.ok(!g.loginLockKey('aluno@exemplo.test').includes('exemplo'), 'chave sem e-mail em claro');
  redis.failWith = new Error('down');
  assert.equal(await g.withLoginLock('aluno@exemplo.test', async () => 'ok'), 'ok');
});
