import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { ROOT, loadConfig } from './config.js';
import { DOMAIN_PHRASES, bankPath, buildInstructions, selectPersonas } from './personas.js';
import { RealtimeClient } from './realtime.js';
import { AgentConnection } from './agent-connection.js';
import { MeetingOrchestrator } from './orchestrator.js';
import { SpeechTranscriber } from './speech.js';
import { SpeakerTracker } from './speakers.js';
import { createGroupChat, issuePersonaTokens } from './acs.js';
import { createBridgeServer } from './server.js';
import { stripHtml } from './mentions.js';
import { parseMeetingLink } from './meeting-link.js';
import { Questionnaire, STATUS, loadQuestionBank } from './questionnaire.js';
import { AnswerCapture } from './capture.js';
import { Finalizer } from './finalizer.js';
import { Publisher, safeName, stamp } from './publisher.js';
import { AudioGate, filterUtterance } from './noise.js';
import { CompanyKnowledge } from './company.js';
import { renderMermaid } from './diagrams.js';

const { values: args } = parseArgs({
  options: {
    meeting: { type: 'string' },
    group: { type: 'string' },
    personas: { type: 'string' },
    title: { type: 'string' },
    headed: { type: 'boolean', default: false },
  },
});

const config = loadConfig();
const startupLink = args.meeting || config.meeting.link;
const personas = selectPersonas(args.personas?.split(','));
const listenerId = personas.some((p) => p.id === config.behavior.listenerPersona) ? config.behavior.listenerPersona : personas[0].id;
const defaultTitle = args.title || config.meeting.title;

let broadcast = () => {};
const logger = (level) => (text) => {
  const line = `${new Date().toLocaleTimeString()} ${level.toUpperCase()} ${text}`;
  (level === 'error' ? console.error : console.log)(line);
  broadcast({ type: 'log', text: `${level === 'info' ? '' : `${level}: `}${text}` });
};
const log = { info: logger('info'), warn: logger('warn'), error: logger('error') };

// ---- browser participant bundle -----------------------------------------------
await build({
  entryPoints: [path.join(ROOT, 'client', 'agent.js')],
  outfile: path.join(ROOT, 'public', 'agent.bundle.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
  logLevel: 'error',
});

// ---- company artifacts and question banks (the Markdown files in this folder) ----
const company = CompanyKnowledge.load(config.companyDir);
const questionnaires = new Map(personas.map((p) => {
  const bank = loadQuestionBank(bankPath(p, config.questionBankDir));
  bank.file = p.bank;
  return [p.id, new Questionnaire(bank)];
}));
if (company.size) log.info(`[company] ${company.name}: ${company.size} artifacts from ${config.companyDir}`);
for (const p of personas) {
  const covered = company.applyTo(questionnaires.get(p.id), p.bank.replace(/\.md$/i, '').toLowerCase());
  const c = questionnaires.get(p.id).coverage();
  log.info(`[questionnaire] ${p.name}: ${c.total} questions from ${p.bank}; ${covered} pre-filled from company artifacts (${c.standard} settled, ${c.partial} partial), ${c.notDiscussed} to ask`);
}

// ---- agents: a conversation session (voice/chat) and a worker session (capture/finalize) each
const agents = new Map();
for (const persona of personas) {
  const instructions = buildInstructions(persona, personas, company);
  const realtime = new RealtimeClient(config.realtime, { instructions, voice: persona.voice });
  const worker = new RealtimeClient(config.realtime, { instructions, voice: persona.voice, maxOutputTokens: 'inf' });
  realtime.on('error', (e) => log.warn(`[realtime] ${persona.id}: ${e.message}`));
  worker.on('error', (e) => log.warn(`[realtime] ${persona.id} worker: ${e.message}`));
  agents.set(persona.id, new AgentConnection({ persona, realtime, worker, log }));
}
await Promise.all([...agents.values()].flatMap((a) => [a.realtime.connect(), a.worker.connect()]));
log.info(`gpt-realtime sessions ready (${config.realtime.deployment}) for ${personas.map((p) => p.name).join(', ')} (conversation + worker each)`);

let orchestrator;
const capture = new AnswerCapture({
  personas, agents, questionnaires, log,
  transcript: () => orchestrator.transcript,
  debounceMs: config.behavior.captureDebounceMs,
  maxWaitMs: config.behavior.captureMaxWaitMs,
  clarifyLimits: { maxPending: config.behavior.maxPendingClarifications, maxPerQuestion: config.behavior.maxClarificationsPerQuestion },
});
orchestrator = new MeetingOrchestrator({ personas, agents, questionnaires, capture, company, config: { ...config.behavior, title: defaultTitle }, log });
capture.on('updated', ({ personaId }) => orchestrator.questionnaireChanged(personaId));

// ---- diagrams: Mermaid rendered locally in the headless browser (no external service) ----
let browser = null;
let userAgent = '';
async function ensureBrowser() {
  if (browser?.isConnected()) return browser;
  browser = await chromium.launch({
    channel: config.browserChannel,
    headless: config.headless && !args.headed,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });
  const probe = await browser.newPage();
  userAgent = (await probe.evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome');
  await probe.close();
  return browser;
}
const renderDiagram = async (source) => renderMermaid(await ensureBrowser(), source);

const finalizer = new Finalizer({
  personas, agents, questionnaires, capture, log, company,
  meeting: orchestrator,
  publisher: new Publisher(config.sharepoint, { outputDir: config.outputDir, log }),
  renderDiagram,
  config: { maxReviewRounds: config.behavior.maxReviewRounds, maxParallel: config.behavior.maxParallelDrafts },
});
orchestrator.finalizer = finalizer;
finalizer.on('phase', (p) => broadcast({ type: 'finalize', ...p, running: finalizer.running }));
finalizer.on('chat', (c) => broadcast({ type: 'agent-chat', ...c }));
// The dashboard opens the local copy through the read-only /output/ route.
const docInfo = (result) => result && {
  ...result,
  localUrl: `/output/${path.relative(config.outputDir, result.localDir).split(path.sep).map(encodeURIComponent).join('/')}/`,
};
finalizer.on('done', (result) => broadcast({ type: 'document', ...docInfo(result) }));

// ---- meeting session -------------------------------------------------------------
const session = { state: 'idle', link: '', title: defaultTitle, groupId: null, tokens: null, personaByUserId: new Map(), groupChat: null, contexts: [], error: '' };
let tracker = new SpeakerTracker();
const callStates = {};
const seenMessages = new Set();
const noiseStats = { kept: 0, dropped: 0, reasons: {} };
const sessionInfo = () => ({
  state: session.state, link: session.link, title: session.title, groupId: session.groupId, error: session.error,
  label: session.groupId ? `ACS group call ${session.groupId}` : 'Teams meeting',
});
const announce = () => broadcast({ type: 'session', ...sessionInfo() });

const stt = new SpeechTranscriber(config.speech, {
  phrases: [
    ...personas.flatMap((p) => [p.name, `Hey ${p.name}`, `${p.name}, go ahead`, `${p.name}, your turn`, `${p.name}, next question`, p.role]),
    ...DOMAIN_PHRASES,
  ],
});
const gate = new AudioGate({ write: (pcm) => stt.write(pcm), humans: () => tracker.humans(), mode: config.noise.gate, preRollMs: config.noise.preRollMs, hangoverMs: config.noise.hangoverMs });
const noiseSummary = () => ({ ...noiseStats, gate: gate.summary() });
stt.on('partial', (text) => broadcast({ type: 'partial', text }));
stt.on('error', (e) => log.error(`[speech] ${e.message}`));
stt.on('utterance', ({ text, confidence, start, end }) => {
  let speaker = tracker.attribute(start - 300, end + 300);
  let heard = text;
  if (speaker && orchestrator.agentNames.has(speaker)) {
    // An agent's echo can swallow a human who starts talking right after it.
    const human = tracker.attribute(start - 300, end + 300, { exclude: orchestrator.agentNames });
    const rest = human && orchestrator.splitAgentEcho(text);
    if (!rest) return;
    speaker = human;
    heard = rest;
  }
  const verdict = filterUtterance(
    { text: heard, confidence, speaker, gateArmed: config.noise.dropUnattributed && config.noise.gate !== 'off' && tracker.humanSeen },
    config.noise,
  );
  broadcast({ type: 'partial', text: '' });
  if (!verdict.keep) {
    noiseStats.dropped += 1;
    noiseStats.reasons[verdict.reason.split(' ')[0]] = (noiseStats.reasons[verdict.reason.split(' ')[0]] || 0) + 1;
    log.info(`[noise] dropped (${verdict.reason}): ${heard}`);
    broadcast({ type: 'noise', dropped: { text: heard, reason: verdict.reason, at: Date.now() }, stats: noiseSummary() });
    return;
  }
  noiseStats.kept += 1;
  log.info(`[heard] ${speaker || 'unattributed'}${confidence !== null ? ` (${confidence.toFixed(2)})` : ''}: ${heard}`);
  Promise.resolve(orchestrator.handleUtterance({ text: heard, speaker })).catch((e) => log.error(`[voice] ${e.message}`));
});
const listener = agents.get(listenerId);
listener.on('audio', (pcm) => gate.write(pcm));

function saveSnapshot(reason) {
  if (!orchestrator.transcript.length) return null;
  const dir = path.join(config.outputDir, safeName(`${stamp(new Date())} ${session.title} snapshot`));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'questionnaire-state.json'), JSON.stringify(Object.fromEntries(personas.map((p) => [p.id, questionnaires.get(p.id).toJSON()])), null, 2));
  for (const p of personas) writeFileSync(path.join(dir, p.bank), questionnaires.get(p.id).toMarkdown());
  writeFileSync(path.join(dir, 'transcript.md'), finalizer.transcriptMarkdown(session.title));
  log.info(`[snapshot] ${reason}: saved questionnaires and transcript to ${dir}`);
  return dir;
}

async function joinMeeting({ link, title, groupId = null }) {
  if (session.state !== 'idle') throw new Error(`Agents are already ${session.state === 'joined' ? 'in a meeting' : session.state}. Leave first.`);
  const meetingLink = groupId ? '' : parseMeetingLink(link);
  Object.assign(session, { state: 'joining', link: meetingLink, groupId, title: String(title || '').trim() || defaultTitle, error: '' });
  announce();
  try {
    orchestrator.reset({ title: session.title });
    for (const q of questionnaires.values()) q.reset();
    for (const p of personas) orchestrator.questionnaireChanged(p.id);
    tracker = new SpeakerTracker();
    gate.reset();
    Object.assign(noiseStats, { kept: 0, dropped: 0, reasons: {} });
    seenMessages.clear();
    for (const id of Object.keys(callStates)) delete callStates[id];
    session.tokens = await issuePersonaTokens(config.acs.endpoint, personas);
    session.personaByUserId = new Map(personas.map((p) => [session.tokens[p.id].userId, p]));
    session.groupChat = groupId ? await createGroupChat(config.acs.endpoint, personas, session.tokens, session.title) : null;
    await stt.start();
    log.info(`Azure Speech listening (${config.speech.language}, ${config.speech.region}) via ${listenerId}; noise gate: ${config.noise.gate}`);
    await ensureBrowser();
    for (const persona of personas) {
      const context = await browser.newContext({ userAgent, permissions: ['microphone', 'camera'] });
      session.contexts.push(context);
      const page = await context.newPage();
      page.on('pageerror', (e) => log.warn(`[page:${persona.id}] ${e.message}`));
      page.on('crash', () => log.error(`[page:${persona.id}] crashed`));
      await page.goto(`http://localhost:${config.port}/agent.html?persona=${persona.id}`);
      log.info(`[call] ${persona.displayName} joining…`);
    }
    session.state = 'joined';
    announce();
  } catch (error) {
    session.error = error.message;
    log.error(`[join] ${error.message}`);
    await leaveMeeting();
    throw error;
  }
}

async function leaveMeeting() {
  if (session.state === 'idle' || session.state === 'leaving') return;
  session.state = 'leaving';
  announce();
  try {
    orchestrator.interrupt('Leaving');
    saveSnapshot('leaving the meeting');
    for (const agent of agents.values()) agent.leave();
    await new Promise((r) => setTimeout(r, 1500));
    await Promise.all(session.contexts.map((c) => c.close().catch(() => {})));
    await stt.stop().catch(() => {});
  } finally {
    Object.assign(session, { state: 'idle', contexts: [], tokens: null, groupChat: null });
    for (const id of Object.keys(callStates)) delete callStates[id];
    log.info('Agents left the meeting. Captured answers stay on the dashboard; "Finalize" still works offline.');
    announce();
  }
}

// ---- dashboard + agent sockets -------------------------------------------------
const bridge = createBridgeServer({
  publicDir: path.join(ROOT, 'public'),
  staticDirs: { '/output/': config.outputDir },
  routes: { '/company': () => ({ body: company.renderPage({ questionnaires, personas }) }) },
  onAgent(ws, personaId) {
    const agent = agents.get(personaId);
    if (!agent || !session.tokens || !['joining', 'joined'].includes(session.state)) return ws.close();
    agent.attach(ws);
    agent.send({
      type: 'init',
      displayName: agent.persona.displayName,
      token: session.tokens[personaId].token,
      acsEndpoint: config.acs.endpoint,
      meetingLink: session.link,
      groupId: session.groupId,
      chatThreadId: session.groupChat?.threadId,
      listener: personaId === listenerId,
      forwardChat: personaId === listenerId,
      highpassHz: config.noise.highpassHz,
      agentUserIds: Object.values(session.tokens).map((token) => token.userId),
    });
  },
  onDashboard(ws) {
    const reply = (msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
    reply({
      type: 'hello',
      session: sessionInfo(),
      personas: personas.map((p) => ({ id: p.id, name: p.name, role: p.role, voice: p.voice, description: p.description, bank: p.bank, listener: p.id === listenerId })),
      questionnaires: Object.fromEntries(personas.map((p) => [p.id, questionnaires.get(p.id).toJSON()])),
      transcript: orchestrator.transcript.slice(-150),
      call: callStates,
      noise: noiseSummary(),
      document: docInfo(finalizer.latest),
      company: { name: company.name, artifacts: company.summary() },
      hands: orchestrator.raisedHands(),
      finalizing: finalizer.running,
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'ask' && msg.text?.trim()) {
        const work = msg.channel === 'chat'
          ? orchestrator.handleChat({ sender: 'Dashboard', text: msg.text })
          : orchestrator.handleUtterance({ text: msg.text, speaker: 'Dashboard' });
        Promise.resolve(work).catch((e) => log.error(e.message));
      } else if (msg.type === 'join') {
        joinMeeting({ link: msg.link, title: msg.title }).catch((e) => reply({ type: 'join-error', error: e.message }));
      } else if (msg.type === 'leave') {
        leaveMeeting().catch((e) => log.error(`[leave] ${e.message}`));
      } else if (msg.type === 'interrupt') {
        orchestrator.interrupt('Dashboard');
      } else if (msg.type === 'finalize') {
        finalizer.start({ requestedBy: 'Dashboard' });
      } else if (msg.type === 'allow-hand') {
        Promise.resolve(orchestrator.allowHand(msg.personaId, 'Moderator')).catch((e) => log.error(`[hand] ${e.message}`));
      } else if (msg.type === 'set-answer') {
        // A facilitator corrects or records an answer by hand.
        const q = questionnaires.get(msg.personaId);
        if (q?.apply({ id: msg.id, status: msg.status || STATUS.ANSWERED, answer: String(msg.answer || ''), evidence: 'Dashboard (manual)', source: 'manual', revise: true })) {
          orchestrator.questionnaireChanged(msg.personaId);
        }
      } else if (msg.type === 'join-group-chat' && session.groupChat) {
        // Lets a test participant in an ACS group call join the agents' chat thread.
        session.groupChat.addParticipant(msg.userId, msg.displayName)
          .then(() => reply({ type: 'group-chat', threadId: session.groupChat.threadId }))
          .catch((e) => log.error(`[chat] add participant: ${e.message}`));
      }
    });
  },
});
broadcast = bridge.broadcast;

for (const [personaId, agent] of agents) {
  agent.on('message', (msg) => {
    if (msg.type === 'state') {
      if (session.state === 'idle') return;
      callStates[personaId] = msg.state;
      broadcast({ type: 'call', personaId, state: msg.state, reason: msg.reason });
      log.info(`[call] ${agent.persona.name}: ${msg.state}${msg.reason ? ` (${msg.reason})` : ''}${msg.state === 'InLobby' ? ' – admit them from the Teams lobby' : ''}`);
    } else if (msg.type === 'log') {
      log.info(`[page:${personaId}] ${msg.message}`);
    } else if (msg.type === 'speaking') {
      tracker.update(msg.name, msg.isSpeaking, undefined, { isAgent: msg.isAgent });
      orchestrator.handleSpeakerActivity({ speaker: msg.name, isSpeaking: msg.isSpeaking, isAgent: msg.isAgent });
    } else if (msg.type === 'speech-playing') {
      orchestrator.audioStarted(personaId);
    } else if (msg.type === 'chat') {
      if (seenMessages.has(msg.messageId)) return;
      seenMessages.add(msg.messageId);
      const fromPersona = session.personaByUserId.get(msg.senderId);
      Promise.resolve(orchestrator.handleChat({ sender: msg.senderName, text: stripHtml(msg.html), fromPersonaId: fromPersona?.id }))
        .catch((e) => log.error(`[chat] ${e.message}`));
    }
  });
}

orchestrator.on('transcript', (item) => broadcast({ type: 'transcript', item }));
orchestrator.on('status', (s) => broadcast({ type: 'status', ...s }));
orchestrator.on('pointed', (p) => broadcast({ type: 'pointed', ...p }));
orchestrator.on('interrupted', (event) => broadcast({ type: 'interrupted', ...event }));
orchestrator.on('questionnaire', (q) => broadcast({ type: 'questionnaire', ...q }));
orchestrator.on('hand', (h) => broadcast({ type: 'hand', ...h }));
orchestrator.on('transcript', (item) => {
  if (item.personaId) log.info(`[${item.kind === 'chat' ? 'chat' : 'voice'}] ${item.speaker}: ${item.text}`);
});

await new Promise((resolve) => bridge.server.listen(config.port, '127.0.0.1', resolve));
log.info(`Dashboard: http://localhost:${config.port}/`);

if (startupLink || args.group) {
  await joinMeeting({ link: startupLink, title: defaultTitle, groupId: args.group || null }).catch(() => {});
} else {
  log.info('No meeting yet: paste a Teams join link on the dashboard and click "Join call".');
}

// ---- shutdown -------------------------------------------------------------------
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  log.info('Shutting down…');
  await leaveMeeting().catch((e) => log.error(`[leave] ${e.message}`));
  await browser?.close().catch(() => {});
  for (const agent of agents.values()) {
    agent.realtime.close();
    agent.worker.close();
  }
  bridge.server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
