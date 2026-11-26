import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioGate, confidenceOf, filterUtterance } from '../src/noise.js';
import { SpeakerTracker } from '../src/speakers.js';

const CHUNK = 3200; // 100 ms of 16 kHz PCM16
const chunk = (value = 1) => Buffer.alloc(CHUNK, value);

function setup({ mode = 'speakers' } = {}) {
  let now = 0;
  const tracker = new SpeakerTracker({ now: () => now });
  const out = [];
  const gate = new AudioGate({ write: (pcm) => out.push(pcm), humans: () => tracker.humans(), mode, preRollMs: 300, hangoverMs: 500, now: () => now });
  const tick = (n = 1, value = 1) => { for (let i = 0; i < n; i += 1) { now += 100; gate.write(chunk(value)); } };
  return { tracker, gate, out, tick, at: () => now };
}
const isSilence = (pcm) => pcm.every((b) => b === 0);

test('before Teams reports any human speaking, audio passes through (never go deaf)', () => {
  const { out, tick } = setup();
  tick(5);
  assert.equal(out.length, 5);
  assert.ok(out.every((pcm) => !isSilence(pcm)));
});

test('between human speech, room noise becomes silence; the timeline length is preserved', () => {
  const { tracker, out, tick, at } = setup();
  tracker.update('Speaker A', true, at());
  tracker.update('Speaker A', false, at());
  tick(20); // 2 s of crowd noise with nobody speaking
  const written = out.reduce((n, pcm) => n + pcm.length, 0);
  assert.ok(out.slice(0, 5).every((pcm) => !isSilence(pcm)), 'the 500 ms hangover still passes audio');
  assert.ok(out.slice(5).every(isSilence), 'noise after the hangover is silenced');
  assert.equal(written + 3 * CHUNK, 20 * CHUNK, 'held pre-roll + written = all audio, nothing lost or duplicated');
});

test('when a human starts speaking, the held pre-roll is released before live audio', () => {
  const { tracker, gate, out, tick, at } = setup();
  tracker.update('Speaker A', true, at());
  tracker.update('Speaker A', false, at());
  tick(10, 1);
  out.length = 0;
  tracker.update('Speaker B', true, at());
  tick(1, 7);
  assert.equal(out.length, 4, '3 held chunks + the live one');
  assert.ok(out.every((pcm) => !isSilence(pcm)));
  assert.equal(gate.summary().mode, 'speakers');
});

test("agents' own voices are silenced when no human is speaking", () => {
  const { tracker, out, tick, at } = setup();
  tracker.update('Speaker A', true, at());
  tracker.update('Speaker A', false, at());
  tick(10);
  out.length = 0;
  tracker.update('Orion (AI IT Security)', true, at(), { isAgent: true });
  tick(10);
  assert.ok(out.every(isSilence));
});

test('mode "off" passes everything', () => {
  const { tracker, out, tick, at } = setup({ mode: 'off' });
  tracker.update('Speaker A', true, at());
  tracker.update('Speaker A', false, at());
  tick(10);
  assert.ok(out.every((pcm) => !isSilence(pcm)));
});

test('filterUtterance drops noise but keeps short confident answers', () => {
  assert.equal(filterUtterance({ text: 'Hmm. Uh.' }).keep, false);
  assert.equal(filterUtterance({ text: 'the the', confidence: 0.3 }).keep, false);
  assert.equal(filterUtterance({ text: 'Yes.', confidence: 0.45 }).keep, false);
  assert.equal(filterUtterance({ text: 'Yes.', confidence: 0.9, speaker: 'CISO' }).keep, true);
  assert.equal(filterUtterance({ text: 'We use UAE North only', confidence: 0.5, speaker: 'CIO' }).keep, true);
  assert.equal(filterUtterance({ text: 'We use UAE North only', confidence: 0.9, speaker: null, gateArmed: true }).keep, false, 'nobody was speaking');
  assert.equal(filterUtterance({ text: 'We use UAE North only', confidence: null, speaker: null, gateArmed: false }).keep, true);
});

test('confidenceOf reads the detailed Speech result', () => {
  assert.equal(confidenceOf(JSON.stringify({ NBest: [{ Confidence: 0.82 }] })), 0.82);
  assert.equal(confidenceOf('not json'), null);
});
