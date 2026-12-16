import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

/**
 * Rolling measurements of the control service, served by `GET /api/system/metrics` and read by `npm run perf:snapshot`.
 *
 * Recording only adds numbers to preallocated per-second buckets (and, for timings, a preallocated ring of samples for
 * percentiles), so the hot paths it measures (PTY chunks, broadcasts, saves) allocate nothing for it. The one interval it
 * owns closes a minute of the event-loop delay histogram. `AIWS_CONTROL_METRICS=off` turns all of it off, which is how its
 * own overhead is measured.
 */
export const METRICS_WINDOW_MS = 60_000;
const SECONDS = METRICS_WINDOW_MS / 1000;
/** Timing samples kept for percentiles. Broadcasts, the busiest timed path, run at most 25 times a second (1,500 a window). */
const SAMPLES = 2048;
/** monitorEventLoopDelay's own default; every tick records the full interval, so an idle loop shows about this value. */
const LOOP_RESOLUTION_MS = 10;

export interface CounterSummary { count: number; total: number; perSecond: number }
export interface TimingSummary { count: number; perSecond: number; perMinute: number; avgMs: number; p50Ms: number; p99Ms: number; maxMs: number }
export interface LoopDelaySummary { windowMs: number; resolutionMs: number; samples: number; p50Ms: number; p99Ms: number; maxMs: number; meanMs: number }
export interface PtyCounts { terminals: number; runs: number; total: number }
export interface MetricsReport {
  enabled: boolean; windowMs: number; uptimeMs: number; pid: number;
  memory: { rssBytes: number; heapUsedBytes: number; heapTotalBytes: number; externalBytes: number; arrayBuffersBytes: number };
  ptys: PtyCounts;
  /** Null while the metrics are off. */
  eventLoopDelay: LoopDelaySummary | null;
  broadcasts: TimingSummary; statePatches: TimingSummary; saves: TimingSummary; terminalSaves: TimingSummary; liveSessionScans: TimingSummary; liveSessionDiscovery: TimingSummary;
  /** Windows discovery helper processes started since the service started. */
  liveSessionHelperStarts: number;
  terminalBytes: CounterSummary;
}

const round = (value: number): number => Math.round(value * 1000) / 1000;

/** Counts and sums per second over the last window; a bucket is cleared when its second comes round again. */
class SecondBuckets {
  private readonly seconds = new Float64Array(SECONDS).fill(-1);
  private readonly counts = new Float64Array(SECONDS);
  private readonly sums = new Float64Array(SECONDS);
  private readonly maxima = new Float64Array(SECONDS);
  add(value: number, now: number): void {
    const second = Math.floor(now / 1000), slot = second % SECONDS;
    if (this.seconds[slot] !== second) { this.seconds[slot] = second; this.counts[slot] = 0; this.sums[slot] = 0; this.maxima[slot] = 0; }
    this.counts[slot]!++; this.sums[slot]! += value;
    if (value > this.maxima[slot]!) this.maxima[slot] = value;
  }
  totals(now: number): { count: number; sum: number; max: number } {
    const oldest = Math.floor(now / 1000) - SECONDS;
    let count = 0, sum = 0, max = 0;
    for (let slot = 0; slot < SECONDS; slot++) {
      if (this.seconds[slot]! <= oldest) continue;
      count += this.counts[slot]!; sum += this.sums[slot]!; max = Math.max(max, this.maxima[slot]!);
    }
    return { count, sum, max };
  }
}

/** A rate, such as terminal bytes relayed. */
export class RollingCounter {
  private readonly buckets = new SecondBuckets();
  constructor(private readonly span: (now: number) => number) {}
  add(amount: number, now = Date.now()): void { this.buckets.add(amount, now); }
  summary(now = Date.now()): CounterSummary {
    const { count, sum } = this.buckets.totals(now);
    return { count, total: sum, perSecond: round(sum / this.span(now)) };
  }
}

/** Durations of an operation: how often it ran, its average, median, 99th percentile and maximum. */
export class RollingTimings {
  private readonly buckets = new SecondBuckets();
  private readonly samples = new Float64Array(SAMPLES);
  private readonly times = new Float64Array(SAMPLES).fill(-Infinity);
  private next = 0;
  constructor(private readonly span: (now: number) => number) {}
  record(ms: number, now = Date.now()): void {
    this.buckets.add(ms, now);
    this.samples[this.next] = ms; this.times[this.next] = now; this.next = (this.next + 1) % SAMPLES;
  }
  summary(now = Date.now()): TimingSummary {
    const { count, sum, max } = this.buckets.totals(now), span = this.span(now);
    const oldest = now - METRICS_WINDOW_MS, recent: number[] = [];
    for (let index = 0; index < SAMPLES; index++) if (this.times[index]! > oldest) recent.push(this.samples[index]!);
    recent.sort((a, b) => a - b);
    const percentile = (rank: number): number => recent.length ? recent[Math.min(recent.length - 1, Math.ceil(rank * recent.length) - 1)]! : 0;
    return { count, perSecond: round(count / span), perMinute: round(count * 60 / span), avgMs: round(count ? sum / count : 0), p50Ms: round(percentile(0.5)), p99Ms: round(percentile(0.99)), maxMs: round(max) };
  }
}

export class ServiceMetrics {
  readonly enabled: boolean;
  readonly broadcasts: RollingTimings;
  /** Building a broadcast's patch against the previous one (part of every broadcast while a client listens). */
  readonly statePatches: RollingTimings;
  readonly saves: RollingTimings;
  readonly terminalSaves: RollingTimings;
  /** Full live-session scans, which look for sessions started outside the app. */
  readonly liveSessionScans: RollingTimings;
  /**
   * The native process discovery inside a scan: the Windows helper's answer, or ps, lsof and /proc elsewhere. A scan that
   * AIWS's own processes explain skips it, and so does one the Windows helper refuses while it backs off after failures.
   */
  readonly liveSessionDiscovery: RollingTimings;
  /**
   * Windows discovery helper processes started since the service started: one, unless a helper timed out, exited or sat
   * idle. Helpers that fail before answering are started again only after a backoff (5 s doubling up to 5 minutes).
   */
  liveSessionHelperStarts = 0;
  readonly terminalBytes: RollingCounter;
  private readonly startedAt = Date.now();
  private readonly loop: IntervalHistogram | undefined;
  private readonly rotation: NodeJS.Timeout | undefined;
  private loopSince = this.startedAt;
  private lastMinute: LoopDelaySummary | undefined;

  constructor(enabled = process.env.AIWS_CONTROL_METRICS !== 'off') {
    this.enabled = enabled;
    // Rates divide by the time measured so far (at least a second) until a whole window has passed.
    const span = (now: number): number => Math.max(1000, Math.min(METRICS_WINDOW_MS, now - this.startedAt)) / 1000;
    this.broadcasts = new RollingTimings(span); this.statePatches = new RollingTimings(span); this.saves = new RollingTimings(span);
    this.terminalSaves = new RollingTimings(span); this.liveSessionScans = new RollingTimings(span); this.liveSessionDiscovery = new RollingTimings(span); this.terminalBytes = new RollingCounter(span);
    if (!enabled) return;
    this.loop = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS }); this.loop.enable();
    this.rotation = setInterval(() => { this.lastMinute = this.loopSummary(); this.loop?.reset(); this.loopSince = Date.now(); }, METRICS_WINDOW_MS);
    this.rotation.unref();
  }
  /** What collaborators record into: nothing while the metrics are off, so their hot paths skip even the arguments. */
  get recorder(): ServiceMetrics | undefined { return this.enabled ? this : undefined; }

  report(ptys: Omit<PtyCounts, 'total'>): MetricsReport {
    const now = Date.now(), memory = process.memoryUsage();
    return {
      enabled: this.enabled, windowMs: METRICS_WINDOW_MS, uptimeMs: now - this.startedAt, pid: process.pid,
      memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal, externalBytes: memory.external, arrayBuffersBytes: memory.arrayBuffers },
      ptys: { ...ptys, total: ptys.terminals + ptys.runs },
      // The last whole minute; until one has passed, the time since the service started.
      eventLoopDelay: this.loop ? this.lastMinute ?? this.loopSummary() : null,
      broadcasts: this.broadcasts.summary(now), statePatches: this.statePatches.summary(now), saves: this.saves.summary(now),
      terminalSaves: this.terminalSaves.summary(now), liveSessionScans: this.liveSessionScans.summary(now), liveSessionDiscovery: this.liveSessionDiscovery.summary(now),
      liveSessionHelperStarts: this.liveSessionHelperStarts, terminalBytes: this.terminalBytes.summary(now),
    };
  }
  close(): void { if (this.rotation) clearInterval(this.rotation); this.loop?.disable(); }

  private loopSummary(): LoopDelaySummary {
    const loop = this.loop!, samples = loop.count, ms = (nanoseconds: number): number => samples ? round(nanoseconds / 1e6) : 0;
    return { windowMs: Date.now() - this.loopSince, resolutionMs: LOOP_RESOLUTION_MS, samples, p50Ms: ms(loop.percentile(50)), p99Ms: ms(loop.percentile(99)), maxMs: ms(loop.max), meanMs: ms(loop.mean) };
  }
}
