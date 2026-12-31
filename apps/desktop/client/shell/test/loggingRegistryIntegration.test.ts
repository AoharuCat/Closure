import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const roots: string[] = [];
let closeShellLogs: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await closeShellLogs?.();
  closeShellLogs = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const root of roots.splice(0)) rmBestEffort(root);
});

describe('production log event registry wiring', () => {
  it('qualifies only its actual source code, not user cwd or Node/Electron sibling main paths', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-log-code-roots-'));
    roots.push(root);
    vi.stubEnv('CLOSURE_LOG_DIR', root);
    vi.resetModules();
    const main = await import('@closure/shell-core/logger');
    closeShellLogs = main.closeDesktopLogs;
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const code = fileURLToPath(new URL('../main/logger.ts', import.meta.url));
    const error = new TypeError('PRIVATE_ERROR');
    error.stack = `TypeError: PRIVATE_ERROR\n    at user (${path.join(root, 'main', 'PRIVATE_CWD.js')}:5:2)\n    at system (${path.join(path.dirname(process.execPath), 'main', 'PRIVATE_EXE.js')}:6:2)\n    at app (${code}:12:3)`;
    main.getLogger().error({ err: error }, 'uncaughtException');
    const recent = main.readRecentSafeLogRecords();
    expect(recent[0].error?.frames).toEqual([{ file: 'main/logger.ts', line: 12, column: 3 }]);
    expect(JSON.stringify(recent)).not.toMatch(/PRIVATE|Users|closure-log-code-roots/);
  });

  it('exposes structured recent main logs immediately without reading raw legacy log files', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-safe-log-port-'));
    roots.push(root);
    vi.stubEnv('CLOSURE_LOG_DIR', root);
    vi.resetModules();
    writeFileSync(path.join(root, 'desktop-2020-01-01.log'), 'LEGACY_PRIVATE_LOG_MUST_NOT_UPLOAD');
    const main = await import('@closure/shell-core/logger');
    closeShellLogs = main.closeDesktopLogs;
    const error = new TypeError('PRIVATE_NOVEL_OR_KEY');
    error.stack = `TypeError: PRIVATE_NOVEL_OR_KEY\n    at call (${path.join(process.cwd(), 'main', 'index.ts')}:12:3)`;
    main.getLogger().error({ err: error, prompt: 'PRIVATE_NOVEL_OR_KEY' }, 'uncaughtException');
    const records = main.readRecentSafeLogRecords();
    expect(records).toEqual([
      {
        at: expect.any(String),
        source: 'main',
        level: 'error',
        event: 'uncaughtException',
        error: { type: 'TypeError', frames: [{ file: 'main/index.ts', line: 12, column: 3 }] },
      },
    ]);
    expect(JSON.stringify(records)).not.toMatch(/LEGACY|PRIVATE|prompt|message|stack|Users/);
  });

  it('resolves an existing relative log directory override before constructing the sink', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-log-relative-'));
    roots.push(root);
    vi.stubEnv('CLOSURE_LOG_DIR', path.relative(process.cwd(), root));
    vi.resetModules();
    const main = await import('@closure/shell-core/logger');
    closeShellLogs = main.closeDesktopLogs;
    const resolved = main.getLogsDirPath();
    const foldPath = (value: string) =>
      process.platform === 'win32' ? value.toLowerCase() : value;
    expect(path.isAbsolute(resolved)).toBe(true);
    expect(foldPath(resolved)).toBe(foldPath(path.resolve(root)));
    expect(() => main.getLogger().info('desktop main starting')).not.toThrow();
    expect((await main.closeDesktopLogs())?.healthy).toBe(true);
  });

  it('keeps main generation/tool/storage/start/quit events exact while hiding dynamic content and child secrets', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-log-registry-'));
    roots.push(root);
    vi.stubEnv('CLOSURE_LOG_DIR', root);
    vi.resetModules();
    const main = await import('@closure/shell-core/logger');
    closeShellLogs = main.closeDesktopLogs;
    const logger = main.getLogger();
    const events = [
      'desktop main starting',
      'fallback chain: model failed, switching to next entry',
      'tool:execute',
      'source observer managed-save intake failed',
      'closeDb on quit failed',
      'material reindex: lane unresolvable (project unregistered / malformed row?) - skipping',
    ];
    for (const event of events) logger.info({ durationMs: 12 }, event);
    const secret = 'sk-' + 'synthetic-log-credential-123456789';
    const content = 'UNREGISTERED_PRIVATE_NOVEL_SENTINEL';
    const child = logger.child({
      source: 'renderer',
      apiKey: secret,
      prompt: content,
      projectDir: 'C:\\Users\\Author Name\\Documents\\My Secret Novel',
    });
    child.info(
      {
        body: content,
        detail: `Bearer ${secret}`,
        err: `JSON parse failed: ${content}`,
        error: content,
        line: content,
        note: 'read failed at /Users/Author Name/My Secret Novel/chapter.md',
      },
      'tool:execute',
    );
    child.error({ err: new Error(`${secret} ${content}`) }, `tool:execute ${content}`);
    child.info(content);
    const status = await main.closeDesktopLogs();
    expect(status?.healthy).toBe(true);
    const text = readdirSync(root)
      .map((name) => readFileSync(path.join(root, name), 'utf8'))
      .join('');
    const rows = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { msg: string });
    expect(rows.slice(0, events.length).map((row) => row.msg)).toEqual(events);
    expect(rows.slice(events.length).map((row) => row.msg)).toEqual([
      'tool:execute',
      '[content omitted]',
      '[content omitted]',
    ]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(content);
    for (const fragment of ['Author Name', 'My Secret Novel', 'chapter.md'])
      expect(text).not.toContain(fragment);
    const recent = main.readRecentSafeLogRecords();
    expect(recent.map((record) => record.event)).toEqual([...events, 'tool:execute']);
    expect(recent.at(-1)?.source).toBe('renderer');
    expect(JSON.stringify(recent)).not.toContain(content);
  });

  it('keeps real agent Pino events and packaged app frames without leaking prose, query tokens, or bindings', async () => {
    vi.stubEnv('LOG_LEVEL', 'info');
    vi.resetModules();
    const chunks: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const fakeCwd = path.join(os.tmpdir(), 'arbitrary-user-cwd');
    vi.spyOn(process, 'cwd').mockReturnValue(fakeCwd);
    const { logger } = await import('../../../agent/src/logger');
    const events = [
      'context budget exceeded, triggering compaction',
      'compaction complete',
      'transcript append rejected',
    ];
    for (const event of events) logger.info({ durationMs: 5 }, event);
    const content = 'UNREGISTERED_AGENT_REPLY_SENTINEL';
    const secret = 'sk-' + 'synthetic-agent-credential-123456789';
    const frame = fileURLToPath(new URL('../../../agent/src/runtime/workflow.ts', import.meta.url));
    const error = new TypeError(`${secret} ${content}`);
    error.stack = `TypeError: ${content}\n    at invoke (${frame}:14:2)\n    at user (${path.join(fakeCwd, 'agent', 'PRIVATE_CWD.js')}:1:1)\n    at system (${path.join(path.dirname(process.execPath), 'agent', 'PRIVATE_EXE.js')}:2:1)\n    at user (C:/Users/private/project/novel.js:1:1)`;
    const child = logger.child({ apiKey: secret, response: content });
    child.error(
      { err: error, endpoint: `https://example.test/?token=${secret}` },
      'transcript append rejected',
    );
    child.info(`compaction complete ${content}`);
    child.info(content);
    write.mockRestore();
    const text = chunks.join('');
    const rows = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { msg: string; level: string });
    expect(rows.slice(0, events.length).map((row) => row.msg)).toEqual(events);
    expect(rows[3]).toMatchObject({
      msg: 'transcript append rejected',
      level: 'error',
      err: { type: 'TypeError', stack: ['at <app>/runtime/workflow.ts:14:2'] },
    });
    expect(rows.slice(4).map((row) => row.msg)).toEqual(['[content omitted]', '[content omitted]']);
    for (const privateValue of [secret, content, 'C:/Users/private', '?token='])
      expect(text).not.toContain(privateValue);
    const { readRecentSafeLogRecords } = await import('@closure/shell-core/logger');
    const recent = readRecentSafeLogRecords();
    expect(recent.map((record) => record.event)).toEqual([...events, 'transcript append rejected']);
    expect(recent.at(-1)).toMatchObject({
      source: 'agent',
      error: {
        type: 'TypeError',
        frames: [{ file: 'agent/runtime/workflow.ts', line: 14, column: 2 }],
      },
    });
    expect(JSON.stringify(recent)).not.toMatch(
      /SENTINEL|Users|token=|message|apiKey|PRIVATE|arbitrary-user-cwd/,
    );
  });
});
