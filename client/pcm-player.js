export const PLAYER = `
class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = []; this.offset = 0; this.ending = null; this.turnId = null; this.started = false;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d instanceof ArrayBuffer) {
        if (this.turnId !== null) this.queue.push(new Int16Array(d));
      } else if (d.type === 'start') {
        this.queue = []; this.offset = 0; this.ending = null; this.turnId = d.turnId; this.started = false;
      } else if (d.type === 'end' && d.turnId === this.turnId) {
        this.ending = d.turnId;
      } else if (d.type === 'stop' && d.turnId === this.turnId) {
        this.queue = []; this.offset = 0; this.ending = null; this.turnId = null;
        this.port.postMessage({ type: 'stopped', turnId: d.turnId });
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    let i = 0;
    while (i < out.length && this.queue.length) {
      const buf = this.queue[0];
      const n = Math.min(out.length - i, buf.length - this.offset);
      for (let k = 0; k < n; k++) out[i + k] = buf[this.offset + k] / 32768;
      i += n; this.offset += n;
      if (this.offset >= buf.length) { this.queue.shift(); this.offset = 0; }
    }
    for (; i < out.length; i++) out[i] = 0;
    if (!this.started && out.some((sample) => sample !== 0)) {
      this.started = true;
      this.port.postMessage({ type: 'playing', turnId: this.turnId });
    }
    if (!this.queue.length && this.ending !== null) {
      this.port.postMessage({ type: 'drained', turnId: this.ending });
      this.ending = null;
    }
    return true;
  }
}
registerProcessor('pcm-player', PcmPlayer);`;
