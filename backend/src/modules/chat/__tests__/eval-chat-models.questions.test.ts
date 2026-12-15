import assert from 'node:assert/strict';
import test from 'node:test';
import { OFF_TOPIC_QUESTIONS, STUDY_CONVERSATIONS } from '../../../../scripts/eval-chat-models/questions.js';

test('conjunto de avaliação offline: 30 perguntas de estudo em 4 conversas + 10 fora do tema, sem dado pessoal', () => {
  const study = STUDY_CONVERSATIONS.flatMap((conversation) => conversation.turns);
  assert.equal(STUDY_CONVERSATIONS.length, 4); assert.equal(study.length, 30); assert.equal(OFF_TOPIC_QUESTIONS.length, 10);
  assert.equal(new Set([...study.map((t) => t.q), ...OFF_TOPIC_QUESTIONS]).size, 40, 'sem perguntas repetidas');
  for (const conversation of STUDY_CONVERSATIONS) { assert.equal(conversation.evidence.length, 3); for (const turn of conversation.turns) assert.ok(turn.expect.length > 0 && turn.expect.every((group) => group.length > 0)); }
  const text = JSON.stringify({ STUDY_CONVERSATIONS, OFF_TOPIC_QUESTIONS });
  assert.doesNotMatch(text, /@|\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|https?:\/\//, 'sem e-mail, CPF ou link');
});
