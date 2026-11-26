import { readFileSync } from 'node:fs';

export const STATUS = Object.freeze({
  NOT_DISCUSSED: 'Not discussed',
  ASKED: 'Asked',
  PARTIAL: 'Partially answered',
  ANSWERED: 'Answered',
  STANDARD: 'Company standard',
  PROPOSED: 'Proposed (to confirm)',
});

/** Statuses that need nothing more from the meeting. */
export const CLOSED = new Set([STATUS.ANSWERED, STATUS.STANDARD]);

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
const COLUMNS = ['id', 'area', 'question', 'why', 'reference', 'priority', 'answer', 'status'];
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
const statusOf = (text) => Object.values(STATUS).find((s) => s.toLowerCase() === String(text || '').trim().toLowerCase()) || STATUS.NOT_DISCUSSED;

/**
 * Parses a persona question bank Markdown file: a title, an optional source line and one
 * table with the columns # | Design area | Question | Why it matters | Reference standard |
 * Priority | Answer / notes | Status.
 */
export function parseQuestionBank(markdown) {
  const lines = String(markdown).split(/\r?\n/);
  const title = (lines.find((l) => /^#\s/.test(l)) || '').replace(/^#\s+/, '').trim();
  const source = (lines.find((l) => /^\*Source:/i.test(l.trim())) || '').trim();
  const header = lines.findIndex((l) => /^\|\s*#\s*\|/.test(l.trim()));
  if (header < 0) throw new Error('No question table found (expected a header row starting with "| # |").');
  const headers = cells(lines[header]);
  const questions = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.trim().startsWith('|')) break;
    const row = cells(line);
    const item = Object.fromEntries(COLUMNS.map((key, i) => [key, row[i] ?? '']));
    const id = Number(item.id);
    if (!Number.isInteger(id) || !item.question) continue;
    questions.push({ ...item, id, priority: item.priority || 'Medium', status: statusOf(item.status) });
  }
  if (!questions.length) throw new Error('The question table has no rows.');
  return { title, source, headers, questions };
}

export function loadQuestionBank(file) {
  return parseQuestionBank(readFileSync(file, 'utf8'));
}

const tableCell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\s*\r?\n\s*/g, ' ').trim();

/**
 * Live state of one persona's question bank: which questions were asked, answered (from what
 * humans said or wrote) or proposed as a default that still needs confirmation.
 */
export class Questionnaire {
  constructor(bank, { now = Date.now } = {}) {
    this.bank = bank;
    this.now = now;
    this.items = new Map(bank.questions.map((q) => [q.id, {
      ...q, status: q.answer ? q.status : STATUS.NOT_DISCUSSED, answer: q.answer || '', evidence: [], source: q.answer ? 'bank' : '',
      askedAt: null, askedCount: 0, updatedAt: null, needsHuman: false, needsHumanAt: null, clarify: null, clarifyCount: 0, standard: null,
    }]));
  }

  get(id) {
    return this.items.get(Number(id)) || null;
  }

  list() {
    return [...this.items.values()];
  }

  reset() {
    for (const item of this.items.values()) {
      Object.assign(item, { status: STATUS.NOT_DISCUSSED, answer: '', evidence: [], source: '', standard: null, askedAt: null, askedCount: 0, updatedAt: null, needsHuman: false, needsHumanAt: null, clarify: null, clarifyCount: 0 });
    }
    // Company standards are organisational knowledge, not meeting state: they survive a new meeting.
    for (const s of this.standards || []) this.applyStandard(s, { remember: false });
  }

  /**
   * Pre-fills a question from a company artifact. A full standard closes the question
   * ("Company standard"); a partial one leaves only the project-specific part to ask.
   */
  applyStandard({ id, text, docId, partial = false }, { remember = true } = {}) {
    const item = this.get(id);
    if (!item || !String(text || '').trim()) return null;
    if (remember) (this.standards ||= []).push({ id, text, docId, partial });
    item.standard = { docId, text: String(text).trim(), partial };
    if (item.status === STATUS.NOT_DISCUSSED || item.status === STATUS.STANDARD) {
      item.status = partial ? STATUS.PARTIAL : STATUS.STANDARD;
      item.answer = item.standard.text;
      item.source = `company standard ${docId}`;
    }
    return item;
  }

  /** Not yet settled by the meeting or a company standard (proposals still need confirmation). */
  open() {
    return this.list().filter((q) => !CLOSED.has(q.status));
  }

  /**
   * The next question to put to the room: questions flagged as needing a human first, then
   * never-discussed ones by priority, then partial answers, then ones asked but not answered.
   */
  nextToAsk({ exclude = [] } = {}) {
    const stage = (q) => {
      if (q.clarify) return -1;
      if (CLOSED.has(q.status)) return null;
      if (this.awaitingRoom(q)) return 0;
      if (q.status === STATUS.NOT_DISCUSSED) return 1;
      if (q.status === STATUS.PROPOSED && q.askedAt === null) return 2;
      if (q.status === STATUS.PARTIAL) return 3;
      return 4;
    };
    const candidates = this.list()
      .filter((q) => !exclude.includes(q.id))
      .map((q) => ({ q, stage: stage(q) }))
      .filter((c) => c.stage !== null);
    candidates.sort((a, b) => a.stage - b.stage
      || (a.stage === -1 ? a.q.clarify.at - b.q.clarify.at : 0)
      || (a.stage === 4 ? a.q.askedCount - b.q.askedCount || a.q.askedAt - b.q.askedAt : 0)
      || (PRIORITY_RANK[a.q.priority.toLowerCase()] ?? 1) - (PRIORITY_RANK[b.q.priority.toLowerCase()] ?? 1)
      || a.q.id - b.q.id);
    return candidates[0]?.q || null;
  }

  markAsked(id) {
    const item = this.get(id);
    if (!item) return null;
    item.askedAt = this.now();
    item.askedCount += 1;
    item.updatedAt = this.now();
    item.clarify = null;
    if (item.status === STATUS.NOT_DISCUSSED) item.status = STATUS.ASKED;
    return item;
  }

  /**
   * The agent needs the room to clarify a point it heard (ambiguous, contradictory or incomplete).
   * Bounded so a busy discussion does not keep the agent's hand up: at most `maxPending` open
   * clarifications, and each question is raised at most `maxPerQuestion` times.
   */
  requestClarification(id, question, reason = '', { maxPending = 3, maxPerQuestion = 2 } = {}) {
    const item = this.get(id);
    if (!item || item.clarify || !String(question || '').trim()) return null;
    if (item.clarifyCount >= maxPerQuestion || this.pendingClarifications().length >= maxPending) return null;
    item.clarify = { question: String(question).trim().slice(0, 300), reason: String(reason || '').slice(0, 200), at: this.now() };
    item.clarifyCount += 1;
    return item;
  }

  clearClarification(id) {
    const item = this.get(id);
    if (!item?.clarify) return null;
    item.clarify = null;
    return item;
  }

  pendingClarifications() {
    return this.list().filter((q) => q.clarify);
  }

  /** The agent has something to raise: a clarification, or a decision the team needs from the room. */
  wantsFloor() {
    return this.list().some((q) => q.clarify || this.awaitingRoom(q));
  }

  /**
   * Applies a captured update. Answers only move forward (an answered question is not
   * downgraded to partial), except when a human explicitly revises it. Meeting detail on top
   * of a full company standard keeps the question answered; the standard stays on record.
   */
  apply({ id, status, answer, evidence, source = 'meeting', revise = false }) {
    const item = this.get(id);
    if (!item || !answer?.trim()) return null;
    let next = statusOf(status);
    if (![STATUS.ANSWERED, STATUS.PARTIAL, STATUS.PROPOSED].includes(next)) return null;
    if (next === STATUS.PROPOSED && CLOSED.has(item.status)) return null;
    // A proposal may complete a partial answer only explicitly (the finalizer merges both texts).
    if (next === STATUS.PROPOSED && item.status === STATUS.PARTIAL && !revise) return null;
    if (item.status === STATUS.STANDARD && next === STATUS.PARTIAL) next = STATUS.ANSWERED;
    const downgrade = CLOSED.has(item.status) && next !== STATUS.ANSWERED;
    if (downgrade && !revise) return null;
    item.status = next;
    item.answer = answer.trim().slice(0, 1200);
    item.source = source;
    if (next !== STATUS.PROPOSED) item.needsHuman = false;
    if (evidence) item.evidence = [...item.evidence, String(evidence).slice(0, 300)].slice(-4);
    item.updatedAt = this.now();
    return item;
  }

  flagNeedsHuman(id, value = true) {
    const item = this.get(id);
    if (item && !CLOSED.has(item.status)) {
      item.needsHuman = value;
      item.needsHumanAt = value ? this.now() : null;
    }
    return item;
  }

  /** Flagged as needing the room and not put to the room since it was flagged. */
  awaitingRoom(q) {
    return Boolean(q.needsHuman && !CLOSED.has(q.status) && (q.askedAt === null || q.askedAt < (q.needsHumanAt ?? 0)));
  }

  coverage() {
    const counts = { total: this.items.size, answered: 0, standard: 0, partial: 0, proposed: 0, asked: 0, notDiscussed: 0 };
    for (const q of this.items.values()) {
      if (q.status === STATUS.ANSWERED) counts.answered += 1;
      else if (q.status === STATUS.STANDARD) counts.standard += 1;
      else if (q.status === STATUS.PARTIAL) counts.partial += 1;
      else if (q.status === STATUS.PROPOSED) counts.proposed += 1;
      else if (q.status === STATUS.ASKED) counts.asked += 1;
      else counts.notDiscussed += 1;
    }
    return counts;
  }

  /**
   * Compact text for prompts. With compactStandards, questions settled by a company standard
   * are shown as a short reference: the artifact passages are supplied separately.
   */
  promptLines({ only = null, answers = true, compactStandards = false } = {}) {
    return this.list()
      .filter((q) => !only || only(q))
      .map((q) => {
        if (compactStandards && q.status === STATUS.STANDARD) {
          const text = q.answer.length > 180 ? `${q.answer.slice(0, 179)}…` : q.answer;
          return `#${q.id} [${q.area}] — ${STATUS.STANDARD} ${q.standard.docId}: ${text}`;
        }
        return `#${q.id} [${q.area}; ${q.priority}] ${q.question} — status: ${q.status}${answers && q.answer ? `; answer: ${q.answer}` : ''}${q.standard ? ` (company standard ${q.standard.docId}${q.standard.partial ? ', project part still open' : ''})` : ''}`;
      })
      .join('\n');
  }

  /** The question bank as Markdown with the live answers and statuses filled in. */
  toMarkdown({ capturedAt = new Date(this.now()) } = {}) {
    const { title, source, headers } = this.bank;
    const rows = this.list().map((q) => `| ${[q.id, q.area, q.question, q.why, q.reference, q.priority, q.answer, q.status].map(tableCell).join(' | ')} |`);
    return [
      `# ${title}`, '',
      ...(source ? [source, ''] : []),
      `*Answers captured live by the AI agents on ${capturedAt.toLocaleString()}. "${STATUS.STANDARD}" = answered by a company artifact; "${STATUS.PROPOSED}" = a recommended default the meeting has not confirmed yet.*`, '',
      `| ${headers.join(' | ')} |`,
      `|${headers.map(() => '---').join('|')}|`,
      ...rows, '',
    ].join('\n');
  }

  toJSON() {
    return { title: this.bank.title, coverage: this.coverage(), questions: this.list() };
  }
}
