import { describe, expect, it } from 'vitest';
import { DownloadSpeedTracker } from '@closure/shell-core/tools/downloadSpeedTracker';

describe('DownloadSpeedTracker', () => {
  it('computes sliding-window EMA speed strictly from newly received byte deltas and throttles listener pushes to 100ms', () => {
    let now = 1_000;
    const tracker = new DownloadSpeedTracker({
      now: () => now,
      windowMs: 2_000,
      throttleMs: 100,
      emaAlpha: 0.5,
    });

    tracker.begin();

    // First packet at t=1100 (100ms elapsed, 1000 bytes -> 10,000 B/s) emits immediately.
    now = 1_100;
    const first = tracker.record(1_000);
    expect(first.shouldNotify).toBe(true);
    expect(first.speedBytesPerSec).toBe(10_000);

    // Second packet 40ms later updates speed synchronously but throttles notification.
    now = 1_140;
    const mid = tracker.record(1_000);
    expect(mid.shouldNotify).toBe(false);
    expect(mid.speedBytesPerSec).toBeGreaterThan(10_000);

    // Packet at >=100ms after last emit triggers notification again.
    now = 1_200;
    const third = tracker.record(1_000);
    expect(third.shouldNotify).toBe(true);
    expect(third.speedBytesPerSec).toBeGreaterThan(0);

    // Reset clears speed and restores immediate first-packet emission for next download.
    tracker.reset();
    now = 5_000;
    tracker.begin();
    now = 5_050;
    const resumed = tracker.record(500);
    expect(resumed.shouldNotify).toBe(true);
    expect(resumed.speedBytesPerSec).toBe(10_000);
  });

  it('prunes samples outside the sliding window and ignores non-positive deltas safely', () => {
    let now = 10_000;
    const tracker = new DownloadSpeedTracker({
      now: () => now,
      windowMs: 2_000,
      throttleMs: 100,
      emaAlpha: 1,
    });
    tracker.begin();

    // Zero-byte chunk never emits or divides by zero.
    expect(tracker.record(0)).toEqual({ speedBytesPerSec: null, shouldNotify: false });

    // Burst at t=10_500 (500ms elapsed, 5000 B -> 10,000 B/s).
    now = 10_500;
    expect(tracker.record(5_000)).toEqual({ speedBytesPerSec: 10_000, shouldNotify: true });

    // After a 3s stall, old 5000 B sample is pruned; 1000 B over 2000ms window -> 500 B/s.
    now = 13_500;
    expect(tracker.record(1_000)).toEqual({ speedBytesPerSec: 500, shouldNotify: true });
  });
});
