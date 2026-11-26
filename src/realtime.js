import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { DefaultAzureCredential } from '@azure/identity';

const SCOPE = 'https://cognitiveservices.azure.com/.default';
const AUDIO_DELTA = new Set(['response.output_audio.delta', 'response.audio.delta']);
const TRANSCRIPT_DELTA = new Set(['response.output_audio_transcript.delta', 'response.audio_transcript.delta']);
const TEXT_DELTA = new Set(['response.output_text.delta', 'response.text.delta']);

let sharedCredential;
const defaultCredential = () => (sharedCredential ??= new DefaultAzureCredential());

export function buildRealtimeUrl({ endpoint, deployment }) {
  const url = new URL('/openai/v1/realtime', endpoint);
  url.protocol = 'wss:';
  url.searchParams.set('model', deployment);
  return url.toString();
}

export function userMessage(text, images = []) {
  return {
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_text', text },
      ...images.map((image_url) => ({ type: 'input_image', image_url })),
    ],
  };
}

/**
 * One persistent gpt-realtime session per persona. Responses are serialized so a
 * persona never produces two answers at once; audio deltas are emitted as PCM16 24 kHz.
 */
export class RealtimeClient extends EventEmitter {
  constructor(config, { instructions, voice = 'alloy', credential, socketFactory, maxOutputTokens = 2400 } = {}) {
    super();
    this.config = config;
    this.instructions = instructions;
    this.voice = voice;
    this.maxOutputTokens = maxOutputTokens;
    this.credential = credential || defaultCredential();
    this.socketFactory = socketFactory || ((url, options) => new WebSocket(url, options));
    this.socket = null;
    this.connecting = null;
    this.queue = Promise.resolve();
    this.pending = null;
  }

  get connected() {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  async connect() {
    if (this.connecting) return this.connecting;
    if (this.connected) return;
    this.connecting ??= this.#open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async #open() {
    const { token } = await this.credential.getToken(SCOPE);
    const socket = this.socketFactory(buildRealtimeUrl(this.config), { headers: { Authorization: `Bearer ${token}` } });
    this.socket = socket;
    await new Promise((resolve, reject) => {
      let ready = false;
      const fail = (error) => {
        clearTimeout(timer);
        if (this.socket === socket) this.socket = null;
        socket.terminate();
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error('Realtime session did not start within 20s')), 20000);
      socket.on('error', (error) => {
        if (!ready) fail(error);
        else this.emit('error', error);
      });
      socket.on('close', (code) => {
        if (!ready) fail(new Error(`Realtime socket closed during startup (${code})`));
        if (this.socket !== socket) return;
        this.socket = null;
        this.emit('closed', code);
        if (this.pending) this.pending.reject(new Error(`Realtime socket closed (${code})`));
      });
      socket.once('unexpected-response', (_req, res) => fail(new Error(`Realtime handshake failed: HTTP ${res.statusCode}`)));
      socket.on('message', (raw) => {
        if (this.socket !== socket) return;
        const event = JSON.parse(raw.toString());
        if (event.type === 'session.created') {
          socket.send(JSON.stringify(this.#sessionUpdate()));
        } else if (event.type === 'session.updated') {
          clearTimeout(timer);
          ready = true;
          resolve();
        } else if (event.type === 'error' && !ready) {
          fail(new Error(event.error?.message || 'Realtime error'));
        }
        this.#handle(event);
      });
    });
  }

  #sessionUpdate() {
    return {
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions: this.instructions,
        output_modalities: ['audio'],
        max_output_tokens: this.maxOutputTokens,
        audio: {
          input: { turn_detection: null },
          output: { voice: this.voice, format: { type: 'audio/pcm', rate: 24000 } },
        },
      },
    };
  }

  #handle(event) {
    const pending = this.pending;
    if (!pending) return;
    if (event.type === 'response.created') {
      pending.responseId = event.response.id;
      if (pending.aborted) pending.cancel();
      return;
    }
    const responseId = event.response_id || event.response?.id;
    if (responseId && responseId !== pending.responseId) return;
    if (event.type === 'response.done') {
      const status = event.response?.status;
      if (pending.aborted || status === 'cancelled') pending.reject(pending.abortReason || new DOMException('Response cancelled', 'AbortError'));
      else if (status === 'failed') pending.reject(new Error(event.response?.status_details?.error?.message || 'Realtime response failed'));
      else pending.resolve({
        text: pending.text.trim(),
        calls: (event.response?.output || []).filter((item) => item.type === 'function_call').map(({ name, call_id, arguments: args }) => ({
          type: 'function_call', name, call_id, arguments: args,
        })),
      });
      return;
    }
    if (event.type === 'error') {
      pending.reject(pending.abortReason || new Error(event.error?.message || 'Realtime error'));
      return;
    }
    if (pending.aborted) return;
    if (AUDIO_DELTA.has(event.type)) {
      const chunk = Buffer.from(event.delta, 'base64');
      pending.onAudio?.(chunk);
      this.emit('audio', chunk);
    } else if (TRANSCRIPT_DELTA.has(event.type) || TEXT_DELTA.has(event.type)) {
      pending.text += event.delta;
      pending.onText?.(pending.text);
      this.emit('text-delta', event.delta);
    }
  }

  /**
   * @param {object} request
   * @param {string} request.text user content for this turn
   * @param {string[]} [request.images] data URLs
   * @param {boolean} [request.audio] speak the answer (default) or return text only
   * @param {boolean} [request.remember] keep the turn in the persona's conversation (default true)
   * @param {AbortSignal} [request.signal] cancel just this request, including while it is queued
   */
  respond(request) {
    const run = () => this.#respond(request);
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async #respond(request) {
    const { tools = [], executeTool, signal, maxToolCalls = 8, maxRounds = 6 } = request;
    const input = [userMessage(request.text, request.images || [])];
    let combined = '';
    let executions = 0;
    const seen = new Set();
    for (let round = 0; round <= maxRounds; round += 1) {
      signal?.throwIfAborted();
      const response = await this.#response({
        ...request, input, firstRound: round === 0,
        tools: executions >= maxToolCalls || round === maxRounds ? [] : tools,
        onText: (text) => request.onText?.(`${combined}${text}`),
      });
      combined += response.text ? `${response.text}\n` : '';
      if (!response.calls.length) return combined.trim();
      if (!tools.length || !executeTool) throw new Error('The model requested a tool without a configured tool executor.');
      for (const call of response.calls) {
        signal?.throwIfAborted();
        let output;
        try {
          if (seen.has(call.call_id)) throw new Error('Duplicate tool call rejected.');
          seen.add(call.call_id);
          if (++executions > maxToolCalls) throw new Error('Tool limit reached; ask for the next step in another turn.');
          if (!tools.some((tool) => tool.name === call.name)) throw new Error(`Tool ${call.name} was not offered to this persona.`);
          if (typeof call.arguments !== 'string' || call.arguments.length > 240000) throw new Error('Invalid or oversized tool arguments.');
          const result = await executeTool(call.name, JSON.parse(call.arguments), { signal, context: request.toolContext });
          output = { ok: true, result };
        } catch (error) {
          if (signal?.aborted) throw error;
          this.emit('tool-error', { name: call.name, message: error.message });
          output = { ok: false, error: error.message };
        }
        // Out-of-band turns carry their tool history explicitly; it must not leak
        // into unrelated voice, chat or reflection requests on this session.
        if (request.remember !== false) {
          this.socket.send(JSON.stringify({
            type: 'conversation.item.create',
            item: { type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) },
          }));
        } else {
          input.push(call, { type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) });
        }
      }
    }
    throw new Error('Tool round limit exceeded; no further work was executed.');
  }

  async #response({ text, images = [], input, tools = [], firstRound, audio = true, remember = true, instructions, signal, onAudio, onText }) {
    signal?.throwIfAborted();
    await this.connect();
    signal?.throwIfAborted();
    const message = userMessage(text, images);
    const response = { output_modalities: [audio ? 'audio' : 'text'], tools, tool_choice: tools.length ? 'auto' : 'none' };
    if (instructions) response.instructions = `${this.instructions}\n\n${instructions}`;
    if (remember && firstRound) {
      this.socket.send(JSON.stringify({ type: 'conversation.item.create', item: message }));
    } else if (!remember) {
      response.conversation = 'none';
      response.input = input;
    }
    const socket = this.socket;
    let pending;
    let cancelTimer;
    const done = new Promise((resolve, reject) => { pending = { text: '', resolve, reject, onAudio, onText }; });
    pending.cancel = () => {
      pending.aborted = true;
      pending.abortReason = signal?.reason || new DOMException('Response interrupted', 'AbortError');
      if (pending.responseId && !pending.cancelSent && this.socket === socket && this.connected) {
        pending.cancelSent = true;
        socket.send(JSON.stringify({ type: 'response.cancel', response_id: pending.responseId }));
      }
      // Keep the response queue locked until cancellation is acknowledged. If the
      // server never acknowledges, discard the socket rather than leak old events.
      cancelTimer ??= setTimeout(() => {
        if (this.pending !== pending) return;
        if (this.socket === socket) this.socket = null;
        socket.terminate();
        pending.reject(pending.abortReason);
      }, 5000);
    };
    this.pending = pending;
    signal?.addEventListener('abort', pending.cancel, { once: true });
    try {
      socket.send(JSON.stringify({ type: 'response.create', response }));
      return await done;
    } finally {
      clearTimeout(cancelTimer);
      signal?.removeEventListener('abort', pending.cancel);
      if (this.pending === pending) this.pending = null;
    }
  }

  cancel() {
    this.pending?.cancel();
  }

  close() {
    this.socket?.close();
  }
}
