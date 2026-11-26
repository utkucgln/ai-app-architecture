import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { ROOT } from '../src/config.js';
import { PERSONAS, bankPath } from '../src/personas.js';
import { CompanyKnowledge, parseArtifact } from '../src/company.js';
import { Questionnaire, STATUS, loadQuestionBank } from '../src/questionnaire.js';
import { AnswerCapture } from '../src/capture.js';
import { assembleDocument } from '../src/document.js';

const company = CompanyKnowledge.load(path.join(ROOT, 'company'));
const bankKey = (p) => p.bank.replace(/\.md$/i, '').toLowerCase();
const fresh = (p) => {
  const q = new Questionnaire(loadQuestionBank(bankPath(p, ROOT)));
  company.applyTo(q, bankKey(p));
  return q;
};

test('company artifacts are well formed and every answer points at a real, unique question', () => {
  assert.ok(company.size >= 10);
  assert.equal(new Set(company.artifacts.map((a) => a.id)).size, company.size, 'unique IDs');
  const seen = new Set();
  for (const a of company.artifacts) {
    assert.ok(a.title && a.owner && a.version && a.status && a.summary, a.file);
    for (const x of a.answers) {
      assert.ok(PERSONAS.some((p) => bankKey(p) === x.bank), `${a.id}: unknown bank ${x.bank}`);
      assert.ok(x.id >= 1 && x.id <= 18, `${a.id}: ${x.bank}#${x.id}`);
      const key = `${x.bank}#${x.id}`;
      assert.ok(!seen.has(key), `${key} answered twice`);
      seen.add(key);
    }
  }
  assert.equal(company.name, 'Contoso Gulf Group');
  assert.match(company.get('CG-AI-001').title, /Citadel AI Hub/);
  assert.match(company.get('CG-AI-002').content, /pay-as-you-go/i);
});

test('standards pre-fill the questionnaires so agents only ask project-specific questions', () => {
  const [atlas, nova, orion] = PERSONAS.map(fresh);
  assert.deepEqual(nova.coverage(), { total: 18, answered: 0, standard: 14, partial: 3, proposed: 0, asked: 0, notDiscussed: 1 });
  assert.equal(nova.nextToAsk().id, 1, 'use case and scope is the one thing nobody can know in advance');
  assert.equal(nova.get(2).status, STATUS.STANDARD);
  assert.match(nova.get(2).answer, /PTU/);
  assert.equal(atlas.coverage().notDiscussed, 0);
  assert.equal(atlas.nextToAsk().status, STATUS.PARTIAL, 'then only the project part of partial standards');
  assert.equal(orion.coverage().standard, 17);
  assert.ok(!orion.open().some((q) => q.status === STATUS.STANDARD));
});

test('standards survive a new meeting; meeting detail refines them; proposals never replace them', () => {
  const nova = fresh(PERSONAS[1]);
  nova.apply({ id: 2, status: STATUS.PARTIAL, answer: 'PTU chat-mini for the pilot' });
  assert.equal(nova.get(2).status, STATUS.ANSWERED, 'detail on a full standard keeps it answered');
  assert.equal(nova.get(2).standard.docId, 'CG-AI-002');
  assert.equal(nova.apply({ id: 3, status: STATUS.PROPOSED, answer: 'auto-upgrade' }), null);
  nova.reset();
  assert.equal(nova.get(2).status, STATUS.STANDARD);
  assert.equal(nova.coverage().standard, 14);
});

test('retrieval finds the right artifact for capacity and gateway questions', () => {
  assert.equal(company.search('Can we use pay-as-you-go in another region if PTU capacity is short?')[0].id, 'CG-AI-002');
  assert.equal(company.search('How do we onboard to the AI gateway, Access Contract?')[0].id, 'CG-AI-001');
  assert.ok(company.context('red teaming PyRIT', { limit: 2, maxChars: 800 }).length <= 800);
  assert.deepEqual(company.search(''), []);
});

test('artifact parser handles metadata, sections and partial answers', () => {
  const a = parseArtifact('---\nid: X-1\ntitle: Test standard\n---\n# Test\nBody <b>x</b>\n## Rules\nDo it.\n## Questionnaire answers\n- security#4 (partial): Use shields.\n- nonsense line\n', 'x.md');
  assert.equal(a.id, 'X-1');
  assert.deepEqual(a.answers, [{ bank: 'security', id: 4, partial: true, text: 'Use shields.' }]);
  assert.deepEqual(a.sections.map((s) => s.heading), ['Test', 'Rules']);
  const page = new CompanyKnowledge([a]).renderPage();
  assert.match(page, /X-1/);
  assert.doesNotMatch(page, /<b>x<\/b>/, 'artifact HTML is escaped');
});

test('a remark contradicting a company standard raises a clarification instead of overwriting the standard', async () => {
  const nova = fresh(PERSONAS[1]);
  const agent = { think: async () => JSON.stringify({ checks: [{ line: 'x', questions: [2] }], updates: [{ id: 2, status: 'Answered', answer: 'Pay-as-you-go GPT in West Europe' }], clarify: [{ id: 2, question: 'PAYG in West Europe conflicts with CG-AI-002; is the pilot staying on PTU in UAE North?', reason: 'contradiction' }] }) };
  const transcript = [{ at: Date.now(), speaker: 'Rami', text: "Let's just use pay-as-you-go GPT in West Europe for the pilot.", kind: 'speech' }];
  const capture = new AnswerCapture({ personas: [PERSONAS[1]], agents: new Map([['nova', agent]]), questionnaires: new Map([['nova', nova]]), transcript: () => transcript, log: { info() {}, warn() {} } });
  const events = new EventEmitter();
  capture.on('clarify', (e) => events.emit('c', e));
  const raised = new Promise((r) => events.once('c', r));
  await capture.runFor('nova');
  assert.equal(nova.get(2).status, STATUS.STANDARD);
  assert.match(nova.get(2).answer, /PTU/);
  assert.match((await raised).raised[0].clarify.question, /CG-AI-002/);
});

test('the document lists the company standards it applied', () => {
  const questionnaires = new Map(PERSONAS.map((p) => [p.id, fresh(p)]));
  const md = assembleDocument({ title: 'T', personas: PERSONAS, questionnaires, sections: { architecture: '### A\nUses CG-EA-010.' }, company });
  assert.match(md, /### Company standards applied/);
  assert.match(md, /\| CG-AI-002 \| Model capacity/);
  assert.match(md, /\| Nova \(AI Developer\) \| 18 \| 0 \| 14 \| 3 \|/);
});
