import test from 'node:test';
import assert from 'node:assert/strict';
import { detectMentions, intentOf } from '../src/mentions.js';
import { PERSONAS } from '../src/personas.js';

const detect = (text) => detectMentions(text, PERSONAS);
const who = (text) => detect(text).personaIds;

test('pointing at an agent by name or hand-over', () => {
  assert.deepEqual(who('Orion, go ahead.'), ['orion']);
  assert.deepEqual(who('Hey Nova, what is your next question?'), ['nova']);
  assert.deepEqual(who("Let's hear from Atlas on this."), ['atlas']);
  assert.deepEqual(who('What does Orion think about private endpoints?'), ['orion']);
  assert.deepEqual(who('Over to you, Nova.'), ['nova']);
  assert.deepEqual(who('Atlas?'), ['atlas']);
});

test('talking ABOUT an agent does not point at it', () => {
  assert.deepEqual(who('As Orion said earlier, we already use Sentinel.'), []);
  assert.deepEqual(who('I agree with Atlas.'), []);
  assert.deepEqual(who('Nova mentioned evaluation datasets yesterday'), []);
  assert.deepEqual(who('We will deploy Atlas Copco data later'), []);
});

test('role words only count when used to address someone', () => {
  assert.deepEqual(who('Security is non-negotiable for this workload.'), []);
  assert.deepEqual(who('Our developers prefer Semantic Kernel.'), []);
  assert.deepEqual(who('Security, what is still open for you?'), ['orion']);
  assert.deepEqual(who('Hey architect, any questions?'), ['atlas']);
});

test('a direct address wins over names in a hand-over phrase', () => {
  assert.deepEqual(who('Atlas, ask Nova to check the evaluation thresholds.'), ['atlas']);
});

test('group address uses agent-specific words only', () => {
  assert.equal(detect('Agents, finalize the architecture.').everyone, true);
  assert.equal(detect('Team, let us start the next session.').everyone, false);
  assert.equal(detect('Everyone, please take your seats.').everyone, false);
});

test('intents: questions, status, finalize, publish, answer, courtesy', () => {
  assert.equal(detect('Orion, go ahead').intent, 'questions');
  assert.equal(detect('Nova?').intent, 'questions');
  assert.equal(detect('Nova, any questions for us?').intent, 'questions');
  assert.equal(detect("Orion, what's still open on your side?").intent, 'status');
  assert.equal(detect('Atlas, please finalize the architecture.').intent, 'finalize');
  assert.equal(detect('Atlas, publish the document to SharePoint.').intent, 'publish');
  assert.equal(detect('Atlas, what do you think about API Management as the AI gateway?').intent, 'answer');
  assert.equal(detect('Nova, share your view on the architecture.').intent, 'answer');
  assert.equal(detect('Thanks Orion').courtesy, true);
  assert.equal(detect('Thanks Orion, next question please').courtesy, false);
  assert.deepEqual(who('Thanks Orion. Nova, your turn.'), ['nova'], 'a thank-you sentence does not point');
  assert.equal(detect('Thanks Orion. Nova, your turn.').intent, 'questions');
  assert.equal(intentOf('can you create a design for the API'), null);
});
