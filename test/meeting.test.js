import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../src/config.js';
import { PERSONAS, bankPath } from '../src/personas.js';
import { Questionnaire, STATUS, loadQuestionBank } from '../src/questionnaire.js';
import { MeetingOrchestrator } from '../src/orchestrator.js';
import { AnswerCapture, parseJson } from '../src/capture.js';
import { Finalizer } from '../src/finalizer.js';
import { Publisher } from '../src/publisher.js';
import { nestHeadings, renderHtml } from '../src/document.js';
import { AgentConnection } from '../src/agent-connection.js';

const silent = { info() {}, warn() {}, error() {} };
const tick = () => new Promise((r) => setTimeout(r, 0));

class FakeAgent extends EventEmitter {
  constructor(persona, think = async () => '{}') {
    super();
    this.persona = persona;
    this.inCall = true;
    this.spoken = [];
    this.chats = [];
    this.prompts = [];
    this.hand = null;
    this.thinkImpl = think;
  }

  async speak({ text }) { this.spoken.push(text); return `spoken by ${this.persona.name}`; }
  async write({ text }) { this.prompts.push(text); return `chat by ${this.persona.name}`; }
  async think({ text }) { this.prompts.push(text); return this.thinkImpl(text, this); }
  async postChat(text) { this.chats.push(text); return 'id'; }
  setHand(raised) { this.hand = raised; }
}

function meeting({ think = {}, config = {} } = {}) {
  const questionnaires = new Map(PERSONAS.map((p) => [p.id, new Questionnaire(loadQuestionBank(bankPath(p, ROOT)))]));
  const agents = new Map(PERSONAS.map((p) => [p.id, new FakeAgent(p, think[p.id])]));
  let orchestrator;
  const capture = new AnswerCapture({ personas: PERSONAS, agents, questionnaires, transcript: () => orchestrator.transcript, debounceMs: 60000, log: silent });
  orchestrator = new MeetingOrchestrator({ personas: PERSONAS, agents, questionnaires, capture, config: { title: 'Claims assistant', turnPauseMs: 0, addressWaitMs: 20, ...config }, log: silent });
  return { orchestrator, agents, questionnaires, capture };
}

test('agents stay silent unless pointed at, even for questions', async () => {
  const { orchestrator, agents } = meeting();
  await orchestrator.handleUtterance({ text: 'What threats should we worry about for this claims assistant?', speaker: 'CIO' });
  await orchestrator.handleUtterance({ text: 'As Orion said, we need private endpoints.', speaker: 'CISO' });
  await orchestrator.handleChat({ sender: 'CTO', text: 'Which model should we use?' });
  for (const agent of agents.values()) assert.equal(agent.spoken.length + agent.prompts.length, 0, agent.persona.name);
  assert.equal(orchestrator.transcript.length, 3, 'still recorded for answer capture');
});

test('"Orion, go ahead" asks exactly the next open question and marks it asked', async () => {
  const { orchestrator, agents, questionnaires, capture } = meeting();
  await orchestrator.handleUtterance({ text: 'Orion, go ahead.', speaker: 'Moderator' });
  const orion = agents.get('orion');
  assert.equal(orion.spoken.length, 1);
  assert.match(orion.spoken[0], /Which data classification levels may the AI app process/);
  assert.equal(questionnaires.get('orion').get(1).status, STATUS.ASKED);
  assert.equal(capture.lastAsked.get('orion').id, 1);
  assert.equal(agents.get('atlas').spoken.length + agents.get('nova').spoken.length, 0);
  await orchestrator.handleUtterance({ text: 'Orion, next question please.', speaker: 'Moderator' });
  assert.match(orion.spoken[1], /Which authentication, Conditional Access/);
  assert.match(orion.spoken[1], /Your previous question was/);
});

test('a bare name waits briefly for the rest of the sentence before asking', async () => {
  const { orchestrator, agents } = meeting();
  await orchestrator.handleUtterance({ text: 'Nova?', speaker: 'Moderator' });
  await orchestrator.handleUtterance({ text: 'what do you think about Semantic Kernel?', speaker: 'Moderator' });
  await tick();
  const nova = agents.get('nova');
  assert.equal(nova.spoken.length, 1);
  assert.match(nova.spoken[0], /Answer what you were asked/);
  await orchestrator.handleUtterance({ text: 'Atlas?', speaker: 'Moderator' });
  await new Promise((r) => setTimeout(r, 40));
  await orchestrator.voiceQueue;
  assert.match(agents.get('atlas').spoken[0], /Ask this open question now/, 'nothing followed: it is the agent\'s turn to ask');
});

test('pointing in chat gets a chat reply; finalize intent starts the finalizer', async () => {
  const { orchestrator, agents } = meeting();
  const started = [];
  orchestrator.finalizer = { running: false, latest: null, start: (o) => { started.push(o); return Promise.resolve(); } };
  await orchestrator.handleChat({ sender: 'CTO', text: 'Nova, what evaluation thresholds would you propose?' });
  assert.equal(agents.get('nova').chats.length, 1);
  await orchestrator.handleUtterance({ text: 'Atlas, please finalize the architecture document.', speaker: 'CIO' });
  assert.equal(started.length, 1);
  assert.equal(started[0].requestedBy, 'CIO');
  assert.match(agents.get('atlas').spoken[0], /starting the team's finalization/);
});

test('answer capture uses only human evidence and fills the questionnaire', async () => {
  const { orchestrator, questionnaires, capture, agents } = meeting({
    think: {
      orion: async () => JSON.stringify({ updates: [{ id: 3, status: 'Answered', answer: 'Private endpoints mandatory; public access disabled.', evidence: 'CISO: everything private' }, { id: 77, status: 'Answered', answer: 'bogus' }] }),
      atlas: async () => '{"updates": []}',
      nova: async () => 'garbage, not json',
    },
  });
  await orchestrator.handleUtterance({ text: 'All model, search and data services must use private endpoints with public access disabled.', speaker: 'CISO' });
  await capture.flush();
  const item = questionnaires.get('orion').get(3);
  assert.equal(item.status, STATUS.ANSWERED);
  assert.deepEqual(item.evidence, ['CISO: everything private']);
  assert.match(agents.get('orion').prompts[0], />> \[.*\] CISO \(human\)/);
  // Nothing new: no second model call.
  await capture.flush();
  assert.equal(agents.get('orion').prompts.length, 1);
});

test('a point that needs clarifying raises the hand silently; "yes, go ahead" gives the floor; the hand goes down', async () => {
  let reply = { updates: [{ id: 1, status: 'Partially answered', answer: 'Confidential, maybe Highly Confidential', evidence: 'CISO: confidential, maybe more' }], clarify: [{ id: 1, question: 'Is Highly Confidential data in or out of scope?', reason: 'ambiguous' }] };
  const { orchestrator, agents, questionnaires, capture } = meeting({ think: { orion: async () => JSON.stringify(reply) } });
  const orion = agents.get('orion');
  await orchestrator.handleUtterance({ text: 'The assistant handles confidential data, maybe even highly confidential, we will see.', speaker: 'CISO' });
  await capture.runFor('orion');
  assert.equal(orion.hand, true, 'Teams hand raised');
  assert.equal(orion.spoken.length, 0, 'never speaks unprompted');
  assert.match(orion.chats[0], /✋ Orion would like to clarify data classification: Is Highly Confidential data in or out of scope\?/);
  assert.deepEqual(orchestrator.raisedHands(), ['orion']);

  await orchestrator.handleUtterance({ text: 'Yes, go ahead.', speaker: 'Moderator' });
  assert.equal(orion.spoken.length, 1);
  assert.match(orion.spoken[0], /Ask this clarification now: "Is Highly Confidential data in or out of scope\?"/);
  assert.equal(questionnaires.get('orion').get(1).clarify, null);
  assert.equal(orion.hand, false, 'hand lowered after asking');
  assert.deepEqual(orchestrator.raisedHands(), []);

  await orchestrator.handleUtterance({ text: 'Yes, go ahead.', speaker: 'Moderator' });
  assert.equal(orion.spoken.length, 1, 'without a raised hand, an unnamed "go ahead" points at nobody');

  // The room settles a new clarification on its own: the hand comes down without the agent speaking.
  reply = { updates: [], clarify: [{ id: 1, question: 'Which labels exactly?', reason: 'incomplete' }] };
  await orchestrator.handleUtterance({ text: 'Labels are applied by Purview but we are still discussing which ones.', speaker: 'CISO' });
  await capture.runFor('orion');
  assert.equal(orion.hand, true);
  reply = { updates: [{ id: 1, status: 'Answered', answer: 'Confidential only; Purview labels enforced end to end.' }], resolved: [1] };
  await orchestrator.handleUtterance({ text: 'To be clear: confidential only, all Purview labels enforced end to end.', speaker: 'CISO' });
  await capture.runFor('orion');
  assert.equal(orion.hand, false);
  assert.equal(orion.spoken.length, 1);
});

test('clarifications are bounded and only for points the meeting touched', () => {
  const q = new Questionnaire(loadQuestionBank(bankPath(PERSONAS[2], ROOT)));
  assert.ok(q.requestClarification(1, 'a?'));
  assert.equal(q.requestClarification(1, 'again?'), null, 'one pending per question');
  q.clearClarification(1);
  assert.ok(q.requestClarification(1, 'b?'));
  q.clearClarification(1);
  assert.equal(q.requestClarification(1, 'c?'), null, 'at most twice per question');
  assert.ok(q.requestClarification(2, 'x?') && q.requestClarification(3, 'y?') && q.requestClarification(4, 'z?'));
  assert.equal(q.requestClarification(5, 'too many?'), null, 'at most three pending');
  assert.equal(q.nextToAsk().id, 2, 'pending clarifications are asked first, oldest first');
});

test('capture ignores clarification requests about topics nobody discussed', async () => {
  const { orchestrator, agents, capture } = meeting({ think: { nova: async () => JSON.stringify({ updates: [], clarify: [{ id: 9, question: 'What thresholds?', reason: 'incomplete' }] }) } });
  await orchestrator.handleUtterance({ text: 'We should probably talk about lunch plans after the next session.', speaker: 'CTO' });
  await capture.runFor('nova');
  assert.equal(agents.get('nova').hand, null);
});

test('finalize: reconcile in chat, teammate question, cross-review with one revision, publish with open points', async () => {
  const out = mkdtempSync(path.join(os.tmpdir(), 'aiarch-'));
  try {
    let atlasReviews = 0;
    const responses = {
      atlas(text) {
        if (text.startsWith('TASK: reconcile')) return JSON.stringify({ answered: [{ id: 9, answer: 'Entra ID for users and agents', basis: 'Orion #2' }], needs_human: [{ id: 11, why: 'residency' }], proposed: [{ id: 5, answer: 'Use APIM as AI gateway', reference: 'APIM AI gateway' }] });
        if (text.startsWith('TASK: draft')) return '## Executive summary\nSummary.\n## Architecture overview\n```mermaid\nflowchart LR\n  A["Users"] --> B["APIM"]\n```\n<script>alert(1)</script>';
        if (text.startsWith('TASK: review')) return JSON.stringify(atlasReviews++ === 0 ? { agree: false, comments: [{ to: 'nova', issue: 'Backlog misses AI gateway setup', fix: 'Add DEV task for APIM' }] } : { agree: true, comments: [] });
        if (text.startsWith('TASK: revise')) return 'should not be called';
        return '{}';
      },
      nova(text) {
        if (text.startsWith('TASK: reconcile')) return JSON.stringify({ ask_teammate: [{ to: 'orion', id: 12, question: 'did they mandate managed identities?' }] });
        if (text.startsWith('TASK: draft')) return '### Development backlog\n| ID | Task |\n|---|---|\n| DEV-01 | Landing zone |';
        if (text.startsWith('TASK: review')) return '{"agree":true,"comments":[]}';
        if (text.startsWith('TASK: revise')) return '### Development backlog\n| ID | Task |\n|---|---|\n| DEV-01 | Landing zone |\n| DEV-02 | APIM AI gateway |';
        return '{}';
      },
      orion(text) {
        if (text.startsWith('TASK: Nova')) return JSON.stringify({ answer: 'Yes, managed identities and Key Vault only.', grounded: true });
        if (text.startsWith('TASK: reconcile')) return '{}';
        if (text.startsWith('TASK: draft')) return '### Threat model\nLLM01 covered.';
        if (text.startsWith('TASK: review')) return '{"agree":true,"comments":[]}';
        return '{}';
      },
    };
    const { orchestrator, agents, questionnaires, capture } = meeting({ think: Object.fromEntries(Object.entries(responses).map(([id, fn]) => [id, async (t) => fn(t)])) });
    questionnaires.get('orion').apply({ id: 2, status: STATUS.ANSWERED, answer: 'Entra ID with Conditional Access for everyone' });
    await orchestrator.handleUtterance({ text: 'We are building a claims assistant for adjusters.', speaker: 'CIO' });
    const finalizer = new Finalizer({
      personas: PERSONAS, agents, questionnaires, capture, meeting: orchestrator, log: silent,
      publisher: new Publisher({}, { outputDir: out, log: silent }),
      renderDiagram: async (source) => `<svg data-src="${source.length}"></svg>`,
    });
    const result = await finalizer.start({ requestedBy: 'CIO' });
    assert.ok(result, 'finalization completed');

    assert.equal(questionnaires.get('atlas').get(9).status, STATUS.ANSWERED);
    assert.equal(questionnaires.get('atlas').get(5).status, STATUS.PROPOSED);
    assert.equal(questionnaires.get('atlas').get(11).needsHuman, true);
    assert.equal(questionnaires.get('nova').get(12).status, STATUS.ANSWERED, 'settled by Orion in chat');
    assert.ok(agents.get('nova').chats.some((c) => /^Orion, did they mandate managed identities/.test(c)), 'Nova asked Orion in the chat');
    assert.ok(agents.get('orion').chats.some((c) => /^Nova, yes, managed identities/.test(c)), 'Orion answered in the chat');
    assert.ok(agents.get('atlas').chats.some((c) => /Nova: Backlog misses AI gateway setup/.test(c)), 'review comment posted in chat');
    assert.ok(agents.get('nova').chats.some((c) => /Updated my chapter/.test(c)), 'Nova revised');
    assert.equal(agents.get('atlas').hand, true, 'Atlas raises a hand for the residency decision');

    const md = readFileSync(path.join(result.localDir, 'architecture.md'), 'utf8');
    assert.match(md, /## 2\. Architecture[\s\S]*### Executive summary/);
    assert.match(md, /DEV-02 \| APIM AI gateway/, 'revised chapter used');
    assert.match(md, /### 5\.1 Open points[\s\S]*Data residency[\s\S]*### 5\.2 Assumptions/);
    assert.match(md, /\| AS-01 \| Atlas \| AI gateway \|[^\n]*Use APIM as AI gateway/, 'proposed defaults are assumptions, not open points');
    assert.match(md, /### Appendix C\. Orion \(AI IT Security\) questionnaire/);
    const html = readFileSync(path.join(result.localDir, 'architecture.html'), 'utf8');
    assert.match(html, /<svg data-src=/);
    assert.doesNotMatch(html, /<script>alert/, 'raw HTML from drafts is escaped');
    assert.ok(existsSync(path.join(result.localDir, 'questionnaires', 'Security.md')));
    assert.ok(result.openPoints > 0);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('background thinking retries token rate limits with backoff but not other errors', async () => {
  let calls = 0;
  const worker = { respond: async () => { calls += 1; if (calls < 3) throw new Error('too many tokens'); return 'ok'; } };
  const agent = new AgentConnection({ persona: PERSONAS[0], realtime: worker, worker, log: silent });
  assert.equal(await agent.think({ text: 'x', backoffMs: 1 }), 'ok');
  assert.equal(calls, 3);
  const broken = new AgentConnection({ persona: PERSONAS[0], realtime: worker, worker: { respond: async () => { throw new Error('invalid request'); } }, log: silent });
  await assert.rejects(broken.think({ text: 'x', backoffMs: 1 }), /invalid request/);
});

test('parseJson repairs the malformed JSON the model sometimes emits', () => {
  const body = '"checks":[{"line":"x","questions":[3]}],"updates":[{"id":3,"status":"Answered","answer":"y"}]';
  for (const text of [`{${body}}`, `\`\`\`json\n{${body}}\n\`\`\``, `Sure: {${body}} done`, `${body}}`, `${body}`, `{${body}`]) {
    assert.equal(parseJson(text)?.updates?.[0]?.id, 3, text);
  }
  assert.equal(parseJson('no json here'), null);
});

test('nestHeadings shifts drafted headings under the chapter and ignores code fences', () => {
  assert.equal(nestHeadings('# A\n```\n# not a heading\n```\n## B'), '### A\n```\n# not a heading\n```\n#### B');
  assert.equal(nestHeadings('### Already\n#### fine'), '### Already\n#### fine');
  assert.match(renderHtml('```mermaid\nflowchart LR\nA-->B\n```', { diagrams: [{ source: 'x', error: 'bad' }] }), /could not be rendered: bad/);
});
