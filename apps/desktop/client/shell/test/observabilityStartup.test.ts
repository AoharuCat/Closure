import Database from 'better-sqlite3';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObservationRepository } from '../main/observability/repository';
import {
  consumeStartupSummary,
  STARTUP_SUMMARY_MAX_BYTES,
  startupSummaryPath,
  writeStartupSummary,
} from '../main/observability/startup';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, unlinkSync: vi.fn(actual.unlinkSync) };
});
const roots: string[] = [],
  connections: Database.Database[] = [];
afterEach(() => {
  vi.mocked(unlinkSync).mockReset();
  for (const db of connections.splice(0)) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-startup-summary-'));
  roots.push(root);
  const db = new Database(':memory:');
  connections.push(db);
  const repo = new ObservationRepository(db);
  const write = (kind: 'database' | 'startup' = 'database') =>
    writeStartupSummary({
      profileDirectory: root,
      kind,
      release: '0.5.0',
      buildId: 'af7ac4df',
      now: Date.parse('2026-11-13T01:00:00.000Z'),
    });
  return { root, db, repo, write, target: startupSummaryPath(root) };
}
describe('single safe startup summary', () => {
  it('writes only fixed fields and controlled version values, never arbitrary failure content', () => {
    const f = fixture(),
      secret = 'SECRET_SENTINEL_message_stack_path_key';
    expect(
      writeStartupSummary({
        profileDirectory: f.root,
        kind: 'database',
        release: secret,
        buildId: secret,
        error: new Error(secret),
        path: secret,
        content: secret,
      } as never),
    ).toBe('written');
    const text = readFileSync(f.target, 'utf8'),
      summary = JSON.parse(text);
    expect(Buffer.byteLength(text)).toBeLessThan(STARTUP_SUMMARY_MAX_BYTES);
    expect(summary).toMatchObject({
      schemaVersion: 1,
      code: 'storage_failed',
      source: 'storage',
      release: 'unknown',
      buildId: 'unknown',
    });
    expect(Object.keys(summary).sort()).toEqual([
      'at',
      'buildId',
      'code',
      'incidentId',
      'release',
      'schemaVersion',
      'source',
    ]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(f.root);
  });
  it('keeps just one latest atomically replaced summary under the supplied private profile', () => {
    const f = fixture();
    expect(f.write()).toBe('written');
    const first = JSON.parse(readFileSync(f.target, 'utf8')).incidentId;
    expect(f.write('startup')).toBe('written');
    expect(readdirSync(f.root)).toEqual(['diagnostic-startup.json']);
    const latest = JSON.parse(readFileSync(f.target, 'utf8'));
    expect(latest.incidentId).not.toBe(first);
    expect(latest).toMatchObject({ code: 'unexpected_error', source: 'main' });
  });
  it('imports into the real existing registry transaction, preserves original time/version, then removes the file', () => {
    const f = fixture();
    f.write();
    expect(consumeStartupSummary(f.root, f.db)).toBe('imported');
    expect(existsSync(f.target)).toBe(false);
    expect(f.repo.incidents()).toHaveLength(1);
    expect(f.repo.incidents()[0]).toMatchObject({
      code: 'storage_failed',
      source: 'storage',
      severity: 'fatal',
      outcome: 'failed',
      at: '2026-11-13T01:00:00.000Z',
      release: '0.5.0',
      buildId: 'af7ac4df',
      read: false,
    });
    expect(consumeStartupSummary(f.root, f.db)).toBe('missing');
  });
  it('retains the summary if SQLite rejects the incident; a later successful startup consumes it', () => {
    const f = fixture();
    f.write();
    f.db.exec(
      "CREATE TRIGGER refuse_startup BEFORE INSERT ON closure_observation_incidents BEGIN SELECT RAISE(ABORT,'synthetic-storage-failure'); END",
    );
    expect(consumeStartupSummary(f.root, f.db)).toBe('retained');
    expect(existsSync(f.target)).toBe(true);
    expect(f.repo.incidents()).toHaveLength(0);
    f.db.exec('DROP TRIGGER refuse_startup');
    expect(consumeStartupSummary(f.root, f.db)).toBe('imported');
    expect(f.repo.incidents()).toHaveLength(1);
  });
  it('retains a post-COMMIT unlink failure and retries idempotently without duplicating the incident', () => {
    const f = fixture();
    f.write();
    vi.mocked(unlinkSync).mockImplementationOnce(() => {
      throw new Error('synthetic-unlink-failure');
    });
    expect(consumeStartupSummary(f.root, f.db)).toBe('retained');
    expect(existsSync(f.target)).toBe(true);
    expect(f.repo.incidents()).toHaveLength(1);
    expect(consumeStartupSummary(f.root, f.db)).toBe('imported');
    expect(existsSync(f.target)).toBe(false);
    expect(f.repo.incidents()).toHaveLength(1);
    expect(f.repo.incidents()[0]!.count).toBe(1);
  });
  it('keeps oversized, malformed and unexpected-field files out of the incident table', () => {
    const f = fixture();
    for (const text of [
      'x'.repeat(STARTUP_SUMMARY_MAX_BYTES + 1),
      '{bad json',
      '{"message":"SECRET_SENTINEL"}',
    ]) {
      writeFileSync(f.target, text);
      expect(consumeStartupSummary(f.root, f.db)).toBe('retained');
      expect(existsSync(f.target)).toBe(true);
      expect(f.repo.incidents()).toHaveLength(0);
    }
  });
  it('returns a safe failure when the profile cannot contain a file, without throwing into the startup exit path', () => {
    const f = fixture(),
      blocked = path.join(f.root, 'blocked');
    writeFileSync(blocked, 'synthetic');
    expect(
      writeStartupSummary({
        profileDirectory: blocked,
        kind: 'database',
        release: '0.5.0',
        buildId: 'af7ac4df',
      }),
    ).toBe('failed');
    expect(consumeStartupSummary(f.root, f.db)).toBe('missing');
  });
});
