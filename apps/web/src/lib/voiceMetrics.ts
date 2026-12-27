// In-memory Voice Intelligence latency & conversational diagnostics tracker.
// Stores ONLY numeric timing metrics — never stores raw audio or user PII.

export interface TurnLatencySample {
  turnSeq: number;
  endOfSpeechToTranscribeStartMs: number | null;
  transcriptionMs: number | null;
  chatProcessingMs: number | null;
  mcpToolExecutionMs: number | null;
  responseToTtsDelayMs: number | null;
  totalResponseLatencyMs: number | null;
  interruptionLatencyMs: number | null;
}

export interface LatencySummary {
  sampleCount: number;
  meanTotalMs: number | null;
  p50TotalMs: number | null;
  p95TotalMs: number | null;
  meanTranscriptionMs: number | null;
  meanChatMs: number | null;
  meanMcpToolMs: number | null;
  meanInterruptionMs: number | null;
  lastTurn: TurnLatencySample | null;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function mean(values: number[]): number | null {
  if (!values.length) return null;
  return Math.round(values.reduce((acc, v) => acc + v, 0) / values.length);
}

export class VoiceMetricsTracker {
  private samples: TurnLatencySample[] = [];
  private interruptionSamples: number[] = [];
  private turnSeq = 0;

  private eosAt: number | null = null;
  private transcribeStartAt: number | null = null;
  private transcribeEndAt: number | null = null;
  private chatStartAt: number | null = null;
  private chatEndAt: number | null = null;
  private mcpToolMs = 0;
  private currentSample: TurnLatencySample | null = null;

  constructor(private readonly maxSamples = 50) {}

  markEndOfSpeech(now = Date.now()): void {
    this.eosAt = now;
    this.transcribeStartAt = null;
    this.transcribeEndAt = null;
    this.chatStartAt = null;
    this.chatEndAt = null;
    this.mcpToolMs = 0;
    this.currentSample = {
      turnSeq: ++this.turnSeq,
      endOfSpeechToTranscribeStartMs: null,
      transcriptionMs: null,
      chatProcessingMs: null,
      mcpToolExecutionMs: null,
      responseToTtsDelayMs: null,
      totalResponseLatencyMs: null,
      interruptionLatencyMs: null,
    };
  }

  markTranscribeStart(now = Date.now()): void {
    if (!this.currentSample) this.markEndOfSpeech(now);
    this.transcribeStartAt = now;
    if (this.currentSample && this.eosAt !== null) {
      this.currentSample.endOfSpeechToTranscribeStartMs = Math.max(0, Math.round(now - this.eosAt));
    }
  }

  markTranscribeEnd(now = Date.now()): void {
    this.transcribeEndAt = now;
    if (this.currentSample && this.transcribeStartAt !== null) {
      this.currentSample.transcriptionMs = Math.max(0, Math.round(now - this.transcribeStartAt));
    }
  }

  markChatStart(now = Date.now()): void {
    if (!this.currentSample) this.markEndOfSpeech(now);
    this.chatStartAt = now;
    this.mcpToolMs = 0;
  }

  recordToolDuration(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) {
      this.mcpToolMs += ms;
      if (this.currentSample) {
        this.currentSample.mcpToolExecutionMs = Math.round(this.mcpToolMs);
      }
    }
  }

  markChatEnd(now = Date.now()): void {
    this.chatEndAt = now;
    if (this.currentSample && this.chatStartAt !== null) {
      this.currentSample.chatProcessingMs = Math.max(0, Math.round(now - this.chatStartAt));
      if (this.mcpToolMs > 0) {
        this.currentSample.mcpToolExecutionMs = Math.round(this.mcpToolMs);
      }
    }
  }

  markTtsStart(now = Date.now()): void {
    if (!this.currentSample) return;
    if (this.chatEndAt !== null) {
      this.currentSample.responseToTtsDelayMs = Math.max(0, Math.round(now - this.chatEndAt));
    }
    if (this.eosAt !== null) {
      this.currentSample.totalResponseLatencyMs = Math.max(0, Math.round(now - this.eosAt));
    }
    this.commitCurrent();
  }

  commitWithoutTts(now = Date.now()): void {
    if (!this.currentSample) return;
    if (this.eosAt !== null && this.currentSample.totalResponseLatencyMs === null) {
      this.currentSample.totalResponseLatencyMs = Math.max(0, Math.round(now - this.eosAt));
    }
    this.commitCurrent();
  }

  recordInterruption(durationMs: number): void {
    const clean = Math.max(0, Math.round(durationMs));
    this.interruptionSamples.push(clean);
    if (this.interruptionSamples.length > this.maxSamples) {
      this.interruptionSamples.shift();
    }
    if (this.currentSample) {
      this.currentSample.interruptionLatencyMs = clean;
    }
  }

  private commitCurrent(): void {
    if (!this.currentSample) return;
    this.samples.push(this.currentSample);
    if (this.samples.length > this.maxSamples) this.samples.shift();
    this.currentSample = null;
  }

  getSamples(): readonly TurnLatencySample[] {
    return this.samples;
  }

  getSummary(): LatencySummary {
    const totals = this.samples.map((s) => s.totalResponseLatencyMs).filter((v): v is number => v !== null);
    const trans = this.samples.map((s) => s.transcriptionMs).filter((v): v is number => v !== null);
    const chats = this.samples.map((s) => s.chatProcessingMs).filter((v): v is number => v !== null);
    const tools = this.samples.map((s) => s.mcpToolExecutionMs).filter((v): v is number => v !== null);
    return {
      sampleCount: this.samples.length,
      meanTotalMs: mean(totals),
      p50TotalMs: percentile(totals, 50),
      p95TotalMs: percentile(totals, 95),
      meanTranscriptionMs: mean(trans),
      meanChatMs: mean(chats),
      meanMcpToolMs: mean(tools),
      meanInterruptionMs: mean(this.interruptionSamples),
      lastTurn: this.samples.at(-1) ?? this.currentSample,
    };
  }

  reset(): void {
    this.samples = [];
    this.interruptionSamples = [];
    this.currentSample = null;
    this.eosAt = null;
    this.transcribeStartAt = null;
    this.transcribeEndAt = null;
    this.chatStartAt = null;
    this.chatEndAt = null;
    this.mcpToolMs = 0;
  }
}
