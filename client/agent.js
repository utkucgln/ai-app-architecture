// Browser-side Teams participant for one persona (from ea-demo). Runs in headless Edge/Chromium,
// joins the Teams meeting through ACS interop, plays the persona's gpt-realtime audio into the
// call, and (for the listener persona) streams high-pass filtered meeting audio, speaker
// activity and chat back to the Node orchestrator.
import { CallClient, Features, LocalAudioStream, VideoStreamRenderer } from '@azure/communication-calling';
import { AzureCommunicationTokenCredential } from '@azure/communication-common';
import { ChatClient } from '@azure/communication-chat';
import { PLAYER } from './pcm-player.js';

const params = new URLSearchParams(location.search);
const personaId = params.get('persona');
const socket = new WebSocket(`ws://${location.host}/ws/agent?persona=${encodeURIComponent(personaId)}`);
socket.binaryType = 'arraybuffer';

const send = (msg) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(msg));
const log = (...parts) => {
  const message = parts.map((p) => (p instanceof Error ? `${p.message}` : typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
  console.log(`[${personaId}] ${message}`);
  send({ type: 'log', message });
};
const setStatus = (text) => { document.getElementById('status').textContent = text; };

const CAPTURE = `
class PcmCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(1600); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    // No connected source: send nothing rather than fabricated silence, which would make the
    // recognizer's timeline run ahead of the wall clock.
    if (!ch) return true;
    const len = ch.length;
    for (let i = 0; i < len; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      this.buf[this.n++] = s < 0 ? s * 32768 : s * 32767;
      if (this.n === this.buf.length) {
        this.port.postMessage(this.buf.buffer, [this.buf.buffer]);
        this.buf = new Int16Array(1600); this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-capture', PcmCapture);`;

const moduleUrl = (code) => URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));

let init;
let call;
let callAgent;
let player;
let chatThread;
let captureReady;
let listening;
let captureSource;
const pendingDrain = new Map();
// Screen shares currently offered by remote participants, and the one attached to our <video>.
const screen = { shares: new Map(), attached: null, renderer: null, video: null };
const seenParticipants = new WeakSet();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function createVoice() {
  const ctx = new AudioContext({ sampleRate: 24000 });
  await ctx.audioWorklet.addModule(moduleUrl(PLAYER));
  player = new AudioWorkletNode(ctx, 'pcm-player', { outputChannelCount: [1] });
  const destination = ctx.createMediaStreamDestination();
  player.connect(destination);
  player.port.onmessage = (e) => {
    if (e.data.type === 'playing' || e.data.type === 'stopped') {
      send({ type: `speech-${e.data.type}`, turnId: e.data.turnId });
      return;
    }
    if (e.data.type !== 'drained') return;
    const id = pendingDrain.get(e.data.turnId);
    pendingDrain.delete(e.data.turnId);
    if (id) send({ type: 'speech-done', replyTo: id, turnId: e.data.turnId });
  };
  await ctx.resume();
  return destination.stream;
}

// One capture pipeline per page. Call 'Connected' and 'remoteAudioStreamsUpdated' fire together,
// so concurrent calls must share a single setup or two pipelines would stream audio.
function createCapture() {
  captureReady ??= (async () => {
    const ctx = new AudioContext({ sampleRate: 16000 });
    await ctx.audioWorklet.addModule(moduleUrl(CAPTURE));
    const node = new AudioWorkletNode(ctx, 'pcm-capture');
    node.port.onmessage = (e) => socket.readyState === WebSocket.OPEN && socket.send(e.data);
    // Native (near-zero CPU) high-pass: removes HVAC rumble, mains hum and handling noise of a
    // large room below the speech band before the audio is sent for recognition.
    const filter = ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = init.highpassHz || 120;
    filter.Q.value = 0.707;
    filter.connect(node);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(ctx.destination);
    await ctx.resume();
    return { ctx, node: init.highpassHz === 0 ? node : filter };
  })();
  return captureReady;
}

function startListening() {
  const run = async () => {
    const remote = call.remoteAudioStreams[0];
    if (!remote) return;
    const stream = await remote.getMediaStream();
    if (captureSource?.mediaStream === stream) return;
    // Chromium only feeds remote WebRTC audio into WebAudio when it is attached to a media element.
    const sink = document.getElementById('remote-audio');
    sink.srcObject = stream;
    sink.muted = true;
    sink.play().catch(() => {});
    const { ctx, node } = await createCapture();
    captureSource?.disconnect();
    captureSource = ctx.createMediaStreamSource(stream);
    captureSource.connect(node);
    log('listening to meeting audio');
  };
  listening = (listening || Promise.resolve()).then(run, run);
  return listening;
}

function trackScreenShare(participant, stream) {
  if (stream.mediaStreamType !== 'ScreenSharing') return;
  const update = () => {
    const by = participant.displayName || 'a participant';
    if (stream.isAvailable) {
      screen.shares.set(stream, by);
      send({ type: 'screenshare', active: true, by });
      log(`screen share available from ${by}`);
      attachScreen(stream).catch((error) => log('screen attach failed', error));
    } else {
      screen.shares.delete(stream);
      if (screen.attached === stream) detachScreen();
      send({ type: 'screenshare', active: screen.shares.size > 0, by: [...screen.shares.values()][0] || null });
    }
  };
  stream.on('isAvailableChanged', update);
  update();
}

function detachScreen() {
  screen.renderer?.dispose();
  screen.renderer = null;
  if (screen.video) screen.video.srcObject = null;
  screen.video = null;
  screen.attached = null;
  screen.attaching = null;
}

async function waitForFrames(video, timeoutMs = 5000) {
  const started = Date.now();
  while (video && !video.videoWidth && Date.now() - started < timeoutMs) await sleep(100);
  return Boolean(video?.videoWidth);
}

async function renderWithSdk(stream) {
  screen.renderer = new VideoStreamRenderer(stream);
  const view = await screen.renderer.createView({ scalingMode: 'Fit' });
  const host = document.getElementById('screen-host');
  host.replaceChildren(view.target);
  screen.video = host.querySelector('video');
  return waitForFrames(screen.video);
}

async function renderRaw(stream) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = await stream.getMediaStream();
  await video.play().catch(() => {});
  document.getElementById('screen-host').replaceChildren(video);
  screen.video = video;
  return waitForFrames(video);
}

/** Attaches one screen-share stream to a <video>; concurrent callers share the same attempt. */
function attachScreen(stream) {
  if (screen.attached === stream && screen.video?.videoWidth) return Promise.resolve(true);
  if (screen.attaching?.stream === stream) return screen.attaching.promise;
  detachScreen();
  screen.attached = stream;
  const promise = (async () => {
    for (const [label, render] of [['renderer', renderWithSdk], ['raw', renderRaw], ['renderer', renderWithSdk]]) {
      if (screen.attached !== stream || !stream.isAvailable) return false;
      try {
        if (await render(stream)) return true;
        log(`screen share via ${label}: no frames yet`);
      } catch (error) {
        log(`screen share via ${label} failed`, error);
      }
      screen.renderer?.dispose();
      screen.renderer = null;
      await sleep(800);
    }
    return false;
  })().finally(() => { if (screen.attaching?.promise === promise) screen.attaching = null; });
  screen.attaching = { stream, promise };
  return promise;
}

function watchParticipant(participant) {
  if (seenParticipants.has(participant)) return;
  seenParticipants.add(participant);
  const name = () => participant.displayName || 'Participant';
  participant.on('isSpeakingChanged', () => send({
    type: 'speaking',
    name: name(),
    isSpeaking: participant.isSpeaking,
    isAgent: init.agentUserIds.includes(participant.identifier.communicationUserId),
  }));
  participant.on('displayNameChanged', sendRoster);
  participant.on('videoStreamsUpdated', (e) => e.added.forEach((s) => trackScreenShare(participant, s)));
  participant.videoStreams.forEach((s) => trackScreenShare(participant, s));
}

function forgetParticipant(participant) {
  for (const stream of participant.videoStreams) {
    screen.shares.delete(stream);
    if (screen.attached === stream) detachScreen();
  }
}

function sendRoster() {
  send({ type: 'roster', names: call.remoteParticipants.map((p) => p.displayName || 'Participant') });
}

async function captureFrame() {
  const [stream, by] = [...screen.shares.entries()].pop() || [];
  if (!stream) return { dataUrl: null, by: null };
  if (!(await attachScreen(stream))) return { dataUrl: null, by };
  const video = screen.video;
  const scale = Math.min(1, 1600 / video.videoWidth);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.85), by };
}

async function fetchImage(url) {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${init.token}` } });
  if (!response.ok) throw new Error(`image fetch ${response.status}`);
  const blob = await response.blob();
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

async function connectChat() {
  const threadId = init.chatThreadId || call.info?.threadId;
  if (!threadId) {
    log('no meeting chat thread for this call');
    return;
  }
  const chatClient = new ChatClient(init.acsEndpoint, new AzureCommunicationTokenCredential(init.token));
  chatThread = chatClient.getChatThreadClient(threadId);
  if (init.forwardChat) {
    await chatClient.startRealtimeNotifications();
    chatClient.on('chatMessageReceived', async (e) => {
      if (e.threadId !== threadId) return;
      const images = [];
      for (const a of e.attachments || []) {
        if (a.attachmentType !== 'image') continue;
        try {
          images.push(await fetchImage(a.url || a.previewUrl));
        } catch (error) {
          log('could not download chat image', error);
        }
      }
      send({
        type: 'chat',
        messageId: e.id,
        senderId: e.sender?.communicationUserId || e.sender?.microsoftTeamsUserId || e.sender?.rawId || '',
        senderName: e.senderDisplayName || 'Participant',
        html: e.message,
        images,
      });
    });
  }
  send({ type: 'chat-ready', threadId });
  log('joined meeting chat');
}

async function join(msg) {
  init = msg;
  setStatus(`${init.displayName}: joining…`);
  const callClient = new CallClient();
  callAgent = await callClient.createCallAgent(new AzureCommunicationTokenCredential(init.token), { displayName: init.displayName });
  const voice = new LocalAudioStream(await createVoice());
  const options = { audioOptions: { muted: false, localAudioStreams: [voice] }, videoOptions: {} };

  if (init.groupId) {
    call = callAgent.join({ groupId: init.groupId }, options);
  } else {
    const url = new URL(init.meetingLink);
    call = url.pathname.startsWith('/meet/')
      ? callAgent.join({ meetingId: url.pathname.split('/').pop(), passcode: url.searchParams.get('p') }, options)
      : callAgent.join({ meetingLink: init.meetingLink }, options);
  }

  call.on('stateChanged', async () => {
    setStatus(`${init.displayName}: ${call.state}`);
    send({ type: 'state', state: call.state, reason: call.callEndReason ? `${call.callEndReason.code}/${call.callEndReason.subCode}` : '' });
    if (call.state !== 'Connected') return;
    if (init.listener) {
      call.remoteParticipants.forEach(watchParticipant);
      sendRoster();
      await startListening().catch((error) => log('listen failed', error));
    }
    if (!chatThread) await connectChat().catch((error) => log('chat failed', error));
  });
  call.on('remoteParticipantsUpdated', (e) => {
    if (!init.listener) return;
    e.added.forEach(watchParticipant);
    e.removed.forEach(forgetParticipant);
    sendRoster();
  });
  call.on('remoteAudioStreamsUpdated', () => init.listener && call.state === 'Connected' && startListening().catch((error) => log('listen failed', error)));
}

socket.onmessage = async (event) => {
  if (event.data instanceof ArrayBuffer) {
    player?.port.postMessage(event.data, [event.data]);
    return;
  }
  const msg = JSON.parse(event.data);
  try {
    switch (msg.type) {
      case 'init':
        await join(msg);
        break;
      case 'speech-start':
        player?.port.postMessage({ type: 'start', turnId: msg.turnId });
        break;
      case 'speech-end':
        pendingDrain.set(msg.turnId, msg.id);
        player.port.postMessage({ type: 'end', turnId: msg.turnId });
        break;
      case 'speech-stop':
        pendingDrain.delete(msg.turnId);
        player?.port.postMessage({ type: 'stop', turnId: msg.turnId });
        break;
      case 'chat-send': {
        if (!chatThread) throw new Error('meeting chat not connected');
        const result = await chatThread.sendMessage({ content: msg.html }, { senderDisplayName: init.displayName, type: 'html' });
        send({ type: 'chat-sent', replyTo: msg.id, messageId: result.id });
        break;
      }
      case 'capture-frame': {
        const frame = await captureFrame();
        send({ type: 'frame', replyTo: msg.id, ...frame });
        break;
      }
      case 'raise-hand':
      case 'lower-hand': {
        if (call?.state !== 'Connected') break;
        const hands = call.feature(Features.RaiseHand);
        await (msg.type === 'raise-hand' ? hands.raiseHand() : hands.lowerHand());
        log(msg.type === 'raise-hand' ? 'raised hand' : 'lowered hand');
        break;
      }
      case 'leave':
        await call?.hangUp();
        break;
      default:
        break;
    }
  } catch (error) {
    log(`${msg.type} failed`, error);
    if (msg.id) send({ type: 'error', replyTo: msg.id, error: error.message });
  }
};

socket.onopen = () => send({ type: 'hello' });
socket.onclose = () => setStatus('orchestrator disconnected');
