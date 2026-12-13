import { create } from 'zustand';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ObservabilitySnapshot } from '@closure/shared-contracts';
import {
  createObservabilitySlice,
  type ObservabilitySlice,
} from '../src/shared/store/observabilitySlice';

const snapshot: ObservabilitySnapshot = {
  preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 0 },
  policyVersion: 1,
  noticeRequired: true,
  connection: 'unconfigured',
  incidents: [],
  uploads: [],
  stagedAttachments: [],
  localFault: null,
};
afterEach(() => {
  delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
});
describe('machine observability slice', () => {
  it('shares an idempotent subscription, ignores stale reads, and preserves machine state on unsubscribe', async () => {
    let resolve!: (snapshot: ObservabilitySnapshot) => void,
      listener!: (snapshot: ObservabilitySnapshot) => void;
    const unsubscribe = vi.fn(),
      onChanged = vi.fn((fn) => {
        listener = fn;
        return unsubscribe;
      });
    Object.assign(window, {
      closureDesktop: {
        observability: {
          read: () =>
            new Promise<ObservabilitySnapshot>((ready) => {
              resolve = ready;
            }),
          onChanged,
          command: vi.fn(),
        },
      },
    });
    const store = create<ObservabilitySlice>()(createObservabilitySlice);
    const off1 = store.getState().initObservability(),
      off2 = store.getState().initObservability();
    expect(onChanged).toHaveBeenCalledTimes(1);
    const current = { ...snapshot, preferences: { ...snapshot.preferences, basicEnabled: false } };
    listener(current);
    resolve(snapshot);
    await vi.waitFor(() => expect(store.getState().observabilityLoading).toBe(false));
    expect(store.getState().observabilitySnapshot?.preferences.basicEnabled).toBe(false);
    off1();
    off1();
    expect(unsubscribe).not.toHaveBeenCalled();
    off2();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(store.getState().observabilitySnapshot).toBe(current);
  });
  it('returns fixed failure on unavailable IPC and owns report dialog state without raw errors', async () => {
    Object.assign(window, {
      closureDesktop: {
        observability: { command: vi.fn().mockRejectedValue(new Error('SECRET_SENTINEL')) },
      },
    });
    const store = create<ObservabilitySlice>()(createObservabilitySlice);
    await expect(
      store.getState().runObservabilityCommand({ type: 'disable-all-uploads' }),
    ).resolves.toEqual({ ok: false, error: 'unavailable' });
    expect(store.getState().observabilityError).toBe('unavailable');
    store.getState().openDiagnosticReport('synthetic-incident');
    expect(store.getState().reportIncidentId).toBe('synthetic-incident');
    store.getState().closeDiagnosticReport();
    expect(store.getState().reportDialogOpen).toBe(false);
    expect(JSON.stringify(store.getState())).not.toContain('SECRET_SENTINEL');
  });

  it('ignores benign Chromium ResizeObserver loop ErrorEvents and rejections without recording renderer_error', () => {
    const command = vi.fn().mockResolvedValue({ ok: true, snapshot });
    const writeLog = vi.fn().mockResolvedValue(undefined);
    Object.assign(window, {
      closureDesktop: {
        observability: {
          read: vi.fn().mockResolvedValue(snapshot),
          onChanged: vi.fn(() => () => {}),
          command,
          writeLog,
        },
      },
    });
    const store = create<ObservabilitySlice>()(createObservabilitySlice);
    const off = store.getState().initObservability();
    try {
      window.dispatchEvent(
        new ErrorEvent('error', {
          message: 'ResizeObserver loop completed with undelivered notifications.',
          filename: 'http://localhost:5173/src/widgets/layout/WorkspaceLayout.tsx',
          lineno: 1,
          colno: 1,
        }),
      );
      window.dispatchEvent(
        new ErrorEvent('error', {
          message: 'Uncaught Error: ResizeObserver loop limit exceeded',
        }),
      );
      window.dispatchEvent(
        new ErrorEvent('error', {
          message: '',
          error: new Error('ResizeObserver loop completed with undelivered notifications.'),
        }),
      );
      window.dispatchEvent(
        Object.assign(new Event('unhandledrejection'), {
          reason: new Error('ResizeObserver loop limit exceeded'),
        }),
      );

      expect(command).not.toHaveBeenCalled();
      expect(writeLog).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('records renderer_error for synthetic Event("error") and real ErrorEvents while logging sanitized local diagnostics', () => {
    const command = vi.fn().mockResolvedValue({ ok: true, snapshot });
    const writeLog = vi.fn().mockResolvedValue(undefined);
    Object.assign(window, {
      closureDesktop: {
        observability: {
          read: vi.fn().mockResolvedValue(snapshot),
          onChanged: vi.fn(() => () => {}),
          command,
          writeLog,
        },
      },
    });
    const store = create<ObservabilitySlice>()(createObservabilitySlice);
    const off = store.getState().initObservability();
    try {
      // 1) Synthetic plain Event('error') still records renderer_error without calling writeLog
      window.dispatchEvent(new Event('error'));
      expect(command).toHaveBeenCalledTimes(1);
      expect(command).toHaveBeenLastCalledWith({
        type: 'capture',
        code: 'renderer_error',
        source: 'renderer',
        severity: 'error',
        outcome: 'unknown',
      });
      expect(writeLog).not.toHaveBeenCalled();

      // 2) Real ErrorEvent records zero-PII renderer_error AND logs sanitized local coordinates
      window.dispatchEvent(
        new ErrorEvent('error', {
          message: 'Uncaught TypeError: SECRET_SENTINEL',
          filename:
            'http://localhost:5173/src/features/editor/WritingPage.tsx?token=SECRET_SENTINEL#L42',
          lineno: 42,
          colno: 17,
          error: new TypeError('SECRET_SENTINEL'),
        }),
      );
      expect(command).toHaveBeenCalledTimes(2);
      expect(command).toHaveBeenLastCalledWith({
        type: 'capture',
        code: 'renderer_error',
        source: 'renderer',
        severity: 'error',
        outcome: 'unknown',
      });
      expect(writeLog).toHaveBeenCalledTimes(1);
      expect(writeLog).toHaveBeenLastCalledWith({
        level: 'error',
        message: 'Unhandled renderer error',
        meta: {
          filename: 'src/features/editor/WritingPage.tsx',
          lineno: 42,
          colno: 17,
          name: 'TypeError',
        },
      });

      // 3) Local file URL outside packaged dist/renderer strips user directories to basename only
      window.dispatchEvent(
        new ErrorEvent('error', {
          message: 'Uncaught ReferenceError: SECRET_SENTINEL is not defined',
          filename:
            'file:///C:/Users/PrivateAuthor/SecretNovel/src/privateDir/plugin.js?key=SECRET_SENTINEL',
          lineno: 9,
          colno: 3,
        }),
      );
      expect(command).toHaveBeenCalledTimes(3);
      expect(writeLog).toHaveBeenCalledTimes(2);
      expect(writeLog).toHaveBeenLastCalledWith({
        level: 'error',
        message: 'Unhandled renderer error',
        meta: {
          filename: 'plugin.js',
          lineno: 9,
          colno: 3,
          name: 'ReferenceError',
        },
      });

      // 4) Real unhandledrejection still records unhandled_rejection
      window.dispatchEvent(
        Object.assign(new Event('unhandledrejection'), {
          reason: new Error('SECRET_SENTINEL'),
        }),
      );
      expect(command).toHaveBeenCalledTimes(4);
      expect(command).toHaveBeenLastCalledWith({
        type: 'capture',
        code: 'unhandled_rejection',
        source: 'renderer',
        severity: 'error',
        outcome: 'unknown',
      });

      expect(JSON.stringify(command.mock.calls)).not.toContain('SECRET_SENTINEL');
      expect(JSON.stringify(writeLog.mock.calls)).not.toContain('SECRET_SENTINEL');
      expect(JSON.stringify(writeLog.mock.calls)).not.toContain('PrivateAuthor');
      expect(JSON.stringify(writeLog.mock.calls)).not.toContain('SecretNovel');
      expect(JSON.stringify(writeLog.mock.calls)).not.toContain('privateDir');
    } finally {
      off();
    }
  });

  it('never throws when writeLog is absent, throws synchronously, or rejects asynchronously', async () => {
    const command = vi.fn().mockResolvedValue({ ok: true, snapshot });
    let writeLogMode: 'absent' | 'sync-throw' | 'async-reject' = 'absent';
    Object.assign(window, {
      closureDesktop: {
        observability: {
          read: vi.fn().mockResolvedValue(snapshot),
          onChanged: vi.fn(() => () => {}),
          command,
          get writeLog() {
            if (writeLogMode === 'absent') return undefined;
            if (writeLogMode === 'sync-throw') {
              return () => {
                throw new Error('sync writeLog failure');
              };
            }
            return () => Promise.reject(new Error('async writeLog failure'));
          },
        },
      },
    });

    const store = create<ObservabilitySlice>()(createObservabilitySlice);
    const off = store.getState().initObservability();
    try {
      for (const mode of ['absent', 'sync-throw', 'async-reject'] as const) {
        writeLogMode = mode;
        expect(() =>
          window.dispatchEvent(
            new ErrorEvent('error', {
              message: 'Genuine crash',
              error: new Error('Genuine crash'),
            }),
          ),
        ).not.toThrow();
      }
      await Promise.resolve();
      expect(command).toHaveBeenCalledTimes(3);
      expect(command.mock.calls.every(([arg]) => arg.code === 'renderer_error')).toBe(true);
    } finally {
      off();
    }
  });
});
