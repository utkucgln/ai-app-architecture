export class SpeakerTracker {
  constructor({ now = Date.now, retentionMs = 10 * 60 * 1000 } = {}) {
    this.now = now;
    this.retentionMs = retentionMs;
    this.active = new Map();
    this.intervals = [];
    this.agents = new Set();
    this.humanSeen = false;
    this.lastHumanEnd = null;
  }

  update(name, isSpeaking, at = this.now(), { isAgent = false } = {}) {
    if (!name) return;
    if (isAgent) this.agents.add(name);
    else if (isSpeaking) this.humanSeen = true;
    if (!isAgent && !isSpeaking && this.active.has(name)) this.lastHumanEnd = at;
    if (isSpeaking) {
      if (!this.active.has(name)) this.active.set(name, at);
    } else if (this.active.has(name)) {
      this.intervals.push({ name, start: this.active.get(name), end: at });
      this.active.delete(name);
    }
    const cutoff = at - this.retentionMs;
    this.intervals = this.intervals.filter((i) => i.end >= cutoff);
  }

  /** Live human (non-agent) speaking state for the audio gate. */
  humans() {
    const active = [...this.active.keys()].some((name) => !this.agents.has(name));
    return { active, lastEnd: this.lastHumanEnd, seen: this.humanSeen };
  }

  /** Returns the participant who spoke most during [start, end], or null. */
  attribute(start, end, { exclude = null } = {}) {
    const totals = new Map();
    const add = (name, s, e) => {
      if (exclude?.has(name)) return;
      const overlap = Math.min(e, end) - Math.max(s, start);
      if (overlap > 0) totals.set(name, (totals.get(name) || 0) + overlap);
    };
    for (const i of this.intervals) add(i.name, i.start, i.end);
    const now = this.now();
    for (const [name, s] of this.active) add(name, s, now);
    let best = null;
    for (const [name, total] of totals) if (!best || total > best.total) best = { name, total };
    return best?.name ?? null;
  }
}
