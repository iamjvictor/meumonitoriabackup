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
import { isWithinTheme, offTopicReply } from '../chat-theme.js';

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
const noEvidence: ChatKnowledgePort = { async retrieve(input) { return { used: false, retrievalQuery: input.message, context: '', citations: [], metrics: { candidateCount: 0, selectedCount: 0, durationMs: 1 } }; } };
const withEvidence: ChatKnowledgePort = { async retrieve(input) { return { used: true, retrievalQuery: input.message, context: 'Evidência recuperada', citations: [], metrics: { candidateCount: 1, selectedCount: 1, durationMs: 1 } }; } };
const theme: ChatTheme = { monitorName: 'Matemática ESA', subjectName: 'Funções', topics: ['Função do 2º grau', 'Progressões aritméticas', 'Geometria plana'] };
const themeOf = (t: ChatTheme | null | Error): ChatThemePort => ({ async getTheme() { if (t instanceof Error) throw t; return t; } });
const scope = { studentId: 's1', teacherId: 't1', monitorId: 'm1', subjectId: 'sub1', questionContext: null };

function build(knowledge: ChatKnowledgePort, t: ChatTheme | null | Error = theme, policy: OffTopicPolicy = 'redirect') {
  const history = new History(); const gateway = new Gateway();
  const service = new ChatService(history, gateway, new ChatRagService(knowledge), undefined, undefined, undefined, undefined, themeOf(t), policy);
  return { history, gateway, service };
}

test('perguntas fora do tema do relatório do QA: redireciona, não chama o modelo e grava as duas mensagens', async () => {
  for (const message of ['Qual a capital da França?', 'Quem ganhou a Copa do Mundo de 2014?', 'Me dá uma receita de bolo de cenoura']) {
    const { history, gateway, service } = build(noEvidence);
    const result = await service.sendMessage({ ...scope, message });
    assert.equal(gateway.calls.length, 0, message);
    assert.match(result.assistantMessage.content, /fora do tema do monitor Matemática ESA/); assert.match(result.assistantMessage.content, /Função do 2º grau/);
    assert.equal(history.messages.length, 2); assert.equal(result.observability.ragUsed, false);
  }
});

test('no tema (sem evidência): o modelo é chamado — dúvida do tema, método de estudo, saudação e acompanhamento curto', async () => {
  for (const message of ['me fale sobre funções do segundo grau', 'Como posso estudar melhor para a prova?', 'Oi', 'Você pode me ajudar com progressões?']) {
    const { gateway, service } = build(noEvidence);
    const result = await service.sendMessage({ ...scope, message });
    assert.equal(gateway.calls.length, 1, message); assert.match(result.assistantMessage.content, /Resposta do modelo/);
  }
  const { gateway, service } = build(noEvidence);
  await service.sendMessage({ ...scope, message: 'me fale sobre funções' });
  await service.sendMessage({ ...scope, message: 'dá um exemplo' }); // acompanhamento curto com histórico
  assert.equal(gateway.calls.length, 2);
});

test('com evidência no material o tema não é consultado: pergunta passa normalmente', async () => {
  const { gateway, service } = build(withEvidence);
  await service.sendMessage({ ...scope, message: 'Qual a capital da França?' });
  assert.equal(gateway.calls.length, 1); assert.ok(gateway.calls[0]!.ragContext, 'contexto do material enviado ao modelo');
});

test('política allow, tema desconhecido e falha ao ler o tema mantêm o comportamento antigo (nada é bloqueado)', async () => {
  for (const [t, policy] of [[theme, 'allow'], [null, 'redirect'], [new Error('db'), 'redirect']] as const) {
    const { gateway, service } = build(noEvidence, t as never, policy as OffTopicPolicy);
    await service.sendMessage({ ...scope, message: 'Qual a capital da França?' });
    assert.equal(gateway.calls.length, 1);
  }
});

test('isWithinTheme/offTopicReply: sinônimos por prefixo, resposta curta e sem tópicos quando não há', () => {
  assert.equal(isWithinTheme('como resolver uma função quadrática', theme, { hasHistory: false }), true);
  assert.equal(isWithinTheme('qual a capital da França', theme, { hasHistory: false }), false);
  assert.equal(isWithinTheme('e a próxima?', theme, { hasHistory: true }), true); assert.equal(isWithinTheme('e a próxima?', theme, { hasHistory: false }), false);
  assert.ok(offTopicReply(theme).length < 300);
  assert.match(offTopicReply({ monitorName: 'X', subjectName: null, topics: [] }), /dúvidas sobre o conteúdo deste monitor/);
});
