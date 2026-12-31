export interface DownloadSpeedTrackerOptions {
  readonly windowMs?: number;
  readonly throttleMs?: number;
  readonly emaAlpha?: number;
  readonly now?: () => number;
}

export interface DownloadSpeedUpdate {
  readonly speedBytesPerSec: number | null;
  readonly shouldNotify: boolean;
}

interface ByteSample {
  readonly at: number;
  readonly bytes: number;
}

/**
 * Computes real-time download throughput from newly transferred byte deltas
 * (excluding resumed on-disk bytes) via sliding window + EMA, and gates
 * progress listener notifications to `throttleMs` (first packet emits immediately).
 */
export class DownloadSpeedTracker {
  private readonly windowMs: number;
  private readonly throttleMs: number;
  private readonly emaAlpha: number;
  private readonly now: () => number;
  private readonly samples: ByteSample[] = [];
  private startedAt: number | null = null;
  private windowBytes = 0;
  private emaSpeed: number | null = null;
  private lastEmitAt: number | null = null;

  constructor(options: DownloadSpeedTrackerOptions = {}) {
    this.windowMs = options.windowMs ?? 2000;
    this.throttleMs = options.throttleMs ?? 100;
    this.emaAlpha = options.emaAlpha ?? 0.35;
    this.now = options.now ?? (() => Date.now());
  }

  begin(now = this.now()): void {
    this.reset();
    this.startedAt = now;
  }

  reset(): void {
    this.samples.length = 0;
    this.startedAt = null;
    this.windowBytes = 0;
    this.emaSpeed = null;
    this.lastEmitAt = null;
  }

  record(deltaBytes: number, now = this.now()): DownloadSpeedUpdate {
    if (deltaBytes <= 0) {
      return {
        speedBytesPerSec: this.emaSpeed === null ? null : Math.round(this.emaSpeed),
        shouldNotify: false,
      };
    }
    if (this.startedAt === null) this.startedAt = now;
    this.samples.push({ at: now, bytes: deltaBytes });
    this.windowBytes += deltaBytes;
    const cutoff = now - this.windowMs;
    while (this.samples.length > 0 && this.samples[0]!.at < cutoff) {
      this.windowBytes -= this.samples.shift()!.bytes;
    }
    const elapsedMs = now - Math.max(this.startedAt, cutoff);
    if (elapsedMs > 0 && this.windowBytes > 0) {
      const windowSpeed = (this.windowBytes * 1000) / elapsedMs;
      this.emaSpeed =
        this.emaSpeed === null
          ? windowSpeed
          : this.emaAlpha * windowSpeed + (1 - this.emaAlpha) * this.emaSpeed;
    }
    const shouldNotify =
      this.lastEmitAt === null || now - this.lastEmitAt >= this.throttleMs || now < this.lastEmitAt;
    if (shouldNotify) this.lastEmitAt = now;
    return {
      speedBytesPerSec: this.emaSpeed === null ? null : Math.round(this.emaSpeed),
      shouldNotify,
    };
  }
}
