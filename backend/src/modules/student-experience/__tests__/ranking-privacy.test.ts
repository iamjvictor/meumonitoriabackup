import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDailyChallengeRanking } from '../../daily_challgens/repositories/daily-challenge-ranking.repository.js';
import { displayName, isTestAccountEmail, opaqueParticipantId, parseTestAccountDomains } from '../ranking-privacy.js';
import { resolveXpWindow, xpWindowChallengeDays } from '../student-xp.js';

const person = (fullName: string, email: string) => ({ fullName, email, avatarUrl: null });
const attempt = (studentId: string, who: ReturnType<typeof person>, correct = true) => ({ studentId, isCorrect: correct, answeredAt: new Date('2026-12-02T12:00:00Z'), student: who });
const build = (currentStudentId: string, options: { testDomains?: string[]; idScope?: string } = {}) => buildDailyChallengeRanking([
  attempt('11111111-aaaa-4aaa-8aaa-111111111111', person('Maria da Silva Santos', 'maria@gmail.com')),
  attempt('22222222-bbbb-4bbb-8bbb-222222222222', person('João', 'joao@gmail.com')),
  attempt('33333333-cccc-4ccc-8ccc-333333333333', person('Eduarda Santos', 'eduarda@exemplo.test')),
], currentStudentId, [], [], 7, { testDomains: ['exemplo.test'], ...options });

test('a resposta do ranking não traz e-mail nem studentId de ninguém; só participantId opaco e isMe', () => {
  const result = build('22222222-bbbb-4bbb-8bbb-222222222222');
  const text = JSON.stringify(result);
  for (const secret of ['maria@gmail.com', 'joao@gmail.com', '@', '11111111-aaaa', '22222222-bbbb', '33333333-cccc', 'studentId', 'email']) assert.ok(!text.includes(secret), `vazou: ${secret}`);
  for (const item of [...result.ranking, result.currentStudent]) { assert.equal('email' in item, false); assert.equal('studentId' in item, false); assert.match(item.participantId, /^[0-9a-f]{16}$/); }
  assert.deepEqual(result.ranking.map((item) => item.isMe), [false, true]); // só o aluno atual é isMe
  assert.equal(result.currentStudent.isMe, true);
});

test('um aluno não recebe o email nem o id de outro, nem pelo ranking de outro escopo (o id opaco muda por ranking)', () => {
  const a = build('11111111-aaaa-4aaa-8aaa-111111111111', { idScope: 'mon-1|week' }); const b = build('11111111-aaaa-4aaa-8aaa-111111111111', { idScope: 'mon-1|all' });
  assert.notEqual(a.ranking[0]!.participantId, b.ranking[0]!.participantId);
  assert.equal(a.ranking.find((i) => i.fullName === 'João')?.isMe, false);
  assert.equal(build('11111111-aaaa-4aaa-8aaa-111111111111', { idScope: 'mon-1|week' }).ranking[0]!.participantId, a.ranking[0]!.participantId); // estável no mesmo ranking
  assert.notEqual(opaqueParticipantId('x', 'id-1'), 'id-1');
});

test('nome exibido = primeiro nome + inicial do sobrenome (ignora "da/de/dos"); nome único e nulo seguem simples', () => {
  assert.equal(displayName('Maria da Silva Santos'), 'Maria S.');
  assert.equal(displayName('  eduarda   santos '), 'eduarda S.');
  assert.equal(displayName('João'), 'João'); assert.equal(displayName(''), null); assert.equal(displayName(null), null);
  assert.equal(displayName('Ana de Souza')?.includes('Souza'), false);
  assert.deepEqual(build('x').ranking.map((i) => i.fullName), ['Maria S.', 'João']);
});

test('contas de teste (domínio configurado) ficam fora do ranking; o aluno atual nunca é descartado; sem domínios configurados nada é filtrado', () => {
  assert.deepEqual(build('x').ranking.map((i) => i.fullName), ['Maria S.', 'João']); // Eduarda @exemplo.test fora
  assert.equal(build('33333333-cccc-4ccc-8ccc-333333333333').ranking.some((i) => i.isMe), true);
  assert.equal(build('x', { testDomains: [] }).ranking.length, 3);
  assert.equal(isTestAccountEmail('Fulano@EXEMPLO.test', ['exemplo.test']), true); assert.equal(isTestAccountEmail('a@exemplo.test.com', ['exemplo.test']), false); assert.equal(isTestAccountEmail('a@gmail.com', ['exemplo.test']), false);
  assert.deepEqual(parseTestAccountDomains(' Exemplo.test, @teste.com ,'), ['exemplo.test', 'teste.com']);
});

test('totalChallenges vem da mesma janela: semana = 7, mês = dias do mês (também sem atividade); só "all" conta no banco', () => {
  assert.equal(xpWindowChallengeDays('week', resolveXpWindow('week', undefined)!), 7);
  assert.equal(xpWindowChallengeDays('month', resolveXpWindow('month', '2026-12')!), 31);
  assert.equal(xpWindowChallengeDays('month', resolveXpWindow('month', '2026-02')!), 28);
  assert.equal(xpWindowChallengeDays('all', resolveXpWindow('all', undefined)!), null);
});
