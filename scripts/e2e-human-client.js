// Simulated human participant for the end-to-end test (from ea-demo): joins the ACS group call,
// optionally shares a drawing as a screen share, and speaks pre-generated PCM audio as its microphone.
import { CallClient, LocalAudioStream, LocalVideoStream } from '@azure/communication-calling';
import { AzureCommunicationTokenCredential } from '@azure/communication-common';
import { ChatClient } from '@azure/communication-chat';

const report = (msg) => window.e2eReport?.(JSON.stringify(msg));

function drawWhiteboard() {
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, 1280, 720);
  g.strokeStyle = '#1f2937';
  g.lineWidth = 3;
  g.font = 'bold 22px Segoe UI, sans-serif';
  g.fillStyle = '#111827';
  g.fillText('Horizon onboarding – document upload flow (draft)', 40, 50);
  const box = (x, y, w, h, label, color = '#dbeafe') => {
    g.fillStyle = color; g.fillRect(x, y, w, h); g.strokeRect(x, y, w, h);
    g.fillStyle = '#111827'; g.font = '20px Segoe UI, sans-serif';
    label.split('\n').forEach((line, i) => g.fillText(line, x + 12, y + 32 + i * 24));
  };
  const arrow = (x1, y1, x2, y2, label = '') => {
    g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
    const a = Math.atan2(y2 - y1, x2 - x1);
    g.beginPath(); g.moveTo(x2, y2); g.lineTo(x2 - 14 * Math.cos(a - 0.4), y2 - 14 * Math.sin(a - 0.4)); g.lineTo(x2 - 14 * Math.cos(a + 0.4), y2 - 14 * Math.sin(a + 0.4)); g.closePath(); g.fillStyle = '#1f2937'; g.fill();
    if (label) { g.font = '16px Segoe UI, sans-serif'; g.fillText(label, (x1 + x2) / 2 - 40, (y1 + y2) / 2 - 10); }
  };
  box(40, 120, 200, 80, 'Mobile app\n(React Native)');
  box(320, 120, 200, 80, 'Front Door\n+ WAF');
  box(600, 120, 200, 80, 'API Management');
  box(880, 120, 220, 80, 'document-service\n(AKS)');
  box(880, 330, 220, 90, 'Blob Storage\n"id-documents"', '#fde68a');
  box(560, 330, 240, 90, 'Manual review UI\n(staff portal)', '#fecaca');
  box(880, 520, 220, 80, 'Doc Intelligence\n(ID extraction)');
  arrow(240, 160, 320, 160, '4 MB JPEG');
  arrow(520, 160, 600, 160);
  arrow(800, 160, 880, 160);
  arrow(990, 200, 990, 330, 'store raw');
  arrow(880, 375, 800, 375, 'read');
  arrow(990, 420, 990, 520);
  g.fillStyle = '#b91c1c'; g.font = 'bold 20px Segoe UI, sans-serif';
  g.fillText('? malware scan – TODO', 1110, 380);
  g.fillText('shared key in k8s secret', 1110, 170);
  return canvas;
}

async function speaker(pcmBase64) {
  const ctx = new AudioContext({ sampleRate: 24000 });
  const destination = ctx.createMediaStreamDestination();
  await ctx.resume();
  return {
    stream: destination.stream,
    play(audio = pcmBase64) {
      const bytes = Uint8Array.from(atob(audio), (c) => c.charCodeAt(0));
      const samples = new Int16Array(bytes.buffer);
      const buffer = ctx.createBuffer(1, samples.length, 24000);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i] / 32768;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(destination);
      source.start();
      return new Promise((resolve) => { source.onended = resolve; });
    },
  };
}

window.startHuman = async ({ token, groupId, displayName, pcmBase64, shareWhiteboard = true }) => {
  const callAgent = await new CallClient().createCallAgent(new AzureCommunicationTokenCredential(token), { displayName });
  const voice = await speaker(pcmBase64);
  const call = callAgent.join({ groupId }, { audioOptions: { muted: false, localAudioStreams: [new LocalAudioStream(voice.stream)] } });
  await new Promise((resolve) => call.on('stateChanged', () => { report({ state: call.state }); if (call.state === 'Connected') resolve(); }));

  if (shareWhiteboard) {
    const canvas = drawWhiteboard();
    document.body.append(canvas);
    const share = canvas.captureStream(5);
    // Keep frames flowing for the screen-share track.
    setInterval(() => { const g = canvas.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(1270, 710, 2, 2); }, 200);
    await call.startScreenSharing(new LocalVideoStream(share));
    report({ screenShare: true });
  }

  window.speak = async (audio) => { await voice.play(audio); report({ spoke: true }); };
  window.listenForTest = async () => {
    const deadline = Date.now() + 15000;
    while (!call.remoteAudioStreams.length) {
      if (Date.now() > deadline) throw new Error('No remote audio stream within 15 seconds');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const stream = await call.remoteAudioStreams[0].getMediaStream();
    const sink = document.createElement('audio');
    sink.srcObject = stream;
    sink.muted = true;
    document.body.append(sink);
    await sink.play();
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    context.createMediaStreamSource(stream).connect(analyser);
    const mute = context.createGain();
    mute.gain.value = 0;
    analyser.connect(mute).connect(context.destination);
    await context.resume();
    window.remoteLevel = () => {
      const samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
    };
  };
  window.hangUp = () => call.hangUp();
  window.sendChat = async ({ endpoint, threadId, text }) => {
    const thread = new ChatClient(endpoint, new AzureCommunicationTokenCredential(token)).getChatThreadClient(threadId);
    await thread.sendMessage({ content: text }, { senderDisplayName: displayName });
    report({ chatSent: text });
  };
};
