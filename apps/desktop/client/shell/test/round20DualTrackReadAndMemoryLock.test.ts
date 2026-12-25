import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('node:path') as typeof import('node:path');
  return fs.mkdtempSync(p.join(os.tmpdir(), 'round20-dualtrack-home-'));
});

const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);

const watcherSpies = vi.hoisted(() => ({
  registerSelfWrite: vi.fn(),
  snapshotToLocalHistory: vi.fn(),
  watchedBySender: new Map<number, string>(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      getPath: () => TEST_HOME,
      isPackaged: false,
      getVersion: () => '0.5.0',
    }),
    safeStorage: { isEncryptionAvailable: () => false },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: {
      handle: vi.fn(
        (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
          ipcHandlers.set(channel, handler);
        },
      ),
      removeHandler: vi.fn((channel: string) => {
        ipcHandlers.delete(channel);
      }),
    },
    dialog: {},
    shell: {},
  };
});

vi.mock('../main/fs/projectWatcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/fs/projectWatcher')>();
  return {
    ...actual,
    registerSelfWrite: (...args: unknown[]) => watcherSpies.registerSelfWrite(...args),
  };
});

vi.mock('../main/fs/localHistory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/fs/localHistory')>();
  return {
    ...actual,
    snapshotToLocalHistory: (...args: unknown[]) => watcherSpies.snapshotToLocalHistory(...args),
  };
});

vi.mock('../main/ipc/toolHandlers/authorReferenceRead', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/ipc/toolHandlers/authorReferenceRead')>();
  return {
    ...actual,
    authorReferenceRead: (_tool: string, read: unknown) => read,
  };
});

vi.mock('../main/ipc/toolHandlers/mentionSourceRead', () => ({
  mentionReferenceRead: (read: unknown) => read,
}));

import { CARD_SCHEMA_RELATIVE_PATH, type NativeReadContext } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { closeDb, getDb } from '../main/db';
import { ensureProject } from '../main/db/projectRepository';
import {
  getCatalogEntry,
  listAdultCatalogEntryIds,
  listCatalogEntries,
} from '../main/db/catalogRepository';
import { upsertFeedbackLedger } from '../main/db/feedbackLedgerRepository';
import { upsertArcSummary } from '../main/db/arcSummaryRepository';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { isProjectLockHeld } from '../main/fs/projectWriteLock';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import {
  cardSchemaReadHandler,
  cardSchemaUpdateHandler,
  isProjectAdultUnlockedSync,
  registerCardSchemaIpc,
  relationshipGraphApplyHandler,
  relationshipGraphUpdateHandler,
} from '../main/ipc/toolHandlers/cardSchemaAndGraphHandlers';
import {
  catalogEntriesHandler,
  getEntryHandler,
  queryMentionsHandler,
} from '../main/ipc/toolHandlers/catalogHandlers';
import {
  memoryQueryHandler,
  memoryUpdateHandler,
  projectStructuredReadHandler,
} from '../main/ipc/toolHandlers/projectHandlers';
import { outlineReadHandler } from '../main/ipc/toolHandlers/outlineHandlers';
import {
  emotionCurveReadHandler,
  growthCurveReadHandler,
  pacingCurveReadHandler,
} from '../main/ipc/toolHandlers/emotionCurveHandlers';
import { infoReleaseMapReadHandler } from '../main/ipc/toolHandlers/infoReleaseHandlers';
import { feedbackLedgerReadHandler } from '../main/ipc/toolHandlers/feedbackLedgerHandlers';
import { sceneGraphReadHandler } from '../main/ipc/toolHandlers/sceneGraphHandlers';
import { queryPromiseHandler } from '../main/ipc/toolHandlers/promiseLedgerHandlers';
import {
  queryArcHandler,
  queryArcSummaryHandler,
} from '../main/ipc/toolHandlers/arcLedgerHandlers';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const tempDirs: string[] = [];

function fakeMainEvent(senderId: number): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function makeReadCtx(
  projectPath: string,
  opts: {
    workId?: string;
    hKind?: 'whole-book-author-plan' | 'chapter-bounded' | 'unavailable';
    povKind?: 'author' | 'reader' | 'character';
    targetOrdinal?: number;
    orderedEpisodeIds?: string[];
  } = {},
): NativeReadContext {
  const ordered = opts.orderedEpisodeIds ?? ['ep-1', 'ep-2', 'ep-3'];
  const hKind = opts.hKind ?? 'whole-book-author-plan';
  const povKind = opts.povKind ?? 'author';
  const targetOrdinal = opts.targetOrdinal ?? 0;
  return {
    version: 1,
    projectPath,
    sessionId: 'sess-r20',
    workId: opts.workId ?? 'work-r20',
    originalRequestId: 'req-r20',
    target: hKind === 'chapter-bounded' ? { episodeId: ordered[targetOrdinal], targetOrdinal } : {},
    h:
      hKind === 'chapter-bounded'
        ? { kind: 'chapter-bounded', targetOrdinal, includeTargetPreEdit: true }
        : hKind === 'unavailable'
          ? { kind: 'unavailable', reason: 'source-changed' }
          : { kind: 'whole-book-author-plan' },
    t: { kind: 'unknown' },
    pov:
      povKind === 'character'
        ? { kind: 'character', subjectId: 'char-pub', cardId: 'char-pub' }
        : { kind: povKind },
    presentationOrder: {
      orderedEpisodeIds: ordered,
      witnessSha256: 'a'.repeat(64),
    },
    sourceHash: 'b'.repeat(64),
    contextSha256: 'c'.repeat(64),
  } as unknown as NativeReadContext;
}

function createFixtureProject(
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
): {
  projectDir: string;
  workId: string;
  projectId: string | null;
} {
  const projectDir = mkdtempSync(path.join(tmpdir(), `r20-${profile}-`));
  tempDirs.push(projectDir);
  allowPath(projectDir);
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });

  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
    JSON.stringify({
      'ep-2': { distributionMode: 'internal_unlocked', canonMemoryPolicy: 'isolated_if_branch' },
      'ch-2': { distributionMode: 'internal_unlocked', canonMemoryPolicy: 'isolated_if_branch' },
    }),
    'utf-8',
  );

  // Seed card-schema.yaml with both public and adultOnly categories/fields + adult preset
  const schemaPath = path.join(projectDir, CARD_SCHEMA_RELATIVE_PATH);
  mkdirSync(path.dirname(schemaPath), { recursive: true });
  writeFileSync(
    schemaPath,
    yaml.stringify({
      version: 1,
      appliedPresetIds: ['pack-01-mortal-cultivation', 'pack-12-r18-niche-xp-expansion'],
      customCategories: [
        { id: 'cat-public', label: '公开流派', baseType: 'rule', adultOnly: false },
        { id: 'cat-r18', label: '隐秘XP分类', baseType: 'character', adultOnly: true },
      ],
      customFields: [
        {
          key: 'publicRank',
          label: '品阶',
          appliesTo: ['character'],
          control: 'text',
          promptTier: 'core',
          lockPolicy: 'unlocked',
          secretScope: 'public',
          adultOnly: false,
        },
        {
          key: 'r18Fetish',
          label: '禁忌嗜好',
          appliesTo: ['character'],
          control: 'text',
          promptTier: 'core',
          lockPolicy: 'unlocked',
          secretScope: 'public',
          adultOnly: true,
        },
      ],
    }),
    'utf-8',
  );

  const doc = createEmptyProjectDocument(`R20 ${profile}`) as Record<string, any>;
  doc.episode_outlines = [
    { id: 'ep-1', index: 1, title: '第一集：公开初遇', summary: '公开剧情摘要' },
    { id: 'ep-2', index: 2, title: '第二集：R18里番章', summary: '成人私密剧情' },
    { id: 'ep-3', index: 3, title: '第三集：未来终章剧透', summary: '大结局剧透真相' },
  ];
  doc.novel = {
    chapters: [
      { id: 'ch-1', title: '第1章', sort_order: 1, episodeRefs: ['ep-1'] },
      {
        id: 'ch-2',
        title: '第2章',
        sort_order: 2,
        episodeRefs: ['ep-2'],
        distributionMode: 'internal_unlocked',
      },
      { id: 'ch-3', title: '第3章', sort_order: 3, episodeRefs: ['ep-3'] },
    ],
  };
  doc.asset_cards = [
    {
      id: 'char-pub',
      name: '林青',
      type: 'character',
      status: 'active',
      details: { publicRank: '筑基', r18Fetish: '成人隐藏字段内容' },
    },
    {
      id: 'char-pub-2',
      name: '沈墨',
      type: 'character',
      status: 'active',
    },
    {
      id: 'char-r18',
      name: '魅魔夜姬',
      type: 'character',
      status: 'active',
      customCategory: 'cat-r18',
      tags: ['r18'],
    },
  ];
  doc.relationship_graph = {
    nodes: [
      { id: 'node-pub', assetCardId: 'char-pub', label: '林青', type: 'character', locked: false },
      {
        id: 'node-pub-2',
        assetCardId: 'char-pub-2',
        label: '沈墨',
        type: 'character',
        locked: false,
      },
      {
        id: 'node-r18',
        assetCardId: 'char-r18',
        label: '魅魔夜姬',
        type: 'character',
        locked: false,
      },
    ],
    edges: [
      {
        id: 'edge-pub',
        from: 'node-pub',
        to: 'node-pub-2',
        relationType: 'rivalry',
        label: '公开宿敌',
      },
      {
        id: 'edge-r18',
        from: 'node-pub',
        to: 'node-r18',
        relationType: 'romantic',
        label: '私密禁忌关系',
      },
    ],
  };
  doc.outline_v2 = {
    story_type: '奇幻',
    main_goal: '守护城邦',
    ending_direction: '最终反派竟然是师父',
    ending_anchor: { resolution: '未来大结局伏笔揭晓' },
    major_turning_points: [
      { type: 'core-anchor', label: '第一集转折', episode_id: 'ep-1', episode_index: 1 },
      { type: 'core-anchor', label: '成人章转折', episode_id: 'ep-2', episode_index: 2 },
      { type: 'core-anchor', label: '未来终章转折', episode_id: 'ep-3', episode_index: 3 },
    ],
    phases: [
      {
        id: 'ph-1',
        title: '第一阶段',
        estimated_episodes: 1,
        story_units: [
          { id: 'u-1', title: '公开单元', episode_ids: ['ep-1'], estimated_episodes: 1 },
          {
            id: 'u-r18',
            title: 'R18隐藏单元',
            episode_ids: ['ep-2'],
            adult_only: true,
            estimated_episodes: 1,
          },
        ],
      },
      {
        id: 'ph-3',
        title: '终局未来阶段',
        start_episode: 3,
        estimated_episodes: 2,
        story_units: [
          { id: 'u-3', title: '终局单元', episode_ids: ['ep-3'], estimated_episodes: 2 },
        ],
      },
    ],
  };
  doc.scene_graph = {
    version: 1,
    nodes: [
      {
        id: 'sc-1',
        title: '公开场景1',
        episodeId: 'ep-1',
        lineTags: ['l1'],
        storyTime: 1,
        presentationOrder: { chapter: 1, pos: 0 },
      },
      {
        id: 'sc-2',
        title: 'R18秘密场景2',
        episodeId: 'ep-2',
        lineTags: ['l1'],
        storyTime: 2,
        presentationOrder: { chapter: 2, pos: 0 },
      },
      {
        id: 'sc-3',
        title: '未来终章场景3',
        episodeId: 'ep-3',
        lineTags: ['l1'],
        storyTime: 3,
        presentationOrder: { chapter: 3, pos: 0 },
      },
    ],
    edges: [
      { id: 'se-12', from: 'sc-1', to: 'sc-2', type: 'CAUSAL' },
      { id: 'se-23', from: 'sc-2', to: 'sc-3', type: 'CAUSAL' },
    ],
    lines: [{ id: 'l1', name: '主线' }],
  };
  doc.emotion_curve = {
    unit: 'scene',
    points: [
      {
        refId: 'sc-1',
        sceneMood: '紧张',
        characters: [
          { characterId: 'char-pub', emotion: '警惕' },
          { characterId: 'char-r18', emotion: '魅惑' },
        ],
      },
      {
        refId: 'sc-2',
        sceneMood: '成人情欲氛围',
        characters: [{ characterId: 'char-r18', emotion: '沉沦' }],
      },
      {
        refId: 'sc-3',
        sceneMood: '终局悲壮',
        characters: [{ characterId: 'char-pub', emotion: '决绝' }],
      },
    ],
  };
  doc.growth_curve = [
    {
      character_id: 'char-pub',
      dimension: '心性',
      start_state: '迷茫',
      end_state: '封神终局',
      linked_episode_ids: ['ep-1', 'ep-2', 'ep-3'],
      turning_points: [
        { turning_point: '初战立威', linked_episode_ids: ['ep-1'] },
        { turning_point: '成人番外突破', linked_episode_ids: ['ep-2'] },
        { turning_point: '终局觉醒', linked_episode_ids: ['ep-3'] },
      ],
    },
    {
      character_id: 'char-r18',
      dimension: '欲望弧光',
      start_state: '隐藏',
      end_state: '彻底堕落',
      linked_episode_ids: ['ep-2'],
      turning_points: [],
    },
  ];
  doc.pacing_curve = {
    unit: 'episode',
    points: [
      { refId: 'ep-1', intensity: 5 },
      { refId: 'ep-2', intensity: 9 },
      { refId: 'ep-3', intensity: 10 },
    ],
    risks: ['ep-1 开篇略慢', 'ep-2 成人章节奏突兀'],
  };
  doc.info_release_map = {
    version: 1,
    entries: [
      { id: 'ir-1', sceneRef: 'sc-1', episodeId: 'ep-1', fact: '公开线索', visibility: 'known' },
      {
        id: 'ir-2',
        sceneRef: 'sc-2',
        episodeId: 'ep-2',
        fact: '成人章私密线索',
        visibility: 'known',
      },
      {
        id: 'ir-3',
        sceneRef: 'sc-3',
        episodeId: 'ep-3',
        fact: '未来终章剧透线索',
        visibility: 'known',
      },
    ],
  };
  doc.promise_registry = {
    version: 1,
    promises: [
      { id: 'pm-1', title: '公开剑誓', summary: '第一章埋下的公开承诺', status: 'open' },
      { id: 'pm-r18', title: 'R18禁忌誓约', summary: '只在成人章出现的私密承诺', status: 'open' },
      { id: 'pm-3', title: '终局未来伏笔', summary: '第三集才出现的未来伏笔', status: 'open' },
    ],
    beats: [
      { id: 'b-1', promiseId: 'pm-1', sceneRef: 'sc-1', episodeId: 'ep-1', kind: 'plant' },
      { id: 'b-r18', promiseId: 'pm-r18', sceneRef: 'sc-2', episodeId: 'ep-2', kind: 'plant' },
      { id: 'b-3', promiseId: 'pm-3', sceneRef: 'sc-3', episodeId: 'ep-3', kind: 'plant' },
    ],
    arrangements: [],
  };
  doc.arc_registry = {
    version: 1,
    updatedBy: 'agent',
    beats: [
      {
        id: 'ab-1',
        episodeId: 'ep-1',
        episodeIndex: 1,
        arcRef: 'arc-main',
        arcKind: 'volume',
        action: 'advance',
        note: '公开推进',
      },
      {
        id: 'ab-2',
        episodeId: 'ep-2',
        episodeIndex: 2,
        arcRef: 'arc-r18',
        arcKind: 'line',
        action: 'advance',
        note: '成人私密支线推进',
      },
      {
        id: 'ab-3',
        episodeId: 'ep-3',
        episodeIndex: 3,
        arcRef: 'arc-main',
        arcKind: 'volume',
        action: 'advance',
        note: '未来终章推进',
      },
    ],
  };
  saveProject(projectDir, doc as never);

  writeFileSync(
    path.join(projectDir, 'story-memory.yaml'),
    yaml.stringify({
      entries: [
        { episodeId: 'ep-1', summary: '公开记忆：林青拔剑' },
        { episodeId: 'ep-2', summary: '成人记忆：夜姬私密约会' },
        { episodeId: 'ep-1', adult_only: true, summary: '带adult_only标记的隐藏记忆' },
        { episodeId: 'ep-3', summary: '未来记忆：终章反派身份揭晓' },
      ],
    }),
    'utf-8',
  );

  let projectId: string | null = null;
  if (sqliteUsable) {
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    getDb();
    projectId = ensureProject({
      path: projectDir,
      name: `R20 ${profile}`,
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
    }).projectId;
  }
  return { projectDir, workId: String(doc.meta.id), projectId };
}

afterEach(() => {
  watcherSpies.registerSelfWrite.mockClear();
  watcherSpies.snapshotToLocalHistory.mockClear();
  watcherSpies.watchedBySender.clear();
  registerShowcaseSenderProjectResolver(() => undefined);
});

afterAll(() => {
  if (sqliteUsable) closeDb();
  for (const dir of tempDirs) {
    revokePath(dir);
    rmBestEffort(dir);
  }
  rmBestEffort(TEST_HOME);
});

describe('Round 20 — 1. cardSchemaAndGraphHandlers 安全绑定 + 双轨隔离 + relationshipGraph 成人隔离', () => {
  it('IPC 强制 assertSenderBoundToProject，并按 7A 区分 public_serialized 与 dual_track_hybrid 书级设置与 Agent 公开章', async () => {
    const pub = createFixtureProject('public_serialized');
    const hybrid = createFixtureProject('dual_track_hybrid');
    registerCardSchemaIpc();
    registerShowcaseSenderProjectResolver((senderId) => watcherSpies.watchedBySender.get(senderId));

    const getIpc = ipcHandlers.get('setting:get-card-schema')!;
    const saveIpc = ipcHandlers.get('setting:save-card-schema')!;
    const applyIpc = ipcHandlers.get('setting:apply-card-preset')!;

    // Cross-project sender binding blocked
    watcherSpies.watchedBySender.set(901, pub.projectDir);
    await expect(getIpc(fakeMainEvent(901), { projectPath: hybrid.projectDir })).rejects.toThrow(
      /cross-project/i,
    );
    await expect(
      saveIpc(fakeMainEvent(901), { projectPath: hybrid.projectDir, schema: { version: 1 } }),
    ).rejects.toThrow(/cross-project/i);
    await expect(
      applyIpc(fakeMainEvent(901), {
        projectPath: hybrid.projectDir,
        presetId: 'pack-01-mortal-cultivation',
      }),
    ).rejects.toThrow(/cross-project/i);

    // public_serialized GUI strips residual adultOnly categories/fields/presets
    const pubGui = (await getIpc(fakeMainEvent(901), { projectPath: pub.projectDir })) as {
      ok: boolean;
      adultUnlocked: boolean;
      schema: {
        appliedPresetIds: string[];
        customCategories: Array<{ id: string }>;
        customFields: Array<{ key: string }>;
      };
      availablePresets: Array<{ id: string }>;
    };
    expect(pubGui.ok).toBe(true);
    expect(pubGui.adultUnlocked).toBe(false);
    expect(pubGui.schema.appliedPresetIds).not.toContain('pack-12-r18-niche-xp-expansion');
    expect(pubGui.schema.customCategories.map((c) => c.id)).toEqual(['cat-public']);
    expect(pubGui.schema.customFields.map((f) => f.key)).toEqual(['publicRank']);
    expect(pubGui.availablePresets.some((p) => p.id === 'pack-12-r18-niche-xp-expansion')).toBe(
      false,
    );

    // dual_track_hybrid GUI book-level (7A) sees full book schema
    watcherSpies.watchedBySender.set(902, hybrid.projectDir);
    const hybridGui = (await getIpc(fakeMainEvent(902), { projectPath: hybrid.projectDir })) as {
      adultUnlocked: boolean;
      schema: { customCategories: Array<{ id: string }>; customFields: Array<{ key: string }> };
    };
    expect(hybridGui.adultUnlocked).toBe(true);
    expect(hybridGui.schema.customCategories.map((c) => c.id)).toContain('cat-r18');
    expect(hybridGui.schema.customFields.map((f) => f.key)).toContain('r18Fetish');

    // isProjectAdultUnlockedSync deprecates blind dual_track_hybrid => true
    expect(isProjectAdultUnlockedSync(hybrid.projectDir)).toBe(false);
    const hybridPubChapterCtx = makeReadCtx(hybrid.projectDir, {
      workId: hybrid.workId,
      hKind: 'chapter-bounded',
      targetOrdinal: 0,
    });
    const hybridAdultChapterCtx = makeReadCtx(hybrid.projectDir, {
      workId: hybrid.workId,
      hKind: 'chapter-bounded',
      targetOrdinal: 1,
    });
    expect(isProjectAdultUnlockedSync(hybrid.projectDir, hybridPubChapterCtx)).toBe(false);
    expect(isProjectAdultUnlockedSync(hybrid.projectDir, hybridAdultChapterCtx)).toBe(true);

    // Agent card_schema_read on dual_track_hybrid public chapter strips adultOnly
    const agentReadPub = await cardSchemaReadHandler({
      params: { cardType: 'character' },
      projectDir: hybrid.projectDir,
      sessionId: 's-1',
      abort: new AbortController().signal,
      readContext: hybridPubChapterCtx,
    });
    expect(agentReadPub.metadata?.ok).toBe(true);
    expect(agentReadPub.metadata?.adultUnlocked).toBe(false);
    expect(agentReadPub.output).not.toContain('cat-r18');
    expect(agentReadPub.output).not.toContain('r18Fetish');

    // Agent card_schema_update on public chapter blocks probing/removing existing adult field and emits effectApplied on valid write
    const probeAdultField = await cardSchemaUpdateHandler({
      params: { actions: [{ op: 'remove_field', key: 'r18Fetish' }] },
      projectDir: hybrid.projectDir,
      sessionId: 's-1',
      abort: new AbortController().signal,
      readContext: hybridPubChapterCtx,
    });
    expect(probeAdultField.metadata?.ok).toBe(false);
    expect(probeAdultField.metadata?.code).toBe('CARD_SCHEMA_ADULT_UNLOCK_REQUIRED');
    expect(probeAdultField.effectEvidence?.applied).toBe(false);

    const validUpdate = await cardSchemaUpdateHandler({
      params: {
        actions: [
          {
            op: 'add_field',
            field: {
              key: 'sectName',
              label: '宗门',
              appliesTo: ['character'],
              control: 'text',
              promptTier: 'core',
              lockPolicy: 'unlocked',
              secretScope: 'public',
            },
          },
        ],
      },
      projectDir: hybrid.projectDir,
      sessionId: 's-1',
      abort: new AbortController().signal,
      readContext: hybridPubChapterCtx,
    });
    expect(validUpdate.metadata?.ok).toBe(true);
    expect(validUpdate.effectEvidence?.verifiedBy).toBe('card_schema_update');
    expect(JSON.stringify(validUpdate.metadata?.schema)).not.toContain('r18Fetish');
  });

  it('relationship_graph_update / apply 公开轨禁止读取、探测或修改成人角色节点及连线', async () => {
    const hybrid = createFixtureProject('dual_track_hybrid');
    const pubCtx = makeReadCtx(hybrid.projectDir, {
      workId: hybrid.workId,
      hKind: 'chapter-bounded',
      targetOrdinal: 0,
    });

    const blockAddEdge = await relationshipGraphUpdateHandler({
      params: {
        actions: [
          {
            op: 'add_edge',
            edge: {
              id: 'edge-probe',
              fromCardId: 'char-pub',
              toCardId: 'char-r18',
              relationType: 'alliance',
            },
          },
        ],
      },
      projectDir: hybrid.projectDir,
      sessionId: 's-g',
      abort: new AbortController().signal,
      readContext: pubCtx,
    });
    expect(blockAddEdge.metadata?.ok).toBe(false);
    expect(String(blockAddEdge.metadata?.error)).toContain('endpoint-card-unavailable');

    const blockUpdateAdultEdge = await relationshipGraphApplyHandler({
      params: { actions: [{ op: 'update_edge', edgeId: 'edge-r18', patch: { label: '篡改' } }] },
      projectDir: hybrid.projectDir,
      sessionId: 's-g',
      abort: new AbortController().signal,
      readContext: pubCtx,
    });
    expect(blockUpdateAdultEdge.metadata?.ok).toBe(false);
    expect(String(blockUpdateAdultEdge.metadata?.error)).toContain('edge-missing');

    // Valid public edge mutation succeeds AND hides existing adult node/edge in response metadata
    const validPublicMut = await relationshipGraphUpdateHandler({
      params: {
        actions: [{ op: 'update_edge', edgeId: 'edge-pub', patch: { label: '更新后的公开宿敌' } }],
      },
      projectDir: hybrid.projectDir,
      sessionId: 's-g',
      abort: new AbortController().signal,
      readContext: pubCtx,
    });
    expect(validPublicMut.metadata?.ok).toBe(true);
    expect(JSON.stringify(validPublicMut.metadata?.graph)).not.toContain('node-r18');
    expect(JSON.stringify(validPublicMut.metadata?.graph)).not.toContain('edge-r18');
  });
});

describe.skipIf(!sqliteUsable)(
  'Round 20 — 2. catalogRepository + catalogHandlers (catalog/entry/entries/mentions) 双轨闭合',
  () => {
    it('SQL 层过滤 adult_only / settings:r18/*，get_entry 剥离 adultOnly 字段，mentions 排除成人条目与成人章', async () => {
      const hybrid = createFixtureProject('dual_track_hybrid');
      const pid = hybrid.projectId!;
      const db = getDb();
      const cols = db.prepare('PRAGMA table_info(closure_entry)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'rating_scope')) {
        db.exec(
          "ALTER TABLE closure_entry ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'",
        );
      }

      const ins = db.prepare(
        `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, summary_text, status, rating_scope)
       VALUES (?, ?, ?, ?, ?, ?, 'known', ?, 'active', ?)`,
      );
      ins.run(
        'char-pub',
        pid,
        'character',
        'asset_card',
        '林青',
        JSON.stringify({
          id: 'char-pub',
          name: '林青',
          type: 'character',
          details: { publicRank: '筑基', r18Fetish: '成人隐藏字段内容' },
        }),
        '公开主角',
        'general',
      );
      ins.run(
        'char-r18',
        pid,
        'character',
        'asset_card',
        '魅魔夜姬',
        '{"id":"char-r18","name":"魅魔夜姬"}',
        '成人角色',
        'adult_only',
      );
      ins.run(
        `${pid}:r18/secret-lore`,
        pid,
        'rule',
        'setting_md',
        '成人设定文档',
        '绝密成人规则',
        '成人文档',
        'general',
      );

      const insMention = db.prepare(
        `INSERT INTO closure_mention (project_id, episode_id, entry_id, presence, declared, presence_shot, coarse_hit, plan_linked, coarse_count, state_changed, source, updated_at)
       VALUES (?, ?, ?, 'present', 1, 0, 1, 0, 1, 0, 'full', datetime('now'))`,
      );
      insMention.run(pid, 'ep-1', 'char-pub');
      insMention.run(pid, 'ep-2', 'char-pub'); // adult chapter!
      insMention.run(pid, 'ep-1', 'char-r18'); // adult entry!

      // Repository SQL gate
      const listedPub = listCatalogEntries(pid, { offset: 0, limit: 20, allowAdult: false });
      expect(listedPub.rows.map((r) => r.entryId)).toEqual(['char-pub']);
      expect(getCatalogEntry(pid, 'char-r18', { allowAdult: false })).toBeUndefined();
      expect(getCatalogEntry(pid, `${pid}:r18/secret-lore`, { allowAdult: false })).toBeUndefined();
      expect(listAdultCatalogEntryIds(pid).has('char-r18')).toBe(true);
      expect(listAdultCatalogEntryIds(pid).has(`${pid}:r18/secret-lore`)).toBe(true);

      // Handler gate on public chapter
      const pubCtx = makeReadCtx(hybrid.projectDir, {
        workId: hybrid.workId,
        hKind: 'chapter-bounded',
        targetOrdinal: 0,
      });
      const catRes = await catalogEntriesHandler({
        params: {},
        projectDir: hybrid.projectDir,
        sessionId: 's-c',
        abort: new AbortController().signal,
        readContext: pubCtx,
      });
      expect(catRes.metadata?.ok).toBe(true);
      expect(catRes.output).toContain('林青');
      expect(catRes.output).not.toContain('魅魔夜姬');
      expect(catRes.output).not.toContain('成人设定文档');

      const entryRes = await getEntryHandler({
        params: { entry_id: 'char-pub' },
        projectDir: hybrid.projectDir,
        sessionId: 's-c',
        abort: new AbortController().signal,
        readContext: pubCtx,
      });
      expect(entryRes.metadata?.ok).toBe(true);
      expect(entryRes.output).toContain('筑基');
      expect(entryRes.output).not.toContain('成人隐藏字段内容');

      const adultEntryRes = await getEntryHandler({
        params: { entry_id: 'char-r18' },
        projectDir: hybrid.projectDir,
        sessionId: 's-c',
        abort: new AbortController().signal,
        readContext: pubCtx,
      });
      expect(adultEntryRes.metadata?.ok).toBe(false);

      const mentionsRes = await queryMentionsHandler({
        params: { view: 'ledger' },
        projectDir: hybrid.projectDir,
        sessionId: 's-c',
        abort: new AbortController().signal,
        readContext: pubCtx,
      });
      expect(mentionsRes.metadata?.ok).toBe(true);
      const mentionRows = (mentionsRes.metadata?.rows ?? []) as Array<{
        episodeId: string;
        entryId: string;
      }>;
      expect(mentionRows).toEqual([
        expect.objectContaining({ episodeId: 'ep-1', entryId: 'char-pub' }),
      ]);
    });
  },
);

describe('Round 20 — 3. projectHandlers (relationship_graph / episodes / memory_query / memory_update) + 7 读门面双轨与 H/POV', () => {
  it('project_structured_read 关联设定卡剥离成人角色/边、按 chapter-rule-overrides 排除成人集且防 caller episodeId 提权', async () => {
    const hybrid = createFixtureProject('dual_track_hybrid');
    const wholePubCtx = makeReadCtx(hybrid.projectDir, {
      workId: hybrid.workId,
      hKind: 'whole-book-author-plan',
      povKind: 'author',
    });

    const graphRes = await projectStructuredReadHandler({
      params: { section: 'relationship_graph' },
      projectDir: hybrid.projectDir,
      sessionId: 's-p',
      abort: new AbortController().signal,
      readContext: wholePubCtx,
    });
    expect(graphRes.metadata?.ok).toBe(true);
    expect(graphRes.output).toContain('林青');
    expect(graphRes.output).not.toContain('魅魔夜姬');
    expect(graphRes.output).not.toContain('edge-r18');

    const epRes = await projectStructuredReadHandler({
      params: { section: 'episodes' },
      projectDir: hybrid.projectDir,
      sessionId: 's-p',
      abort: new AbortController().signal,
      readContext: wholePubCtx,
    });
    expect(epRes.metadata?.ok).toBe(true);
    expect(epRes.output).toContain('第一集：公开初遇');
    expect(epRes.output).not.toContain('R18里番章');

    // Attempt privilege escalation via explicit episodeId='ep-2' under whole-book public track
    const escRes = await projectStructuredReadHandler({
      params: { section: 'episodes', episodeId: 'ep-2' },
      projectDir: hybrid.projectDir,
      sessionId: 's-p',
      abort: new AbortController().signal,
      readContext: wholePubCtx,
    });
    expect(escRes.metadata?.ok).toBe(true);
    expect(escRes.metadata?.count).toBe(0);
    expect(escRes.output).not.toContain('R18里番章');
  });

  it('memory_query 双轨 + H/POV 隔离，memory_update 持锁写 + snapshotToLocalHistory + registerSelfWrite', async () => {
    const hybrid = createFixtureProject('dual_track_hybrid');
    const boundedCtx = makeReadCtx(hybrid.projectDir, {
      workId: hybrid.workId,
      hKind: 'chapter-bounded',
      targetOrdinal: 0,
    });
    const charCtx = makeReadCtx(hybrid.projectDir, {
      workId: hybrid.workId,
      hKind: 'chapter-bounded',
      povKind: 'character',
      targetOrdinal: 0,
    });

    const denied = await memoryQueryHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's-m',
      abort: new AbortController().signal,
      readContext: charCtx,
    });
    expect(denied.metadata?.ok).toBe(false);
    expect(denied.metadata?.reason).toBe('author-plan-scope-required');

    const memRes = await memoryQueryHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's-m',
      abort: new AbortController().signal,
      readContext: boundedCtx,
    });
    expect(memRes.metadata?.ok).toBe(true);
    expect(memRes.output).toContain('林青拔剑');
    expect(memRes.output).not.toContain('夜姬私密约会');
    expect(memRes.output).not.toContain('带adult_only标记');
    expect(memRes.output).not.toContain('终章反派身份揭晓');

    // memory_update holds project lock during snapshot + registerSelfWrite + write
    let lockHeldOnSnapshot = false;
    let lockHeldOnSelfWrite = false;
    watcherSpies.snapshotToLocalHistory.mockImplementation(() => {
      lockHeldOnSnapshot = isProjectLockHeld(hybrid.projectDir);
    });
    watcherSpies.registerSelfWrite.mockImplementation(() => {
      lockHeldOnSelfWrite = isProjectLockHeld(hybrid.projectDir);
    });
    const updRes = await memoryUpdateHandler({
      params: { content: 'entries:\n  - episodeId: ep-1\n    summary: 更新记忆\n' },
      projectDir: hybrid.projectDir,
      sessionId: 's-m',
      abort: new AbortController().signal,
    });
    expect(updRes.effectEvidence?.verifiedBy).toBe('memory_update');
    expect(lockHeldOnSnapshot).toBe(true);
    expect(lockHeldOnSelfWrite).toBe(true);
    expect(readFileSync(path.join(hybrid.projectDir, 'story-memory.yaml'), 'utf-8')).toContain(
      '更新记忆',
    );
  });

  it('outline / emotion_curve / growth_curve / pacing_curve / info_release / scene_graph / promise / arc / feedback 全量双轨 + H/POV 闭合', async () => {
    const hybrid = createFixtureProject('dual_track_hybrid');
    const boundedCtx = makeReadCtx(hybrid.projectDir, {
      workId: hybrid.workId,
      hKind: 'chapter-bounded',
      targetOrdinal: 0,
    });
    const wholePubCtx = makeReadCtx(hybrid.projectDir, {
      workId: hybrid.workId,
      hKind: 'whole-book-author-plan',
      povKind: 'author',
    });
    const charCtx = makeReadCtx(hybrid.projectDir, {
      workId: hybrid.workId,
      hKind: 'chapter-bounded',
      povKind: 'character',
      targetOrdinal: 0,
    });
    const abort = new AbortController().signal;

    // 1. outline_read
    expect(
      (
        await outlineReadHandler({
          params: {},
          projectDir: hybrid.projectDir,
          sessionId: 's',
          abort,
          readContext: charCtx,
        })
      ).metadata?.ok,
    ).toBe(false);
    const outBounded = await outlineReadHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's',
      abort,
      readContext: boundedCtx,
    });
    expect(outBounded.output).toContain('公开单元');
    expect(outBounded.output).not.toContain('R18隐藏单元');
    expect(outBounded.output).not.toContain('未来大结局伏笔揭晓');
    expect(outBounded.output).not.toContain('终局未来阶段');

    // 2. emotion_curve_read
    expect(
      (
        await emotionCurveReadHandler({
          params: {},
          projectDir: hybrid.projectDir,
          sessionId: 's',
          abort,
          readContext: charCtx,
        })
      ).metadata?.ok,
    ).toBe(false);
    const emoRes = await emotionCurveReadHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's',
      abort,
      readContext: boundedCtx,
    });
    expect(emoRes.output).toContain('sc-1');
    expect(emoRes.output).not.toContain('sc-2');
    expect(emoRes.output).not.toContain('sc-3');
    expect(emoRes.output).not.toContain('char-r18');

    // 3. growth_curve_read & pacing_curve_read
    const growthRes = await growthCurveReadHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's',
      abort,
      readContext: wholePubCtx,
    });
    expect(growthRes.output).toContain('char-pub');
    expect(growthRes.output).not.toContain('char-r18');
    expect(growthRes.output).not.toContain('成人番外突破');

    const pacingRes = await pacingCurveReadHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's',
      abort,
      readContext: wholePubCtx,
    });
    expect(pacingRes.output).toContain('ep-1');
    expect(pacingRes.output).not.toContain('ep-2');
    expect(pacingRes.output).not.toContain('成人章节奏突兀');

    // 4. info_release_map_read
    expect(
      (
        await infoReleaseMapReadHandler({
          params: {},
          projectDir: hybrid.projectDir,
          sessionId: 's',
          abort,
          readContext: charCtx,
        })
      ).metadata?.ok,
    ).toBe(false);
    const infoRes = await infoReleaseMapReadHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's',
      abort,
      readContext: boundedCtx,
    });
    expect(infoRes.output).toContain('ir-1');
    expect(infoRes.output).not.toContain('ir-2');
    expect(infoRes.output).not.toContain('ir-3');

    // 5. scene_graph_read (whole-book public track filters adult scene sc-2)
    const sgRes = await sceneGraphReadHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's',
      abort,
      readContext: wholePubCtx,
    });
    expect(sgRes.output).toContain('sc-1');
    expect(sgRes.output).not.toContain('sc-2');
    expect(sgRes.output).not.toContain('se-12');

    // 6. query_promise
    const promRes = await queryPromiseHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's',
      abort,
      readContext: boundedCtx,
    });
    expect(promRes.output).toContain('pm-1');
    expect(promRes.output).not.toContain('pm-r18');
    expect(promRes.output).not.toContain('pm-3');

    // 7. query_arc & query_arc_summary & feedback_ledger_read
    const arcRes = await queryArcHandler({
      params: {},
      projectDir: hybrid.projectDir,
      sessionId: 's',
      abort,
      readContext: boundedCtx,
    });
    expect(arcRes.output).toContain('公开推进');
    expect(arcRes.output).not.toContain('成人私密支线推进');
    expect(arcRes.output).not.toContain('未来终章推进');

    if (sqliteUsable && hybrid.projectId) {
      upsertFeedbackLedger(hybrid.projectId, 'ep-1', 'review.latest', { note: '公开审读意见' });
      upsertFeedbackLedger(hybrid.projectId, 'ep-2', 'review.latest', {
        note: '成人章私密审读意见',
      });
      upsertFeedbackLedger(hybrid.projectId, 'ep-3', 'review.latest', { note: '未来终章审读意见' });

      expect(
        (
          await feedbackLedgerReadHandler({
            params: { episodeId: 'ep-1' },
            projectDir: hybrid.projectDir,
            sessionId: 's',
            abort,
            readContext: charCtx,
          })
        ).metadata?.ok,
      ).toBe(false);
      expect(
        (
          await feedbackLedgerReadHandler({
            params: { episodeId: 'ep-3' },
            projectDir: hybrid.projectDir,
            sessionId: 's',
            abort,
            readContext: boundedCtx,
          })
        ).metadata?.reason,
      ).toBe('chapter-not-eligible');
      const fbAdult = await feedbackLedgerReadHandler({
        params: { episodeId: 'ep-2', artifactKey: 'review.latest' },
        projectDir: hybrid.projectDir,
        sessionId: 's',
        abort,
        readContext: wholePubCtx,
      });
      expect(fbAdult.metadata?.entry).toBeNull();
      expect(fbAdult.output).not.toContain('成人章私密审读意见');

      upsertArcSummary(hybrid.projectId, {
        arcRef: 'arc-r18',
        arcKind: 'line',
        auditKind: 'stagnation',
        fromEpisodeIndex: 2,
        toEpisodeIndex: 2,
        result: {
          arcRef: 'arc-r18',
          arcKind: 'line',
          span: { fromEpisodeIndex: 2, toEpisodeIndex: 2 },
          findings: [{ severity: 'warn', message: '成人支线发现' } as never],
          degraded: false,
        } as never,
        tokenEstimate: 20,
      });
      const arcSumRes = await queryArcSummaryHandler({
        params: {},
        projectDir: hybrid.projectDir,
        sessionId: 's',
        abort,
        readContext: wholePubCtx,
      });
      expect(arcSumRes.output).not.toContain('arc-r18');
    }
  });
});
