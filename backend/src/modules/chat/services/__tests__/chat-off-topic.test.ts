import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatService } from '../chat.service.js';
import type { ChatGenerationPort } from '../../ports/chat-generation.port.js';
import type { ChatHistoryMessage, ChatHistoryScope } from '../../models/chat-history.model.js';
import type { ChatHistoryPort } from '../../ports/chat-history.port.js';
import { ChatRagService } from '../../rag/services/chat-rag.service.js';
import type { ChatKnowledgePort } from '../../rag/ports/chat-knowledge.port.js';
import type { ChatGenerationInput } from '../../models/chat-generation.model.js';
import type { ChatTheme, ChatThemePort, OffTopicPolicy } from '../chat-theme.js';
import { isFollowUp, isWithinTheme, offTopicReply, realTopics } from '../chat-theme.js';
import type { ChatTopicClassifierPort, TopicClassification } from '../chat-topic-classifier.js';

class History implements ChatHistoryPort {
  messages: ChatHistoryMessage[] = [];
  async append(_s: ChatHistoryScope, m: ChatHistoryMessage) { this.messages.push(m); }
  async list() { return this.messages; }
  async clear() {}
}
class Gateway implements ChatGenerationPort {
  calls: ChatGenerationInput[] = [];
  async generate(input: ChatGenerationInput) { this.calls.push(input); return { content: `Resposta do modelo: ${input.message}` }; }
}
// O RAG devolve trechos para QUALQUER pergunta (used=true, pontuação ~0): medido no hmg. scoreMax null = sem evidência.
const knowledgeWith = (scoreMax: number | null): ChatKnowledgePort => ({ async retrieve(input) {
  if (scoreMax === null) return { used: false, retrievalQuery: input.message, context: '', citations: [], metrics: { candidateCount: 0, selectedCount: 0, durationMs: 1 } };
  return { used: true, retrievalQuery: input.message, context: 'Evidência recuperada', citations: [], metrics: { candidateCount: 8, selectedCount: 8, durationMs: 1, scoreAverage: scoreMax - 0.02, scoreMin: scoreMax - 0.05, scoreMax } };
} });
const WEAK = -0.05, STRONG = 0.3;
// Monitor de teste do hmg ("Matematica enem"): disciplinas e tópicos reais (consulta somente leitura, 15/12/2026).
const hmgTheme: ChatTheme = {
  monitorName: 'Matematica enem', subjects: ['Física', 'Matemática', 'Química'],
  topics: ['Quimica3', 'Simulado', 'Análise Dimensional / Sistemas de Unidades', 'Eletricidade', 'Eletromagnetismo', 'Física Moderna', 'Mecânica', 'Ondulatória', 'Óptica', 'Termologia', 'teste',
    'Álgebra', 'Análise de Tabelas e Gráficos', 'Estatística, Prob. e A. Combinatória', 'Geometria', 'Lógica', 'Matemática Básica', 'Matemática Financeira'],
};
const themeOf = (t: ChatTheme | null | Error): ChatThemePort => ({ async getTheme() { if (t instanceof Error) throw t; return t; } });
const OFF_TOPIC = ['Quem ganhou a Copa do Mundo de 2014?', 'Qual a capital da França?', 'Me dá uma receita de bolo de chocolate', 'Pode me dizer quem ganhou a Copa?', 'E a capital da França?', 'Quem foi o presidente do Brasil em 1990?'];
const LEGIT_15 = ['Qual o número de oxidação do enxofre no H2SO4?', 'Como balancear a equação de combustão do metano?', 'Qual a diferença entre soluto e solvente?', 'Como calcular o pH de uma solução?', 'O que são isômeros?',
  'Qual a unidade de força no SI?', 'Como calcular a potência elétrica de um chuveiro?', 'Como encontrar a área de um triângulo?', 'Como calcular mol e massa molar?', 'Qual a diferença entre ligação iônica e covalente?',
  'Explique a segunda lei de Newton', 'Como resolver uma equação do segundo grau?', 'O que é energia cinética?', 'Como calcular a derivada de x ao quadrado?', 'Qual a fórmula de Bhaskara?'];
const scope = { studentId: 's1', teacherId: 't1', monitorId: 'm1', subjectId: 'sub1', questionContext: null };

/** Classificador simulado: "NAO" para as mensagens fora do tema, "SIM" para o resto; conta as chamadas. */
function classifier(mode: 'scripted' | 'throw' | 'timeout' = 'scripted') {
  const calls: string[] = [];
  const port: ChatTopicClassifierPort = { async classify({ message }) {
    calls.push(message);
    if (mode === 'throw') throw new Error('TOPIC_CLASSIFIER_UNPARSEABLE');
    if (mode === 'timeout') { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
    const result: TopicClassification = { within: !OFF_TOPIC.includes(message), model: 'openai/gpt-5-nano', promptTokens: 130, completionTokens: 2, estimatedCostUsd: 0.0000073, latencyMs: 300 };
    return result;
  } };
  return { port, calls };
}
function build(knowledge: ChatKnowledgePort, opts: { theme?: ChatTheme | null | Error; policy?: OffTopicPolicy; classifier?: ChatTopicClassifierPort | null } = {}) {
  const history = new History(); const gateway = new Gateway();
  const service = new ChatService(history, gateway, new ChatRagService(knowledge), undefined, undefined, undefined, undefined, themeOf(opts.theme === undefined ? hmgTheme : opts.theme), opts.policy ?? 'redirect', opts.classifier === undefined ? null : opts.classifier);
  return { history, gateway, service };
}

test('as 6 perguntas fora do tema: classificador "NAO" → redireciona, 0 chamadas ao modelo, duas mensagens gravadas (evidência fraca ou ausente, com e sem histórico)', async () => {
  for (const score of [WEAK, null]) for (const withHistory of [false, true]) for (const message of OFF_TOPIC) {
    const c = classifier(); const { history, gateway, service } = build(knowledgeWith(score), { classifier: c.port });
    if (withHistory) await service.sendMessage({ ...scope, message: 'Explique a segunda lei de Newton' }).catch(() => undefined);
    gateway.calls.length = 0; const before = history.messages.length;
    const result = await service.sendMessage({ ...scope, message });
    assert.equal(gateway.calls.length, 0, `${message} (score=${score}, histórico=${withHistory})`);
    assert.match(result.assistantMessage.content, /fora do tema do monitor Matematica enem/); assert.equal(history.messages.length - before, 2);
  }
});

test('as 15 legítimas do QA (10 antigas + triângulo, Newton e outras de Física/Matemática) passam com evidência fraca; o classificador só é chamado quando o atalho lexical não casa', async () => {
  let lexicalHits = 0;
  for (const message of LEGIT_15) {
    const c = classifier(); const { gateway, service } = build(knowledgeWith(WEAK), { classifier: c.port });
    await service.sendMessage({ ...scope, message });
    assert.equal(gateway.calls.length, 1, `falso redirecionamento: ${message}`);
    if (c.calls.length === 0) lexicalHits += 1; else assert.deepEqual(c.calls, [message]);
  }
  assert.ok(lexicalHits >= 1, 'o atalho lexical dispensa o classificador quando casa com um tópico');
});

test('mesmo se o classificador estivesse errado para o tema, o texto lexical NUNCA bloqueia: sem classificador, tudo passa', async () => {
  for (const message of [...OFF_TOPIC, ...LEGIT_15]) {
    const { gateway, service } = build(knowledgeWith(WEAK), { classifier: null });
    await service.sendMessage({ ...scope, message }); assert.equal(gateway.calls.length, 1, message);
  }
});

test('REGRESSÃO hmg 00056: pergunta fora do tema com scoreMax ACIMA do limiar fraco (0,026 a 0,23, medido no hmg) também é redirecionada: o score não pula o classificador', async () => {
  for (const score of [0.0258, 0.058, 0.1327, 0.231]) for (let repetition = 0; repetition < 3; repetition += 1) for (const message of OFF_TOPIC) {
    const c = classifier(); const { gateway, service } = build(knowledgeWith(score), { classifier: c.port });
    const result = await service.sendMessage({ ...scope, message });
    assert.equal(gateway.calls.length, 0, `vazou: ${message} (score=${score})`); assert.equal(c.calls.length, 1);
    assert.match(result.assistantMessage.content, /fora do tema do monitor Matematica enem/);
  }
});

test('as 20 legítimas passam também com score acima do limiar fraco (sem falso redirecionamento)', async () => {
  const twenty = [...LEGIT_15, 'O que é um isômero?', 'Como calcular a velocidade média?', 'Qual a fórmula da energia potencial?', 'Como resolver um sistema linear?', 'O que é um mol?'];
  for (const score of [0.0258, 0.1327, 0.231, STRONG]) for (const message of twenty) {
    const { gateway, service } = build(knowledgeWith(score), { classifier: classifier().port }); await service.sendMessage({ ...scope, message });
    assert.equal(gateway.calls.length, 1, `falso redirecionamento: ${message} (score=${score})`);
  }
});

test('classificador com falha/timeout: desempate lexical + evidência — sem atalho lexical e sem evidência forte redireciona (não vaza); atalho lexical ou evidência forte passa', async () => {
  for (const mode of ['throw', 'timeout'] as const) {
    for (const score of [WEAK, 0.0258, 0.231, null]) {
      const c = classifier(mode); const { gateway, service } = build(knowledgeWith(score), { classifier: c.port });
      const result = await service.sendMessage({ ...scope, message: 'Qual a capital da França?' });
      assert.equal(gateway.calls.length, 0, `${mode} score=${score}`); assert.match(result.assistantMessage.content, /fora do tema/);
    }
    const lexical = classifier(mode); const l = build(knowledgeWith(WEAK), { classifier: lexical.port }); await l.service.sendMessage({ ...scope, message: 'como resolver uma função quadrática com geometria' });
    assert.equal(l.gateway.calls.length, 1); assert.equal(lexical.calls.length, 0);
    const strong = classifier(mode); const s = build(knowledgeWith(STRONG), { classifier: strong.port }); await s.service.sendMessage({ ...scope, message: 'Como encontrar a área de um triângulo?' });
    assert.equal(s.gateway.calls.length, 1, `${mode}: evidência forte não redireciona pergunta legítima`);
  }
});

test('política allow, tema nulo, erro ao ler o tema e pedido que exige material não redirecionam', async () => {
  const allow = classifier(); const s2 = build(knowledgeWith(WEAK), { classifier: allow.port, policy: 'allow' }); await s2.service.sendMessage({ ...scope, message: 'Qual a capital da França?' });
  assert.equal(allow.calls.length, 0); assert.equal(s2.gateway.calls.length, 1);
  const none = classifier(); const s3 = build(knowledgeWith(WEAK), { classifier: none.port, theme: null }); await s3.service.sendMessage({ ...scope, message: 'Qual a capital da França?' });
  assert.equal(none.calls.length, 0); assert.equal(s3.gateway.calls.length, 1);
  const err = classifier(); const s4 = build(knowledgeWith(WEAK), { classifier: err.port, theme: new Error('db') }); await s4.service.sendMessage({ ...scope, message: 'Qual a capital da França?' });
  assert.equal(s4.gateway.calls.length, 1);
});

test('acompanhamento ("dá um exemplo", "explique melhor"): o histórico recente vai ao modelo e o trecho fraco do RAG (outra questão) não vai', async () => {
  const { gateway, service } = build(knowledgeWith(WEAK), { classifier: classifier().port });
  await service.sendMessage({ ...scope, message: 'O que são isômeros?' });
  for (const message of ['dá um exemplo', 'explique melhor']) {
    gateway.calls.length = 0; await service.sendMessage({ ...scope, message });
    assert.equal(gateway.calls.length, 1, message);
    const call = gateway.calls[0]!;
    assert.ok(call.history.length >= 2, `histórico enviado (${message})`); assert.ok(call.history.some((m) => m.content.includes('isômeros')), 'o assunto anterior está no histórico');
    assert.equal(call.ragContext, undefined, 'evidência fraca de outra questão não entra no acompanhamento');
  }
  // acompanhamento com evidência forte mantém o contexto do material
  const strong = build(knowledgeWith(STRONG), { classifier: classifier().port });
  await strong.service.sendMessage({ ...scope, message: 'O que são isômeros?' }); strong.gateway.calls.length = 0; await strong.service.sendMessage({ ...scope, message: 'dá um exemplo' });
  assert.ok(strong.gateway.calls[0]!.ragContext); assert.ok(strong.gateway.calls[0]!.history.length >= 2);
});

test('texto do redirecionamento: nome do monitor + disciplinas legíveis, sem "(Química)" errado, sem nomes de material (Simulado, teste, Quimica3), no máximo 5 tópicos reais', () => {
  const text = offTopicReply(hmgTheme);
  assert.match(text, /fora do tema do monitor Matematica enem/); assert.match(text, /Posso ajudar com Física, Matemática e Química/);
  assert.doesNotMatch(text, /\(Química\)/); for (const bad of ['Simulado', 'teste', 'Quimica3']) assert.ok(!text.includes(bad), bad);
  const topics = realTopics(hmgTheme); assert.ok(topics.length <= 5 && topics.length >= 1); assert.deepEqual(topics.slice(0, 2), ['Análise Dimensional / Sistemas de Unidades', 'Eletricidade']);
  assert.ok(text.length < 400);
  assert.match(offTopicReply({ monitorName: 'X', subjects: [], topics: [] }), /dúvidas sobre o conteúdo deste monitor/);
  assert.match(offTopicReply({ monitorName: 'X', subjects: ['Biologia'], topics: [] }), /Posso ajudar com Biologia\./);
});

test('atalho lexical e detector de acompanhamento', () => {
  assert.equal(isWithinTheme('como encontrar a área de um triângulo', hmgTheme, { hasHistory: false }), false); // lexical sozinho não cobre: quem decide é o classificador
  assert.equal(isWithinTheme('como resolver uma função quadrática com geometria', hmgTheme, { hasHistory: false }), true);
  assert.equal(isWithinTheme('Quem ganhou a Copa de 2014?', hmgTheme, { hasHistory: true }), false);
  for (const m of ['dá um exemplo', 'explique melhor', 'e a próxima?', 'por que isso acontece?']) assert.equal(isFollowUp(m), true, m);
  for (const m of ['Quem ganhou a Copa de 2014?', 'Qual a capital da França?', 'Pode me dizer quem ganhou a Copa?', 'O que são isômeros?']) assert.equal(isFollowUp(m), false, m);
});
