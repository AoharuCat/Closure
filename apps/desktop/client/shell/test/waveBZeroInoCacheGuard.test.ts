/**
 * CR-wave-b-2 regression: Windows FAT32/exFAT/SMB `stat.ino === 0n` guard.
 *
 * Ensures none of the file-stat caches (`localProjectRepository`, `sourceObserver`,
 * or `vectorIntegration` `originalFileStatCache`) ever treat `0n === 0n` as an inode
 * match — even for old backdated files overwritten with identical size and timestamps.
 */
import { createHash } from 'node:crypto';
import type { BigIntStats, Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => ({
  home: '',
  forceZeroIno: false,
}));

function wrapZeroIno<T extends Stats | BigIntStats>(stat: T): T {
  if (!testState.forceZeroIno) return stat;
  const zero = typeof stat.ino === 'bigint' ? 0n : 0;
  return new Proxy(stat, {
    get(target, prop, receiver) {
      if (prop === 'ino') return zero;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) =>
    wrapZeroIno(actual.lstatSync(...args) as Stats | BigIntStats)) as typeof actual.lstatSync;
  const fstatSync = ((...args: Parameters<typeof actual.fstatSync>) =>
    wrapZeroIno(actual.fstatSync(...args) as Stats | BigIntStats)) as typeof actual.fstatSync;
  const wrapped = { ...actual, lstatSync, fstatSync };
  return { ...wrapped, default: wrapped };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const wrapped = { ...actual, homedir: () => testState.home || actual.homedir() };
  return { ...wrapped, default: wrapped };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => testState.home,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import {
  createEmptyProjectDocument,
  getParsedProjectDocumentCacheStats,
  invalidateParsedProjectDocumentCache,
  loadProject,
  resetParsedProjectDocumentCacheStats,
  saveProject,
} from '../main/sync';
import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { captureVectorSource } from '../main/db/vectorIntegration';
import { vectorDigest } from '../main/db/vectorStore';
import { createObserveSourceLivePassCache, observeSourceLive } from '../main/fs/sourceObserver';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe.skipIf(!sqliteUsable)('CR-wave-b-2: Windows ino === 0n fail-closed cache guards', () => {
  let rootDir = '';
  let projectDir = '';
  let registryId = '';
  let workId = '';

  beforeEach(() => {
    testState.forceZeroIno = false;
    closeDb();
    invalidateParsedProjectDocumentCache();
    resetParsedProjectDocumentCacheStats();
    rootDir = mkdtempSync(path.join(os.tmpdir(), 'closure-zero-ino-'));
    testState.home = path.join(rootDir, 'home');
    projectDir = path.join(rootDir, 'novel');
    mkdirSync(testState.home, { recursive: true });
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    allowPath(rootDir);

    const doc = createEmptyProjectDocument('ZeroIno-AAAA', 'novel');
    saveProject(projectDir, doc);
    ensureProject({
      name: 'ZeroIno-AAAA',
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    });
    const reg = getProject(path.resolve(projectDir));
    registryId = reg!.projectId;
    workId = doc.meta.id;
    getDb();
  });

  afterEach(() => {
    testState.forceZeroIno = false;
    invalidateParsedProjectDocumentCache();
    closeDb();
    if (rootDir) {
      revokePath(rootDir);
      rmBestEffort(rootDir);
      rootDir = '';
    }
  });

  it('never caches or falsely hits when stat.ino === 0n across localProjectRepository, sourceObserver, and vectorIntegration', async () => {
    const past = new Date(Date.now() - 60_000);
    const yamlPath = path.join(projectDir, 'project.yaml');
    const chapterPath = path.join(projectDir, 'chapters', 'zero01.md');
    const settingPath = path.join(projectDir, 'settings', 'zero-lore.md');

    const chA = 'ZERO_INO_CHAPTER_AAAA';
    const chB = 'ZERO_INO_CHAPTER_BBBB';
    const setA = 'ZERO_INO_SETTING_AAAA';
    const setB = 'ZERO_INO_SETTING_BBBB';
    writeFileSync(chapterPath, chA, 'utf8');
    writeFileSync(settingPath, setA, 'utf8');
    utimesSync(yamlPath, past, past);
    utimesSync(chapterPath, past, past);
    utimesSync(settingPath, past, past);

    const work = { namespace: 'project' as const, workId, registryId };

    // Enable simulated FAT32/exFAT/SMB `ino === 0n` across all stat calls
    testState.forceZeroIno = true;

    // 1. localProjectRepository: must NOT populate cache when ino === 0n
    invalidateParsedProjectDocumentCache();
    resetParsedProjectDocumentCacheStats();
    expect(loadProject(projectDir)?.meta.name).toBe('ZeroIno-AAAA');
    expect(getParsedProjectDocumentCacheStats().size).toBe(0);

    // 2. sourceObserver chapter-file & project-document: read backdated file under ino === 0n
    const chObs1 = observeSourceLive(projectDir, {
      work,
      domain: 'chapter-file',
      sourceId: 'zero01',
    });
    expect(chObs1.ok).toBe(true);
    if (chObs1.ok) expect(chObs1.observation.ref.revision).toBe(sha256(chA));

    const docObs1 = observeSourceLive(projectDir, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(docObs1.ok).toBe(true);

    // 3. vectorIntegration originalCurrent: capture under ino === 0n
    const origSource = await captureVectorSource(
      registryId,
      [],
      {
        kind: 'file',
        root: projectDir,
        relative: path.join('settings', 'zero-lore.md'),
        digest: vectorDigest(setA),
      },
      { includeProjectDocument: false },
    );
    expect(origSource.current()).toBe(true);

    // Overwrite all three files with IDENTICAL byte length AND restore IDENTICAL past mtime/atime
    const rawYamlA = readFileSync(yamlPath, 'utf8');
    const rawYamlB = rawYamlA.replace('ZeroIno-AAAA', 'ZeroIno-BBBB');
    writeFileSync(yamlPath, rawYamlB, 'utf8');
    utimesSync(yamlPath, past, past);

    writeFileSync(chapterPath, chB, 'utf8');
    utimesSync(chapterPath, past, past);

    writeFileSync(settingPath, setB, 'utf8');
    utimesSync(settingPath, past, past);

    // None of the three layers may return stale cached data via `0n === 0n`!
    expect(loadProject(projectDir)?.meta.name).toBe('ZeroIno-BBBB');
    expect(getParsedProjectDocumentCacheStats().hits).toBe(0);

    // Pass an explicit `passCache` so `chapterBytesStatCache` read path is genuinely exercised.
    const chObs2 = observeSourceLive(
      projectDir,
      { work, domain: 'chapter-file', sourceId: 'zero01' },
      undefined,
      createObserveSourceLivePassCache(),
    );
    expect(chObs2.ok).toBe(true);
    if (chObs2.ok) expect(chObs2.observation.ref.revision).toBe(sha256(chB));

    const docObs2 = observeSourceLive(projectDir, {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    expect(docObs2.ok).toBe(true);
    if (docObs2.ok) expect(docObs2.observation.ref.contentHash).toBe(sha256(rawYamlB));

    expect(origSource.current()).toBe(false);
  });
});
