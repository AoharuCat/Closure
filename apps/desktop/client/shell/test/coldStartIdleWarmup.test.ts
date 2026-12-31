import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { createColdStartIdleController } from '../main/bootstrap/coldStartIdleTasks';
import type { MainFeatureRegistry } from '../main/bootstrap/lazyFeatureRegistry';

const EXPECTED_WARMUP_ORDER = [
  'character-graph',
  'world-and-sim',
  'visual-studio',
  'workspace-aux',
  'chapter-chain-and-lint',
  'materials-and-inbox',
];

describe('coldStartIdleTasks interactive module warmup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeController(overrides?: {
    isQuitting?: () => boolean;
    isAborted?: () => boolean;
    activate?: (id: string) => Promise<void>;
    mainWindow?: BrowserWindow | null;
  }) {
    const activated: string[] = [];
    const warnings: unknown[] = [];
    const activate =
      overrides?.activate ??
      vi.fn(async (id: string) => {
        activated.push(id);
      });
    const featureRegistry = {
      activate,
    } as unknown as MainFeatureRegistry;
    const controller = createColdStartIdleController({
      getLogger: () => ({
        info: vi.fn(),
        warn: (...args: unknown[]) => warnings.push(args),
      }),
      getUserDataPath: () => 'C:\\nonexistent-cold-start-test-dir',
      readUsageRetentionDays: () => 30,
      getMainWindow: () => overrides?.mainWindow ?? null,
      isQuitting: overrides?.isQuitting ?? (() => false),
      isAborted: overrides?.isAborted ?? (() => false),
      ensureMineruStartup: vi.fn(),
      featureRegistry,
    });
    return { controller, activated, warnings, activate };
  }

  it('warms the 6 interactive lazy feature modules sequentially spaced by 150ms after idle delay', async () => {
    const { controller, activated } = makeController();
    controller.scheduleIdleAfterWindowTasks();

    await vi.advanceTimersByTimeAsync(2_999);
    expect(activated).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(activated).toEqual([]);

    for (let i = 0; i < EXPECTED_WARMUP_ORDER.length; i += 1) {
      await vi.advanceTimersByTimeAsync(150);
      expect(activated).toEqual(EXPECTED_WARMUP_ORDER.slice(0, i + 1));
    }

    controller.cancel();
  });

  it('continues warming remaining modules if one fails and deterministically halts on cancel mid-flight', async () => {
    const activated: string[] = [];
    let releaseInFlight!: () => void;
    const { controller, warnings } = makeController({
      activate: (id) => {
        activated.push(id);
        if (id === 'world-and-sim') return Promise.reject(new Error('simulated-warmup-error'));
        if (id === 'visual-studio') {
          return new Promise<void>((resolve) => {
            releaseInFlight = resolve;
          });
        }
        return Promise.resolve();
      },
    });
    controller.scheduleIdleAfterWindowTasks();

    await vi.advanceTimersByTimeAsync(3_000 + 150 * 3);
    expect(activated).toEqual(['character-graph', 'world-and-sim', 'visual-studio']);
    expect(warnings.length).toBeGreaterThanOrEqual(1);

    // Cancel while visual-studio activation is still in flight (with isQuitting/isAborted false).
    controller.cancel();
    releaseInFlight();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(activated).toEqual(['character-graph', 'world-and-sim', 'visual-studio']);
  });

  it('detaches did-finish-load listener on cancel so late window load never arms warmup', async () => {
    const webContents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isLoading: () => true,
    });
    const removeSpy = vi.spyOn(webContents, 'removeListener');
    const win = { isDestroyed: () => false, webContents } as unknown as BrowserWindow;
    const { controller, activated } = makeController({ mainWindow: win });

    controller.scheduleIdleAfterWindowTasks();
    expect(webContents.listenerCount('did-finish-load')).toBe(1);

    controller.cancel();
    expect(removeSpy).toHaveBeenCalledWith('did-finish-load', expect.any(Function));
    expect(webContents.listenerCount('did-finish-load')).toBe(0);

    webContents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(activated).toEqual([]);
  });
});
