import { EventEmitter } from 'node:events';
import { detectMentions, similarity, splitEcho } from './mentions.js';
import { STATUS } from './questionnaire.js';

const STOP = /^\s*(stop|hold on|wait|ok(ay)? stop|that'?s enough|pause)[.!?,\s]*$/i;
// Giving the floor to the one agent with a raised hand without naming it: "Yes, go ahead."
const HAND_CONSENT = /^\s*((yes|yeah|ok(ay)?|sure|right|please)[,.!\s]*)*(go ahead|go on|your question|you had a question|you have a question|you raised your hand|the floor is yours|over to you)\b/i;
// Unaddressed speech this long while an agent is audible is a human taking the floor.
const TAKEOVER_WORDS = 4;
const wordCount = (text) => String(text || '').trim().split(/\s+/).filter(Boolean).length;
const INCOMPLETE_END = new Set(['the', 'a', 'an', 'to', 'of', 'with', 'and', 'or', 'but', 'for', 'in', 'on', 'at', 'from', 'by', 'about', 'so', 'because', 'that', 'which', 'is', 'are', 'was', 'be', 'think', 'mean', 'like', 'um', 'uh', 'my', 'our', 'your', 'their', 'this', 'these', 'those', 'if', 'then', 'also', 'maybe', 'just']);
const time = (at) => new Date(at).toTimeString().slice(0, 8);
const short = (text, n = 110) => (String(text).length > n ? `${String(text).slice(0, n - 1)}…` : String(text));

/**
 * The meeting brain for the three-persona forum. Agents only ever speak when a human points at
 * them; everything else is silently recorded for answer capture. Spoken turns are serialised so
 * only one agent talks at a time, and humans can always take the floor back.
 */
export class MeetingOrchestrator extends EventEmitter {
  constructor({ personas, agents, questionnaires, capture, finalizer = null, company = null, config, now = Date.now, log = console }) {
    super();
    this.personas = personas;
    this.agents = agents;
    this.questionnaires = questionnaires;
    this.capture = capture;
    this.finalizer = finalizer;
    this.company = company;
    this.config = config;
    this.now = now;
    this.log = log;
    this.lead = personas.find((p) => p.lead) || personas[0];
    this.agentNames = new Set(personas.flatMap((p) => [p.displayName, p.name]));
    this.transcript = [];
    this.voiceQueue = Promise.resolve();
    this.queuedVoice = new Set();
    this.voiceRevision = 0;
    this.speaking = null;
    this.bargeInTimers = new Map();
    this.pendingTurn = null;
    this.pendingAddress = null;
    this.hands = new Map();
    capture?.on?.('clarify', (event) => this.onClarify(event));
  }

  reset({ title } = {}) {
    this.interrupt('New meeting');
    for (const timer of this.bargeInTimers.values()) clearTimeout(timer);
    this.bargeInTimers.clear();
    clearTimeout(this.pendingTurn?.timer);
    clearTimeout(this.pendingAddress?.timer);
    this.pendingTurn = null;
    this.pendingAddress = null;
    for (const [personaId, raised] of this.hands) if (raised) this.agents.get(personaId)?.setHand(false);
    this.hands.clear();
    if (title) this.config.title = title;
    this.transcript = [];
    this.capture?.reset();
  }

  persona(id) {
    return this.personas.find((p) => p.id === id);
  }

  record(entry) {
    const item = { at: this.now(), ...entry };
    this.transcript.push(item);
    this.emit('transcript', item);
    if (!item.personaId) this.capture?.notify();
    return item;
  }

  status(personaId, state, detail = '') {
    this.emit('status', { personaId, state, detail, at: this.now() });
  }

  questionnaireChanged(personaId) {
    this.emit('questionnaire', { personaId, state: this.questionnaires.get(personaId).toJSON() });
  }

  // ---- raised hands ------------------------------------------------------------

  /** Raises or lowers the agent's Teams hand to match whether it has something to raise. */
  refreshHand(personaId) {
    const questionnaire = this.questionnaires.get(personaId);
    const raised = Boolean(questionnaire?.wantsFloor());
    if (Boolean(this.hands.get(personaId)) === raised) return raised;
    this.hands.set(personaId, raised);
    this.agents.get(personaId)?.setHand(raised);
    const points = questionnaire.list().filter((q) => q.clarify || questionnaire.awaitingRoom(q)).map((q) => q.clarify?.question || q.area);
    this.log.info?.(`[hand] ${this.persona(personaId).name} ${raised ? `raised a hand (${points.join('; ')})` : 'lowered the hand'}`);
    this.emit('hand', { personaId, raised, points, at: this.now() });
    return raised;
  }

  raisedHands() {
    return [...this.hands].filter(([, raised]) => raised).map(([personaId]) => personaId);
  }

  /** Capture heard something the agent needs clarified: raise the hand silently and note it in chat. */
  onClarify({ personaId, raised = [], resolved = [] }) {
    const persona = this.persona(personaId);
    for (const q of raised) {
      const text = `✋ ${persona.name} would like to clarify ${q.area.toLowerCase()}: ${q.clarify.question} Point at me ("${persona.name}, go ahead") when there is a moment.`;
      this.agents.get(personaId)?.postChat(text).catch((e) => this.log.warn?.(`[chat] ${e.message}`));
      this.record({ speaker: persona.name, personaId, text, kind: 'chat' });
    }
    if (raised.length || resolved.length) this.questionnaireChanged(personaId);
    this.refreshHand(personaId);
  }

  /** The dashboard (or a short "go ahead") gives the floor to an agent with a raised hand. */
  allowHand(personaId, from = 'Moderator') {
    if (!this.agents.has(personaId)) return null;
    return this.askNext(personaId, { request: `${from} gave you the floor.`, from, channel: 'voice' });
  }

  // ---- echo and barge-in (from ea-demo) --------------------------------------

  recentAgentSpeech() {
    const recent = this.transcript.filter((t) => t.personaId && t.kind === 'speech' && this.now() - t.at < 60000);
    const current = this.speaking ? [{ text: this.speaking.partial || '' }] : [];
    return [...recent, ...current];
  }

  isAgentEcho(text) {
    return this.recentAgentSpeech().some((t) => similarity(text, t.text) >= 0.6);
  }

  splitAgentEcho(text) {
    for (const spoken of this.recentAgentSpeech().reverse()) {
      const rest = splitEcho(text, spoken.text);
      if (rest) return rest;
    }
    return null;
  }

  audioStarted(personaId) {
    if (this.speaking?.personaId === personaId) this.speaking.audible = true;
  }

  isAudible() {
    return Boolean(this.speaking?.audible);
  }

  /** Sustained human speech while an agent is audible interrupts it; blips and noise do not. */
  handleSpeakerActivity({ speaker, isSpeaking, isAgent = false }) {
    if (isAgent || this.agentNames.has(speaker)) return false;
    const by = speaker || 'Participant';
    clearTimeout(this.bargeInTimers.get(by));
    this.bargeInTimers.delete(by);
    if (!isSpeaking) return false;
    const timer = setTimeout(() => {
      this.bargeInTimers.delete(by);
      if (this.isAudible()) this.interrupt(by);
    }, this.config.bargeInMs ?? 900);
    timer.unref?.();
    this.bargeInTimers.set(by, timer);
    return true;
  }

  interrupt(by = 'Participant') {
    if (!this.speaking && !this.queuedVoice.size) return false;
    this.voiceRevision += 1;
    const personaId = this.speaking?.personaId;
    this.speaking?.controller.abort(new DOMException('Human took the floor', 'AbortError'));
    this.log.info?.(`[voice] ${by} interrupted the agents`);
    this.emit('interrupted', { by, personaId, at: this.now() });
    return true;
  }

  // ---- inputs ----------------------------------------------------------------

  /** One recognized (already noise-filtered) speech segment. */
  handleUtterance({ text, speaker }) {
    if (!text?.trim()) return null;
    if (speaker && this.agentNames.has(speaker)) return null;
    let segment = text.trim();
    const stop = STOP.test(segment);
    if (!speaker && !stop) {
      const rest = this.splitAgentEcho(segment);
      if (rest) segment = rest;
      else if (this.isAgentEcho(segment)) return null;
    }
    const from = speaker || 'Participant';
    const mentions = detectMentions(segment, this.personas);
    const pointed = (mentions.personaIds.length > 0 || mentions.everyone) && !mentions.courtesy;
    if (stop || pointed || (this.isAudible() && wordCount(segment) >= TAKEOVER_WORDS)) this.interrupt(from);
    if (stop) {
      this.flushTurn();
      this.record({ speaker: from, text: segment, kind: 'speech' });
      return null;
    }
    return this.assembleTurn(segment, from);
  }

  /** How long to wait for more of the same spoken turn after this segment. */
  turnPause(text) {
    const base = this.config.turnPauseMs ?? 400;
    if (base <= 0) return 0;
    const t = text.trim();
    const last = t.toLowerCase().replace(/[^a-z'\s]/g, ' ').trim().split(/\s+/).pop();
    const incomplete = INCOMPLETE_END.has(last) || /[,;:-]$/.test(t) || !/[.?!]["')]?$/.test(t);
    return incomplete ? (this.config.incompletePauseMs ?? 2000) : base;
  }

  assembleTurn(segment, from) {
    const pause = this.turnPause(segment);
    if (pause <= 0 && !this.pendingTurn) return this.processTurn(segment, from);
    if (this.pendingTurn && this.pendingTurn.from !== from) this.flushTurn();
    const turn = this.pendingTurn ??= { from, parts: [], startedAt: this.now() };
    turn.parts.push(segment);
    clearTimeout(turn.timer);
    turn.result ??= new Promise((resolve) => { turn.resolve = resolve; });
    const maxWait = Math.max(0, (this.config.maxTurnMs ?? 8000) - (this.now() - turn.startedAt));
    turn.timer = setTimeout(() => this.flushTurn(), Math.min(pause, maxWait));
    return turn.result;
  }

  flushTurn() {
    const turn = this.pendingTurn;
    if (!turn) return null;
    this.pendingTurn = null;
    clearTimeout(turn.timer);
    const result = this.processTurn(turn.parts.join(' '), turn.from);
    turn.resolve?.(result);
    return result;
  }

  /** A complete human turn. Nobody pointed at? Just listen. */
  processTurn(text, from) {
    const mentions = detectMentions(text, this.personas);
    this.record({ speaker: from, text, kind: 'speech' });
    const pointed = mentions.personaIds.length > 0 || mentions.everyone;
    if (!pointed) {
      // "Orion?" … "what about private endpoints?" — a short pause after a bare name.
      const pending = this.pendingAddress;
      if (pending && pending.from === from && this.now() < pending.until) {
        clearTimeout(pending.timer);
        this.pendingAddress = null;
        const intent = detectMentions(`${pending.text}, ${text}`, this.personas).intent || 'answer';
        return this.dispatch({ mentions: { ...pending.mentions, intent }, request: `${pending.text} ${text}`, from, channel: 'voice' });
      }
      // "Yes, go ahead." while exactly one agent has its hand up gives that agent the floor.
      const hands = this.raisedHands();
      if (this.config.handConsentWithoutName !== false && hands.length === 1 && HAND_CONSENT.test(text) && wordCount(text) <= 8) {
        this.log.info?.(`[hand] ${from} gave the floor to ${this.persona(hands[0]).name}`);
        this.emit('pointed', { from, personaIds: hands, everyone: false, intent: 'questions', channel: 'voice', at: this.now() });
        return this.allowHand(hands[0], from);
      }
      return null;
    }
    if (mentions.courtesy) return null;
    if (mentions.addressOnly) {
      clearTimeout(this.pendingAddress?.timer);
      const wait = this.config.addressWaitMs ?? 2500;
      const pending = { from, text, mentions, until: this.now() + wait };
      pending.timer = setTimeout(() => {
        if (this.pendingAddress !== pending) return;
        this.pendingAddress = null;
        this.dispatch({ mentions, request: text, from, channel: 'voice' });
      }, wait);
      pending.timer.unref?.();
      this.pendingAddress = pending;
      return null;
    }
    return this.dispatch({ mentions, request: text, from, channel: 'voice' });
  }

  handleChat({ sender, text, fromPersonaId }) {
    if (fromPersonaId || this.agentNames.has(sender)) return null;
    if (!text?.trim()) return null;
    const from = sender || 'Participant';
    this.record({ speaker: from, text, kind: 'chat' });
    const mentions = detectMentions(text, this.personas);
    if (!(mentions.personaIds.length || mentions.everyone) || mentions.courtesy) return null;
    return this.dispatch({ mentions, request: text, from, channel: 'chat' });
  }

  dispatch({ mentions, request, from, channel }) {
    const intent = mentions.intent || 'answer';
    const ids = mentions.everyone ? [] : mentions.personaIds.filter((id) => this.agents.has(id));
    this.log.info?.(`[pointed] ${from} → ${mentions.everyone ? 'all agents' : ids.map((id) => this.persona(id).name).join(', ')} (${intent}, ${channel})`);
    this.emit('pointed', { from, personaIds: ids, everyone: mentions.everyone, intent, channel, at: this.now() });
    if (intent === 'finalize' || intent === 'publish') {
      const personaId = ids[0] || this.lead.id;
      return this.startFinalize({ personaId, from, channel, request, publishOnly: intent === 'publish' });
    }
    if (mentions.everyone) return this.team({ intent, request, from, channel });
    return Promise.all(ids.map((id) => this.turn(id, { intent, request, from, channel })));
  }

  turn(personaId, { intent, request, from, channel }) {
    if (intent === 'questions') return this.askNext(personaId, { request, from, channel });
    if (intent === 'status') return this.statusTurn(personaId, { request, from, channel });
    return this.answerTurn(personaId, { request, from, channel });
  }

  // ---- context ---------------------------------------------------------------

  contextBlock({ maxChars = 6000 } = {}) {
    const since = this.now() - (this.config.transcriptWindowSeconds ?? 240) * 1000;
    const lines = this.transcript
      .filter((t) => t.at >= since)
      .map((t) => `[${time(t.at)}] ${t.speaker}${t.personaId ? ' (AI agent)' : ''} (${t.kind === 'chat' ? 'chat' : 'spoken'}): ${t.text}`);
    let block = '';
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (block.length + lines[i].length > maxChars) break;
      block = `${lines[i]}\n${block}`;
    }
    return `Meeting: ${this.config.title}\nRecent meeting transcript and chat (oldest first):\n${block || '(nothing yet)'}`;
  }

  coverageLine(personaId) {
    const c = this.questionnaires.get(personaId).coverage();
    return `${c.answered} of ${c.total} answered in the meeting, ${c.standard} settled by company standards, ${c.partial} partial, ${c.proposed} proposed, ${c.asked} asked without answer, ${c.notDiscussed} not discussed`;
  }

  knownAnswers(personaId, { maxChars = 2500 } = {}) {
    return this.questionnaires.get(personaId)
      .promptLines({ only: (q) => [STATUS.ANSWERED, STATUS.PARTIAL].includes(q.status) && !q.standard })
      .slice(0, maxChars) || '(nothing captured from the meeting yet)';
  }

  /** Company artifact passages relevant to a request (local keyword retrieval, no model call). */
  companyContext(query, options = { limit: 3, maxChars: 2500 }) {
    const text = this.company?.context(query, options);
    return text ? `Relevant company artifacts (organisational facts you know; cite the ID):\n${text}\n` : '';
  }

  // ---- turns -------------------------------------------------------------------

  /** Pointed at to ask: put exactly one open question to the room. */
  askNext(personaId, { request, from, channel }) {
    const questionnaire = this.questionnaires.get(personaId);
    const question = questionnaire.nextToAsk();
    const persona = this.persona(personaId);
    const previous = questionnaire.list().filter((q) => q.askedAt).sort((a, b) => b.askedAt - a.askedAt)[0];
    const recent = previous && this.now() - previous.askedAt < 5 * 60000
      ? `Your previous question was: "${previous.question}". What has been captured for it so far: ${previous.answer ? `"${previous.answer}" (${previous.status})` : 'nothing yet'}.\n`
      : '';
    const guidance = question?.clarify
      ? `${recent}You raised your hand to clarify a point about ${question.area.toLowerCase()} (${question.clarify.reason || 'needs clarification'}). What you have captured so far: ${question.answer ? `"${question.answer}"` : 'nothing yet'}.\n` +
        `Ask this clarification now: "${question.clarify.question}"\n` +
        'In at most two short sentences: say briefly what you heard that needs clarifying, then ask the question and stop. Ask nothing else.'
      : question
      ? `${recent}Your questionnaire: ${this.coverageLine(personaId)}.\n` +
        `Ask this open question now (design area: ${question.area}; priority ${question.priority}): "${question.question}"\n` +
        (question.status === STATUS.PARTIAL && question.standard?.partial && question.answer === question.standard.text
          ? `Company standard ${question.standard.docId} already covers the general part ("${question.standard.text}"). Briefly mention that standard and ask only for the project-specific part.\n`
          : question.status === STATUS.PARTIAL ? `Part of it is already answered ("${question.answer}"): ask only for what is missing.\n` : '') +
        (question.status === STATUS.PROPOSED ? `Your team proposed this default: "${question.answer}". Ask the room to confirm or correct it.\n` : '') +
        'You may begin with a few words acknowledging the previous answer. Then ask the question conversationally, adapted to what was already said, in at most two short sentences. Ask nothing else, do not read out numbers or the priority, and stop after the question.'
      : `Every question in your questionnaire has an answer, a company standard or an agreed proposal (${this.coverageLine(personaId)}). Say so in one sentence and suggest asking ${this.lead.name} to finalize the architecture document.`;
    return this.reply(personaId, {
      request, from, channel, guidance,
      onDone: () => {
        if (!question) return;
        const clarified = Boolean(question.clarify);
        questionnaire.markAsked(question.id);
        this.capture?.expect(personaId, question.id);
        this.refreshHand(personaId);
        this.log.info?.(`[ask] ${persona.name} asked ${clarified ? 'a clarification on ' : ''}#${question.id} (${question.area})`);
        this.questionnaireChanged(personaId);
      },
    });
  }

  statusTurn(personaId, { request, from, channel }) {
    const questionnaire = this.questionnaires.get(personaId);
    const open = questionnaire.open();
    const persona = this.persona(personaId);
    const details = open.length
      ? `${persona.name} · ${this.coverageLine(personaId)}.\nStill open:\n${open.slice(0, 12).map((q) => `• ${q.area} (${q.status.toLowerCase()}): ${short(q.question, 90)}`).join('\n')}${open.length > 12 ? `\n• …and ${open.length - 12} more` : ''}`
      : `${persona.name} · all ${questionnaire.coverage().total} questions answered.`;
    this.agents.get(personaId)?.postChat(details).catch((e) => this.log.warn?.(`[chat] ${e.message}`));
    return this.reply(personaId, {
      request, from, channel,
      guidance: `Your questionnaire status: ${this.coverageLine(personaId)}. Open design areas: ${[...new Set(open.map((q) => q.area))].join(', ') || 'none'}.\n` +
        'Summarise the status in one or two sentences, name the most important open areas, and say the full list is in the chat.',
    });
  }

  answerTurn(personaId, { request, from, channel }) {
    const teammates = this.personas.filter((p) => p.id !== personaId && this.questionnaires.has(p.id))
      .map((p) => `${p.name}'s captured answers:\n${this.knownAnswers(p.id, { maxChars: 1200 })}`).join('\n');
    return this.reply(personaId, {
      request, from, channel,
      guidance: `What the meeting has answered for your questionnaire so far:\n${this.knownAnswers(personaId)}\n${teammates}\n${this.companyContext(request)}` +
        'Answer what you were asked, from your lens, grounded in what the meeting said and in the company artifacts (cite the artifact ID when you rely on one). Label recommendations that neither the meeting nor a company artifact confirms as proposals. Do not ask a questionnaire question unless they asked for your questions.',
    });
  }

  /** "Agents, …": short individual views in chat, then a short spoken synthesis by the lead. */
  async team({ intent, request, from, channel }) {
    const others = this.personas.filter((p) => p.id !== this.lead.id && this.agents.has(p.id));
    if (intent === 'status') {
      for (const p of others) this.statusTurn(p.id, { request, from, channel: 'chat' });
      return this.statusTurn(this.lead.id, { request, from, channel });
    }
    if (intent === 'questions') {
      // One question at a time is easier for a room: teammates post theirs in chat, the lead asks aloud.
      for (const p of others) this.askNext(p.id, { request, from, channel: 'chat' });
      return this.askNext(this.lead.id, { request, from, channel });
    }
    const views = await Promise.all(others.map(async (p) => ({
      persona: p,
      text: await this.reply(p.id, {
        request, from, channel: 'chat',
        guidance: `All agents were asked. Give only your own view from your lens in 2 to 4 short bullets; ${this.lead.name} will summarise.\nCaptured answers:\n${this.knownAnswers(p.id, { maxChars: 1500 })}\n${this.companyContext(request, { limit: 2, maxChars: 1500 })}`,
      }),
    })));
    const summary = views.filter((v) => v.text).map((v) => `- ${v.persona.name} (${v.persona.role}): ${v.text}`).join('\n');
    return this.reply(this.lead.id, {
      request, from, channel,
      guidance: `Your teammates posted their views in the chat:\n${summary || '(none)'}\nGive a short synthesis (under 25 seconds): the shared view, any disagreement and one recommended next step. Mention the details are in the chat.`,
    });
  }

  startFinalize({ personaId, from, channel, request, publishOnly }) {
    if (!this.finalizer) return null;
    const ack = this.finalizer.running
      ? 'The team is already finalizing the architecture document; say so in one sentence and that the link will be posted in the chat.'
      : publishOnly && this.finalizer.latest
        ? 'You are re-posting the latest architecture document link in the chat. Confirm in one sentence.'
        : 'You are starting the team\'s finalization: the three agents will reconcile their questionnaires in the chat, close open points, and post the architecture document there. Confirm in one or two sentences; do not describe the content yet.';
    const reshare = publishOnly && this.finalizer.latest && !this.finalizer.running;
    // Speak first: the finalizer's burst of large background calls would otherwise compete with
    // the spoken acknowledgement for the deployment's token rate.
    const spoken = this.reply(personaId, { request, from, channel, guidance: ack });
    spoken.finally(() => {
      const job = reshare ? this.finalizer.shareLatest(personaId) : this.finalizer.start({ requestedBy: from });
      job?.catch?.((e) => this.log.error?.(`[finalize] ${e.message}`));
    });
    return spoken;
  }

  /** One spoken (or chat) reply from a persona; spoken turns are serialised and interruptible. */
  reply(personaId, { request, from, channel = 'voice', guidance = '', onDone }) {
    const agent = this.agents.get(personaId);
    if (!agent) return Promise.resolve(null);
    const persona = this.persona(personaId);
    if (channel === 'chat') {
      return (async () => {
        try {
          this.status(personaId, 'writing', request);
          const text = await agent.write({ text: `${this.contextBlock()}\n\n${from} wrote to you in the Teams meeting chat: "${request}"\n${guidance}\nWrite your reply for the Teams chat (plain text, at most 90 words).` });
          await agent.postChat(text);
          this.record({ speaker: persona.name, personaId, text, kind: 'chat' });
          onDone?.(text);
          return text;
        } catch (error) {
          this.log.error?.(`[chat] ${persona.name} failed: ${error.message}`);
          return null;
        } finally {
          this.status(personaId, 'idle');
        }
      })();
    }
    const revision = this.voiceRevision;
    const key = `${revision}:${personaId}:${request}:${guidance.length}`;
    if (this.queuedVoice.has(key)) return this.voiceQueue;
    this.queuedVoice.add(key);
    this.status(personaId, 'queued', request);
    const run = async () => {
      const turn = { personaId, partial: '', controller: new AbortController() };
      const { signal } = turn.controller;
      try {
        if (revision !== this.voiceRevision) return null;
        this.speaking = turn;
        this.status(personaId, 'speaking', request);
        const prompt = `${this.contextBlock()}\n\n${from} just pointed at you in the meeting: "${request}"\n${guidance}\nRespond now, speaking out loud to the meeting.`;
        const answer = await agent.speak({ text: prompt, signal, onText: (t) => { turn.partial = t; } });
        signal.throwIfAborted();
        this.record({ speaker: persona.name, personaId, text: answer, kind: agent.inCall ? 'speech' : 'chat' });
        onDone?.(answer);
        return answer;
      } catch (error) {
        if (signal.aborted) return null;
        this.log.error?.(`[voice] ${persona.name} failed: ${error.message}`);
        this.status(personaId, 'error', error.message);
        return null;
      } finally {
        if (this.speaking === turn) this.speaking = null;
        this.queuedVoice.delete(key);
        this.status(personaId, 'idle');
      }
    };
    const result = this.voiceQueue.then(run, run);
    this.voiceQueue = result.catch(() => {});
    return result;
  }
}
