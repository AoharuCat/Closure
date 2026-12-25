import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const roots: string[] = [];
const oldDir = process.env.CLOSURE_LOG_DIR;
afterEach(async () => {
  const logger = await import('@closure/shell-core/logger');
  await logger.closeDesktopLogs();
  if (oldDir === undefined) delete process.env.CLOSURE_LOG_DIR;
  else process.env.CLOSURE_LOG_DIR = oldDir;
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe('production Pino wiring', () => {
  it('routes real child bindings, raw Error/message and content through the safe rotating sink', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-logger-integration-'));
    roots.push(root);
    process.env.CLOSURE_LOG_DIR = root;
    vi.resetModules();
    const { getLogger, flushDesktopLogs, closeDesktopLogs } = await import(
      '@closure/shell-core/logger'
    );
    const secret = 'RAW_ERROR_CONTENT_SENTINEL';
    const logger = getLogger().child({
      source: 'renderer',
      projectPath: `C:/Users/private/${secret}`,
      message: secret,
    });
    logger.error({ err: new Error(secret), errorMessage: secret, payload: secret }, secret);
    await flushDesktopLogs();
    const status = await closeDesktopLogs();
    expect(status?.healthy).toBe(true);
    expect(status?.closed).toBe(true);
    const text = readdirSync(root)
      .map((name) => readFileSync(path.join(root, name), 'utf8'))
      .join('');
    expect(text).not.toContain(secret);
    expect(text).not.toContain('C:/Users');
    expect(text).toContain('renderer');
    expect(text).toContain('[content omitted]');
  });
  it('surfaces failed log storage without throwing through a business log call', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-logger-failed-'));
    roots.push(root);
    const target = path.join(root, 'not-a-directory');
    writeFileSync(target, 'synthetic');
    process.env.CLOSURE_LOG_DIR = target;
    vi.resetModules();
    const { getLogger, flushDesktopLogs, getDesktopLogStatus } = await import(
      '@closure/shell-core/logger'
    );
    expect(() => getLogger().info('desktop main starting')).not.toThrow();
    await flushDesktopLogs();
    expect(getDesktopLogStatus()).toMatchObject({ healthy: false, droppedRecords: 1 });
    expect(JSON.stringify(getDesktopLogStatus())).not.toContain(root);
  });
  it('automatically scrubs non-sk- secrets revealed through StrictSecretVault / secretRevealBus (CR-waves-acd-8)', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-logger-vault-scrub-'));
    roots.push(root);
    process.env.CLOSURE_LOG_DIR = root;
    vi.resetModules();
    const { getLogger, flushDesktopLogs, closeDesktopLogs } = await import(
      '@closure/shell-core/logger'
    );
    const { notifySecretRevealed } = await import('@closure/shell-core/security/secretRevealBus');

    const novelAiSecret = 'pst-opaque-novelai-token-99887766';
    const codexRefreshSecret = 'rt-opaque-codex-refresh-55443322';
    notifySecretRevealed(novelAiSecret);
    notifySecretRevealed(JSON.stringify({ tokens: { refresh_token: codexRefreshSecret } }));

    getLogger().warn(
      {
        upstreamDetail: `rejected credential ${novelAiSecret} and ${codexRefreshSecret}`,
        encodedDetail: `q=${encodeURIComponent(novelAiSecret)}`,
      },
      'desktop main starting',
    );
    await flushDesktopLogs();
    const status = await closeDesktopLogs();
    expect(status?.healthy).toBe(true);
    const text = readdirSync(root)
      .map((name) => readFileSync(path.join(root, name), 'utf8'))
      .join('');
    expect(text).not.toContain(novelAiSecret);
    expect(text).not.toContain(codexRefreshSecret);
    expect(text).toContain('[redacted]');
  });

  it('logs unhandledRejection via { err } preserving error type and <app> stack frames instead of omitting reason', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-logger-rejection-'));
    roots.push(root);
    process.env.CLOSURE_LOG_DIR = root;
    vi.resetModules();

    const listeners: Array<(reason: unknown) => void> = [];
    const onSpy = vi.spyOn(process, 'on').mockImplementation(((
      event: string,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === 'unhandledRejection') {
        listeners.push(listener as (reason: unknown) => void);
      }
      return process;
    }) as typeof process.on);

    try {
      const {
        installGlobalErrorHandlers,
        flushDesktopLogs,
        closeDesktopLogs,
        readRecentSafeLogRecords,
      } = await import('@closure/shell-core/logger');
      installGlobalErrorHandlers();
      expect(listeners).toHaveLength(1);

      const secret = 'REJECTION_SECRET_SENTINEL';
      const appFile = path.resolve(__dirname, '../main/observability/runtime.ts');
      const err = new TypeError(secret);
      err.stack = `TypeError: ${secret}\n    at boom (${appFile}:42:9)\n    at user (C:/Users/private/${secret}.js:1:1)`;
      listeners[0]!(err);
      listeners[0]!(secret);

      await flushDesktopLogs();
      const status = await closeDesktopLogs();
      expect(status?.healthy).toBe(true);

      const text = readdirSync(root)
        .map((name) => readFileSync(path.join(root, name), 'utf8'))
        .join('');
      expect(text).not.toContain(secret);
      expect(text).not.toContain('C:/Users/private');

      const rows = text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        msg: 'unhandledRejection',
        err: {
          type: 'TypeError',
          message: '[content omitted]',
          stack: ['at <app>/observability/runtime.ts:42:9'],
        },
      });
      expect(rows[0]).not.toHaveProperty('reason');
      expect(rows[1]).toMatchObject({
        msg: 'unhandledRejection',
        err: {
          type: 'Error',
          message: '[content omitted]',
        },
      });
      expect(rows[1]).not.toHaveProperty('reason');

      const recent = readRecentSafeLogRecords();
      expect(recent[0]).toMatchObject({
        event: 'unhandledRejection',
        level: 'fatal',
        error: {
          type: 'TypeError',
          frames: [{ file: 'main/observability/runtime.ts', line: 42, column: 9 }],
        },
      });
    } finally {
      onSpy.mockRestore();
    }
  });
});
