import { EventEmitter } from 'node:events';
import sdk from 'microsoft-cognitiveservices-speech-sdk';
import { DefaultAzureCredential } from '@azure/identity';
import { confidenceOf } from './noise.js';

const BYTES_PER_MS = 32; // 16 kHz, 16-bit mono

/**
 * Continuous Azure Speech recognition over a push stream of PCM16 16 kHz mono audio (the
 * gated meeting audio captured by the listener persona). Emits 'utterance' with wall-clock
 * start/end and the recognition confidence so noise can be filtered and speech attributed.
 * Adapted from ea-demo/src/speech.js.
 */
export class SpeechTranscriber extends EventEmitter {
  constructor(config, { credential = new DefaultAzureCredential(), phrases = [], now = Date.now } = {}) {
    super();
    this.config = config;
    this.credential = credential;
    this.phrases = phrases;
    this.now = now;
    this.recognizer = null;
    this.stream = null;
    this.bytesWritten = 0;
    this.streamStartedAt = null;
  }

  async authorizationToken() {
    const { token } = await this.credential.getToken('https://cognitiveservices.azure.com/.default');
    return `aad#${this.config.resourceId}#${token}`;
  }

  async start() {
    this.bytesWritten = 0;
    this.streamStartedAt = null;
    const format = sdk.AudioStreamFormat.getWaveFormatPCM(16000, 16, 1);
    this.stream = sdk.AudioInputStream.createPushStream(format);
    const speechConfig = sdk.SpeechConfig.fromAuthorizationToken(await this.authorizationToken(), this.config.region);
    speechConfig.speechRecognitionLanguage = this.config.language;
    // Detailed results carry a confidence score used to drop noise-induced fragments.
    speechConfig.outputFormat = sdk.OutputFormat.Detailed;
    speechConfig.setProperty(sdk.PropertyId.Speech_SegmentationSilenceTimeoutMs, String(this.config.silenceTimeoutMs ?? 800));
    // Constant crowd noise can keep a phrase from ever ending on silence; cap phrase length.
    speechConfig.setProperty(sdk.PropertyId.Speech_SegmentationStrategy, 'Time');
    speechConfig.setProperty(sdk.PropertyId.Speech_SegmentationMaximumTimeMs, String(this.config.maxPhraseMs ?? 20000));
    this.recognizer = new sdk.SpeechRecognizer(speechConfig, sdk.AudioConfig.fromStreamInput(this.stream));
    this.refreshTimer = setInterval(async () => {
      try {
        if (this.recognizer) this.recognizer.authorizationToken = await this.authorizationToken();
      } catch (error) {
        this.emit('error', error);
      }
    }, 30 * 60 * 1000);
    this.refreshTimer.unref();
    const phraseList = sdk.PhraseListGrammar.fromRecognizer(this.recognizer);
    for (const phrase of new Set(this.phrases)) phraseList.addPhrase(phrase);

    this.recognizer.recognizing = (_s, e) => this.emit('partial', e.result.text);
    this.recognizer.recognized = (_s, e) => {
      if (e.result.reason !== sdk.ResultReason.RecognizedSpeech || !e.result.text) return;
      const offsetMs = e.result.offset / 10000;
      const durationMs = e.result.duration / 10000;
      const base = this.streamStartedAt ?? this.now();
      this.emit('utterance', {
        text: e.result.text,
        confidence: confidenceOf(e.result.json),
        start: base + offsetMs,
        end: base + offsetMs + durationMs,
      });
    };
    this.recognizer.canceled = (_s, e) => {
      if (e.reason === sdk.CancellationReason.Error) this.emit('error', new Error(`Speech canceled: ${e.errorDetails}`));
    };
    await new Promise((resolve, reject) => this.recognizer.startContinuousRecognitionAsync(resolve, reject));
  }

  /** @param {Buffer} pcm PCM16 16 kHz mono */
  write(pcm) {
    if (!this.stream) return;
    if (this.streamStartedAt === null) this.streamStartedAt = this.now();
    // Re-anchor if the audio timeline drifted from wall-clock (the page paused, or more audio
    // arrived than real time), so speaker attribution stays aligned.
    const expected = this.streamStartedAt + this.bytesWritten / BYTES_PER_MS;
    if (Math.abs(this.now() - expected) > 2000) this.streamStartedAt = this.now() - this.bytesWritten / BYTES_PER_MS;
    this.bytesWritten += pcm.length;
    this.stream.write(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
  }

  async stop() {
    clearInterval(this.refreshTimer);
    if (!this.recognizer) return;
    const { recognizer, stream } = this;
    this.recognizer = null;
    this.stream = null;
    await new Promise((resolve) => recognizer.stopContinuousRecognitionAsync(resolve, resolve));
    stream?.close();
    recognizer.close();
  }
}
