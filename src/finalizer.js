import { EventEmitter } from 'node:events';
import { STATUS } from './questionnaire.js';
import { parseJson } from './capture.js';
import { assembleDocument, collectOpenPoints, mermaidBlocks, renderHtml } from './document.js';
import { escapeHtml } from './agent-connection.js';
import { stamp } from './publisher.js';

const time = (at) => new Date(at).toTimeString().slice(0, 8);
const list = (items) => items.map((s) => `• ${s}`).join('\n');
const short = (text, n = 80) => (String(text).length > n ? `${String(text).slice(0, n - 1)}…` : String(text));
// "Nova, which …" reads better than "Nova, Which …" (keeps acronyms such as "API" intact).
const lowerFirst = (text) => String(text).replace(/^([A-Z])(?=[a-z])/, (c) => c.toLowerCase());

export const OUTLINES = {
  architecture: `### Executive summary
(5 to 8 sentences: the problem, the users, the recommended solution shape, key decisions and what still needs confirmation.)
### Business context and scope
(use case, users, top journeys, acceptance criteria, strategy alignment, build / buy / extend decision)
### Architecture overview
(one Mermaid "flowchart LR" diagram in a \`\`\`mermaid block showing users and channels, identity, AI gateway, orchestration and agents, models, retrieval and search, grounding data sources, integrations, monitoring and security boundaries; then a short walkthrough of the main request flow)
### Architectural components
(table: Component | Azure / Microsoft service | Responsibility | Key configuration or standard | Status confirmed/proposed)
### Data architecture and grounding
### Integration and agent interoperability
### Identity
### Non-functional requirements, resilience and data residency
### Model strategy and AI gateway
### Cost and FinOps
### Operations and monitoring
### Governance, responsible AI and value measurement
### Architecture decisions
(table: ADR | Decision | Rationale | Status confirmed/proposed)`,
  development: `### Engineering approach
(standard frameworks, SDKs and templates; model selection and lifecycle; prompts managed as code)
### Retrieval and permission-aware grounding
### Agents and tool calling
(which actions the agent may call, which need human approval)
### Evaluation and release gates
(metrics, pass thresholds, dataset ownership)
### CI/CD, environments and test data
### Observability, performance and resilience
### Content safety and UX transparency
### Release documentation
### Development backlog
(table: ID | Epic | Task | Owner role | Priority | Depends on | Acceptance criteria | Estimate (proposed). At least 20 tasks with IDs DEV-01, DEV-02, … covering landing zone and platform, identity, AI gateway, data and indexing, orchestration and agents, evaluation, CI/CD, security controls, monitoring, responsible AI and go-live artefacts)`,
  security: `### Data classification and protection
### Identity and access (Zero Trust)
### Network isolation
### Threat model
(table: OWASP LLM risk | Threat in this solution | Control | Owner | Status confirmed/proposed. Use the OWASP Top 10 for LLM Applications 2025 list exactly: LLM01 Prompt Injection, LLM02 Sensitive Information Disclosure, LLM03 Supply Chain, LLM04 Data and Model Poisoning, LLM05 Improper Output Handling, LLM06 Excessive Agency, LLM07 System Prompt Leakage, LLM08 Vector and Embedding Weaknesses, LLM09 Misinformation, LLM10 Unbounded Consumption)
### Prompt injection and output handling
### Agent permissions and human approval
### Retention, training terms, encryption and keys
### Security monitoring, audit and incident response
### Supply chain and shadow AI
### Regulatory compliance
### Security tasks and go-live gates
(table: ID | Control or task | Owner role | Priority | Gate design/build/pre-go-live/run | Evidence required; IDs SEC-01, SEC-02, …)`,
};

const DRAFT_RULES = `Rules:
- Organisation-specific facts (systems, policies, regions, numbers, owners, decisions) may come ONLY from questionnaire answers with status "Answered", "Company standard" or "Partially answered", from the company artifacts provided, and from the meeting digest. Never invent them.
- "Company standard" items and company artifacts are confirmed organisational standards: state them as confirmed and cite the artifact ID (for example "(CG-AI-002)").
- Mark something "confirmed" only when it traces to an "Answered" or "Company standard" item, a company artifact, or what a human said in the digest. Everything else, including "${STATUS.PROPOSED}" items, is a recommendation: mark it "(proposed)" and name the reference standard (Azure Well-Architected, Cloud Adoption Framework AI landing zone, OWASP Top 10 for LLM Applications 2025, NIST AI RMF, Microsoft Responsible AI Standard, ISO/IEC 42001, …).
- Be specific and practical: name concrete Azure / Microsoft services and settings.
- Use the given ### headings in order; use #### below them when useful; use Markdown tables where requested.
- Mermaid: node IDs letters and digits only; put every label in double quotes, e.g. A["Teams users"] --> B["API Management (AI gateway)"]; no HTML; no "end" as a node ID.
- At most about 1,800 words. Output the chapter Markdown only: no preamble, no closing remarks, no fence around the whole answer.`;

/**
 * "Finalize the architecture": the three agents reconcile their questionnaires with each other in
 * the meeting chat, ask each other where a teammate captured the answer, draft their chapters in
 * parallel, review each other's chapters until they agree (bounded rounds), then the document is
 * assembled and published. Runs entirely on the worker sessions, so pointing at an agent still
 * gets an immediate spoken answer while this is in progress.
 */
export class Finalizer extends EventEmitter {
  constructor({ personas, agents, questionnaires, capture, meeting, publisher, renderDiagram = null, company = null, config = {}, now = Date.now, log = console }) {
    super();
    this.company = company;
    this.personas = personas;
    this.agents = agents;
    this.questionnaires = questionnaires;
    this.capture = capture;
    this.meeting = meeting;
    this.publisher = publisher;
    this.renderDiagram = renderDiagram;
    this.config = { maxReviewRounds: 3, maxTeammateQuestions: 2, digestChars: 12000, maxParallel: 2, ...config };
    // Drafting and revising are the heaviest model calls; bound how many run at once so a burst
    // stays within the deployment's token rate.
    this.slots = { free: Math.max(1, this.config.maxParallel), waiting: [] };
    this.now = now;
    this.log = log;
    this.job = null;
    this.latest = null;
    this.version = 0;
  }

  get running() {
    return Boolean(this.job);
  }

  async limited(task) {
    if (this.slots.free > 0) this.slots.free -= 1;
    else await new Promise((resolve) => this.slots.waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = this.slots.waiting.shift();
      if (next) next();
      else this.slots.free += 1;
    }
  }



  get lead() {
    return this.personas.find((p) => p.lead) || this.personas[0];
  }

  persona(id) {
    return this.personas.find((p) => p.id === id);
  }

  active() {
    return this.personas.filter((p) => this.agents.has(p.id));
  }

  start({ requestedBy = 'meeting' } = {}) {
    if (this.job) return this.job;
    this.job = this.#run({ requestedBy })
      .catch((error) => {
        this.log.error?.(`[finalize] ${error.message}`);
        this.phase('failed', error.message);
        return null;
      })
      .finally(() => { this.job = null; });
    return this.job;
  }

  async shareLatest(personaId = this.lead.id) {
    if (!this.latest) return null;
    await this.post(personaId, this.linksHtml(`📄 Latest architecture document (v${this.latest.version}, ${this.latest.openPoints} open point(s)):`, this.latest), { html: true });
    return this.latest;
  }

  phase(name, detail = '') {
    this.log.info?.(`[finalize] ${name}${detail ? `: ${detail}` : ''}`);
    this.emit('phase', { name, detail, at: this.now() });
  }

  async post(personaId, text, options = {}) {
    const persona = this.persona(personaId);
    const plain = options.html ? String(text).replace(/<li>/g, '\n• ').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&') : text;
    this.meeting.record({ speaker: persona.name, personaId, text: plain, kind: 'chat' });
    this.emit('chat', { personaId, text: plain, at: this.now() });
    try {
      await this.agents.get(personaId)?.postChat(text, options);
    } catch (error) {
      this.log.warn?.(`[finalize] chat post by ${persona.name} failed: ${error.message}`);
    }
  }

  changed(personaId) {
    this.meeting.questionnaireChanged?.(personaId);
  }

  /** Human remarks from the meeting, newest kept when long. */
  digest() {
    const lines = this.meeting.transcript.filter((t) => !t.personaId).map((t) => `[${time(t.at)}] ${t.speaker} (${t.kind === 'chat' ? 'chat' : 'spoken'}): ${t.text}`);
    let out = '';
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (out.length + lines[i].length > this.config.digestChars) break;
      out = `${lines[i]}\n${out}`;
    }
    return out || '(no human remarks captured)';
  }

  answeredBlock(personaId) {
    return this.questionnaires.get(personaId).promptLines({ only: (q) => [STATUS.ANSWERED, STATUS.STANDARD, STATUS.PARTIAL].includes(q.status), compactStandards: true }) || '(none)';
  }

  allQuestionnaires() {
    return this.active().map((p) => `== ${p.name} (AI ${p.role}) questionnaire ==\n${this.questionnaires.get(p.id).promptLines({ compactStandards: true })}`).join('\n\n');
  }

  async #run({ requestedBy }) {
    const startedAt = this.now();
    this.phase('capturing', 'syncing answers from the latest discussion');
    await this.capture?.flush();
    await this.post(this.lead.id, '🧭 Finalizing the architecture: we will reconcile our questionnaires here, close open points between us, then draft and cross-review the document.');

    this.phase('reconciling');
    const plans = await Promise.all(this.active().map((p) => this.reconcile(p.id)));
    await this.teammateQuestions(plans.flatMap((plan) => plan?.ask || []));

    this.phase('drafting');
    const sections = {};
    await Promise.all(this.active().map(async (p) => { sections[p.sections] = await this.limited(() => this.draft(p.id)); }));

    this.phase('reviewing');
    const { reviewLog, unresolved } = await this.reviewRounds(sections);

    this.phase('diagram');
    const diagrams = await this.diagrams(sections);

    this.phase('publishing');
    this.version += 1;
    const title = this.meeting.config.title || 'AI application';
    const date = new Date(this.now());
    const { points: openPoints, assumptions } = collectOpenPoints(this.active(), this.questionnaires, unresolved);
    const markdown = assembleDocument({ title, date, version: this.version, personas: this.active(), questionnaires: this.questionnaires, sections, openPoints, assumptions, reviewLog, requestedBy, company: this.company });
    const html = renderHtml(markdown, { title: `${title} — AI application architecture`, diagrams });
    const files = [
      { name: 'architecture.html', content: html, type: 'text/html' },
      { name: 'architecture.md', content: markdown, type: 'text/markdown' },
      ...this.active().map((p) => ({ name: `questionnaires/${this.questionnaires.get(p.id).bank.file || p.bank}`, content: this.questionnaires.get(p.id).toMarkdown({ capturedAt: date }), type: 'text/markdown' })),
      { name: 'questionnaire-state.json', content: JSON.stringify(Object.fromEntries(this.active().map((p) => [p.id, this.questionnaires.get(p.id).toJSON()])), null, 2), type: 'application/json' },
      { name: 'transcript.md', content: this.transcriptMarkdown(title), type: 'text/markdown' },
    ];
    const published = await this.publisher.publish({ folder: `${stamp(date)} ${title} v${this.version}`, files });
    this.latest = { version: this.version, openPoints: openPoints.length, assumptions: assumptions.length, at: this.now(), seconds: Math.round((this.now() - startedAt) / 1000), ...published };

    const needs = this.active().map((p) => ({ p, items: this.questionnaires.get(p.id).list().filter((q) => this.questionnaires.get(p.id).awaitingRoom(q)) })).filter((n) => n.items.length);
    const assumed = assumptions.length ? ` ${assumptions.length} recommended default(s) are listed for confirmation.` : '';
    const headline = openPoints.length
      ? `🏁 Architecture document v${this.version} is ready. ${openPoints.length} open point(s) need the room (section 5.1).${assumed}`
      : `🏁 Architecture document v${this.version} is ready with no open points — all three of us agree.${assumed}`;
    await this.post(this.lead.id, this.linksHtml(headline, this.latest), { html: true });
    for (const { p, items } of needs) {
      await this.post(p.id, `✋ I still need the room for: ${items.map((q) => q.area).join(', ')}. Point at me ("${p.name}, go ahead") when you're ready.`);
      if (this.meeting.refreshHand) this.meeting.refreshHand(p.id);
      else this.agents.get(p.id)?.setHand(true);
    }
    this.phase('done', `v${this.version}, ${openPoints.length} open point(s), ${assumptions.length} assumption(s), ${this.latest.seconds}s → ${published.location}`);
    this.emit('done', this.latest);
    return this.latest;
  }

  linksHtml(text, result) {
    const link = (name, label) => {
      const url = result.fileUrls?.[name];
      return url ? `<li><a href="${escapeHtml(url)}">${escapeHtml(label)}</a></li>` : '';
    };
    const items = [link('architecture.html', 'Architecture document (HTML)'), link('architecture.md', 'Architecture document (Markdown)')].join('');
    const where = items ? `<ul>${items}</ul>${result.url ? `<p>📁 <a href="${escapeHtml(result.url)}">All files (questionnaires, transcript)</a></p>` : ''}` : `<p>Saved to ${escapeHtml(result.location)}</p>`;
    return `<p>${escapeHtml(text)}</p>${where}`;
  }

  transcriptMarkdown(title) {
    return `# Transcript – ${title}\n\n${this.meeting.transcript.map((t) => `**[${time(t.at)}] ${t.speaker}**${t.personaId ? ' _(AI agent)_' : ''} _(${t.kind})_: ${t.text}`).join('\n\n')}\n`;
  }

  // ---- 1. reconcile questionnaires ----------------------------------------------

  async reconcile(personaId) {
    const persona = this.persona(personaId);
    const questionnaire = this.questionnaires.get(personaId);
    const open = questionnaire.open().filter((q) => q.status !== STATUS.PROPOSED || q.needsHuman);
    if (!open.length) {
      await this.post(personaId, `📋 ${this.summaryLine(personaId)} Nothing open on my side.`);
      return { ask: [] };
    }
    const teammates = this.active().filter((p) => p.id !== personaId);
    const raw = await this.agents.get(personaId).think({
      text: 'TASK: reconcile your questionnaire before the architecture document is written. You are not speaking; output JSON only.\n\n' +
        `Your open questions:\n${questionnaire.promptLines({ only: (q) => open.includes(q) })}\n\n` +
        `Your teammates' captured answers (from humans in the meeting):\n${teammates.map((p) => `${p.name} (${p.id}):\n${this.answeredBlock(p.id)}`).join('\n')}\n\n` +
        `Meeting digest (human remarks):\n${this.digest()}\n\n` +
        'For EVERY open question choose exactly one outcome:\n' +
        '- "answered": the teammates\' answers or the meeting digest clearly answer it. Give the answer (at most 60 words) and its basis, e.g. "Atlas #9" or "meeting".\n' +
        `- "ask_teammate": a teammate probably captured or can settle it; address them by id (${teammates.map((p) => p.id).join(', ')}). At most ${this.config.maxTeammateQuestions}.\n` +
        '- "proposed": not answered, but a sound default from the reference standard is reasonable. Give the recommended default (at most 50 words) and the standard.\n' +
        '- "needs_human": ONLY organisation decisions that cannot be defaulted safely (business scope and KPIs, data residency, regulation, budget, ownership). At most 4.\n' +
        'JSON: {"answered":[{"id":1,"answer":"...","basis":"..."}],"ask_teammate":[{"to":"<id>","id":1,"question":"..."}],"proposed":[{"id":1,"answer":"...","reference":"..."}],"needs_human":[{"id":1,"why":"..."}]}',
    }).catch((error) => {
      this.log.warn?.(`[finalize] reconcile ${persona.name}: ${error.message}`);
      return '';
    });
    const plan = parseJson(raw) || {};
    const valid = (entry) => open.some((q) => q.id === Number(entry?.id));
    const closed = [];
    for (const a of (plan.answered || []).filter(valid)) {
      if (questionnaire.apply({ id: a.id, status: STATUS.ANSWERED, answer: a.answer, evidence: `reconciled: ${a.basis || 'meeting'}`, source: `reconciled (${a.basis || 'meeting'})` })) closed.push(`${questionnaire.get(a.id).area}${a.basis ? ` (from ${a.basis})` : ''}`);
    }
    const proposed = [];
    for (const p of (plan.proposed || []).filter(valid)) {
      const item = questionnaire.get(p.id);
      const text = `${p.answer}${p.reference ? ` [${p.reference}]` : ''}`;
      // Keep what the humans did say and propose only the missing part.
      const merged = item.status === STATUS.PARTIAL
        ? questionnaire.apply({ id: p.id, status: STATUS.PROPOSED, answer: `${item.answer} — Proposed for the rest: ${text}`, source: 'meeting (partial) + proposed default', revise: true })
        : questionnaire.apply({ id: p.id, status: STATUS.PROPOSED, answer: text, source: 'proposed default' });
      if (merged) proposed.push(item.area);
    }
    const human = [];
    for (const n of (plan.needs_human || []).filter(valid).slice(0, 4)) {
      questionnaire.flagNeedsHuman(n.id);
      human.push(questionnaire.get(n.id).area);
    }
    const ask = (plan.ask_teammate || []).filter((a) => valid(a) && teammates.some((p) => p.id === String(a.to).toLowerCase()) && a.question)
      .slice(0, this.config.maxTeammateQuestions)
      .map((a) => ({ from: personaId, to: String(a.to).toLowerCase(), id: Number(a.id), question: String(a.question) }));
    this.changed(personaId);
    const parts = [`📋 ${this.summaryLine(personaId)}`];
    if (closed.length) parts.push(`Closed from teammates/meeting: ${closed.join('; ')}.`);
    if (proposed.length) parts.push(`Proposed defaults to confirm: ${proposed.join('; ')}.`);
    if (human.length) parts.push(`Needs the room: ${human.join('; ')}.`);
    if (ask.length) parts.push(`Checking with ${[...new Set(ask.map((a) => this.persona(a.to).name))].join(' and ')}.`);
    await this.post(personaId, parts.join('\n'));
    return { ask };
  }

  summaryLine(personaId) {
    const c = this.questionnaires.get(personaId).coverage();
    return `${this.persona(personaId).name}: ${c.answered}/${c.total} answered in the meeting${c.standard ? `, ${c.standard} settled by company standards` : ''}${c.partial ? `, ${c.partial} partial` : ''}.`;
  }

  // ---- 2. agent-to-agent questions in chat --------------------------------------

  async teammateQuestions(asks) {
    for (const ask of asks) {
      const asker = this.persona(ask.from);
      const target = this.persona(ask.to);
      const questionnaire = this.questionnaires.get(ask.from);
      const item = questionnaire.get(ask.id);
      await this.post(ask.from, `${target.name}, ${lowerFirst(ask.question)}`);
      const raw = await this.agents.get(ask.to).think({
        text: `TASK: ${asker.name} (AI ${asker.role}) asks you in the meeting chat. Answer from what humans said in the meeting first. Output JSON only.\n\n` +
          `Question: "${ask.question}" (it is about ${asker.name}'s question "${item.question}")\n\n` +
          `Your captured answers:\n${this.answeredBlock(ask.to)}\n\nMeeting digest (human remarks):\n${this.digest()}\n\n` +
          'JSON: {"answer":"<at most 60 words, chat style>","grounded":true|false}. grounded=true only when humans in the meeting actually said it. ' +
          'Otherwise set grounded=false and give a concrete recommended default from your expertise and the relevant standard (never just "it was not discussed").',
      }).catch(() => '');
      const reply = parseJson(raw);
      if (!reply?.answer) {
        await this.post(ask.to, `${asker.name}, I don't have that from the meeting.`);
        continue;
      }
      await this.post(ask.to, `${asker.name}, ${lowerFirst(reply.answer)}${reply.grounded ? '' : ' (recommended default — not confirmed in the meeting)'}`);
      questionnaire.apply(reply.grounded
        ? { id: ask.id, status: STATUS.ANSWERED, answer: reply.answer, evidence: `${target.name} in chat`, source: `teammate (${target.name})` }
        : { id: ask.id, status: STATUS.PROPOSED, answer: item.status === STATUS.PARTIAL ? `${item.answer} — Proposed for the rest: ${reply.answer}` : reply.answer, source: `proposed by ${target.name}`, revise: item.status === STATUS.PARTIAL });
      this.changed(ask.from);
    }
  }

  // ---- 3. drafting ---------------------------------------------------------------

  async draft(personaId) {
    const persona = this.persona(personaId);
    const standards = this.company?.context(`${OUTLINES[persona.sections]} ${persona.lens}`, { limit: 8, maxChars: 7000 });
    const text = await this.agents.get(personaId).think({
      text: `TASK: draft your chapter of the architecture document for "${this.meeting.config.title}". You are not speaking.\n\n` +
        `All three questionnaires with the meeting's answers ("Answered" = confirmed by humans; "${STATUS.STANDARD}" = settled by a company artifact; "${STATUS.PROPOSED}" = recommended default not yet confirmed; other statuses = unknown):\n${this.allQuestionnaires()}\n\n` +
        (standards ? `Relevant company artifacts (${this.company.name}):\n${standards}\n\n` : '') +
        `Meeting digest (human remarks):\n${this.digest()}\n\nChapter outline:\n${OUTLINES[persona.sections]}\n\n${DRAFT_RULES}`,
    });
    await this.post(personaId, `✍️ ${persona.name}: drafted the ${persona.sections} chapter (${text.split(/\s+/).length} words). Teammates, please review.`);
    return text.replace(/^```(markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i, '$2').trim();
  }

  // ---- 4. cross-review until agreed ------------------------------------------------

  async reviewRounds(sections) {
    const reviewLog = [];
    let unresolved = [];
    for (let round = 1; round <= this.config.maxReviewRounds; round += 1) {
      const reviews = await Promise.all(this.active().map((p) => this.review(p.id, sections)));
      const comments = reviews.flatMap((r) => r.comments);
      for (const r of reviews) {
        if (!r.comments.length) {
          reviewLog.push(`Round ${round}: ${this.persona(r.from).name} agreed with the other chapters.`);
          await this.post(r.from, '✅ I agree with my teammates\' chapters.');
        } else {
          for (const c of r.comments) reviewLog.push(`Round ${round}: ${this.persona(r.from).name} → ${this.persona(c.to).name}: ${c.issue}${c.fix ? ` (fix: ${c.fix})` : ''}`);
          await this.post(r.from, list(r.comments.map((c) => `${this.persona(c.to).name}: ${short(c.issue, 160)}${c.fix ? ` → ${short(c.fix, 120)}` : ''}`)));
        }
      }
      unresolved = comments;
      if (!comments.length) break;
      const byOwner = new Map();
      for (const c of comments) byOwner.set(c.to, [...(byOwner.get(c.to) || []), c]);
      await Promise.all([...byOwner].map(async ([to, list]) => {
        const p = this.persona(to);
        sections[p.sections] = await this.limited(() => this.revise(to, sections[p.sections], list));
        await this.post(to, `✏️ Updated my chapter for ${list.length} comment(s) from ${[...new Set(list.map((c) => this.persona(c.from).name))].join(' and ')}.`);
      }));
      if (round === this.config.maxReviewRounds) {
        // Last round: the owners have revised, but nobody re-reviewed. Say so rather than claim agreement.
        reviewLog.push(`Round ${round}: the owners revised their chapters for the comments above; the revision was not re-reviewed.`);
      }
      unresolved = [];
    }
    return { reviewLog, unresolved: unresolved.map((c) => ({ ...c, from: this.persona(c.from).name })) };
  }

  async review(personaId, sections) {
    const others = this.active().filter((p) => p.id !== personaId && sections[p.sections]);
    if (!others.length) return { from: personaId, comments: [] };
    const raw = await this.agents.get(personaId).think({
      text: 'TASK: review your teammates\' chapters against your questionnaire and the meeting. You are not speaking; output JSON only.\n\n' +
        `Your questionnaire with the meeting's answers:\n${this.questionnaires.get(personaId).promptLines({ compactStandards: true })}\n\n` +
        others.map((p) => `== Chapter by ${p.name} (id ${p.id}) ==\n${sections[p.sections]}`).join('\n\n') +
        '\n\nReport only substantive problems: a contradiction with what the meeting said, one of your "Answered" items missing or misrepresented, a missing mandatory control or task from your lens, or an inconsistency between chapters. ' +
        `Items with status "${STATUS.PROPOSED}" are NOT confirmed: never ask for them to be marked confirmed. Items with status "${STATUS.STANDARD}" ARE confirmed company standards. No style or wording comments. At most 4 comments in total.\n` +
        `JSON: {"agree":true|false,"comments":[{"to":"${others.map((p) => p.id).join('|')}","issue":"...","fix":"..."}]}`,
    }).catch((error) => {
      this.log.warn?.(`[finalize] review by ${personaId}: ${error.message}`);
      return '{"agree":true,"comments":[]}';
    });
    const result = parseJson(raw) || {};
    const comments = (Array.isArray(result.comments) ? result.comments : [])
      .filter((c) => c?.issue && others.some((p) => p.id === String(c.to).toLowerCase()))
      .slice(0, 4)
      .map((c) => ({ from: personaId, to: String(c.to).toLowerCase(), issue: String(c.issue), fix: String(c.fix || '') }));
    return { from: personaId, comments };
  }

  async revise(personaId, chapter, comments) {
    const text = await this.agents.get(personaId).think({
      text: 'TASK: revise your chapter of the architecture document to resolve your teammates\' review comments. You are not speaking.\n\n' +
        `Review comments:\n${comments.map((c) => `- From ${this.persona(c.from).name}: ${c.issue}${c.fix ? ` Suggested fix: ${c.fix}` : ''}`).join('\n')}\n\n` +
        `Your questionnaire answers for reference:\n${this.questionnaires.get(personaId).promptLines({ compactStandards: true })}\n\nYour current chapter:\n${chapter}\n\n` +
        `Output the complete revised chapter. Keep the same headings and everything that was not challenged.\n${DRAFT_RULES}`,
    }).catch((error) => {
      this.log.warn?.(`[finalize] revise by ${personaId}: ${error.message}`);
      return chapter;
    });
    return text.replace(/^```(markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i, '$2').trim() || chapter;
  }

  // ---- 5. diagrams -------------------------------------------------------------------

  async diagrams(sections) {
    if (!this.renderDiagram) return mermaidBlocks(sections.architecture || '').map((source) => ({ source }));
    const out = [];
    for (const key of ['architecture', 'development', 'security']) {
      for (const source of mermaidBlocks(sections[key] || '')) {
        try {
          out.push({ source, svg: await this.renderDiagram(source) });
        } catch (error) {
          const author = this.active().find((p) => p.sections === key);
          const fixed = author && await this.agents.get(author.id).think({
            text: `TASK: this Mermaid diagram failed to render with the error "${String(error.message).slice(0, 300)}". Return ONLY the corrected Mermaid source (no fences, no prose). Node IDs letters and digits only; every label in double quotes.\n\n${source}`,
          }).catch(() => null);
          const clean = fixed?.replace(/^```(mermaid)?\s*|```\s*$/g, '').trim();
          try {
            if (!clean) throw error;
            const svg = await this.renderDiagram(clean);
            sections[key] = sections[key].replace(source, clean);
            out.push({ source: clean, svg });
          } catch (retryError) {
            this.log.warn?.(`[finalize] diagram could not be rendered: ${retryError.message}`);
            out.push({ source, error: String(retryError.message).slice(0, 200) });
          }
        }
      }
    }
    return out;
  }
}
