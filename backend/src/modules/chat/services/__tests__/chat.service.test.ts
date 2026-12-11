import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatService } from '../chat.service.js';
import type { ChatGenerationPort } from '../../ports/chat-generation.port.js';
import type { ChatHistoryMessage, ChatHistoryScope } from '../../models/chat-history.model.js';
import type { ChatHistoryPort } from '../../ports/chat-history.port.js';
import { ChatRagService } from '../../rag/services/chat-rag.service.js';
import { ChatContextResolver } from '../../rag/services/chat-context-resolver.service.js';
import type { ChatKnowledgePort } from '../../rag/ports/chat-knowledge.port.js';
import type { ChatRagInput } from '../../rag/models/chat-rag.model.js';
import type { ChatGenerationInput } from '../../models/chat-generation.model.js';
import { ChatQuestionContextService } from '../chat-question-context.service.js';

class InMemoryChatHistory implements ChatHistoryPort {
  messages: ChatHistoryMessage[] = [];
  listCalls = 0;

  async append(_scope: ChatHistoryScope, message: ChatHistoryMessage) {
    this.messages.push(message);
  }

  async list(_scope: ChatHistoryScope) {
    this.listCalls += 1;
    return this.messages;
  }

  async clear(_scope: ChatHistoryScope) {}
}

class FixedGeneration implements ChatGenerationPort {
  calls: ChatGenerationInput[] = [];

  async generate(input: ChatGenerationInput) {
    this.calls.push(input);
    return { content: `Resposta para: ${input.message}` };
  }
}

class FixedKnowledge implements ChatKnowledgePort {
  calls: ChatRagInput[] = [];

  async retrieve(input: ChatRagInput) {
    this.calls.push(input);
    return {
      used: true,
      retrievalQuery: input.message,
      context: 'Evidência recuperada',
      citations: [],
      metrics: { candidateCount: 1, selectedCount: 1, durationMs: 1 },
    };
  }
}

test('lê o Redis, salva aluno, gera resposta e salva assistente no mesmo escopo', async () => {
  const history = new InMemoryChatHistory();
  const generation = new FixedGeneration();
  const knowledge = new FixedKnowledge();
  const service = new ChatService(history, generation, new ChatRagService(knowledge));
  const scope = { studentId: 'student-1', teacherId: 'teacher-1', monitorId: 'monitor-1', subjectId: 'subject-1' };

  const result = await service.sendMessage({ ...scope, message: 'Explique porcentagem.', questionContext: null });

  assert.equal(history.listCalls, 1);
  assert.deepEqual(generation.calls[0]?.history, []);
  assert.equal(generation.calls[0]?.ragContext?.includes('[DÚVIDA ATUAL DO ALUNO]'), true);
  assert.equal(knowledge.calls[0]?.teacherId, 'teacher-1');
  assert.deepEqual(history.messages.map((message) => message.role), ['student', 'assistant']);
  assert.equal(result.assistantMessage.content, 'Resposta para: Explique porcentagem.');
});

test('mantém a mensagem do aluno quando a geração falha, sem salvar assistente', async () => {
  const history = new InMemoryChatHistory();
  const generation: ChatGenerationPort = {
    async generate() {
      throw new Error('provider failed');
    },
  };
  const knowledge = new FixedKnowledge();
  const service = new ChatService(history, generation, new ChatRagService(knowledge));

  await assert.rejects(
    service.sendMessage({
      studentId: 'student-1',
      teacherId: 'teacher-1',
      monitorId: 'monitor-1',
      subjectId: 'subject-1',
      message: 'Explique.',
      questionContext: null,
    }),
    /provider failed/,
  );

  assert.deepEqual(history.messages.map((message) => message.role), ['student']);
});

const scopeWithoutMaterial = {
  studentId: 'student-1',
  teacherId: 'teacher-1',
  monitorId: 'monitor-1',
  subjectId: 'subject-1',
  questionContext: null,
};

const unavailableKnowledge: ChatKnowledgePort = {
  async retrieve() { throw new Error('retrieval unavailable'); },
};

test('sem material, responde a mensagens sociais, sobre o assistente e ambíguas', async () => {
  const history = new InMemoryChatHistory();
  const generation = new FixedGeneration();
  const service = new ChatService(history, generation, new ChatRagService(unavailableKnowledge));

  const messages = [
    'Oi', 'Como você está?', 'O que você consegue fazer?', 'Quem é você?',
    'Muito obrigado pela ajuda!', 'Até logo, tchau!', 'Você pode me ajudar?',
    'O que é o MeuMonitorIA?', 'Você pode explicar o que você faz?', 'O que é isso?',
    'Quais coisas você consegue resolver?', 'Explique melhor.',
    'Oi, podemos conversar em 10-12-2026?', 'Estou disponível em 10/12/2026.',
    'Meu telefone é (11) 98765-4321.', '10-12-2026', '10/12', '4002-8922',
  ];
  for (const message of messages) {
    const result = await service.sendMessage({ ...scopeWithoutMaterial, message });
    assert.equal(result.assistantMessage.content, `Resposta para: ${message}`);
    assert.equal(result.observability.citationCount, 0);
  }
  assert.equal(history.messages.length, messages.length * 2);
});

test('sem material, bloqueia perguntas de estudo antes de gerar ou salvar', async () => {
  const history = new InMemoryChatHistory();
  const generation = new FixedGeneration();
  const service = new ChatService(history, generation, new ChatRagService(unavailableKnowledge));

  for (const message of [
    'Explique a porcentagem da apostila.',
    'Como calcular a área de um círculo?',
    'O que é fotossíntese?',
    'Qual fórmula aparece na aula?',
    'Oi! Pode explicar a segunda lei de Newton?',
    'Quanto é 9+4?', 'Quanto é 9-4?', 'Quanto é 9−4?', 'Quanto é 9–4?',
    'Quanto é 12 × 7?', 'Quanto é 12x7?', 'Quanto é 12*7?',
    'Quanto é 12/7?', 'Quanto é 12 ÷ 7?', 'Resolva 9-4', '9 - 4?', '9 − 4?', '9 x 4?',
    'Oi! Qual é o resultado de 10/12?',
  ]) {
    await assert.rejects(service.sendMessage({ ...scopeWithoutMaterial, message }), /CHAT_MATERIAL_UNAVAILABLE/);
  }
  assert.equal(generation.calls.length, 0);
  assert.equal(history.messages.length, 0);
});

test('monitor sem nenhum material: CHAT_MATERIAL_EMPTY; falha na checagem: CHAT_MATERIAL_UNAVAILABLE; com material mas sem trecho: CHAT_MATERIAL_UNAVAILABLE', async () => {
  const build = (presence: { monitorHasMaterial(id: string, subjectId: string): Promise<boolean> }) => new ChatService(
    new InMemoryChatHistory(), new FixedGeneration(), new ChatRagService(unavailableKnowledge),
    undefined, undefined, undefined, presence,
  );
  const message = 'Explique a porcentagem da apostila.';
  const checked: string[] = [];
  await assert.rejects(
    build({ monitorHasMaterial: async (id, subj) => { checked.push(`${id}|${subj}`); return false; } }).sendMessage({ ...scopeWithoutMaterial, message }),
    /CHAT_MATERIAL_EMPTY/,
  );
  assert.deepEqual(checked, [`${scopeWithoutMaterial.monitorId}|${scopeWithoutMaterial.subjectId}`]);
  await assert.rejects(build({ monitorHasMaterial: async () => true }).sendMessage({ ...scopeWithoutMaterial, message }), /CHAT_MATERIAL_UNAVAILABLE/);
  await assert.rejects(build({ monitorHasMaterial: async () => { throw new Error('db down'); } }).sendMessage({ ...scopeWithoutMaterial, message }), /CHAT_MATERIAL_UNAVAILABLE/);
});

test('presença de material espelha a busca: monitor+disciplina, chunk READY com embedding, geração ativa; ignora status do documento', async () => {
  const { createPrismaMaterialPresence } = await import('../chat.service.js');
  const { prisma } = await import('../../../../lib/prisma.js');
  let sql = ''; let values: unknown[] = []; let rows: unknown[] = [];
  const original = (prisma as any).$queryRaw;
  (prisma as any).$queryRaw = async (strings: TemplateStringsArray, ...v: unknown[]) => { sql = strings.join('?'); values = v; return rows; };
  try {
    const presence = createPrismaMaterialPresence();
    assert.equal(await presence.monitorHasMaterial('m1', 's1'), false);
    assert.equal(values[0], 'm1'); assert.equal(values[1], 's1');
    for (const c of ["dc.monitor_id", "dc.subject_id", "dc.status = 'READY'", "dc.embedding IS NOT NULL", "active_generation_id", "embedding_model"]) assert.ok(sql.includes(c), c);
    assert.ok(!/d\.status/.test(sql), 'não filtra por status do documento (FAILED/NEEDS_OCR com chunk READY é buscável)');
    rows = [{ found: 1 }]; // documento FAILED/NEEDS_OCR com chunk READY e buscavel
    assert.equal(await presence.monitorHasMaterial('m1', 's1'), true);
  } finally { (prisma as any).$queryRaw = original; }
});

test('sem material, conversa social não reutiliza trecho ou anexo de uma resposta anterior', async () => {
  const history = new InMemoryChatHistory();
  history.messages.push(
    {
      id: 'previous-user', role: 'student', content: 'Explique esta questão.', createdAt: new Date().toISOString(),
      contextAttachment: { type: 'QUESTION', id: 'question-1', monitorId: 'monitor-1', subjectId: 'subject-1' },
    },
    {
      id: 'previous-assistant', role: 'assistant', content: 'Trecho de um material anterior', createdAt: new Date().toISOString(),
    },
  );
  const generation = new FixedGeneration();
  const service = new ChatService(history, generation, new ChatRagService(unavailableKnowledge));

  const result = await service.sendMessage({ ...scopeWithoutMaterial, message: 'Como você está?' });

  assert.equal(result.studentMessage.contextAttachment, null);
  assert.deepEqual(generation.calls[0]?.history, []);
  assert.equal(generation.calls[0]?.questionContext, null);
  assert.doesNotMatch(generation.calls[0]?.ragContext ?? '', /Trecho de um material anterior/);
  assert.equal(result.observability.citationCount, 0);
});

test('sem material, anexo explícito ou continuação de um flashcard exige fonte', async () => {
  const history = new InMemoryChatHistory();
  const generation = new FixedGeneration();
  const service = new ChatService(history, generation, new ChatRagService(unavailableKnowledge));
  const attachment = { type: 'FLASHCARD', id: 'flashcard-1', monitorId: 'monitor-1', subjectId: 'subject-1' } as const;

  await assert.rejects(service.sendMessage({
    ...scopeWithoutMaterial, message: 'E essa parte?', contextAttachment: attachment,
  }), /CHAT_MATERIAL_UNAVAILABLE/);

  history.messages.push({
    id: 'previous-user', role: 'student', content: 'Explique.', createdAt: new Date().toISOString(), contextAttachment: attachment,
  });
  await assert.rejects(service.sendMessage({ ...scopeWithoutMaterial, message: 'E essa parte?' }), /CHAT_MATERIAL_UNAVAILABLE/);
  assert.equal(generation.calls.length, 0);
  assert.equal(history.messages.length, 1);
});

test('rejeita mensagem vazia antes de acessar o Redis ou a IA', async () => {
  const history = new InMemoryChatHistory();
  const generation = new FixedGeneration();
  const service = new ChatService(history, generation, new ChatRagService(new FixedKnowledge()));

  await assert.rejects(
    service.sendMessage({
      studentId: 'student-1',
      teacherId: 'teacher-1',
      monitorId: 'monitor-1',
      subjectId: 'subject-1',
      message: '   ',
      questionContext: null,
    }),
    /CHAT_MESSAGE_REQUIRED/,
  );

  assert.equal(history.listCalls, 0);
  assert.equal(generation.calls.length, 0);
});

test('salva a referência explícita do anexo junto à mensagem do aluno', async () => {
  const history = new InMemoryChatHistory();
  const service = new ChatService(history, new FixedGeneration(), new ChatRagService(new FixedKnowledge()));

  await service.sendMessage({
    studentId: 'student-1',
    teacherId: 'teacher-1',
    monitorId: 'monitor-1',
    subjectId: 'subject-1',
    message: 'Explique este card.',
    questionContext: null,
    contextAttachment: { type: 'FLASHCARD', id: 'flashcard-1' },
  });

  assert.deepEqual(history.messages[0]?.contextAttachment, {
    type: 'FLASHCARD',
    id: 'flashcard-1',
    monitorId: 'monitor-1',
    subjectId: 'subject-1',
  });
});

test('herda a referência do último anexo compatível quando a nova mensagem não informa anexo', async () => {
  const history = new InMemoryChatHistory();
  const knowledge = new FixedKnowledge();
  const generation = new FixedGeneration();
  history.messages.push({
    id: 'previous-message',
    role: 'student',
    content: 'O que significa?',
    createdAt: new Date().toISOString(),
    questionContext: null,
    contextAttachment: {
      type: 'QUESTION',
      id: 'question-1',
      attemptId: null,
      monitorId: 'monitor-1',
      subjectId: 'subject-1',
    },
  });
  const hydrator = new ChatQuestionContextService({
    async findAuthorizedQuestion(input) {
      return { id: input.questionId, topicId: 'topic-1', topic: 'Álgebra', statement: 'Enunciado recarregado.', alternatives: [], sourceDocumentId: 'doc-1', sourceBlockId: 'block-1' };
    },
  });
  const service = new ChatService(history, generation, new ChatRagService(knowledge), undefined, undefined, hydrator);

  await service.sendMessage({
    studentId: 'student-1',
    teacherId: 'teacher-1',
    monitorId: 'monitor-1',
    subjectId: 'subject-1',
    message: 'E essa parte?',
    questionContext: null,
  });

  assert.deepEqual(history.messages[1]?.contextAttachment, {
    type: 'QUESTION',
    id: 'question-1',
    attemptId: null,
    monitorId: 'monitor-1',
    subjectId: 'subject-1',
  });
  assert.equal(knowledge.calls[0]?.questionId, 'question-1');
  assert.equal(generation.calls[0]?.questionContext?.statement, 'Enunciado recarregado.');
  assert.equal(generation.calls[0]?.questionContext?.sourceDocumentId, 'doc-1');
});

test('persiste e encaminha o ID da imagem do aluno ao resolvedor visual e ao gateway', async () => {
  const history = new InMemoryChatHistory();
  const generation = new FixedGeneration();
  let receivedIds: string[] = [];
  const visualContext = {
    async resolveVisualContext(input: { studentImageIds: string[] }) {
      receivedIds = input.studentImageIds;
      return { text: 'Foto anexada.', images: [], contextManifest: [] };
    },
  };
  const service = new ChatService(history, generation, new ChatRagService(new FixedKnowledge()), new ChatContextResolver(), visualContext as any);
  await service.sendMessage({
    studentId: 'student-1', teacherId: 'teacher-1', monitorId: 'monitor-1', subjectId: 'subject-1',
    message: 'O que há nesta foto?', questionContext: null, imageAttachmentIds: ['upload-1'],
  });
  assert.deepEqual(receivedIds, ['upload-1']);
  assert.deepEqual(history.messages[0]?.imageAttachmentIds, ['upload-1']);
  assert.equal(generation.calls[0]?.studentId, 'student-1');
  assert.equal(generation.calls[0]?.teacherId, 'teacher-1');
});
