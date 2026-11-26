import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ROOT } from '../src/config.js';
import { PERSONAS, bankPath } from '../src/personas.js';
import { Questionnaire, STATUS, loadQuestionBank, parseQuestionBank } from '../src/questionnaire.js';

test('the three question bank files in this folder parse into 18 questions each', () => {
  for (const persona of PERSONAS) {
    const bank = loadQuestionBank(bankPath(persona, ROOT));
    assert.equal(bank.questions.length, 18, persona.bank);
    assert.ok(bank.title.length > 10);
    assert.deepEqual(bank.questions.map((q) => q.id), Array.from({ length: 18 }, (_, i) => i + 1));
    assert.ok(bank.questions.every((q) => q.status === STATUS.NOT_DISCUSSED && q.area && q.question && q.priority));
  }
});

const bank = () => loadQuestionBank(path.join(ROOT, 'Security.md'));

test('nextToAsk: flagged-for-human first, then never-discussed by priority, partial, and re-asks last', () => {
  const q = new Questionnaire(bank());
  assert.equal(q.nextToAsk().id, 1, 'first High-priority question');
  q.markAsked(1);
  assert.equal(q.nextToAsk().id, 2, 'asked questions move to the back');
  q.flagNeedsHuman(16);
  assert.equal(q.nextToAsk().id, 16, 'a question the team needs the room for jumps the queue');
  q.markAsked(16);
  for (const id of [2, 3, 4, 5, 6, 7, 9, 10, 11, 13]) q.apply({ id, status: STATUS.ANSWERED, answer: 'x' });
  assert.equal(q.nextToAsk().priority, 'Medium', 'High priority questions exhausted');
  for (const item of q.list()) if (item.status === STATUS.NOT_DISCUSSED) q.apply({ id: item.id, status: STATUS.ANSWERED, answer: 'y' });
  assert.equal(q.nextToAsk().id, 1, 'then the oldest asked-but-unanswered question');
});

test('answers never silently downgrade; proposals never overwrite meeting answers', () => {
  const q = new Questionnaire(bank());
  q.apply({ id: 3, status: STATUS.ANSWERED, answer: 'Private endpoints mandatory', evidence: 'CISO: yes' });
  assert.equal(q.apply({ id: 3, status: STATUS.PARTIAL, answer: 'something' }), null);
  assert.equal(q.apply({ id: 3, status: STATUS.PROPOSED, answer: 'default' }), null);
  assert.equal(q.get(3).answer, 'Private endpoints mandatory');
  assert.ok(q.apply({ id: 3, status: STATUS.PARTIAL, answer: 'Only for search', revise: true }), 'explicit human revision');
  assert.equal(q.apply({ id: 99, status: STATUS.ANSWERED, answer: 'x' }), null, 'unknown id');
  assert.deepEqual(q.coverage(), { total: 18, answered: 0, standard: 0, partial: 1, proposed: 0, asked: 0, notDiscussed: 17 });
});

test('toMarkdown keeps the bank format, escapes pipes and round-trips through the parser', () => {
  const q = new Questionnaire(bank());
  q.apply({ id: 1, status: STATUS.ANSWERED, answer: 'Confidential | Internal only\nlabels enforced' });
  const parsed = parseQuestionBank(q.toMarkdown());
  assert.equal(parsed.questions.length, 18);
  assert.equal(parsed.questions[0].status, STATUS.ANSWERED);
  assert.equal(parsed.questions[0].answer, 'Confidential | Internal only labels enforced');
});
