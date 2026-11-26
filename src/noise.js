/**
 * Background-noise handling for a large forum meeting. Everything here is cheap (no DSP models,
 * no extra network calls) so it never slows the agents down:
 *
 *  1. AudioGate (before speech recognition): the mixed meeting audio reaches Azure Speech only
 *     while a human participant is flagged as speaking by Teams (whose clients already apply
 *     noise suppression), plus a short pre-roll and hangover. In between, silence is written so
 *     the recognizer's timeline stays aligned. Crowd noise during pauses and the agents' own
 *     voices never reach the recognizer.
 *  2. filterUtterance (after recognition): drops low-confidence fragments, filler-only results
 *     and speech nobody in the meeting was speaking at the time.
 *
 * The browser capture additionally applies a high-pass filter (see client/agent.js).
 */

const SAMPLE_RATE = 16000;
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000;

export class AudioGate {
  /**
   * @param {object} options
   * @param {(pcm: Buffer) => void} options.write sink (the speech recognizer)
   * @param {() => {active: boolean, lastEnd: number|null, seen: boolean}} options.humans live human-speaking state
   * @param {'speakers'|'off'} [options.mode]
   */
  constructor({ write, humans, mode = 'speakers', preRollMs = 500, hangoverMs = 800, now = Date.now }) {
    this.sink = write;
    this.humans = humans;
    this.mode = mode;
    this.preRollBytes = Math.round(preRollMs * BYTES_PER_MS);
    this.hangoverMs = hangoverMs;
    this.now = now;
    this.held = [];
    this.heldBytes = 0;
    this.stats = { passedMs: 0, silencedMs: 0 };
  }

  isOpen() {
    if (this.mode === 'off') return true;
    const state = this.humans();
    // Until Teams reports any human speaking, there is nothing to gate on: pass everything
    // rather than risk going deaf when speaking indicators are unavailable.
    if (!state.seen) return true;
    if (state.active) return true;
    return state.lastEnd !== null && this.now() - state.lastEnd <= this.hangoverMs;
  }

  write(pcm) {
    if (this.isOpen()) {
      // Opening: release the held pre-roll (the start of the phrase) before live audio.
      for (const chunk of this.held) this.#pass(chunk);
      this.held = [];
      this.heldBytes = 0;
      this.#pass(pcm);
      return;
    }
    this.held.push(pcm);
    this.heldBytes += pcm.length;
    while (this.heldBytes > this.preRollBytes && this.held.length) {
      const old = this.held.shift();
      this.heldBytes -= old.length;
      this.stats.silencedMs += old.length / BYTES_PER_MS;
      this.sink(Buffer.alloc(old.length));
    }
  }

  #pass(chunk) {
    this.stats.passedMs += chunk.length / BYTES_PER_MS;
    this.sink(chunk);
  }

  reset() {
    this.held = [];
    this.heldBytes = 0;
    this.stats = { passedMs: 0, silencedMs: 0 };
  }

  summary() {
    const total = this.stats.passedMs + this.stats.silencedMs;
    return { mode: this.mode, passedSeconds: Math.round(this.stats.passedMs / 1000), silencedSeconds: Math.round(this.stats.silencedMs / 1000), silencedPct: total ? Math.round((this.stats.silencedMs / total) * 100) : 0 };
  }
}

const FILLERS = new Set(['uh', 'um', 'uhm', 'umm', 'hmm', 'hm', 'mm', 'mmm', 'mhm', 'ah', 'eh', 'er', 'erm', 'oh', 'huh', 'ha', 'haha']);
const words = (text) => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean);

/**
 * Decides whether a recognized phrase is meeting speech worth acting on.
 * Short answers such as "Yes." or "No, never." are kept when they are recognized confidently.
 */
export function filterUtterance({ text, confidence = null, speaker = null, gateArmed = false }, { minConfidence = 0.4, shortConfidence = 0.55 } = {}) {
  const tokens = words(text);
  if (!tokens.length) return { keep: false, reason: 'empty' };
  if (tokens.every((w) => FILLERS.has(w))) return { keep: false, reason: 'filler' };
  if (typeof confidence === 'number') {
    if (confidence < minConfidence) return { keep: false, reason: `low confidence ${confidence.toFixed(2)}` };
    if (tokens.length <= 2 && confidence < shortConfidence) return { keep: false, reason: `short low-confidence fragment ${confidence.toFixed(2)}` };
  }
  // Once Teams speaking indicators are flowing, a phrase nobody was speaking is background.
  if (gateArmed && !speaker) return { keep: false, reason: 'no active speaker (background)' };
  return { keep: true, reason: '' };
}

/** Best confidence from a Detailed Azure Speech result JSON, or null. */
export function confidenceOf(resultJson) {
  try {
    const best = JSON.parse(resultJson)?.NBest?.[0];
    return typeof best?.Confidence === 'number' ? best.Confidence : null;
  } catch {
    return null;
  }
}
