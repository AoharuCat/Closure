import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  getNativeProjectDocumentCacheStats,
  invalidateNativeProjectDocumentCache,
  resetNativeProjectDocumentCacheStats,
} from '../src/fs/nativeProjectDocumentCache';
import {
  hasResolvedEpisodeRefs,
  invalidateReadContextProjectFactsCache,
  readReadContextProjectFacts,
} from '../src/fs/readContextProjectFacts';
import {
  splitProjectDocumentIntoShards,
  writeDirtyShardsSync,
} from '../src/sync/projectCanonShards';
import {
  getProjectShardedReadonlyCacheStats,
  invalidateProjectShardedReadonlyCache,
  readProjectDocumentRecordReadonlyCached,
  resetProjectShardedReadonlyCacheStats,
} from '../src/sync/projectShardedReader';
import { invalidateParsedProjectDocumentCache } from '../src/sync/projectDocumentCache';

const tempDirs: string[] = [];

function ageFiles(files: readonly string[], secondsAgo = 5): void {
  const past = new Date(Date.now() - secondsAgo * 1000);
  for (const f of files) {
    try {
      utimesSync(f, past, past);
    } catch {
      // ignore absent optional shards
    }
  }
}

function createV2ShardedProject(
  workId: string,
  cardId: string,
): {
  dir: string;
  rootFile: string;
  shardFiles: string[];
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'se-sharded-cache-'));
  tempDirs.push(dir);
  allowPath(dir);
  const layout = splitProjectDocumentIntoShards({
    meta: { id: workId, name: 'Sharded Cache Test' },
    episode_outlines: [{ id: 'ep-1', index: 0, title: 'Episode 1' }],
    novel: { chapters: [{ id: 'ch-1', sort_order: 0, episodeRefs: ['ep-1'] }] },
    asset_cards: [{ id: cardId, type: 'character', name: 'Hero' }],
  });
  writeDirtyShardsSync(dir, layout);
  const rootFile = path.join(dir, 'project.yaml');
  const shardFiles = ['outline', 'scenes', 'cards', 'promises'].map((s) =>
    path.join(dir, 'canon', `${s}.yaml`),
  );
  return { dir, rootFile, shardFiles };
}

afterEach(() => {
  invalidateNativeProjectDocumentCache();
  invalidateReadContextProjectFactsCache();
  invalidateProjectShardedReadonlyCache();
  invalidateParsedProjectDocumentCache();
  resetNativeProjectDocumentCacheStats();
  resetProjectShardedReadonlyCacheStats();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('readReadContextProjectFacts on v2 sharded projects', () => {
  it('achieves 100% cache hit rate on steady-state v2 sharded projects and invalidates on canon shard edits', () => {
    const { dir, rootFile, shardFiles } = createV2ShardedProject('work-v2-alpha', 'char-1');
    ageFiles([rootFile, ...shardFiles]);
    resetNativeProjectDocumentCacheStats();

    const facts1 = readReadContextProjectFacts(dir);
    expect(facts1?.workId).toBe('work-v2-alpha');
    expect(facts1?.characterCardIds).toEqual(['char-1']);
    expect(Object.isFrozen(facts1)).toBe(true);
    expect(hasResolvedEpisodeRefs(facts1)).toBe(true);
    expect(hasResolvedEpisodeRefs({ episodeOutlines: [], novelChapters: [] })).toBe(false);
    expect(getNativeProjectDocumentCacheStats()).toEqual({ hits: 0, misses: 1 });

    // Repeated reads hit cache with 0 extra misses and identical frozen reference.
    const facts2 = readReadContextProjectFacts(dir);
    const facts3 = readReadContextProjectFacts(dir);
    expect(facts2).toBe(facts1);
    expect(facts3).toBe(facts1);
    expect(getNativeProjectDocumentCacheStats()).toEqual({ hits: 2, misses: 1 });

    // Editing canon/cards.yaml alone MUST invalidate even if project.yaml is untouched.
    const cardsShard = path.join(dir, 'canon', 'cards.yaml');
    writeFileSync(
      cardsShard,
      'asset_cards:\n  - id: char-1\n    type: character\n  - id: char-2\n    type: character\n',
      'utf8',
    );
    ageFiles([cardsShard], 3);
    const factsAfterEdit = readReadContextProjectFacts(dir);
    expect(factsAfterEdit?.characterCardIds).toEqual(['char-1', 'char-2']);
    expect(factsAfterEdit).not.toBe(facts1);
    expect(getNativeProjectDocumentCacheStats().misses).toBe(2);
  });
});

describe('readProjectDocumentRecordReadonlyCached', () => {
  it('enforces 100ms racy-write guard, caches steady-state v2 sharded & monolithic docs, and invalidates on shard/symlink/hardlink changes', () => {
    const { dir, rootFile, shardFiles } = createV2ShardedProject('work-sharded-1', 'char-a');
    const cardsShard = path.join(dir, 'canon', 'cards.yaml');

    // 1. Inside 100ms racy-write window: never caches; immediate overwrite is reflected.
    resetProjectShardedReadonlyCacheStats();
    const hot1 = readProjectDocumentRecordReadonlyCached(dir);
    expect((hot1?.asset_cards as Array<{ id: string }>)[0]?.id).toBe('char-a');
    writeFileSync(cardsShard, 'asset_cards:\n  - id: char-b\n    type: character\n', 'utf8');
    const hot2 = readProjectDocumentRecordReadonlyCached(dir);
    expect((hot2?.asset_cards as Array<{ id: string }>)[0]?.id).toBe('char-b');
    expect(getProjectShardedReadonlyCacheStats().hits).toBe(0);

    // 2. Outside 100ms window: steady-state reads hit LRU and return deep-frozen doc.
    ageFiles([rootFile, ...shardFiles]);
    resetProjectShardedReadonlyCacheStats();
    const first = readProjectDocumentRecordReadonlyCached(dir);
    expect((first?.asset_cards as Array<{ id: string }>)[0]?.id).toBe('char-b');
    expect(Object.isFrozen(first)).toBe(true);
    expect(getProjectShardedReadonlyCacheStats()).toMatchObject({ hits: 0, misses: 1 });

    for (let i = 0; i < 4; i += 1) {
      const hit = readProjectDocumentRecordReadonlyCached(dir);
      expect(hit).toBe(first);
    }
    expect(getProjectShardedReadonlyCacheStats()).toMatchObject({ hits: 4, misses: 1 });

    // 2b. `invalidateParsedProjectDocumentCache(rootFile)` (with trailing `project.yaml`)
    //     cascades to evict `shardedReadonlyCache` immediately.
    invalidateParsedProjectDocumentCache(rootFile);
    const afterCascade = readProjectDocumentRecordReadonlyCached(dir);
    expect(afterCascade).not.toBe(first);
    expect(getProjectShardedReadonlyCacheStats()).toMatchObject({ hits: 4, misses: 2 });

    // 3. Shard modification invalidates cache cleanly.
    writeFileSync(cardsShard, 'asset_cards:\n  - id: char-c\n    type: character\n', 'utf8');
    ageFiles([cardsShard], 3);
    const updated = readProjectDocumentRecordReadonlyCached(dir);
    expect((updated?.asset_cards as Array<{ id: string }>)[0]?.id).toBe('char-c');
    expect(getProjectShardedReadonlyCacheStats().misses).toBe(3);

    // 4. Hardlink on monolithic project.yaml bypasses cache (Fail-Closed).
    const monoDir = mkdtempSync(path.join(tmpdir(), 'se-mono-cache-'));
    tempDirs.push(monoDir);
    const monoFile = path.join(monoDir, 'project.yaml');
    writeFileSync(monoFile, 'meta:\n  id: mono-1\n', 'utf8');
    ageFiles([monoFile]);
    resetProjectShardedReadonlyCacheStats();
    const m1 = readProjectDocumentRecordReadonlyCached(monoDir);
    const m2 = readProjectDocumentRecordReadonlyCached(monoDir);
    expect(m1).toBe(m2);
    expect(getProjectShardedReadonlyCacheStats()).toMatchObject({ hits: 1, misses: 1 });

    linkSync(monoFile, path.join(monoDir, 'hardlink.yaml'));
    const hitsBeforeHardlink = getProjectShardedReadonlyCacheStats().hits;
    const m3 = readProjectDocumentRecordReadonlyCached(monoDir);
    expect((m3?.meta as { id: string }).id).toBe('mono-1');
    expect(getProjectShardedReadonlyCacheStats().hits).toBe(hitsBeforeHardlink);

    // 5. Symlinked project.yaml bypasses cache (Fail-Closed).
    const symDir = mkdtempSync(path.join(tmpdir(), 'se-sym-cache-'));
    tempDirs.push(symDir);
    const symTarget = path.join(symDir, 'real.yaml');
    const symFile = path.join(symDir, 'project.yaml');
    writeFileSync(symFile, 'meta:\n  id: sym-1\n', 'utf8');
    ageFiles([symFile]);
    readProjectDocumentRecordReadonlyCached(symDir);
    renameSync(symFile, symTarget);
    try {
      symlinkSync(symTarget, symFile, 'file');
      const hitsBeforeSym = getProjectShardedReadonlyCacheStats().hits;
      const s1 = readProjectDocumentRecordReadonlyCached(symDir);
      expect((s1?.meta as { id: string }).id).toBe('sym-1');
      expect(getProjectShardedReadonlyCacheStats().hits).toBe(hitsBeforeSym);
    } catch {
      // Symlink creation may require elevated privilege on some Windows hosts.
    }
  });
});
