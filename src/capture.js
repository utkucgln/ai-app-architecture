import { EventEmitter } from 'node:events';
import { STATUS } from './questionnaire.js';

/**
 * Lenient JSON extraction for model output: tolerates code fences, prose around the object and
 * a dropped opening or closing brace (seen from gpt-realtime in text mode).
 */
export function parseJson(text) {
  const raw = String(text || '').replace(/```(json)?/gi, '').trim();
  const candidates = [];
  const match = raw.match(/\{[\s\S]*\}/);
  if (match) candidates.push(match[0]);
  if (raw.startsWith('"')) candidates.push(`{${raw.replace(/\}\s*$/, '')}}`, `{${raw}`);
  if (raw.startsWith('{')) candidates.push(`${raw}}`);
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next repair
    }
  }
  return null;
}

const time = (at) => new Date(at).toTimeString().slice(0, 8);
const wordCount = (text) => String(text || '').trim().split(/\s+/).filter(Boolean).length;

/**
 * Listens to everything humans say or write and fills each persona's questionnaire with the
 * answers, without anyone pointing at the agents. Runs in the background on each persona's
 * worker session, debounced to natural pauses, and only sends the transcript that is new
 * since the last pass (plus a little overlap for context).
 */
export class AnswerCapture extends EventEmitter {
  constructor({ personas, agents, questionnaires, transcript, debounceMs = 3500, maxWaitMs = 20000, minWords = 5, overlap = 6, clarifyLimits = {}, now = Date.now, log = console }) {
    super();
    this.clarifyLimits = clarifyLimits;
    this.personas = personas;
    this.agents = agents;
    this.questionnaires = questionnaires;
    this.transcript = transcript;
    this.debounceMs = debounceMs;
    this.maxWaitMs = maxWaitMs;
    this.minWords = minWords;
    this.overlap = overlap;
    this.now = now;
    this.log = log;
    this.cursor = new Map();
    this.running = new Map();
    this.dirty = new Set();
    this.timer = null;
    this.firstPendingAt = null;
    this.lastAsked = new Map();
    this.enabled = true;
  }

  reset() {
    clearTimeout(this.timer);
    this.timer = null;
    this.firstPendingAt = null;
    this.cursor.clear();
    this.dirty.clear();
    this.lastAsked.clear();
  }

  /** An agent just asked one of its questions: the next human replies probably answer it. */
  expect(personaId, questionId) {
    this.lastAsked.set(personaId, { id: questionId, at: this.now() });
  }

  /** A human said or wrote something: schedule a capture pass at the next pause. */
  notify() {
    if (!this.enabled) return;
    this.firstPendingAt ??= this.now();
    clearTimeout(this.timer);
    const wait = Math.max(0, Math.min(this.debounceMs, this.maxWaitMs - (this.now() - this.firstPendingAt)));
    this.timer = setTimeout(() => { this.flush().catch((e) => this.log.warn?.(`[capture] ${e.message}`)); }, wait);
    this.timer.unref?.();
  }

  /** Capture now for every persona (used before finalizing). */
  async flush({ force = false } = {}) {
    clearTimeout(this.timer);
    this.timer = null;
    this.firstPendingAt = null;
    await Promise.all(this.personas.filter((p) => this.agents.has(p.id)).map((p) => this.runFor(p.id, { force })));
  }

  async runFor(personaId, { force = false } = {}) {
    if (this.running.has(personaId)) {
      this.dirty.add(personaId);
      return this.running.get(personaId);
    }
    const run = this.#capture(personaId, { force })
      .catch((error) => this.log.warn?.(`[capture] ${personaId}: ${error.message}`))
      .finally(() => {
        this.running.delete(personaId);
        if (this.dirty.delete(personaId)) return this.runFor(personaId);
        return null;
      });
    this.running.set(personaId, run);
    return run;
  }

  async #capture(personaId) {
    const items = this.transcript();
    const start = this.cursor.get(personaId) ?? 0;
    const fresh = items.slice(start);
    const humanWords = fresh.filter((t) => !t.personaId).reduce((n, t) => n + wordCount(t.text), 0);
    if (!fresh.length || humanWords === 0) return [];
    // Very short remarks alone ("yes") only matter right after the agent asked something.
    const asked = this.lastAsked.get(personaId);
    if (humanWords < this.minWords && !(asked && this.now() - asked.at < 180000)) return [];
    const end = items.length;
    const persona = this.personas.find((p) => p.id === personaId);
    const questionnaire = this.questionnaires.get(personaId);
    const context = items.slice(Math.max(0, start - this.overlap), end).map((t, i) => {
      const isNew = Math.max(0, start - this.overlap) + i >= start;
      const who = t.personaId ? `${t.speaker} (AI agent)` : `${t.speaker} (human)`;
      return `${isNew ? '>> ' : '   '}[${time(t.at)}] ${who}, ${t.kind === 'chat' ? 'chat' : 'spoken'}: ${t.text}`;
    }).join('\n');
    const askedLine = asked ? `You most recently asked question #${asked.id} (${Math.round((this.now() - asked.at) / 1000)} s ago); human replies right after it most likely answer it.\n` : '';
    const pending = questionnaire.pendingClarifications();
    const pendingLine = pending.length ? `Clarifications you are waiting to ask (your hand is raised):\n${pending.map((q) => `#${q.id}: ${q.clarify.question}`).join('\n')}\n` : '';
    const prompt = `TASK (silent note-taking, not a spoken turn): you are the note-taker for your ${persona.role} questionnaire in a live meeting. Nobody is talking to you. Output JSON only.\n\n` +
      `Your questions:\n${questionnaire.promptLines({ compactStandards: true })}\n\n${askedLine}${pendingLine}` +
      `Meeting excerpt (oldest first; lines starting with >> are new since your last pass):\n${context}\n\n` +
      'Method: go through every new (>>) HUMAN line and check it against EVERY question, not only the one you last asked.\n' +
      'Rules:\n' +
      '- Recall matters most: if a new human line gives ANY concrete information relevant to a question (a region, a service, a policy, a number, an owner, a rule, a decision), record it, even when it is said in passing, inside another topic, or without being asked. Missing a relevant fact is worse than recording a partial answer.\n' +
      '- "Answered" only when every part of the question is covered; otherwise "Partially answered".\n' +
      '- Evidence must come from HUMAN participants. AI agent lines are context only; an AI statement counts only when a human explicitly confirms it.\n' +
      '- Use only the new (>>) lines as evidence; older lines just give context.\n' +
      '- Write the answer as a concise factual note (at most 60 words) that merges with the current answer, keeping concrete names, services, regions, numbers, owners and decisions.\n' +
      '- Set "revise": true only when a human explicitly changes an earlier answer.\n' +
      '- Ignore small talk, background chatter, garbled speech-recognition fragments and questions without information.\n' +
      '- "clarify" (at most one per pass): when a human\'s answer to one of your questions is hedged or undecided ("maybe", "not sure", "we will see", "it depends", two options without a decision), contradicts an earlier answer or a "Company standard", or is too vague to design with. Give the one short question you would ask the room (for a company standard, name the standard it conflicts with). Never for clear statements, for topics nobody has discussed, or for a pending clarification.\n' +
      '- Do not write an update that contradicts a "Company standard"; raise a clarification instead. Project-specific detail that fits the standard is a normal update.\n' +
      '- "resolved": ids of pending clarifications that the new human lines have now settled.\n' +
      'First fill "checks": one entry per new HUMAN line with the ids of every question it gives information for (empty list if none). Then write one update per relevant question.\n' +
      'JSON only:\n' +
      '{"checks":[{"line":"<short quote>","questions":[<ids>]}],"updates":[{"id":<number>,"status":"Answered"|"Partially answered","answer":"<note>","evidence":"<speaker>: <short quote>","revise":false}],' +
      '"clarify":[{"id":<number>,"question":"<one short question for the room>","reason":"ambiguous|contradiction|incomplete"}],"resolved":[<ids>]}';
    const raw = await this.agents.get(personaId).think({ text: prompt });
    this.cursor.set(personaId, end);
    const result = parseJson(raw) || {};
    const updates = Array.isArray(result.updates) ? result.updates : [];
    const clarifyIds = new Set((Array.isArray(result.clarify) ? result.clarify : []).map((c) => Number(c?.id)));
    const applied = [];
    for (const update of updates) {
      // A remark that conflicts with a company standard is raised with the room, never written over it.
      if (questionnaire.get(update.id)?.status === STATUS.STANDARD && clarifyIds.has(Number(update.id))) continue;
      const status = update.status === STATUS.PARTIAL ? STATUS.PARTIAL : STATUS.ANSWERED;
      const item = questionnaire.apply({ id: update.id, status, answer: update.answer, evidence: update.evidence, revise: update.revise === true });
      if (item) applied.push(item);
    }
    const resolved = (Array.isArray(result.resolved) ? result.resolved : []).map((id) => questionnaire.clearClarification(id)).filter(Boolean);
    // Only clarify points the meeting actually touched: discussed or asked before, or linked to a new line now.
    const touched = new Set((Array.isArray(result.checks) ? result.checks : []).flatMap((c) => (Array.isArray(c?.questions) ? c.questions.map(Number) : [])));
    const discussed = (id) => {
      const item = questionnaire.get(id);
      return item && (![STATUS.NOT_DISCUSSED, STATUS.STANDARD].includes(item.status) || touched.has(Number(id)) || applied.some((q) => q.id === Number(id)));
    };
    const raised = (Array.isArray(result.clarify) ? result.clarify : []).slice(0, 1)
      .filter((c) => discussed(c?.id) && !resolved.some((q) => q.id === Number(c.id)))
      .map((c) => questionnaire.requestClarification(c.id, c.question, c.reason, this.clarifyLimits))
      .filter(Boolean);
    if (applied.length) {
      this.log.info?.(`[capture] ${persona.name}: ${applied.map((q) => `#${q.id} ${q.status.toLowerCase()}`).join(', ')}`);
      this.emit('updated', { personaId, items: applied });
    }
    if (raised.length || resolved.length) {
      for (const q of raised) this.log.info?.(`[clarify] ${persona.name} wants to clarify #${q.id} (${q.clarify.reason}): ${q.clarify.question}`);
      for (const q of resolved) this.log.info?.(`[clarify] ${persona.name}: #${q.id} was clarified by the room`);
      this.emit('clarify', { personaId, raised, resolved });
    }
    return applied;
  }
}
