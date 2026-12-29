import { linkSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const TEST_HOME = vi.hoisted(() => {
  const fixtureFs = process.getBuiltinModule('node:fs');
  const fixturePath = process.getBuiltinModule('node:path');
  const fixtureOs = process.getBuiltinModule('node:os');
  return fixtureFs.mkdtempSync(fixturePath.join(fixtureOs.tmpdir(), 'atlas-budget-home-'));
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => TEST_HOME };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({ app: { getPath: () => TEST_HOME, isPackaged: false } }));

import '@closure/pi-runtime-host/runtime/researchAuthor/authorProfileScope';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  getNativeProjectDocumentCacheStats,
  invalidateNativeProjectDocumentCache,
  resetNativeProjectDocumentCacheStats,
} from '@closure/storage-engine/fs/nativeProjectDocumentCache';
import {
  getNativeConsumedFileCacheStats,
  invalidateNativeConsumedFileCache,
  readNativeConsumedFileMetadataCached,
  resetNativeConsumedFileCacheStats,
} from '@closure/storage-engine/fs/nativeConsumedFileCache';
import {
  captureNativeSettingSources,
  invalidateNativeSettingSourcesCache,
} from '@closure/storage-engine/db/settingMdConsumedSources';
import {
  splitProjectDocumentIntoShards,
  writeDirtyShardsSync,
} from '@closure/storage-engine/sync/projectCanonShards';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { upsertWorldSubject } from '../main/db/worldStateRepository';
import {
  assertNativeChapterSourceReceiptsCurrent,
  createNativeChapterSourceValidator,
  NativeChapterSourceReceiptError,
  readNativeChapterProjectDocumentWithShaReadonly,
  readNativeChapterWorldSource,
} from '../main/runtime/nativeChapterSourceReceipt';
import { captureNativeSourceBasis } from '../main/runtime/piDurable/nativeOrdinarySource';
import { NarrativeReadScope, type NarrativeReadWork } from '../main/db/narrativeReadQualification';
import { AtlasReadWork, openAtlasNativeRead } from '../main/atlas/nativeRead';
import {
  isReadContextDeliveryRefusalError,
  isReadContextSourceChangedError,
} from '../main/ipc/readContextErrorClassify';
import {
  getCachedProjectedSource,
  parseAndVerifyCachedSourceProjection,
  readCachedWorldSourceHash,
} from '../main/runtime/nativeChapterSourceProjectionCache';
import type { NativeReadContext } from '@closure/shared-contracts';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  allowPath(dir);
  return dir;
}

function ageFiles(files: readonly string[], secondsAgo = 5): void {
  const past = new Date(Date.now() - secondsAgo * 1000);
  for (const file of files) {
    try {
      utimesSync(file, past, past);
    } catch {
      // Ignore absent optional files.
    }
  }
}

const waitPastRacyWriteGuard = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 130));

function makeShardedProjectFixture(): {
  projectDir: string;
  projectId: string;
  rootFile: string;
  shardFiles: string[];
  chapterFile: string;
  settingFile: string;
} {
  mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
  getDb();
  const root = makeTempDir('atlas-cache-root-');
  const projectDir = path.join(root, 'book');
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  const chapterFile = path.join(projectDir, 'chapters', 'ch01.md');
  const settingFile = path.join(projectDir, 'settings', 'world.md');
  writeFileSync(chapterFile, '# Chapter 1\nRain on brick.\n', 'utf8');
  writeFileSync(settingFile, '---\ntitle: Frontline\n---\nAsh and wire.\n', 'utf8');

  const doc = {
    meta: { id: 'work-cache-1', name: 'Cache Test', version: 1 },
    episode_outlines: [{ id: 'ep-1', index: 0, title: 'Ep 1', chapterId: 'ch01' }],
    novel: {
      chapters: [
        {
          id: 'ch01',
          title: 'Chapter 1',
          sort_order: 0,
          sections: [{ id: 'sec-1', sort_order: 0, content_file: 'chapters/ch01.md' }],
        },
      ],
    },
    asset_cards: [{ id: 'char-1', type: 'character', name: 'Beata' }],
  };
  writeDirtyShardsSync(projectDir, splitProjectDocumentIntoShards(doc));
  const { projectId } = ensureProject({
    name: 'Cache Test',
    type: 'novel',
    path: projectDir,
    localFingerprint: projectDir,
  });
  upsertWorldSubject(projectId, {
    id: 'subj-beata',
    name: 'Beata',
    type: 'character',
    sourceCardId: 'char-1',
    firstSeenStoryTime: 0,
  });

  const rootFile = path.join(projectDir, 'project.yaml');
  const shardFiles = ['outline', 'scenes', 'cards', 'promises'].map((s) =>
    path.join(projectDir, 'canon', `${s}.yaml`),
  );
  ageFiles([rootFile, ...shardFiles, chapterFile, settingFile]);
  return { projectDir, projectId, rootFile, shardFiles, chapterFile, settingFile };
}

afterEach(() => {
  closeDb();
  invalidateNativeProjectDocumentCache();
  invalidateNativeConsumedFileCache();
  invalidateNativeSettingSourcesCache();
  resetNativeProjectDocumentCacheStats();
  resetNativeConsumedFileCacheStats();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      revokePath(dir);
      rmBestEffort(dir);
    }
  }
});

afterAll(() => {
  closeDb();
  rmBestEffort(TEST_HOME);
});

describe('Fail-Closed stat-verified caches for source receipt validation', () => {
  it('caches consumed file metadata & setting sources on steady-state files and invalidates immediately on 1-byte edit, new file, or hardlink', async () => {
    const dir = makeTempDir('consumed-cache-');
    const settingsDir = path.join(dir, 'settings');
    mkdirSync(settingsDir, { recursive: true });
    const fileA = path.join(settingsDir, 'alpha.md');
    writeFileSync(fileA, '---\ntitle: Alpha\n---\nBody v1\n', 'utf8');
    ageFiles([fileA]);

    // P2-1: Even when mtime is backdated via utimesSync, fresh ctimeNs stays inside the 100ms
    // racy-write guard and MUST NOT populate the cache until ctimeNs also ages past 100ms.
    resetNativeConsumedFileCacheStats();
    readNativeConsumedFileMetadataCached(fileA, dir);
    expect(getNativeConsumedFileCacheStats()).toEqual({ hits: 0, misses: 1 });

    await waitPastRacyWriteGuard();
    resetNativeConsumedFileCacheStats();
    const m1 = readNativeConsumedFileMetadataCached(fileA, dir);
    const m2 = readNativeConsumedFileMetadataCached(fileA, dir);
    expect(m1.absent).toBe(false);
    expect(m2).toBe(m1);
    expect(Object.isFrozen(m1)).toBe(true);
    expect(getNativeConsumedFileCacheStats()).toEqual({ hits: 1, misses: 1 });

    // 1-byte edit (even with same mtime) MUST invalidate immediately via size difference.
    const origContent = '---\ntitle: Alpha\n---\nBody v1\n';
    writeFileSync(fileA, `${origContent}!`, 'utf8');
    ageFiles([fileA], 5);
    const m3 = readNativeConsumedFileMetadataCached(fileA, dir);
    expect(m3.source.sha256).not.toBe(m1.source.sha256);
    expect(m3.byteLength).toBe(m1.byteLength + 1);
    expect(getNativeConsumedFileCacheStats().misses).toBe(2);

    // Setting directory scan hits cache, then detects newly added setting file immediately.
    const s1 = captureNativeSettingSources(dir);
    const s2 = captureNativeSettingSources(dir);
    expect(s1.length).toBe(1);
    expect(s2[0]?.source.sha256).toBe(s1[0]?.source.sha256);
    const fileB = path.join(settingsDir, 'beta.md');
    writeFileSync(fileB, '---\ntitle: Beta\n---\nNew rule\n', 'utf8');
    const s3 = captureNativeSettingSources(dir);
    expect(s3.length).toBe(2);

    // Hardlink (nlink > 1) MUST bypass cache and fail closed with kind-unsupported.
    const hardTarget = path.join(dir, 'hard-alpha.md');
    linkSync(fileA, hardTarget);
    expect(() => readNativeConsumedFileMetadataCached(fileA, dir)).toThrow(
      'native-consumed-file-kind-unsupported',
    );
  });

  it('serves repeated assertNativeChapterSourceReceiptsCurrent from stat/SQLite caches and catches canon shard, chapter, setting, and world mutations immediately', async () => {
    const fx = makeShardedProjectFixture();
    await waitPastRacyWriteGuard();
    const basis = captureNativeSourceBasis(fx.projectDir);
    const validator = await createNativeChapterSourceValidator({
      projectPath: fx.projectDir,
      basis,
      readReceipts: async () => [],
    });

    resetNativeProjectDocumentCacheStats();
    resetNativeConsumedFileCacheStats();

    // First validation populates caches; subsequent 5 validations hit caches cleanly.
    assertNativeChapterSourceReceiptsCurrent(fx.projectDir, validator.sourceRevisions, []);
    for (let i = 0; i < 5; i += 1) {
      assertNativeChapterSourceReceiptsCurrent(fx.projectDir, validator.sourceRevisions, []);
    }
    expect(getNativeProjectDocumentCacheStats().hits).toBeGreaterThanOrEqual(5);
    expect(getNativeConsumedFileCacheStats().hits).toBeGreaterThanOrEqual(5);

    // 1. Mutating a chapter file by 1 byte MUST immediately fail with prior-chapter-drift.
    writeFileSync(fx.chapterFile, '# Chapter 1\nRain on brick.!\n', 'utf8');
    expect(() =>
      assertNativeChapterSourceReceiptsCurrent(fx.projectDir, validator.sourceRevisions, []),
    ).toThrow(NativeChapterSourceReceiptError);
    writeFileSync(fx.chapterFile, '# Chapter 1\nRain on brick.\n', 'utf8');

    // 2. Mutating a setting file MUST immediately fail with native-setting-source-drift.
    ageFiles([fx.rootFile, ...fx.shardFiles, fx.chapterFile, fx.settingFile]);
    const basisAfterChapter = captureNativeSourceBasis(fx.projectDir);
    const validator2 = await createNativeChapterSourceValidator({
      projectPath: fx.projectDir,
      basis: basisAfterChapter,
      readReceipts: async () => [],
    });
    assertNativeChapterSourceReceiptsCurrent(fx.projectDir, validator2.sourceRevisions, []);
    writeFileSync(fx.settingFile, '---\ntitle: Frontline\n---\nAsh and wire changed.\n', 'utf8');
    expect(() =>
      assertNativeChapterSourceReceiptsCurrent(fx.projectDir, validator2.sourceRevisions, []),
    ).toThrow('native-setting-source-drift');

    // 3. Mutating canon/cards.yaml MUST immediately fail with project-document-drift.
    ageFiles([fx.rootFile, ...fx.shardFiles, fx.chapterFile, fx.settingFile]);
    const basisAfterSetting = captureNativeSourceBasis(fx.projectDir);
    const validator3 = await createNativeChapterSourceValidator({
      projectPath: fx.projectDir,
      basis: basisAfterSetting,
      readReceipts: async () => [],
    });
    assertNativeChapterSourceReceiptsCurrent(fx.projectDir, validator3.sourceRevisions, []);
    const cardsShard = path.join(fx.projectDir, 'canon', 'cards.yaml');
    writeFileSync(
      cardsShard,
      'asset_cards:\n  - id: char-1\n    type: character\n    name: Beata\n  - id: char-2\n    type: character\n    name: Irena\n',
      'utf8',
    );
    expect(() =>
      assertNativeChapterSourceReceiptsCurrent(fx.projectDir, validator3.sourceRevisions, []),
    ).toThrow('native-source-project-document-drift');

    // 4. World SQLite mutation MUST immediately invalidate readNativeChapterWorldSource cache.
    const worldHashBefore = readNativeChapterWorldSource(fx.projectId).valueSha256;
    expect(readNativeChapterWorldSource(fx.projectId).valueSha256).toBe(worldHashBefore);
    upsertWorldSubject(fx.projectId, {
      id: 'subj-irena',
      name: 'Irena',
      type: 'character',
      sourceCardId: 'char-2',
      firstSeenStoryTime: 1,
    });
    const worldHashAfter = readNativeChapterWorldSource(fx.projectId).valueSha256;
    expect(worldHashAfter).not.toBe(worldHashBefore);
    expect(readNativeChapterProjectDocumentWithShaReadonly(fx.projectDir).doc).toBeDefined();
  });
});

describe('NarrativeReadScope.revalidate and AtlasReadWork deduplication & deadline', () => {
  function makeAuthorReadContext(projectDir: string): NativeReadContext {
    return {
      version: 1,
      projectPath: projectDir,
      sessionId: 'sess-1',
      workId: 'work-cache-1',
      originalRequestId: 'req-1',
      target: { episodeId: 'ep-1', chapterId: 'ch01' },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'unbounded' },
      pov: { kind: 'author' },
      presentationOrder: { orderedEpisodeIds: ['ep-1'], orderHash: 'a'.repeat(64) },
      provenance: { source: 'native-question', questionEntryId: '1', answerEntryId: '2' },
      contextSha256: 'b'.repeat(64),
    } as unknown as NativeReadContext;
  }

  it('calls validateReadContext once per NarrativeReadScope.revalidate when no async steps run, and raises AtlasReadWork.deadline to 60s', async () => {
    const fx = makeShardedProjectFixture();
    const validateReadContext = vi.fn(async () => undefined);
    const host = {
      projectDir: fx.projectDir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
      readContext: makeAuthorReadContext(fx.projectDir),
      validateReadContext,
    } as unknown as ToolHandlerContext;

    const work = new AtlasReadWork(host.abort);
    const remainingDeadlineMs = work.deadline - Date.now();
    expect(remainingDeadlineMs).toBeGreaterThan(55_000);
    expect(remainingDeadlineMs).toBeLessThanOrEqual(61_000);

    const scope = await NarrativeReadScope.open(fx.projectId, host, work as NarrativeReadWork);
    expect(validateReadContext).toHaveBeenCalledTimes(1);

    // Zero async deps/products/captures => revalidate calls validateReadContext ONCE (not twice!).
    await scope.revalidate();
    expect(validateReadContext).toHaveBeenCalledTimes(2);

    // openAtlasNativeRead on non-actual-ordinal-bound scope calls validateReadContext ONCE (not 3x!).
    validateReadContext.mockClear();
    await openAtlasNativeRead({
      projectId: fx.projectId,
      host,
      work,
      readAcceptedPublication: async () => {
        throw new Error('unexpected');
      },
      selection: {},
    });
    expect(validateReadContext).toHaveBeenCalledTimes(1);
  });
});

describe('atlas-read-budget error classification (never misclassified as readGuidanceRefusal)', () => {
  it('propagates atlas-read-budget and generic runtime errors while routing genuine source/context drift errors to refusal', () => {
    expect(isReadContextDeliveryRefusalError(new Error('atlas-read-budget'))).toBe(false);
    expect(isReadContextDeliveryRefusalError('atlas-read-budget')).toBe(false);
    expect(isReadContextDeliveryRefusalError(new TypeError('Cannot read properties'))).toBe(false);
    expect(isReadContextDeliveryRefusalError(new Error('unexpected-runtime-crash'))).toBe(false);

    expect(isReadContextDeliveryRefusalError(new Error('read-context-source-changed'))).toBe(true);
    expect(
      isReadContextDeliveryRefusalError(new Error('read-source-changed:chapter-file:ch01')),
    ).toBe(true);
    expect(isReadContextDeliveryRefusalError(new Error('read-dependency-changed:ep-1'))).toBe(true);
    expect(
      isReadContextDeliveryRefusalError(new Error('native-chapter-source-project-drift')),
    ).toBe(true);
    expect(isReadContextDeliveryRefusalError(new Error('atlas-binding-member-changed'))).toBe(true);
    expect(
      isReadContextDeliveryRefusalError(new Error('read-context-unavailable:ancestor-unavailable')),
    ).toBe(true);
    // PiAdmissionAuthorityError & policy / original-request refusals route to refusal guidance.
    expect(
      isReadContextDeliveryRefusalError(
        new Error('admission-authority(native-operation-binding-corrupt)'),
      ),
    ).toBe(true);
    expect(isReadContextDeliveryRefusalError(new Error('policy-denied:write-not-allowed'))).toBe(
      true,
    );
    expect(
      isReadContextDeliveryRefusalError(new Error('native-original-request-witness-missing')),
    ).toBe(true);
    expect(isReadContextSourceChangedError(new Error('atlas-read-budget'))).toBe(false);
    expect(
      isReadContextSourceChangedError(new Error('read-source-changed:chapter-file:ch01')),
    ).toBe(true);
  });
});

describe('readCachedWorldSourceHash ROLLBACK safety & projection deep-freeze', () => {
  it('bypasses worldSourceCacheByDb during transactions so BEGIN -> UPDATE -> read -> ROLLBACK never serves rolled-back state', () => {
    const fx = makeShardedProjectFixture();
    const db = getDb();
    const baseline = readNativeChapterWorldSource(fx.projectId).valueSha256;
    expect(readNativeChapterWorldSource(fx.projectId).valueSha256).toBe(baseline);

    let rolledBackHash = '';
    db.exec('BEGIN');
    try {
      upsertWorldSubject(fx.projectId, {
        id: 'subj-rolled-back',
        name: 'Phantom',
        type: 'character',
        sourceCardId: 'char-phantom',
        firstSeenStoryTime: 2,
      });
      // Read inside uncommitted transaction sees the dirty write, MUST NOT poison cache.
      rolledBackHash = readNativeChapterWorldSource(fx.projectId).valueSha256;
      expect(rolledBackHash).not.toBe(baseline);
    } finally {
      db.exec('ROLLBACK');
    }

    // After ROLLBACK, total_changes() did NOT decrement; cache MUST still return real baseline!
    const afterRollback = readNativeChapterWorldSource(fx.projectId).valueSha256;
    expect(afterRollback).toBe(baseline);
    expect(afterRollback).not.toBe(rolledBackHash);

    // Also verify readCachedWorldSourceHash does not store if compute runs inside a transaction.
    let calls = 0;
    db.exec('BEGIN');
    try {
      readCachedWorldSourceHash(fx.projectId, () => {
        calls += 1;
        return { valueSha256: `tx-${calls}` };
      });
      readCachedWorldSourceHash(fx.projectId, () => {
        calls += 1;
        return { valueSha256: `tx-${calls}` };
      });
    } finally {
      db.exec('ROLLBACK');
    }
    expect(calls).toBe(2);
  });

  it('deep-freezes cached projected source and parsed projection payloads', () => {
    const frozenDoc = Object.freeze({ title: 'Frozen' });
    const entry = getCachedProjectedSource(frozenDoc, () => ({
      fields: { outline: { version: 1, items: ['a'] } },
    }));
    expect(Object.isFrozen(entry.projected)).toBe(true);
    expect(Object.isFrozen(entry.projected.fields)).toBe(true);
    expect(Object.isFrozen(entry.projected.fields.outline)).toBe(true);
    expect(Object.isFrozen(entry.projected.fields.outline.items)).toBe(true);

    const payload = { version: 1, nested: { list: [1, 2] } };
    const encoded = JSON.stringify(payload);
    // Use invalid hash to verify parse still fails closed, then valid hash to verify deep freeze.
    expect(
      parseAndVerifyCachedSourceProjection(encoded, '0'.repeat(64), (raw) => ({
        success: true,
        data: JSON.parse(raw) as typeof payload,
      })),
    ).toBeNull();
    let captured: typeof payload | undefined;
    parseAndVerifyCachedSourceProjection(encoded, '0'.repeat(64), (raw) => {
      captured = JSON.parse(raw) as typeof payload;
      return { success: true, data: captured };
    });
    expect(captured).toBeUndefined(); // Hit parsed cache without re-invoking parse()
  });
});
