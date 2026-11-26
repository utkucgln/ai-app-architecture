import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import tls from 'node:tls';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
// Some network clients (for example Global Secure Access) reset Node's TLS 1.3 handshake to the
// Azure OpenAI endpoint while TLS 1.2 works. Capped at 1.2 by default; TLS_MAX_VERSION=TLSv1.3 lifts it.
tls.DEFAULT_MAX_VERSION = process.env.TLS_MAX_VERSION || 'TLSv1.2';

const num = (value, fallback) => (value === undefined || value === '' ? fallback : Number(value));

export function loadConfig(env = process.env) {
  return {
    port: num(env.PORT, 3400),
    headless: env.HEADLESS !== 'false',
    browserChannel: env.BROWSER_CHANNEL || 'msedge',
    questionBankDir: env.QUESTION_BANK_DIR ? path.resolve(ROOT, env.QUESTION_BANK_DIR) : ROOT,
    // Company artifacts the agents already know ("none" disables them).
    companyDir: env.COMPANY_DIR === 'none' ? '' : path.resolve(ROOT, env.COMPANY_DIR || 'company'),
    outputDir: env.OUTPUT_DIR ? path.resolve(ROOT, env.OUTPUT_DIR) : path.join(ROOT, 'output'),
    realtime: {
      endpoint: env.REALTIME_ENDPOINT || '',
      deployment: env.REALTIME_DEPLOYMENT || 'gpt-realtime-1.5',
    },
    speech: {
      // Entra auth for Speech uses "aad#<resourceId>#<token>" with the region (resource has local auth disabled).
      resourceId: env.SPEECH_RESOURCE_ID || '',
      region: env.SPEECH_REGION || 'swedencentral',
      language: env.SPEECH_LANGUAGE || 'en-US',
      silenceTimeoutMs: num(env.SPEECH_SILENCE_MS, 800),
      maxPhraseMs: num(env.SPEECH_MAX_PHRASE_MS, 20000),
    },
    acs: {
      endpoint: env.ACS_ENDPOINT || '',
    },
    sharepoint: {
      tenantId: env.SP_TENANT_ID || '',
      clientId: env.SP_CLIENT_ID || '',
      clientSecret: env.SP_CLIENT_SECRET || '',
      driveId: env.SP_DRIVE_ID || '',
      rootFolder: env.SP_ROOT_FOLDER || 'AI App Architecture',
    },
    meeting: {
      link: env.TEAMS_MEETING_LINK || '',
      title: env.MEETING_TITLE || 'AI application architecture forum',
    },
    // Background-noise handling (see src/noise.js and client/agent.js).
    noise: {
      gate: env.NOISE_GATE || 'speakers', // 'speakers' | 'off'
      preRollMs: num(env.NOISE_PREROLL_MS, 500),
      hangoverMs: num(env.NOISE_HANGOVER_MS, 800),
      highpassHz: num(env.NOISE_HIGHPASS_HZ, 120),
      minConfidence: num(env.NOISE_MIN_CONFIDENCE, 0.4),
      shortConfidence: num(env.NOISE_SHORT_CONFIDENCE, 0.55),
      dropUnattributed: env.NOISE_DROP_UNATTRIBUTED !== 'false',
    },
    behavior: {
      listenerPersona: env.LISTENER_PERSONA || 'atlas',
      transcriptWindowSeconds: num(env.TRANSCRIPT_WINDOW_SECONDS, 240),
      bargeInMs: num(env.BARGE_IN_MS, 900),
      turnPauseMs: num(env.TURN_PAUSE_MS, 400),
      incompletePauseMs: num(env.INCOMPLETE_PAUSE_MS, 2000),
      addressWaitMs: num(env.ADDRESS_WAIT_MS, 2500),
      captureDebounceMs: num(env.CAPTURE_DEBOUNCE_MS, 3500),
      captureMaxWaitMs: num(env.CAPTURE_MAX_WAIT_MS, 20000),
      maxReviewRounds: num(env.MAX_REVIEW_ROUNDS, 3),
      // Chapter drafts / revisions running at once (bounded to stay within the model's token rate).
      maxParallelDrafts: num(env.MAX_PARALLEL_DRAFTS, 2),
      // Raised hands: an agent that needs a point clarified raises its Teams hand instead of speaking.
      maxPendingClarifications: num(env.MAX_PENDING_CLARIFICATIONS, 3),
      maxClarificationsPerQuestion: num(env.MAX_CLARIFICATIONS_PER_QUESTION, 2),
      // "Yes, go ahead." without a name gives the floor when exactly one agent has its hand up.
      handConsentWithoutName: env.HAND_CONSENT_WITHOUT_NAME !== 'false',
    },
  };
}
