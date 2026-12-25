import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import {
  ProposalOverlayManager,
  TurnWriteJournal,
  type SessionState,
} from '@closure/desktop-agent';
import { WORLD_SIM_V2_IPC_CHANNELS, type PromiseRegistry } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('node:path') as typeof import('node:path');
  return nodePath.join(nodeOs.tmpdir(), `closure-w10-1b-${process.pid}-${Date.now()}`);
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = { ...actual, homedir: () => TEST_HOME };
  return { ...patched, default: patched };
});

const mockElectronIpcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);

vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  ipcMain: {
    handle: (
      channel: string,
      listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ) => {
      mockElectronIpcHandlers.set(channel, listener);
    },
    removeHandler: (channel: string) => {
      mockElectronIpcHandlers.delete(channel);
    },
  },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { trashItem: vi.fn().mockResolvedValue(undefined) },
}));

const mockSessions = new Map<string, Partial<SessionState>>();

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    getAgentSession: (sessionId: string) =>
      mockSessions.get(sessionId) ?? actual.getAgentSession(sessionId),
  };
});

import { closeAllDbs, closeDb, getDb, openManagedSqliteDatabase } from '../main/db/index';
import {
  findOpenForeshadows,
  reindexForeshadowRegistry,
  upsertForeshadowViaPromiseRegistry,
} from '../main/db/foreshadowIndexer';
import { reindexAssetCards } from '../main/db/assetCardsIndexer';
import { closeProjectSqliteDatabase, openProjectSqliteDatabase } from '../main/db/projectDatabase';
import { listForeshadowItems } from '../main/foreshadow/foreshadowLedgerService';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { commitSimTick, listActorAgendaClocks } from '../main/db/worldSimV2Repository';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  registerShowcaseSenderProjectResolver,
  SHOWCASE_SANDBOX_PROJECT_ID_CONST,
} from '../main/core/showcaseExecutionPolicy';
import { registerWorldSimV2Ipc } from '../main/ipc/worldSimV2Ipc';
import { registerCocreationKernelIpc } from '../main/ipc/cocreationKernelIpc';
import { createCocreationKernelService } from '../main/runtime/cocreationKernelService';
import { readPromiseWorkspace } from '../main/foreshadow/promiseWorkspaceService';
import {
  executeSyncChapterStateForTool,
  listStaleChaptersForProject,
} from '../main/ipc/closureChainIpc';
import { executeSafeDelete } from '../main/ipc/safeDeleteCoordinator';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { markChapterDerivationStale } from '../main/db/chapterDerivationState';
import type { ResolvedSecurityScope } from '../main/security/securityAndScopeMiddleware';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

type IpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> | unknown;

function createFakeIpc() {
  const handlers = new Map<string, IpcHandler>();
  return {
    ipc: {
      handle: (channel: string, listener: IpcHandler) => {
        handlers.set(channel, listener);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
    invoke: async <T = unknown>(
      channel: string,
      event: IpcMainInvokeEvent,
      ...args: unknown[]
    ): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler: ${channel}`);
      return (await fn(event, ...args)) as T;
    },
  };
}

function makeMainFrameEvent(senderId = 710): IpcMainInvokeEvent {
  const mainFrame = { frameTreeNodeId: 1, isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function makeScope(
  track: 'all_ages' | 'dual_track_public' | 'adult_only' = 'all_ages',
): ResolvedSecurityScope {
  const allowAdult = track === 'adult_only';
  return {
    executionPolicy: { mode: 'normal', allowWrite: true, allowBilling: true },
    effectivePermissionMode: 'execution',
    ratingTrack: {
      track,
      allowAdult,
      ratingScope: allowAdult ? 'adult_only' : 'general',
      source: 'book_profile',
      reason: 'test-scope',
    },
  } as unknown as ResolvedSecurityScope;
}

function createTempDualTrackProject(prefix: string): { projectDir: string; projectId: string } {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  allowPath(projectDir);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings', 'r18'), { recursive: true });
  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }, null, 2),
    'utf8',
  );
  const base = createEmptyProjectDocument('双轨测试书', 'novel') as Record<string, any>;
  const doc = {
    ...base,
    novel: {
      ...base.novel,
      chapters: [
        {
          id: 'ch-001',
          title: '第一章 公开启程',
          sort_order: 0,
          episodeRefs: ['ep-01'],
          sections: [
            { id: 'sec-1', title: '一', sort_order: 0, content_file: 'chapters/ch-001.md' },
          ],
        },
        {
          id: 'ch-r18',
          title: '番外 暗夜秘境',
          sort_order: 1,
          episodeRefs: ['ep-r18'],
          distributionMode: 'internal_unlocked',
          sections: [
            { id: 'sec-2', title: '二', sort_order: 0, content_file: 'chapters/ch-r18.md' },
          ],
        },
      ],
    },
    episode_outlines: [
      { id: 'ep-01', index: 0, title: '第一集 启程', summary: '公开集纲' },
      {
        id: 'ep-r18',
        index: 1,
        title: '暗夜集纲',
        summary: '成人限定集纲',
        ratingScope: 'adult_only',
      },
    ],
    scene_graph: {
      nodes: [
        {
          id: 'scene-01',
          episodeId: 'ep-01',
          title: '港口启程',
          summary: '公开场景',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
        },
        {
          id: 'scene-r18',
          episodeId: 'ep-r18',
          title: '密室之夜',
          summary: '成人场景',
          ratingScope: 'adult_only',
          storyTime: 2,
          presentationOrder: { chapter: 2, pos: 0 },
        },
      ],
      edges: [],
      lines: [],
    },
    asset_cards: [
      {
        id: 'char-pub',
        type: 'character',
        name: '林青',
        characterTier: 'B',
        basics: { aliases: ['阿青'] },
      },
      {
        id: 'char-r18',
        type: 'character',
        name: '夜魅',
        characterTier: 'S',
        tags: ['R18'],
        ratingScope: 'adult_only',
        basics: { aliases: ['绯夜'] },
      },
    ],
    promise_registry: {
      promises: [
        {
          id: 'p-pub',
          title: '青铜怀表',
          summary: '主角在码头拾得的怀表',
          status: 'open',
          importance: 0.8,
          category: 'foreshadow',
          related_asset_ids: ['char-pub'],
          source_type: 'manual',
          related_promise_ids: [],
          tags: [],
          sourceRefs: [],
          autoFulfill: true,
        },
        {
          id: 'p-r18',
          title: '暗夜契约',
          summary: '仅限成人线的秘契',
          status: 'open',
          importance: 0.95,
          category: 'foreshadow',
          related_asset_ids: ['char-r18'],
          source_type: 'manual',
          related_promise_ids: [],
          tags: ['R18'],
          sourceRefs: [],
          autoFulfill: true,
        },
      ],
      beats: [
        {
          id: 'beat-pub-plant',
          promiseId: 'p-pub',
          sceneRef: 'scene-01',
          episodeId: 'ep-01',
          kind: 'plant',
          grounding: '原文锚点：青铜怀表微微发烫',
          note: '不可丢失的埋设说明',
        },
        {
          id: 'beat-pub-adv',
          promiseId: 'p-pub',
          sceneRef: 'scene-01',
          episodeId: 'ep-01',
          kind: 'advance',
          note: '推进节拍',
        },
        {
          id: 'beat-r18-plant',
          promiseId: 'p-r18',
          sceneRef: 'scene-r18',
          episodeId: 'ep-r18',
          kind: 'plant',
          note: '成人埋设',
        },
      ],
      arrangements: [],
      occurrences: [],
      version: 1,
      updatedBy: 'user',
    },
    field_metadata: {
      promise_registry: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
      asset_cards: { version: 1, source: 'user', locked: false, dependsOn: [], stale: false },
    },
  };
  writeFileSync(path.join(projectDir, 'project.yaml'), yaml.stringify(doc), 'utf8');
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-001.md'),
    '# 第一章 公开启程\n\n海风吹过港口。\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-r18.md'),
    '---\ndistribution_mode: internal_unlocked\nrating_scope: adult_only\n---\n# 番外 暗夜秘境\n\n成人章正文。\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'r18', 'secret.md'),
    '# 机密\n\n成人设定。\n',
    'utf8',
  );

  const registered = ensureProject({
    name: '双轨测试书',
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
  return { projectDir, projectId: registered.projectId };
}

describe.skipIf(!sqliteUsable)(
  'Wave 10 线 1B：Shell IPC / 索引器 / Promise Workspace / CoCreation Kernel 双轨与写锁同步',
  () => {
    const tempDirs: string[] = [];
    const disposers: Array<() => void> = [];

    afterEach(() => {
      mockSessions.clear();
      mockElectronIpcHandlers.clear();
      registerShowcaseSenderProjectResolver(() => undefined);
      while (disposers.length > 0) disposers.pop()?.();
      closeAllDbs();
      closeDb();
      while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        revokePath(dir);
        try {
          closeProjectSqliteDatabase(dir);
        } catch {
          /* ignore */
        }
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
      try {
        rmSync(TEST_HOME, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });

    it('S1-P0-5: closure_foreshadow enforces rating_scope column, Fail-Closed default & 00000 sandbox filtering', () => {
      const { projectDir, projectId } = createTempDualTrackProject('w10-p05-');
      tempDirs.push(projectDir);
      const doc = loadProject(projectDir) as Record<string, unknown>;
      const registry = doc.promise_registry as PromiseRegistry;

      const written = reindexForeshadowRegistry(registry, projectId, {
        projectDir,
        projectDoc: doc,
      });
      expect(written).toBe(2);

      // Default Fail-Closed (no allowAdult): hides adult_only foreshadow
      const defaultHits = findOpenForeshadows(projectId);
      expect(defaultHits.map((h) => h.foreshadowId)).toEqual(['p-pub']);

      // Explicit allowAdult: true returns both
      const adultHits = findOpenForeshadows(projectId, undefined, { allowAdult: true });
      expect(adultHits.map((h) => h.foreshadowId).sort()).toEqual(['p-pub', 'p-r18']);

      // 00000 showcase sandbox NEVER leaks adult_only even if allowAdult: true is passed
      const showcaseRegistry: PromiseRegistry = {
        ...registry,
        promises: registry.promises.map((p) => ({ ...p, id: `demo-${p.id}` })),
        beats: registry.beats.map((b) => ({
          ...b,
          id: `demo-${b.id}`,
          promiseId: `demo-${b.promiseId}`,
        })),
      };
      reindexForeshadowRegistry(showcaseRegistry, SHOWCASE_SANDBOX_PROJECT_ID_CONST, {
        projectDoc: doc,
      });
      const showcaseHits = findOpenForeshadows(SHOWCASE_SANDBOX_PROJECT_ID_CONST, undefined, {
        allowAdult: true,
      });
      expect(showcaseHits.map((h) => h.foreshadowId)).toEqual(['demo-p-pub']);
    });

    it('S1-P1-2: upsertForeshadowViaPromiseRegistry preserves beats, maps chapterId->episodeId, enforces field lock/version & dual-track, and assetCardsIndexer syncs project_foreshadow_items', async () => {
      const { projectDir, projectId } = createTempDualTrackProject('w10-p12-');
      tempDirs.push(projectDir);

      // 1. Upsert existing public promise -> preserves beat grounding/note/sceneRef & advance beat + maps ch-001 -> ep-01
      const res = await upsertForeshadowViaPromiseRegistry(
        {
          projectPath: projectDir,
          projectId,
          itemId: 'p-pub',
          kind: 'foreshadow',
          title: '青铜怀表（修订）',
          summary: '码头拾得的旧怀表',
          plantedChapter: 'ch-001',
          plantedChapterOrder: 1,
        },
        makeScope('all_ages'),
      );
      expect(res.record.title).toBe('青铜怀表（修订）');

      const updatedDoc = loadProject(projectDir) as Record<string, any>;
      const plantBeat = updatedDoc.promise_registry.beats.find(
        (b: any) => b.promiseId === 'p-pub' && b.kind === 'plant',
      );
      const advBeat = updatedDoc.promise_registry.beats.find(
        (b: any) => b.promiseId === 'p-pub' && b.kind === 'advance',
      );
      expect(plantBeat.id).toBe('beat-pub-plant');
      expect(plantBeat.sceneRef).toBe('scene-01');
      expect(plantBeat.episodeId).toBe('ep-01');
      expect(plantBeat.grounding).toBe('原文锚点：青铜怀表微微发烫');
      expect(plantBeat.note).toBe('不可丢失的埋设说明');
      expect(advBeat).toBeDefined();
      expect(updatedDoc.field_metadata.promise_registry.version).toBe(2);
      expect(updatedDoc.field_metadata.promise_registry.stale).toBe(false);

      // 2. Dual-track rejections under all_ages: adult content, adult holderCharacter, adult plantedChapter
      await expect(
        upsertForeshadowViaPromiseRegistry(
          {
            projectPath: projectDir,
            kind: 'foreshadow',
            title: '普通标题',
            summary: '包含 [ADULT_ONLY] 秘闻',
            plantedChapterOrder: 1,
          },
          makeScope('all_ages'),
        ),
      ).rejects.toThrow(/rating-track-blocked/);
      await expect(
        upsertForeshadowViaPromiseRegistry(
          {
            projectPath: projectDir,
            kind: 'foreshadow',
            title: '角色伏笔',
            holderCharacter: '夜魅',
            plantedChapterOrder: 1,
          },
          makeScope('all_ages'),
        ),
      ).rejects.toThrow(/rating-track-blocked/);
      await expect(
        upsertForeshadowViaPromiseRegistry(
          {
            projectPath: projectDir,
            kind: 'foreshadow',
            title: '章节伏笔',
            plantedChapter: 'ch-r18',
            plantedChapterOrder: 2,
          },
          makeScope('all_ages'),
        ),
      ).rejects.toThrow(/rating-track-blocked/);

      // 3. Field lock enforcement: field_metadata.promise_registry.locked === true rejects upsert
      updatedDoc.field_metadata.promise_registry.locked = true;
      saveProject(projectDir, updatedDoc as any);
      await expect(
        upsertForeshadowViaPromiseRegistry(
          {
            projectPath: projectDir,
            itemId: 'p-pub',
            kind: 'foreshadow',
            title: '尝试破锁',
            plantedChapterOrder: 1,
          },
          makeScope('all_ages'),
        ),
      ).rejects.toThrow(/Field promise_registry is locked/);

      // 4. assetCardsIndexer passes projectDir/projectDoc so project_foreshadow_items updates immediately on reindex
      updatedDoc.field_metadata.promise_registry.locked = false;
      updatedDoc.promise_registry.promises.push({
        id: 'p-new-direct',
        title: '新直写伏笔',
        summary: '直接落盘的伏笔',
        status: 'open',
        importance: 0.7,
        category: 'promise',
        related_asset_ids: [],
        source_type: 'manual',
        related_promise_ids: [],
        tags: [],
        sourceRefs: [],
        autoFulfill: true,
      });
      saveProject(projectDir, updatedDoc as any);
      await reindexAssetCards(projectDir, { resolveModel: () => null });
      const pDb = openProjectSqliteDatabase(projectDir);
      const syncedItems = listForeshadowItems(pDb, { projectId, targetTrack: 'adult_only' });
      expect(syncedItems.some((item) => item.itemId === 'p-new-direct')).toBe(true);

      // 5. BLOCKER-4 regression: chapter marked adult ONLY via settings/chapter-rule-overrides.json
      // must classify as adult_only in global closure_foreshadow after upsertForeshadowViaPromiseRegistry
      // and never leak into findOpenForeshadows(allowAdult: false).
      const docForOverride = loadProject(projectDir) as Record<string, any>;
      docForOverride.novel.chapters.push({
        id: 'ch-override-r18',
        title: '间章 秘境',
        sort_order: 2,
        episodeRefs: ['ep-override-r18'],
        sections: [
          { id: 'sec-ov', title: '三', sort_order: 0, content_file: 'chapters/ch-override-r18.md' },
        ],
      });
      docForOverride.episode_outlines.push({
        id: 'ep-override-r18',
        index: 2,
        title: '间章集纲',
        summary: '普通表面摘要',
      });
      saveProject(projectDir, docForOverride as any);
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch-override-r18.md'),
        '# 间章 秘境\n\n正文。\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            overrides: {
              'ch-override-r18': {
                distributionMode: 'internal_unlocked',
                canonMemoryPolicy: 'isolated_if_branch',
              },
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      await upsertForeshadowViaPromiseRegistry(
        {
          projectPath: projectDir,
          projectId,
          itemId: 'fs-override-adult',
          kind: 'foreshadow',
          title: '纯表面标题伏笔',
          summary: '表面无敏感词但埋设在 overrides 成人章',
          plantedChapter: 'ch-override-r18',
          plantedChapterOrder: 3,
        },
        makeScope('adult_only'),
      );
      const dbRow = getDb()
        .prepare(
          'SELECT rating_scope FROM closure_foreshadow WHERE project_id = ? AND foreshadow_id = ?',
        )
        .get(projectId, 'fs-override-adult') as { rating_scope: string } | undefined;
      expect(dbRow?.rating_scope).toBe('adult_only');
      expect(
        findOpenForeshadows(projectId, undefined, { allowAdult: false }).some(
          (h) => h.foreshadowId === 'fs-override-adult',
        ),
      ).toBe(false);
      expect(
        findOpenForeshadows(projectId).some((h) => h.foreshadowId === 'fs-override-adult'),
      ).toBe(false);
      expect(
        findOpenForeshadows(projectId, undefined, { allowAdult: true }).some(
          (h) => h.foreshadowId === 'fs-override-adult',
        ),
      ).toBe(true);
    });

    it('S1-P1-3: worldSimV2Ipc write entrypoints enforce dual-track isolation, asset_cards field lock & metadata version bump', async () => {
      const { projectDir, projectId } = createTempDualTrackProject('w10-p13-');
      tempDirs.push(projectDir);

      const ev = makeMainFrameEvent(711);
      registerShowcaseSenderProjectResolver(() => projectDir);
      disposers.push(registerWorldSimV2Ipc());
      const invokeWorldSim = async <T = any>(channel: string, payload: unknown): Promise<T> => {
        const fn = mockElectronIpcHandlers.get(channel);
        if (!fn) throw new Error(`Missing handler: ${channel}`);
        return (await fn(ev, payload)) as T;
      };

      // 1. promoteCharacterToActiveActor rejects hidden adult card with zero existence/name oracle
      const promoAdult = await invokeWorldSim(
        WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
        {
          projectPath: projectDir,
          characterId: 'char-r18',
          confirmedByAuthor: true,
        },
      );
      expect(promoAdult.ok).toBe(false);
      expect(promoAdult.error).toContain('未找到角色设定卡');
      expect(promoAdult.error).not.toContain('夜魅');

      // 2. promoteCharacterToActiveActor enforces field_metadata.asset_cards.locked
      const lockedDoc = loadProject(projectDir) as Record<string, any>;
      lockedDoc.field_metadata.asset_cards.locked = true;
      saveProject(projectDir, lockedDoc as any);
      const promoLocked = await invokeWorldSim(
        WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
        {
          projectPath: projectDir,
          characterId: 'char-pub',
          confirmedByAuthor: true,
        },
      );
      expect(promoLocked.ok).toBe(false);
      expect(promoLocked.blockedByLock).toBe(true);

      // Unlock and promote public character -> bumps asset_cards version
      lockedDoc.field_metadata.asset_cards.locked = false;
      saveProject(projectDir, lockedDoc as any);
      const promoPub = await invokeWorldSim(
        WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
        {
          projectPath: projectDir,
          characterId: 'char-pub',
          confirmedByAuthor: true,
        },
      );
      expect(promoPub.ok).toBe(true);
      const afterPromoDoc = loadProject(projectDir) as Record<string, any>;
      expect(afterPromoDoc.field_metadata.asset_cards.version).toBe(2);

      // 3. applyStarterPack skips hidden adult S-tier character card on public track
      const starterRes = await invokeWorldSim(WORLD_SIM_V2_IPC_CHANNELS.applyStarterPack, {
        projectPath: projectDir,
        packId: 'worldsim-historical-court',
      });
      expect(starterRes.ok).toBe(true);
      const allClocks = listActorAgendaClocks(projectId, { includeInactive: true });
      expect(allClocks.some((c) => c.actorId === 'char-r18')).toBe(false);

      // 4. rollbackLastTick & overrideItem reject adult tick / adult actor clock on public track
      const nowIso = new Date().toISOString();
      const adultTick = commitSimTick({
        projectId,
        triggerKind: 'manual',
        autonomyMode: 'undercurrent_auto',
        asOfEpisodeId: 'ep-r18',
        storyTimeDeltaDays: 1,
        auditSummary: {
          passedCount: 1,
          blockedCount: 0,
          warningCount: 0,
          safetyAnchorSaved: false,
          note: '成人暗流',
        },
        actorClocks: [
          {
            clockId: 'clock-r18-1',
            projectId,
            actorId: 'char-r18',
            actorName: '夜魅',
            tier: 'S',
            agendaTitle: '暗夜秘谋',
            publicStance: '隐藏',
            privateScheme: '成人阴谋',
            activeSuperiorityChips: [],
            flipThreshold: { ruleSummary: '阈值', currentPressure: 0, triggered: false },
            steps: [
              {
                stepId: 's1',
                order: 1,
                title: '第一步',
                defaultUnmannedAction: '推进',
                triggerCondition: { targetStoryTimeDays: 1 },
                status: 'in_progress',
              },
            ],
            unmannedOutcome: '完成',
            authorOverride: 'none',
            origin: 'seed_from_card',
            updatedAt: nowIso,
          },
        ],
        createdAt: nowIso,
      });

      const rbRes = await invokeWorldSim(WORLD_SIM_V2_IPC_CHANNELS.rollbackLastTick, {
        projectPath: projectDir,
        simTickId: adultTick.tick.tickId,
      });
      expect(rbRes.ok).toBe(false);

      const ovRes = await invokeWorldSim(WORLD_SIM_V2_IPC_CHANNELS.overrideItem, {
        projectPath: projectDir,
        itemKind: 'actor_agenda',
        itemId: 'clock-r18-1',
        action: 'ignore',
      });
      expect(ovRes.ok).toBe(false);
    });

    it('S1-P1-4: readPromiseWorkspace filters adult promises/episodes on public track and avoids crashing in 00000 sandbox', async () => {
      const { projectDir } = createTempDualTrackProject('w10-p14-');
      tempDirs.push(projectDir);

      const hostCtx = {
        source: 'user' as const,
        assertCurrent: async () => undefined,
      };
      const res = await readPromiseWorkspace({ projectDir }, hostCtx);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.progress.entries.map((e) => e.subject.id)).toEqual(['p-pub']);
        expect((res.episodeOutlines ?? []).map((e) => e.id)).toEqual(['ep-01']);
      }

      // 00000 showcase sandbox path: readPromiseWorkspace stays read-only and never crashes on ensureDialogueHost
      const sandboxBase = mkdtempSync(path.join(os.tmpdir(), 'w10-showcase-'));
      tempDirs.push(sandboxBase);
      const showcaseDir = path.join(sandboxBase, 'showcase-sandbox', 'magical-girl-rice-shower');
      mkdirSync(path.join(showcaseDir, 'chapters'), { recursive: true });
      allowPath(showcaseDir);
      const showcaseBaseDoc = createEmptyProjectDocument('示范书', 'novel') as Record<string, any>;
      writeFileSync(
        path.join(showcaseDir, 'project.yaml'),
        yaml.stringify({
          ...showcaseBaseDoc,
          novel: {
            ...showcaseBaseDoc.novel,
            chapters: [
              {
                id: 'ch-01',
                title: '第一章',
                sort_order: 0,
                episodeRefs: ['ep-01'],
                sections: [
                  { id: 's-1', title: '一', sort_order: 0, content_file: 'chapters/ch-01.md' },
                ],
              },
            ],
          },
          episode_outlines: [{ id: 'ep-01', index: 0, title: '第一集', summary: '公开' }],
          scene_graph: { nodes: [], edges: [], lines: [] },
          promise_registry: {
            promises: [
              {
                id: 'p-demo',
                title: '示范伏笔',
                summary: '公开示范',
                status: 'open',
                importance: 0.5,
                category: 'promise',
                related_asset_ids: [],
                source_type: 'manual',
                related_promise_ids: [],
                tags: [],
                sourceRefs: [],
                autoFulfill: true,
              },
            ],
            beats: [],
            arrangements: [],
            occurrences: [],
            version: 1,
            updatedBy: 'user',
          },
        }),
        'utf8',
      );
      ensureProject({
        name: '示范书',
        type: 'novel',
        localFingerprint: showcaseDir,
        path: showcaseDir,
      });
      const showcaseRes = await readPromiseWorkspace({ projectDir: showcaseDir }, hostCtx);
      expect(showcaseRes.ok).toBe(true);
      if (showcaseRes.ok) {
        expect(showcaseRes.progress.entries.map((e) => e.subject.id)).toEqual(['p-demo']);
      }
    });

    it('S1-P1-5 & S1-P1-6 & #723: proposalOverlay/turnReverseUndo enforce dual-track scope, 8+1 rename enum accepted, closureChainIpc filters stale/sync adult chapters & safeDelete syncs indexes', async () => {
      const { projectDir, projectId } = createTempDualTrackProject('w10-p15-');
      tempDirs.push(projectDir);

      // 1. proposalOverlay & turnReverseUndo dual-track enforcement via IPC + #723 single-source 8+1 rename kinds
      const overlay = new ProposalOverlayManager();
      const turnJournal = new TurnWriteJournal();
      const service = createCocreationKernelService({ overlay, turnJournal });
      const fakeIpc = createFakeIpc();
      const ev = makeMainFrameEvent(712);
      registerShowcaseSenderProjectResolver(() => projectDir);
      disposers.push(registerCocreationKernelIpc({ ipc: fakeIpc.ipc as any, service }));

      // #723: cocreation:entity-rename-preview accepts visual_motif & golden_finger from RENAMABLE_ENTITY_KIND_VALUES
      const docWithExtraKinds = loadProject(projectDir) as Record<string, any>;
      docWithExtraKinds.asset_cards.push(
        { id: 'vm-1', type: 'visual_motif', name: '银月徽记' },
        { id: 'gf-1', type: 'golden_finger', name: '时停怀表' },
      );
      saveProject(projectDir, docWithExtraKinds as any);
      const vmPreview = await fakeIpc.invoke<any>('cocreation:entity-rename-preview', ev, {
        projectPath: projectDir,
        entityId: 'vm-1',
        kind: 'visual_motif',
        requestedName: '霜月徽记',
      });
      expect(vmPreview.entity.entityId).toBe('vm-1');
      const gfPreview = await fakeIpc.invoke<any>('cocreation:entity-rename-preview', ev, {
        projectPath: projectDir,
        entityId: 'gf-1',
        kind: 'golden_finger',
        requestedName: '星辰怀表',
      });
      expect(gfPreview.entity.entityId).toBe('gf-1');

      mockSessions.set('sess-w10', {
        id: 'sess-w10',
        projectPath: projectDir,
        permissionMode: 'execution',
      });

      // Record a turn journal write targeting settings/r18/secret.md -> reverse undo must be blocked on dual_track_public
      turnJournal.recordWrite({
        sessionId: 'sess-w10',
        turnId: 'turn-undo-1',
        projectPath: projectDir,
        toolId: 'write_file',
        targetPath: 'settings/r18/secret.md',
        targetKind: 'setting_md',
        existedBefore: true,
        beforeSnapshot: '# 机密\n\n原成人设定。\n',
        afterContent: '# 机密\n\n新成人设定。\n',
      });
      await expect(
        fakeIpc.invoke('cocreation:turn-reverse-undo-execute', ev, {
          projectPath: projectDir,
          sessionId: 'sess-w10',
          turnId: 'turn-undo-1',
        }),
      ).rejects.toThrow(/rating-track-blocked/);

      // 2. listStaleChaptersForProject & executeSyncChapterStateForTool filter adult chapters
      markChapterDerivationStale(projectDir, 'ch-001', { reason: 'manual-edit' });
      markChapterDerivationStale(projectDir, 'ch-r18', { reason: 'manual-edit' });
      const stalePublic = await listStaleChaptersForProject(projectDir);
      expect(stalePublic.map((s) => s.chapterId)).toEqual(['ch-001']);

      const syncBlocked = await executeSyncChapterStateForTool({
        projectPath: projectDir,
        chapterId: 'ch-r18',
        permissionMode: 'execution',
      });
      expect(syncBlocked.ok).toBe(false);
      expect(syncBlocked.reason).toContain('rating-track-blocked');

      // 3. safeDeleteCoordinator refreshes closure_foreshadow + project_foreshadow_items when deleting a promise
      reindexForeshadowRegistry(
        (loadProject(projectDir) as Record<string, any>).promise_registry,
        projectId,
        { projectDir, projectDoc: loadProject(projectDir) as Record<string, unknown> },
      );
      expect(findOpenForeshadows(projectId).map((h) => h.foreshadowId)).toEqual(['p-pub']);
      const delRes = await executeSafeDelete({
        projectPath: projectDir,
        target: { kind: 'promise', id: 'p-pub' },
        allowAdult: false,
        dryRun: false,
      });
      expect(delRes.ok).toBe(true);
      expect(delRes.applied).toBe(true);
      expect(findOpenForeshadows(projectId)).toEqual([]);
      const pDbAfterDel = openProjectSqliteDatabase(projectDir);
      const itemsAfterDel = listForeshadowItems(pDbAfterDel, {
        projectId,
        targetTrack: 'all_ages',
      });
      expect(itemsAfterDel.some((i) => i.itemId === 'p-pub')).toBe(false);
      expect(getProject(path.resolve(projectDir))?.projectId).toBe(projectId);
      expect(existsSync(path.join(projectDir, 'project.yaml'))).toBe(true);
    });
  },
);
