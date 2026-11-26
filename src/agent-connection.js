import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

const BYTES_PER_SECOND = 24000 * 2;
const RATE_LIMITED = /too many tokens|rate limit|429|too many requests/i;
export const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function chatHtml(text, { html = false } = {}) {
  return html ? text : `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`;
}

const VOICE = 'SPOKEN TURN: you are talking live in a large, noisy forum meeting. Be brief: at most two or three short sentences (under 15 seconds). No lists, no markdown.';

/**
 * Node-side handle for one persona (adapted from ea-demo): owns its two gpt-realtime sessions
 * and talks to the persona's browser page (the actual Teams participant) over a WebSocket.
 * The conversation session serves spoken and chat replies only, so it is always free when
 * someone points at the agent; the worker session does the background thinking (answer
 * capture, cross-agent review and document drafting).
 */
export class AgentConnection extends EventEmitter {
  constructor({ persona, realtime, worker = null, log = console }) {
    super();
    this.persona = persona;
    this.realtime = realtime;
    this.worker = worker || realtime;
    this.log = log;
    this.socket = null;
    this.callState = 'None';
    this.chatConnected = false;
    this.waiters = new Map();
    this.currentTurn = null;
  }

  get inCall() {
    return this.callState === 'Connected';
  }

  get chatReady() {
    return this.inCall && this.chatConnected;
  }

  attach(socket) {
    this.socket?.close();
    this.socket = socket;
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        this.emit('audio', data);
        return;
      }
      const msg = JSON.parse(data.toString());
      if (msg.type === 'state') this.callState = msg.state;
      if (msg.type === 'chat-ready') this.chatConnected = true;
      if (msg.replyTo && this.waiters.has(msg.replyTo)) {
        this.waiters.get(msg.replyTo)(msg);
        this.waiters.delete(msg.replyTo);
      }
      this.emit('message', msg);
    });
    socket.on('close', () => {
      if (this.socket === socket) this.socket = null;
      this.callState = 'Disconnected';
      this.chatConnected = false;
      this.emit('message', { type: 'state', state: 'Disconnected' });
    });
  }

  send(msg) {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(msg));
  }

  request(msg, timeoutMs = 10000, signal) {
    signal?.throwIfAborted();
    if (this.socket?.readyState !== 1) return Promise.reject(new Error(`${msg.type}: agent disconnected`));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.waiters.delete(id);
      };
      const abort = () => { cleanup(); reject(signal.reason); };
      const timer = setTimeout(() => { cleanup(); reject(new Error(`${msg.type} timed out`)); }, timeoutMs);
      this.waiters.set(id, (reply) => { cleanup(); resolve(reply); });
      signal?.addEventListener('abort', abort, { once: true });
      this.send({ ...msg, id });
    });
  }

  /** Text-only reply on the conversation session (chat answers); one quick retry if rate limited. */
  write({ text, signal }) {
    return this.withRateRetry(() => this.realtime.respond({ text, audio: false, remember: false, signal }), { signal, retries: 1, backoffMs: 1500 });
  }

  /**
   * Background reasoning on the worker session; never blocks spoken turns. Large background
   * prompts can hit the deployment's token rate limit in bursts (several agents drafting at
   * once), so rate-limit errors are retried with exponential backoff.
   */
  think({ text, signal, instructions, retries = 5, backoffMs = 3000 }) {
    return this.withRateRetry(() => this.worker.respond({ text, audio: false, remember: false, signal, instructions }), { signal, retries, backoffMs });
  }

  async withRateRetry(call, { signal, retries, backoffMs }) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        if (signal?.aborted || attempt >= retries || !RATE_LIMITED.test(error.message)) throw error;
        // Jitter so agents that were rate limited together do not all retry at the same instant.
        const wait = Math.round(backoffMs * 2 ** attempt * (0.6 + Math.random() * 0.8));
        this.log.warn?.(`[realtime] ${this.persona.name}: ${error.message}; retrying in ${wait / 1000}s`);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  /** Spoken answer streamed into the call; resolves with the transcript once playback finishes. */
  async speak({ text, onText, signal }) {
    signal?.throwIfAborted();
    if (!this.inCall) {
      // Not in a call (dashboard or offline testing): answer in text instead.
      const reply = await this.write({ text, signal });
      await this.postChat(reply).catch(() => null);
      return reply;
    }
    const turn = { id: randomUUID(), controller: new AbortController() };
    const turnId = turn.id;
    const turnSignal = signal ? AbortSignal.any([signal, turn.controller.signal]) : turn.controller.signal;
    this.currentTurn = turn;
    let bytes = 0;
    const onAudio = (chunk) => {
      if (turnSignal.aborted || this.currentTurn !== turn) return;
      bytes += chunk.length;
      if (this.socket?.readyState === 1) this.socket.send(chunk);
    };
    const stopPlayback = () => this.send({ type: 'speech-stop', turnId });
    turnSignal.addEventListener('abort', stopPlayback, { once: true });
    this.send({ type: 'speech-start', turnId });
    try {
      const respond = () => this.realtime.respond({
        text, audio: true, remember: false, signal: turnSignal, onAudio, instructions: VOICE,
        onText: (transcript) => { if (!turnSignal.aborted) onText?.(transcript); },
      });
      let answer;
      try {
        answer = await respond();
      } catch (error) {
        // Rejected by the token rate limit before any audio: one quick retry beats silence.
        if (bytes || turnSignal.aborted || !RATE_LIMITED.test(error.message)) throw error;
        this.log.warn?.(`[realtime] ${this.persona.name}: ${error.message}; retrying the spoken reply`);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        turnSignal.throwIfAborted();
        answer = await respond();
      }
      turnSignal.throwIfAborted();
      const playbackMs = (bytes / BYTES_PER_SECOND) * 1000;
      const reply = await this.request({ type: 'speech-end', turnId }, playbackMs + 8000, turnSignal);
      if (reply.error) throw new Error(reply.error);
      return answer;
    } finally {
      stopPlayback();
      turnSignal.removeEventListener('abort', stopPlayback);
      if (this.currentTurn === turn) this.currentTurn = null;
    }
  }

  stopSpeaking() {
    this.currentTurn?.controller.abort(new DOMException('Speech interrupted', 'AbortError'));
  }

  async postChat(text, options = {}) {
    if (!this.chatReady) {
      this.log.info?.(`[chat] ${this.persona.name} (not in a meeting chat): ${String(text).replace(/<[^>]+>/g, ' ').slice(0, 300)}`);
      return null;
    }
    const reply = await this.request({ type: 'chat-send', html: chatHtml(text, options) }, 15000);
    if (reply.error) throw new Error(reply.error);
    return reply.messageId;
  }

  setHand(raised) {
    this.send({ type: raised ? 'raise-hand' : 'lower-hand' });
  }

  leave() {
    this.send({ type: 'leave' });
  }
}
