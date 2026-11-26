// Offline end-to-end probe with the real gpt-realtime model, no Teams or ACS needed:
//   node scripts/probe-offline.mjs [--script scripts/sample-forum.json] [--sharepoint] [--no-finalize]
// Plays a scripted forum conversation (including noise fragments, background talk and an agent
// echo) through the same noise filter, orchestrator, answer capture and finalizer the live app
// uses. Agents are not in a call, so their spoken turns are printed as text and chat posts are
// logged. Writes the architecture package to ./output (and SharePoint with --sharepoint).
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { ROOT, loadConfig } from '../src/config.js';
import { PERSONAS, bankPath, buildInstructions } from '../src/personas.js';
import { RealtimeClient } from '../src/realtime.js';
import { AgentConnection } from '../src/agent-connection.js';
import { MeetingOrchestrator } from '../src/orchestrator.js';
import { AnswerCapture } from '../src/capture.js';
import { Finalizer } from '../src/finalizer.js';
import { Publisher } from '../src/publisher.js';
import { Questionnaire, loadQuestionBank } from '../src/questionnaire.js';
import { filterUtterance } from '../src/noise.js';
import { renderMermaid } from '../src/diagrams.js';
import { CompanyKnowledge } from '../src/company.js';

const { values: args } = parseArgs({
  options: {
    script: { type: 'string', default: path.join(ROOT, 'scripts', 'sample-forum.json') },
    sharepoint: { type: 'boolean', default: false },
    'no-finalize': { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
  },
});
const config = loadConfig();
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const log = {
  info: (m) => (args.verbose || /\[(capture|finalize|ask|pointed|chat|clarify|hand)\]/.test(m)) && console.log(`${stamp()} ${m}`),
  warn: (m) => console.log(`${stamp()} WARN ${m}`),
  error: (m) => console.log(`${stamp()} ERROR ${m}`),
};

const company = CompanyKnowledge.load(config.companyDir);
const questionnaires = new Map(PERSONAS.map((p) => [p.id, new Questionnaire(loadQuestionBank(bankPath(p, config.questionBankDir)))]));
for (const p of PERSONAS) company.applyTo(questionnaires.get(p.id), p.bank.replace(/\.md$/i, '').toLowerCase());
console.log(`company: ${company.name || '(none)'}, ${company.size} artifacts`);
const agents = new Map(PERSONAS.map((p) => {
  const instructions = buildInstructions(p, PERSONAS, company);
  return [p.id, new AgentConnection({
    persona: p, log,
    realtime: new RealtimeClient(config.realtime, { instructions, voice: p.voice }),
    worker: new RealtimeClient(config.realtime, { instructions, voice: p.voice, maxOutputTokens: 'inf' }),
  })];
}));
await Promise.all([...agents.values()].flatMap((a) => [a.realtime.connect(), a.worker.connect()]));
console.log(`${stamp()} connected ${agents.size * 2} gpt-realtime sessions (${config.realtime.deployment})`);

let orchestrator;
const capture = new AnswerCapture({ personas: PERSONAS, agents, questionnaires, transcript: () => orchestrator.transcript, log });
orchestrator = new MeetingOrchestrator({ personas: PERSONAS, agents, questionnaires, capture, company, config: { ...config.behavior, title: 'Claims assistant', turnPauseMs: 0, addressWaitMs: 300 }, log });
let browser;
const finalizer = new Finalizer({
  personas: PERSONAS, agents, questionnaires, capture, log, company, meeting: orchestrator,
  publisher: new Publisher(args.sharepoint ? config.sharepoint : {}, { outputDir: config.outputDir, log }),
  renderDiagram: async (source) => renderMermaid(browser ??= await chromium.launch({ channel: config.browserChannel, headless: true }), source),
  config: { maxReviewRounds: config.behavior.maxReviewRounds, maxParallel: config.behavior.maxParallelDrafts },
});
orchestrator.finalizer = finalizer;
orchestrator.on('transcript', (t) => t.personaId && console.log(`${stamp()} 🤖 ${t.speaker}: ${t.text.replace(/\n/g, ' ⏎ ')}`));

const lines = JSON.parse(readFileSync(path.resolve(args.script), 'utf8'));
let dropped = 0;
for (const line of lines) {
  const verdict = filterUtterance({ text: line.text, confidence: line.confidence ?? 0.9, speaker: line.speaker, gateArmed: true }, config.noise);
  if (!verdict.keep) {
    dropped += 1;
    console.log(`${stamp()} 🔇 dropped (${verdict.reason}): ${line.text}`);
    continue;
  }
  if (line.agent) {
    const before = orchestrator.transcript.length;
    await orchestrator.handleUtterance({ text: line.text, speaker: line.speaker });
    console.log(`${stamp()} 🔁 agent echo ignored: ${orchestrator.transcript.length === before}`);
    continue;
  }
  console.log(`${stamp()} 🎙️ ${line.speaker}: ${line.text}`);
  if (args['no-finalize'] && /finali[sz]e/i.test(line.text)) continue;
  await orchestrator.handleUtterance({ text: line.text, speaker: line.speaker });
  await new Promise((r) => setTimeout(r, 400));
  await orchestrator.voiceQueue;
  // A real meeting pauses between speakers; let answer capture catch up like it would.
  await capture.flush();
}
console.log(`${stamp()} noise filter dropped ${dropped} line(s)`);

for (const p of PERSONAS) {
  const c = questionnaires.get(p.id).coverage();
  console.log(`${stamp()} 📋 ${p.name} after the meeting: ${c.answered}/${c.total} answered, ${c.standard} company standard, ${c.partial} partial, ${c.asked} asked, ${c.notDiscussed} not discussed`);
}
if (!args['no-finalize']) {
  while (!finalizer.running && !finalizer.latest) await new Promise((r) => setTimeout(r, 200));
  const result = finalizer.latest || await finalizer.job;
  for (const p of PERSONAS) {
    const c = questionnaires.get(p.id).coverage();
    console.log(`${stamp()} 📋 ${p.name} after finalization: ${c.answered}/${c.total} answered, ${c.standard} company standard, ${c.partial} partial, ${c.proposed} proposed, ${c.asked + c.notDiscussed} unanswered`);
  }
  console.log(result ? `${stamp()} ✅ document v${result.version}: ${result.openPoints} open point(s), ${result.assumptions} assumption(s) in ${result.seconds}s → ${result.location}${result.url ? ` (${result.url})` : ''}\n   ${path.join(result.localDir, 'architecture.html')}` : `${stamp()} ❌ finalization failed`);
}
await browser?.close();
for (const a of agents.values()) { a.realtime.close(); a.worker.close(); }
process.exit(0);
