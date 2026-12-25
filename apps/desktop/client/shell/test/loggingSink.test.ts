import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import * as fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import { createDesktopLogSink } from '@closure/shell-core/logging/desktopLogSink';
import { createPinoLogSanitizer } from '../../../../../packages/shared-contracts/src/logging/sanitize';
import { rmBestEffort } from './rmBestEffort';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, unlink: vi.fn(actual.unlink) };
});

const roots: string[] = [];
const sinks: ReturnType<typeof createDesktopLogSink>[] = [];
function fixture(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-log-core-'));
  roots.push(root);
  return root;
}
function sink(
  directory: string,
  options: Omit<Parameters<typeof createDesktopLogSink>[0], 'directory'> = {},
) {
  const result = createDesktopLogSink({ directory, ...options });
  sinks.push(result);
  return result;
}
function logs(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith('.log'));
}

afterEach(async () => {
  vi.mocked(fsPromises.unlink).mockRestore();
  vi.restoreAllMocks();
  await Promise.all(sinks.splice(0).map((item) => item.close()));
  for (const root of roots.splice(0)) rmBestEffort(root);
});

describe('desktop Pino file sink', () => {
  it('uses the same destination across UTC midnight and size rotation without splitting UTF-8 records', async () => {
    const root = fixture();
    let clock = new Date('2026-11-12T23:59:59.999Z');
    const target = sink(root, { now: () => clock, maxFileBytes: 24, maxTotalBytes: 1024 });
    target.write('first:文\n');
    target.write('second:文\n');
    target.write('third:文\n');
    clock = new Date('2026-11-13T00:00:00.000Z');
    target.write('next-day:文\n');
    const result = await target.close();
    expect(result).toMatchObject({
      healthy: true,
      writtenRecords: 4,
      pendingBytes: 0,
      closed: true,
    });
    const names = logs(root);
    expect(names).toHaveLength(3);
    expect(names.filter((name) => name.startsWith('desktop-2026-11-12-'))).toHaveLength(2);
    expect(names.filter((name) => name.startsWith('desktop-2026-11-13-'))).toHaveLength(1);
    expect(names.map((name) => readFileSync(path.join(root, name), 'utf8')).join('')).not.toContain(
      '�',
    );
    expect(names.map((name) => readFileSync(path.join(root, name), 'utf8')).sort()).toEqual(
      ['first:文\nsecond:文\n', 'third:文\n', 'next-day:文\n'].sort(),
    );
  });

  it('enforces file count and total byte bounds through sustained writes and restart', async () => {
    const root = fixture();
    const options = { maxFileBytes: 24, maxTotalBytes: 50, maxFiles: 2 };
    const target = sink(root, options);
    for (let index = 0; index < 12; index++) {
      target.write(`${String(index).padStart(2, '0')}:${'x'.repeat(17)}\n`);
      expect((await target.flush()).healthy).toBe(true);
      const names = logs(root);
      expect(names.length).toBeLessThanOrEqual(2);
      expect(
        names.reduce((total, name) => total + lstatSync(path.join(root, name)).size, 0),
      ).toBeLessThanOrEqual(50);
    }
    await target.close();
    const restarted = sink(root, options);
    restarted.write('after-restart\n');
    expect((await restarted.close()).healthy).toBe(true);
    expect(logs(root).length).toBeLessThanOrEqual(2);
  });

  it('enforces total bytes even when count has capacity', async () => {
    const root = fixture();
    const target = sink(root, { maxFileBytes: 20, maxTotalBytes: 25, maxFiles: 20 });
    for (let index = 0; index < 8; index++) target.write('abcdefghijklmnop\n');
    expect((await target.close()).healthy).toBe(true);
    expect(logs(root)).toHaveLength(1);
    expect(lstatSync(path.join(root, logs(root)[0])).size).toBe(17);
  });

  it('removes only managed expired logs, preserving legacy, arbitrary files, directories and hardlinks', async () => {
    const root = fixture();
    let clock = new Date('2026-11-10T12:00:00Z');
    const target = sink(root, { maxAgeDays: 2, now: () => clock });
    target.write('expired\n');
    await target.flush();
    clock = new Date('2026-11-11T12:00:00Z');
    target.write('retained\n');
    await target.flush();
    const arbitrary = path.join(root, 'notes.txt');
    writeFileSync(arbitrary, 'user data');
    writeFileSync(path.join(root, 'desktop-2020-01-01.log'), 'legacy');
    writeFileSync(path.join(root, 'desktop-2020-01-01-not-a-uuid.log'), 'not managed');
    const hardlink = 'desktop-2020-01-01-11111111-1111-4111-8111-111111111111.log';
    linkSync(arbitrary, path.join(root, hardlink));
    const child = 'desktop-2020-01-01-22222222-2222-4222-8222-222222222222.log';
    mkdirSync(path.join(root, child));
    clock = new Date('2026-11-12T12:00:00Z');
    target.write('today\n');
    expect((await target.close()).healthy).toBe(true);
    const names = readdirSync(root);
    expect(names.some((name) => name.startsWith('desktop-2026-11-10-'))).toBe(false);
    expect(names.some((name) => name.startsWith('desktop-2026-11-11-'))).toBe(true);
    expect(names).toEqual(
      expect.arrayContaining([
        'notes.txt',
        'desktop-2020-01-01.log',
        'desktop-2020-01-01-not-a-uuid.log',
        hardlink,
        child,
      ]),
    );
    expect(readFileSync(arbitrary, 'utf8')).toBe('user data');
  });

  it('accepts the initial configured directory through a normal symlink/junction ancestor', async () => {
    const root = fixture();
    const outside = fixture();
    writeFileSync(path.join(outside, 'important.txt'), 'keep');
    const linked = path.join(root, 'linked');
    symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const target = sink(path.join(linked, 'logs'));
    target.write('configured location\n');
    expect(await target.close()).toMatchObject({
      healthy: true,
      writtenRecords: 1,
      droppedRecords: 0,
    });
    expect(
      readFileSync(path.join(outside, 'logs', logs(path.join(outside, 'logs'))[0]), 'utf8'),
    ).toBe('configured location\n');
    expect(readFileSync(path.join(outside, 'important.txt'), 'utf8')).toBe('keep');
  });

  it('pins the configured canonical target and rejects a later alias redirect', async () => {
    const root = fixture();
    const original = fixture();
    const redirected = fixture();
    writeFileSync(path.join(redirected, 'important.txt'), 'keep');
    const linked = path.join(root, 'linked');
    symlinkSync(original, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const target = sink(linked);
    target.write('before redirect\n');
    expect((await target.flush()).healthy).toBe(true);
    if (process.platform === 'win32') rmdirSync(linked);
    else unlinkSync(linked);
    symlinkSync(redirected, linked, process.platform === 'win32' ? 'junction' : 'dir');
    target.write('must not follow redirect\n');
    expect(await target.close()).toMatchObject({
      healthy: false,
      writtenRecords: 1,
      droppedRecords: 1,
      lastError: { code: 'LOG_DIRECTORY_CHANGED' },
    });
    expect(readdirSync(redirected)).toEqual(['important.txt']);
    expect(readFileSync(path.join(original, logs(original)[0]), 'utf8')).toBe('before redirect\n');
  });

  it('does not create orphan empty files when an old log cannot be deleted', async () => {
    const root = fixture();
    const target = sink(root, { maxFileBytes: 8, maxFiles: 1 });
    target.write('first\n');
    expect((await target.flush()).healthy).toBe(true);
    const names = logs(root);
    vi.mocked(fsPromises.unlink).mockRejectedValue(
      Object.assign(new Error('viewer holds private file'), { code: 'EBUSY' }),
    );
    for (let index = 0; index < 12; index++) target.write('second\n');
    expect(await target.close()).toMatchObject({
      healthy: false,
      writtenRecords: 1,
      droppedRecords: 12,
      lastError: { code: 'EBUSY' },
    });
    expect(logs(root)).toEqual(names);
    expect(readFileSync(path.join(root, names[0]), 'utf8')).toBe('first\n');
  });

  it('rejects replacing a pinned ordinary log directory with an untrusted link', async () => {
    const root = fixture();
    const outside = fixture();
    writeFileSync(path.join(outside, 'important.txt'), 'keep');
    const directory = path.join(root, 'logs');
    const target = sink(directory, { maxFileBytes: 20, maxFiles: 1 });
    target.write('original directory\n');
    expect((await target.flush()).healthy).toBe(true);
    // Windows prevents renaming a directory while our file is open. A failed
    // rotation leaves the identity pinned with the owned handle closed.
    vi.mocked(fsPromises.unlink).mockRejectedValueOnce(
      Object.assign(new Error('viewer busy'), { code: 'EBUSY' }),
    );
    target.write('rotate\n');
    expect((await target.flush()).lastError?.code).toBe('EBUSY');
    renameSync(directory, path.join(root, 'retained-logs'));
    symlinkSync(outside, directory, process.platform === 'win32' ? 'junction' : 'dir');
    target.write('redirect\n');
    expect(await target.close()).toMatchObject({
      healthy: false,
      writtenRecords: 1,
      droppedRecords: 2,
      lastError: { code: 'LOG_UNSAFE_DIRECTORY' },
    });
    expect(readdirSync(outside)).toEqual(['important.txt']);
  });

  it('flushes all queued records on close; close is idempotent; late writes are reported', async () => {
    const root = fixture();
    const target = sink(root);
    for (let index = 0; index < 40; index++) target.write(`record-${index}\n`);
    expect(target.getStatus().pendingBytes).toBeGreaterThan(0);
    const first = target.close();
    expect(target.close()).toBe(first);
    expect(await first).toMatchObject({
      healthy: true,
      closed: true,
      pendingBytes: 0,
      writtenRecords: 40,
    });
    expect(
      readFileSync(path.join(root, logs(root)[0]), 'utf8')
        .trim()
        .split('\n'),
    ).toHaveLength(40);
    target.write('late\n');
    expect(target.getStatus()).toMatchObject({
      healthy: false,
      droppedRecords: 1,
      lastError: { code: 'LOG_CLOSED' },
    });
  });

  it('bounds queued memory and rejects an oversized record rather than splitting JSON', async () => {
    const root = fixture();
    const target = sink(root, { maxFileBytes: 20, maxPendingBytes: 25 });
    target.write('a'.repeat(19) + '\n');
    target.write('b'.repeat(19) + '\n');
    expect(target.getStatus()).toMatchObject({
      droppedRecords: 1,
      lastError: { code: 'LOG_QUEUE_FULL' },
    });
    target.write('c'.repeat(21));
    const result = await target.close();
    expect(result).toMatchObject({
      droppedRecords: 2,
      writtenRecords: 1,
      lastError: { code: 'LOG_RECORD_TOO_LARGE' },
    });
    expect(readFileSync(path.join(root, logs(root)[0]), 'utf8')).toBe('a'.repeat(19) + '\n');
  });

  it('reports a real filesystem failure without leaking a path, throwing from write, or emitting an unhandled error', async () => {
    const root = fixture();
    const blocked = path.join(root, 'private-user-location');
    writeFileSync(blocked, 'not a directory');
    const target = sink(path.join(blocked, 'logs'));
    expect(() => target.write('record\n')).not.toThrow();
    const callback = vi.fn();
    const status = await target.flush(callback);
    expect(status).toMatchObject({
      healthy: false,
      droppedRecords: 1,
      pendingBytes: 0,
      lastError: { code: 'LOG_UNSAFE_DIRECTORY' },
    });
    expect(callback).toHaveBeenCalledOnce();
    expect(callback.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(JSON.stringify(status)).not.toContain('private-user-location');
    expect((await target.close()).closed).toBe(true);
  });

  it('reports ENOSPC and fsync errors through safe status and flush callback', async () => {
    const root = fixture();
    const probe = await open(path.join(root, 'probe.txt'), 'w');
    const prototype = Object.getPrototypeOf(probe) as {
      write: (...args: unknown[]) => Promise<unknown>;
      sync: () => Promise<void>;
    };
    await probe.close();
    const target = sink(root);
    vi.spyOn(prototype, 'write').mockRejectedValueOnce(
      Object.assign(new Error('private path and secret'), { code: 'ENOSPC' }),
    );
    target.write('not persisted\n');
    expect(await target.flush()).toMatchObject({
      healthy: false,
      droppedRecords: 1,
      lastError: { operation: 'write', code: 'ENOSPC' },
    });
    target.write('persisted\n');
    await target.flush();
    vi.spyOn(prototype, 'sync').mockRejectedValueOnce(
      Object.assign(new Error('private sync error'), { code: 'EIO' }),
    );
    const callback = vi.fn();
    expect(await target.flush(callback)).toMatchObject({
      lastError: { operation: 'flush', code: 'EIO' },
    });
    expect(callback.mock.calls[0][0]).toMatchObject({ code: 'EIO' });
    expect(JSON.stringify(target.getStatus())).not.toContain('private');
  });

  it('works with real Pino hooks, serializers, multistream and flush without persisting sensitive sentinels', async () => {
    const root = fixture();
    const target = sink(root);
    const secret = 'sk-proj-SENTINEL_PRIVATE_CREDENTIAL_12345';
    const content = 'SENTINEL_PRIVATE_PROMPT_AND_MODEL_REPLY';
    const log = pino(
      {
        ...createPinoLogSanitizer({
          knownSecrets: [secret],
          eventNames: ['model:failed'],
          appRoots: ['C:/installed/Closure'],
        }),
      },
      pino.multistream([{ stream: target }]),
    );
    log.info({ prompt: content, nested: [{ body: content, detail: secret }] }, 'model:failed');
    const error = new Error(`${secret}: ${content}`);
    error.stack = `Error: ${content}\n    at execute (C:/installed/Closure/apps/desktop/main.js:12:3)`;
    log.error({ err: error, url: `https://example.test/?token=${secret}` }, `failed ${content}`);
    log.info('raw reply %s', content);
    const child = log.child({
      source: 'renderer',
      apiKey: secret,
      prompt: content,
      location: `C:\\Users\\private-user\\${secret}.txt`,
    });
    child.info({ durationMs: 12 }, 'model:failed');
    await new Promise<void>((resolve, reject) =>
      log.flush((error) => (error ? reject(error) : resolve())),
    );
    expect((await target.close()).healthy).toBe(true);
    const text = logs(root)
      .map((name) => readFileSync(path.join(root, name), 'utf8'))
      .join('');
    expect(text).not.toContain(secret);
    expect(text).not.toContain(content);
    const rows = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { msg: string; level: number });
    expect(rows).toHaveLength(4);
    expect(rows[0].msg).toBe('model:failed');
    expect(rows[1].level).toBe(50);
    expect(rows[1]).toMatchObject({
      err: { type: 'Error', stack: ['at <app>/apps/desktop/main.js:12:3'] },
    });
  });
});
