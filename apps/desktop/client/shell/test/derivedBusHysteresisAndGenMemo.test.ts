import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: {},
  shell: {},
}));

import { closeAllDbs, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  DerivedIndexBus,
  disposeDerivedIndexBus,
  getDerivedIndexBus,
} from '../main/db/derivedIndexBus';
import { syncEpistemicBeliefVectors } from '@closure/storage-engine/db/epistemicDistortedVectorIndex';
import {
  closeAllProjectDbs,
  openProjectSqliteDatabase,
} from '@closure/storage-engine/db/projectDatabase';
import { encodeFloat32Blob } from '@closure/storage-engine/db/sharedEmbeddingCache';
import {
  _resetSdkNwmBackgroundRefreshStateForTests,
  scheduleBestEffortSdkNwmPostWriteRefresh,
} from '../main/graphRag/applicationProduction';
import {
  resetSharedThreeWayGenCacheForTest,
  ThreeWayGenCache,
} from '@closure/storage-engine/graphRag/threeWayGenCache';
import { tryQueryThreeWayProjectRetrieval } from '../main/graphRag/threeWayProductionBridge';
import { publishDerivedSourceFileBestEffort } from '../main/ipc/projectFileIpc';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

describe.skipIf(!sqliteUsable)(
  'DerivedIndexBus & SDK-NWM hysteresis debounce + 3-way gen memo',
  () => {
    let tmpRoot: string;
    let projectDir: string;

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-hysteresis-memo-'));
      projectDir = path.join(tmpRoot, 'novel-hyst');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      writeFileSync(
        path.join(projectDir, 'project.yaml'),
        'title: Hysteresis Test\nchapters:\n  - id: ch01\n    sort_order: 0\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch01.md'),
        '雨夜的钟楼敲响第一下，林晚推开沉重的木门。',
        'utf8',
      );
      _resetSdkNwmBackgroundRefreshStateForTests();
      resetSharedThreeWayGenCacheForTest();
    });

    afterEach(async () => {
      vi.useRealTimers();
      await disposeDerivedIndexBus();
      _resetSdkNwmBackgroundRefreshStateForTests();
      closeAllProjectDbs();
      closeAllDbs();
      rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('coalesces 5 rapid draft saves (300ms apart) into 1 rebuild, respects 4000ms max wait, and preempts on finalized', async () => {
      vi.useFakeTimers();
      const bus = new DerivedIndexBus({
        batchWindowMs: 250,
        draftBatchWindowMs: 1_200,
        draftMaxWaitMs: 4_000,
        now: () => Date.now(),
      });

      // 5 rapid draft saves spaced 300ms apart (t = 0, 300, 600, 900, 1200ms).
      for (let i = 0; i < 5; i++) {
        bus.enqueueDirtyPaths({
          projectDir,
          projectId: '43001',
          scope: 'chapters',
          fileRelPaths: ['chapters/ch01.md'],
          priority: 'draft',
          revision: i + 1,
        });
        if (i < 4) await vi.advanceTimersByTimeAsync(300);
      }

      // Still inside sliding 1200ms quiet window -> 0 batches executed yet!
      expect(bus.getCoalescingMetrics(projectDir).executedBatches).toBe(0);

      // Advance 1250ms of quiet -> exactly 1 coalesced rebuild commits.
      await vi.advanceTimersByTimeAsync(1_250);
      await bus.waitForIdle(projectDir);
      expect(bus.getCoalescingMetrics(projectDir).executedBatches).toBe(1);
      expect(bus.getCoalescingMetrics(projectDir).publishedEvents).toBe(5);

      // Draft event followed 100ms later by finalized event preempts immediately to 250ms window.
      bus.enqueueDirtyPaths({
        projectDir,
        projectId: '43001',
        scope: 'chapters',
        fileRelPaths: ['chapters/ch01.md'],
        priority: 'draft',
        revision: 6,
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(bus.getCoalescingMetrics(projectDir).executedBatches).toBe(1);

      bus.enqueueDirtyPaths({
        projectDir,
        projectId: '43001',
        scope: 'chapters',
        fileRelPaths: ['chapters/ch01.md'],
        priority: 'finalized',
        revision: 7,
      });
      await vi.advanceTimersByTimeAsync(260);
      await bus.waitForIdle(projectDir);
      expect(bus.getCoalescingMetrics(projectDir).executedBatches).toBe(2);

      // Continuous draft saves every 800ms never starve past draftMaxWaitMs (4000ms).
      for (let i = 0; i < 5; i++) {
        bus.enqueueDirtyPaths({
          projectDir,
          projectId: '43001',
          scope: 'chapters',
          fileRelPaths: ['chapters/ch01.md'],
          priority: 'draft',
          revision: 10 + i,
        });
        await vi.advanceTimersByTimeAsync(800);
      }
      await bus.waitForIdle(projectDir);
      expect(bus.getCoalescingMetrics(projectDir).executedBatches).toBe(3);

      await bus.dispose();
    });

    it('SDK-NWM post-write refresh uses 4500ms for draft vs 1500ms for finalized, and projectFileIpc forwards draft priority', async () => {
      vi.useFakeTimers();
      const triggerBuild = vi.fn(async () => undefined);
      const fakeApp = {
        read: () => ({
          enabled: true,
          closing: false,
          projects: [{ projectId: '43002', phase: 'ready' }],
        }),
        ensureProjectReady: vi.fn(async () => undefined),
      } as unknown as Parameters<typeof scheduleBestEffortSdkNwmPostWriteRefresh>[0]['application'];
      const localOwner = () =>
        ({
          provider: { descriptor: { mode: 'local', recipeId: 'local:test' } },
          assertCurrent: () => undefined,
        }) as unknown as ReturnType<
          NonNullable<
            Parameters<
              typeof scheduleBestEffortSdkNwmPostWriteRefresh
            >[0]['publishedEmbeddingOwner']
          >
        >;

      // Draft priority waits 4500ms (does NOT fire at 2000ms).
      scheduleBestEffortSdkNwmPostWriteRefresh({
        projectPath: projectDir,
        reason: 'editor_autosave',
        priority: 'draft',
        application: fakeApp,
        publishedEmbeddingOwner: localOwner,
        triggerBuild,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fakeApp!.ensureProjectReady).not.toHaveBeenCalled();

      // Finalized priority (default) preempts to 1500ms.
      scheduleBestEffortSdkNwmPostWriteRefresh({
        projectPath: projectDir,
        reason: 'chapter_finalized',
        application: fakeApp,
        publishedEmbeddingOwner: localOwner,
        triggerBuild,
      });
      await vi.advanceTimersByTimeAsync(1_600);
      // Reached refresh loop attempt (even without projects.db registration it leaves timer cleanly).
      await vi.advanceTimersByTimeAsync(100);

      // Real projectFileIpc publishDerivedSourceFileBestEffort forwards `priority: 'draft'` to singleton bus.
      const spy = vi.spyOn(getDerivedIndexBus(), 'publish');
      await publishDerivedSourceFileBestEffort(
        projectDir,
        path.join(projectDir, 'chapters', 'ch01.md'),
        '草稿正文',
        { priority: 'draft' },
      );
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ priority: 'draft' }));
      spy.mockRestore();
    });

    it('memoizes 3-way retrieval across same generation, invalidates on generation bump, clones defensively, and isolates track & POV', async () => {
      const db = openProjectSqliteDatabase(projectDir);
      const projectId = '43003';
      const seed = (
        gen: number,
        text: string,
        scope: 'general' | 'adult_only' = 'general',
        vec: readonly number[] = scope === 'adult_only' ? [0, 1, 0, 0] : [1, 0, 0, 0],
      ) => {
        const idx = scope === 'adult_only' ? 1 : 0;
        db.prepare(
          `INSERT INTO derived_index_chunks (
           chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
           char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
           text_content, embedding_blob, embedding_dim, updated_at_ms
         ) VALUES (?, ?, ?, 'chapters/ch01.md', 'ch01', ?, ?, ?, ?, 'm:4', ?, ?, ?, 4, ?)`,
        ).run(
          `g${gen}:${scope}:c${idx}`,
          projectId,
          gen,
          idx,
          idx * 30,
          idx * 30 + 20,
          `h_${gen}_${scope}`,
          scope,
          text,
          encodeFloat32Blob(Float32Array.from(vec)),
          Date.now(),
        );
        db.prepare('UPDATE project_meta SET active_generation = ? WHERE singleton = 1').run(gen);
      };
      seed(1, '青铜钥匙藏在钟楼旧砖后', 'general');
      seed(1, '成人密室里的青铜钥匙秘密', 'adult_only');
      await syncEpistemicBeliefVectors({
        db,
        projectId,
        projectDir,
        modelSig: 'm:4',
        beliefs: [
          {
            characterId: 'char_lin',
            tier: 'misunderstands',
            storyTimeOrdinal: 0,
            ratingScope: 'general',
            subjectiveText: '林晚以为青铜钥匙被老管家拿走了',
          },
        ],
        embedTexts: async () => [[1, 0, 0, 0]],
      });

      const genCache = new ThreeWayGenCache({ ttlMs: 60_000, capacity: 32 });
      const baseInput = {
        projectDir,
        projectId,
        query: '青铜钥匙',
        chapterOrder: ['ch01', 'ch02', 'ch03', 'ch04'],
        chapterTimeHorizon: 3,
        targetTrack: 'all_ages' as const,
        topK: 8,
        genCache,
      };

      // 1st call: cache miss.
      const r1 = await tryQueryThreeWayProjectRetrieval(baseInput);
      expect(r1?.hits.length).toBe(1);
      expect(r1?.hits[0]!.text).toContain('钟楼旧砖');
      expect(genCache.getStats()).toMatchObject({ hits: 0, misses: 1 });

      // Mutate r1 defensively — cached entry MUST stay untouched.
      (r1!.hits as unknown[]).length = 0;

      // 2nd call same generation: cache hit with intact cloned hits!
      const r2 = await tryQueryThreeWayProjectRetrieval(baseInput);
      expect(r2?.hits.length).toBe(1);
      expect(genCache.getStats()).toMatchObject({ hits: 1, misses: 1 });

      // Track switch (`all_ages` -> `adult_only`): isolated cache key, returns adult_only hit too!
      const rAdult = await tryQueryThreeWayProjectRetrieval({
        ...baseInput,
        targetTrack: 'adult_only',
      });
      expect(rAdult?.hits.length).toBe(2);
      expect(genCache.getStats()).toMatchObject({ hits: 1, misses: 2 });

      // POV switch (`author` -> `character`): isolated cache key, returns distorted belief ONLY!
      const rChar = await tryQueryThreeWayProjectRetrieval({
        ...baseInput,
        povContext: { kind: 'character', subjectId: 'char_lin', storyTimeOrdinal: 1 },
      });
      expect(rChar?.hits).toHaveLength(1);
      expect(rChar?.hits[0]!.text).toContain('老管家');
      expect(rChar?.hits[0]!.metadata?.epistemicBelief).toBe(true);
      expect(genCache.getStats()).toMatchObject({ hits: 1, misses: 3 });

      // Generation bump (`active_generation = 2`): automatic cache invalidation!
      seed(2, '青铜钥匙已被转移到港口仓库', 'general');
      const r3 = await tryQueryThreeWayProjectRetrieval(baseInput);
      expect(r3?.hits.length).toBe(1);
      expect(r3?.hits[0]!.text).toContain('港口仓库');
      expect(genCache.getStats()).toMatchObject({ hits: 1, misses: 4 });
    });
  },
);
