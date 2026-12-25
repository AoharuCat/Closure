import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const base = process.env.TEMP || process.env.TMP || process.cwd();
  return `${base}${sep}closure-r25-shell-tools-${process.pid}-${Date.now()}`;
});

const callOrder = vi.hoisted(() => [] as string[]);
const baseName = vi.hoisted(() => (p: string) => p.split(/[/\\]/).pop() ?? p);
const registerSelfWriteMock = vi.hoisted(() =>
  vi.fn((filePath: string) => {
    callOrder.push(`registerSelfWrite:${baseName(filePath)}`);
  }),
);
const publishDerivedSourceFileBestEffortMock = vi.hoisted(() =>
  vi.fn(async (_projectRoot: string, filePath: string, _content?: string) => {
    callOrder.push(`publishDerived:${baseName(filePath)}`);
  }),
);
const atomicWriteSpy = vi.hoisted(() => vi.fn());
const reindexCraftDocMock = vi.hoisted(() => vi.fn(async () => undefined));
const reindexSettingMdMock = vi.hoisted(() => vi.fn(async () => true));
const assertNativeChapterSourceCurrentMock = vi.hoisted(() => vi.fn());

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = { ...actual, homedir: () => TEST_HOME };
  return { ...patched, default: patched };
});

vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  ipcMain: { handle: () => undefined, on: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../main/db/index', () => ({
  closeDb: () => undefined,
  isDbOpen: () => false,
  getDb: () => {
    throw new Error('no-db-in-unit-test');
  },
}));

vi.mock('../main/db/closureCraftIndexer', () => ({
  reindexCraftDoc: reindexCraftDocMock,
}));

vi.mock('../main/db/settingMdIndexer', () => ({
  reindexSettingMd: reindexSettingMdMock,
  reindexAllSettingMd: vi.fn(async () => undefined),
}));

vi.mock('../main/fs/projectWatcher', () => ({
  registerSelfWrite: registerSelfWriteMock,
}));

vi.mock('../main/ipc/projectFileIpc', () => ({
  publishDerivedSourceFileBestEffort: publishDerivedSourceFileBestEffortMock,
}));

vi.mock('../main/core/toolNotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/core/toolNotify')>();
  return {
    ...actual,
    notifyUI: vi.fn(),
  };
});

vi.mock('../main/fs/localHistory', () => ({
  snapshotToLocalHistory: vi.fn(),
}));

vi.mock('@closure/shared-contracts/fs/atomicWrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/shared-contracts/fs/atomicWrite')>();
  return {
    ...actual,
    atomicWriteFileSync: (
      filePath: string,
      data: string | NodeJS.ArrayBufferView,
      options?: BufferEncoding,
    ) => {
      callOrder.push(`atomicWrite:${baseName(filePath)}`);
      atomicWriteSpy(filePath, data, options);
      return actual.atomicWriteFileSync(filePath, data as string, options);
    },
  };
});

vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  return {
    ...actual,
    assertNativeChapterSourceCurrent: assertNativeChapterSourceCurrentMock,
  };
});

import { _setCraftKbUserDirForTest } from '../main/db/craftKbPaths';
import { parseCraftMd } from '../main/db/craftMd';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { assetCardsUpdateHandler } from '../main/ipc/toolHandlers/assetCardsHandlers';
import { saveCraftDocHandler } from '../main/ipc/toolHandlers/craftCurationHandlers';
import { storySyncApplyHandler } from '../main/ipc/toolHandlers/storySyncHandlers';
import { applyWorkbenchDescription } from '../main/ipc/workbenchApply';

function writeProjectFixture(
  rootDir: string,
  opts: {
    bookProfile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18';
    chapterOverrides?: Record<string, unknown>;
    cardSchema?: Record<string, unknown>;
    extraDoc?: Record<string, unknown>;
  },
): string {
  mkdirSync(path.join(rootDir, 'settings'), { recursive: true });
  mkdirSync(path.join(rootDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(rootDir, 'research'), { recursive: true });

  writeFileSync(
    path.join(rootDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: opts.bookProfile }, null, 2),
    'utf-8',
  );
  if (opts.chapterOverrides) {
    writeFileSync(
      path.join(rootDir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify(opts.chapterOverrides, null, 2),
      'utf-8',
    );
  }
  if (opts.cardSchema) {
    const closureSettingDir = path.join(rootDir, '.closure', 'setting');
    mkdirSync(closureSettingDir, { recursive: true });
    writeFileSync(
      path.join(closureSettingDir, 'card-schema.yaml'),
      yaml.stringify(opts.cardSchema),
      'utf-8',
    );
  }

  const projectDoc: Record<string, unknown> = {
    meta: {
      id: 'proj-r25',
      name: 'Round25 Test Book',
      type: 'novel',
      version: 1,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    },
    storyboard: { shots: [] },
    novel: {
      chapters: [
        {
          id: 'ch-0001',
          title: '公开章',
          sort_order: 0,
          sections: [
            { id: 'sec-1', title: '第一节', sort_order: 0, content_file: 'chapters/ch-0001.md' },
          ],
        },
        {
          id: 'ch-0002',
          title: '限制章',
          sort_order: 1,
          sections: [
            { id: 'sec-2', title: '第二节', sort_order: 0, content_file: 'chapters/ch-0002.md' },
          ],
        },
      ],
    },
    asset_cards: [
      { id: 'card-pub', type: 'character', name: '林清歌', summary: '公开主角' },
      {
        id: 'card-r18-locked',
        type: 'character',
        name: '绝密黑玫瑰',
        summary: '隐藏成人角色',
        tags: ['R18'],
        locked: true,
        lockScope: 'full_card',
      },
      {
        id: 'card-cat-r18',
        type: 'character',
        name: '暗域秘仪',
        summary: '成人自定义类别卡',
        customCategory: 'secret_adult_cat',
      },
      {
        id: 'card-json-r18',
        type: 'lore',
        name: '内部解限档案',
        summary: 'JSON 标记成人卡',
        rating_scope: 'adult_only',
      },
    ],
    scene_graph: {
      nodes: [
        {
          id: 'sc-1',
          title: '密室会面',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
          lineTags: ['main'],
          pov: 'card-r18-locked',
          assetRefs: ['card-r18-locked', 'card-pub'],
        },
      ],
      edges: [],
    },
    field_metadata: {
      asset_cards: { version: 2, source: 'user', locked: false, dependsOn: [], stale: false },
    },
    ...(opts.extraDoc ?? {}),
  };

  writeFileSync(path.join(rootDir, 'project.yaml'), yaml.stringify(projectDoc), 'utf-8');
  return rootDir;
}

const SHARED_CARD_SCHEMA = {
  schemaVersion: 1,
  customCategories: [
    { id: 'secret_adult_cat', label: '限制秘仪', baseType: 'character', adultOnly: true },
  ],
  customFields: [
    {
      key: 'adult_secret_note',
      label: '限制备注',
      appliesTo: ['character'],
      control: 'text',
      adultOnly: true,
    },
  ],
};

describe('Round 25 (Convergence #21) Shell Tool Dual-Track & Self-Write Regression', () => {
  let tmpRoot: string;
  let publicDir: string;
  let dualDir: string;
  let adultDir: string;
  let showcaseDir: string;
  let craftDir: string;

  beforeAll(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-r25-work-'));
    craftDir = path.join(TEST_HOME, '.closure', 'craft-kb');
    mkdirSync(path.join(craftDir, 'research'), { recursive: true });
    _setCraftKbUserDirForTest(craftDir);

    publicDir = writeProjectFixture(path.join(tmpRoot, 'book-public'), {
      bookProfile: 'public_serialized',
      cardSchema: SHARED_CARD_SCHEMA,
    });
    dualDir = writeProjectFixture(path.join(tmpRoot, 'book-dual'), {
      bookProfile: 'dual_track_hybrid',
      chapterOverrides: {
        'ch-0001': { distributionPolicy: { distributionMode: 'public_platform' } },
        'ch-0002': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      },
      cardSchema: SHARED_CARD_SCHEMA,
    });
    adultDir = writeProjectFixture(path.join(tmpRoot, 'book-adult'), {
      bookProfile: 'adult_native_r18',
      cardSchema: SHARED_CARD_SCHEMA,
    });
    showcaseDir = writeProjectFixture(
      path.join(tmpRoot, 'showcase-sandbox', 'magical-girl-rice-shower'),
      {
        bookProfile: 'adult_native_r18',
        cardSchema: SHARED_CARD_SCHEMA,
      },
    );

    allowPath(publicDir);
    allowPath(dualDir);
    allowPath(adultDir);
  });

  afterAll(() => {
    revokePath(publicDir);
    revokePath(dualDir);
    revokePath(adultDir);
    _setCraftKbUserDirForTest(null);
    rmBestEffort(tmpRoot);
    rmBestEffort(TEST_HOME);
  });

  beforeEach(() => {
    callOrder.length = 0;
    vi.clearAllMocks();
    reindexCraftDocMock.mockResolvedValue(undefined);
    reindexSettingMdMock.mockResolvedValue(true);
  });

  afterEach(() => {
    // Reset fixture settings/research files if modified by rewrite tests
  });

  const makeCtx = (projectDir: string, params: Record<string, unknown>, readContext?: unknown) => ({
    params,
    projectDir,
    sessionId: 'sess-r25',
    abort: new AbortController().signal,
    ...(readContext !== undefined ? { readContext: readContext as never } : {}),
  });

  const isErrFlag = (res: unknown): boolean | undefined => (res as { isError?: boolean }).isError;

  // ── 1. [Macro P1-2] asset_cards_update ──
  describe('Macro P1-2: asset_cards_update dual-track write gate & zero-oracle isolation', () => {
    it('blocks update_card / set_card_lock on locked hidden adult card without leaking cardName or LOCKED_CARD_PROTECTED', async () => {
      const updateRes = await assetCardsUpdateHandler(
        makeCtx(publicDir, {
          actions: [
            {
              op: 'update_card',
              cardId: 'card-r18-locked',
              patch: { tags: ['normal'], summary: '尝试洗白降级' },
            },
          ],
        }),
      );
      expect(isErrFlag(updateRes)).toBe(true);
      expect(updateRes.metadata).toMatchObject({
        ok: false,
        applied: false,
        code: 'DUAL_TRACK_ADULT_WRITE_DENIED',
        reason: 'dual-track-adult-write-denied',
      });
      const updateSerialized = JSON.stringify(updateRes);
      expect(updateSerialized).not.toContain('绝密黑玫瑰');
      expect(updateSerialized).not.toContain('LOCKED_CARD_PROTECTED');
      expect(updateRes.metadata?.blocked).toBeUndefined();

      const unlockRes = await assetCardsUpdateHandler(
        makeCtx(publicDir, {
          actions: [{ op: 'set_card_lock', cardId: 'card-r18-locked', locked: false }],
        }),
      );
      expect(isErrFlag(unlockRes)).toBe(true);
      expect(unlockRes.metadata).toMatchObject({ code: 'DUAL_TRACK_ADULT_WRITE_DENIED' });
      expect(JSON.stringify(unlockRes)).not.toContain('绝密黑玫瑰');
      expect(JSON.stringify(unlockRes)).not.toContain('LOCKED_CARD_PROTECTED');
    });

    it('blocks remove_card (including previewDeleteImpact) on hidden adult card without leaking deleteImpacts or lock state', async () => {
      for (const extra of [{ previewDeleteImpact: true }, { autoApply: true }, {}]) {
        const res = await assetCardsUpdateHandler(
          makeCtx(publicDir, {
            ...extra,
            actions: [{ op: 'remove_card', cardId: 'card-r18-locked' }],
          }),
        );
        expect(isErrFlag(res)).toBe(true);
        expect(res.metadata).toMatchObject({
          ok: false,
          applied: false,
          code: 'DUAL_TRACK_ADULT_WRITE_DENIED',
          reason: 'dual-track-adult-write-denied',
        });
        const dumped = JSON.stringify(res);
        expect(dumped).not.toContain('绝密黑玫瑰');
        expect(dumped).not.toContain('LOCKED_CARD_PROTECTED');
        expect(dumped).not.toContain('deleteImpacts');
        expect(dumped).not.toContain('sc-1');
      }
    });

    it('blocks same-ID add_card collision against hidden adult cards with zero already-exists oracle', async () => {
      for (const hiddenId of ['card-r18-locked', 'card-cat-r18', 'card-json-r18']) {
        const res = await assetCardsUpdateHandler(
          makeCtx(publicDir, {
            actions: [
              {
                op: 'add_card',
                card: { id: hiddenId, type: 'character', name: '普通试探卡', summary: '正常简介' },
              },
            ],
          }),
        );
        expect(isErrFlag(res)).toBe(true);
        expect(res.metadata).toMatchObject({
          ok: false,
          applied: false,
          code: 'DUAL_TRACK_ADULT_WRITE_DENIED',
          reason: 'dual-track-adult-write-denied',
        });
        expect(res.output).not.toContain('已存在');
        expect(res.output).not.toContain('already-exists');
        expect(res.output).not.toContain('update_card');
        expect(res.output).not.toContain('绝密黑玫瑰');
        expect(res.output).not.toContain('暗域秘仪');
        expect(res.output).not.toContain('内部解限档案');
      }
    });

    it('blocks cross-track adult card injection via add_card and update_card (tags, json flag, schema adult category/field, inline adult block)', async () => {
      const payloads: Array<Record<string, unknown>> = [
        {
          op: 'add_card',
          card: { id: 'card-new-1', type: 'character', name: '新角色', tags: ['R18'] },
        },
        {
          op: 'add_card',
          card: { id: 'card-new-2', type: 'character', name: '新角色', rating_scope: 'adult_only' },
        },
        {
          op: 'add_card',
          card: {
            id: 'card-new-3',
            type: 'character',
            name: '新角色',
            customCategory: 'secret_adult_cat',
          },
        },
        {
          op: 'add_card',
          card: {
            id: 'card-new-4',
            type: 'character',
            name: '新角色',
            summary: '正常简介\n<adult_only>受限内容</adult_only>',
          },
        },
        {
          op: 'update_card',
          cardId: 'card-pub',
          patch: { summary: '<!-- ADULT_ONLY -->隐藏块<!-- /ADULT_ONLY -->' },
        },
        {
          op: 'update_card',
          cardId: 'card-pub',
          patch: { details: { adult_secret_note: '跨轨注入自定义成人字段' } },
        },
        // R1 P2-3: evolutionStages[].customDetailOverrides / fieldOverrides & upsert_evolution_stage bypasses
        {
          op: 'upsert_evolution_stage',
          cardId: 'card-pub',
          stage: {
            stageId: 'st-bypass-1',
            label: '阶段一',
            customDetailOverrides: {
              adult_secret_note: '通过阶段 customDetailOverrides 注入成人字段',
            },
          },
        },
        {
          op: 'upsert_evolution_stage',
          cardId: 'card-pub',
          stage: {
            stageId: 'st-bypass-2',
            label: '阶段二',
            fieldOverrides: {
              'details.adult_secret_note': '通过 fieldOverrides 点路径注入成人字段',
            },
          },
        },
        {
          op: 'upsert_evolution_stage',
          cardId: 'card-pub',
          stage: {
            stageId: 'st-bypass-3',
            label: '阶段三',
            fieldOverrides: {
              details: { adult_secret_note: '通过嵌套 fieldOverrides.details 注入成人字段' },
            },
          },
        },
        {
          op: 'add_card',
          card: {
            id: 'card-new-stage-bypass',
            type: 'character',
            name: '新角色',
            evolutionStages: [
              {
                stageId: 'st-add-1',
                label: '初始阶段',
                customDetailOverrides: { adult_secret_note: '随新卡 evolutionStages 注入成人字段' },
              },
            ],
          },
        },
        {
          op: 'update_card',
          cardId: 'card-pub',
          patch: {
            evolutionStages: [
              {
                stageId: 'st-upd-1',
                label: '后期阶段',
                fieldOverrides: {
                  adult_secret_note: '随 update_card evolutionStages 注入成人字段',
                },
              },
            ],
          },
        },
      ];

      for (const action of payloads) {
        const res = await assetCardsUpdateHandler(makeCtx(publicDir, { actions: [action] }));
        expect(isErrFlag(res)).toBe(true);
        expect(res.metadata).toMatchObject({
          ok: false,
          applied: false,
          code: 'DUAL_TRACK_ADULT_WRITE_DENIED',
          reason: 'dual-track-adult-write-denied',
        });
      }

      // Authorized adult track still allows upsert_evolution_stage with adultOnly customDetailOverrides
      const adultStageRes = await assetCardsUpdateHandler(
        makeCtx(
          dualDir,
          {
            actions: [
              {
                op: 'upsert_evolution_stage',
                cardId: 'card-pub',
                stage: {
                  stageId: 'st-adult-ok',
                  label: '解限阶段',
                  customDetailOverrides: { adult_secret_note: '解限章合法阶段覆盖' },
                },
              },
            ],
          },
          { target: { chapterId: 'ch-0002' } },
        ),
      );
      expect(isErrFlag(adultStageRes)).toBeUndefined();
      expect(adultStageRes.metadata?.type).toBe('field_patch');
    });

    it('enforces 00000 showcase sandbox as always allowAdult=false even if writing-rules claims adult_native_r18', async () => {
      const res = await assetCardsUpdateHandler(
        makeCtx(showcaseDir, {
          actions: [
            {
              op: 'add_card',
              card: { id: 'card-sb-r18', type: 'character', name: '沙盒注入', tags: ['R18'] },
            },
          ],
        }),
      );
      expect(isErrFlag(res)).toBe(true);
      expect(res.metadata).toMatchObject({ code: 'DUAL_TRACK_ADULT_WRITE_DENIED' });
    });

    it('allows benign public card edits on public track and adult card edits on authorized adult track', async () => {
      const pubRes = await assetCardsUpdateHandler(
        makeCtx(
          dualDir,
          {
            actions: [
              { op: 'update_card', cardId: 'card-pub', patch: { summary: '公开章正常更新' } },
            ],
          },
          { target: { chapterId: 'ch-0001' } },
        ),
      );
      expect(isErrFlag(pubRes)).toBeUndefined();
      expect(pubRes.metadata?.type).toBe('field_patch');

      // Dual-track public chapter denies adult card; dual-track internal_unlocked chapter allows it.
      const deniedDualPub = await assetCardsUpdateHandler(
        makeCtx(
          dualDir,
          {
            actions: [
              { op: 'update_card', cardId: 'card-json-r18', patch: { summary: '双轨公开章越权' } },
            ],
          },
          { target: { chapterId: 'ch-0001' } },
        ),
      );
      expect(isErrFlag(deniedDualPub)).toBe(true);
      expect(deniedDualPub.metadata).toMatchObject({ code: 'DUAL_TRACK_ADULT_WRITE_DENIED' });

      const allowedDualAdult = await assetCardsUpdateHandler(
        makeCtx(
          dualDir,
          {
            actions: [
              {
                op: 'update_card',
                cardId: 'card-json-r18',
                patch: { summary: '双轨解限章合法更新' },
              },
              {
                op: 'add_card',
                card: {
                  id: 'card-dual-r18-new',
                  type: 'character',
                  name: '解限新卡',
                  tags: ['R18'],
                },
              },
            ],
          },
          { target: { chapterId: 'ch-0002' } },
        ),
      );
      expect(isErrFlag(allowedDualAdult)).toBeUndefined();
      expect(allowedDualAdult.metadata?.type).toBe('field_patch');
    });
  });

  // ── 2. [Macro P1-2] story_sync_apply ──
  describe('Macro P1-2: story_sync_apply asset_cards dual-track gate & zero-oracle isolation', () => {
    it('blocks story.sync patches targeting hidden locked adult cards (zero cardName/LOCKED_CARD_PROTECTED oracle) and adult injections under !allowAdult', async () => {
      const res = await storySyncApplyHandler(
        makeCtx(publicDir, {
          runId: 'run-r25-pub',
          patches: [
            // Existing locked hidden adult card launder attempt
            {
              field: 'asset_cards',
              action: 'merge',
              data: {
                id: 'card-r18-locked',
                summary: '洗白降级',
                tags: ['normal'],
                adultOnly: false,
              },
              fieldVersion: 2,
              generatedBy: 'story-sync-agent',
            },
            // New adult card injection via tags
            {
              field: 'asset_cards',
              action: 'merge',
              data: { id: 'card-sync-r18', type: 'character', name: '同步注入', tags: ['R18'] },
              fieldVersion: 2,
              generatedBy: 'story-sync-agent',
            },
            // Benign card polluted with inline restricted adult block
            {
              field: 'asset_cards',
              action: 'merge',
              data: { id: 'card-pub', summary: '[ADULT_ONLY]隐蔽成人段落[/ADULT_ONLY]' },
              fieldVersion: 2,
              generatedBy: 'story-sync-agent',
            },
            // R1 P2-3: story.sync evolutionStages[].customDetailOverrides & fieldOverrides bypasses
            {
              field: 'asset_cards',
              action: 'merge',
              data: {
                id: 'card-pub',
                evolutionStages: [
                  {
                    stageId: 'st-sync-1',
                    label: '同步阶段',
                    customDetailOverrides: {
                      adult_secret_note: '通过 story.sync customDetailOverrides 注入',
                    },
                  },
                ],
              },
              fieldVersion: 2,
              generatedBy: 'story-sync-agent',
            },
            {
              field: 'asset_cards',
              action: 'merge',
              data: {
                id: 'card-pub',
                evolutionStages: [
                  {
                    stageId: 'st-sync-2',
                    label: '同步阶段2',
                    fieldOverrides: {
                      'details.adult_secret_note': '通过 story.sync fieldOverrides 注入',
                    },
                  },
                ],
              },
              fieldVersion: 2,
              generatedBy: 'story-sync-agent',
            },
          ],
        }),
      );
      const meta = res.metadata as {
        patches: unknown[];
        skipped: Array<{ field: string; reason: string }>;
      };
      expect(meta.patches).toHaveLength(0);
      expect(meta.skipped).toHaveLength(5);
      for (const s of meta.skipped) {
        expect(s.field).toBe('asset_cards');
        expect(s.reason).toContain('dual-track-adult-write-denied');
      }
      const dumped = JSON.stringify(res);
      expect(dumped).not.toContain('绝密黑玫瑰');
      expect(dumped).not.toContain('LOCKED_CARD_PROTECTED');
    });

    it('allows benign asset_cards sync on public track and adult asset_cards sync on authorized adult track', async () => {
      const pubRes = await storySyncApplyHandler(
        makeCtx(publicDir, {
          runId: 'run-r25-ok',
          patches: [
            {
              field: 'asset_cards',
              action: 'merge',
              data: { id: 'card-pub', summary: '公开章正常推进' },
              fieldVersion: 2,
              generatedBy: 'story-sync-agent',
            },
          ],
        }),
      );
      const pubMeta = pubRes.metadata as { patches: Array<{ field: string }>; skipped: unknown[] };
      expect(pubMeta.patches).toHaveLength(1);
      expect(pubMeta.skipped).toHaveLength(0);

      const adultRes = await storySyncApplyHandler(
        makeCtx(
          dualDir,
          {
            runId: 'run-r25-adult',
            patches: [
              {
                field: 'asset_cards',
                action: 'merge',
                data: { id: 'card-json-r18', summary: '解限章合法更新' },
                fieldVersion: 2,
                generatedBy: 'story-sync-agent',
              },
            ],
          },
          { target: { chapterId: 'ch-0002' } },
        ),
      );
      const adultMeta = adultRes.metadata as {
        patches: Array<{ field: string }>;
        skipped: unknown[];
      };
      expect(adultMeta.patches).toHaveLength(1);
      expect(adultMeta.skipped).toHaveLength(0);
    });
  });

  // ── 3. [Macro P1-3] save_craft_doc ──
  describe('Macro P1-3: save_craft_doc rating_scope non-downgrade & conservative all-ages guard', () => {
    it('forces effectiveRatingScope=adult_only on adult track even when caller requests rating_scope=general', async () => {
      const res = await saveCraftDocHandler(
        makeCtx(adultDir, {
          craft_type: 'scene',
          title: '成人轨试图降级写作技巧',
          content: '测试成人轨禁止洗白降级为 general。',
          rating_scope: 'general',
        }),
      );
      expect(isErrFlag(res)).toBeUndefined();
      expect(res.metadata).toMatchObject({ ok: true, ratingScope: 'adult_only' });
      const filePath = (res.metadata as { filePath: string }).filePath;
      expect(existsSync(filePath)).toBe(true);
      const parsed = parseCraftMd(readFileSync(filePath, 'utf-8'));
      expect(parsed.frontmatter.rating_scope).toBe('adult_only');

      // Dual-track internal_unlocked chapter also forces adult_only
      const dualAdultRes = await saveCraftDocHandler(
        makeCtx(
          dualDir,
          {
            craft_type: 'scene',
            title: '双轨解限章技巧',
            content: '双轨解限章不得降级。',
            rating_scope: 'general',
          },
          { target: { chapterId: 'ch-0002' } },
        ),
      );
      expect(dualAdultRes.metadata).toMatchObject({ ok: true, ratingScope: 'adult_only' });
    });

    it('rejects explicit adult_only, conservative adult content, and restricted adult markers on all-ages track with zero disk write', async () => {
      const cases = [
        {
          craft_type: 'scene',
          title: '全龄显式请求成人作用域',
          content: '正常内容',
          rating_scope: 'adult_only',
        },
        {
          craft_type: 'scene',
          title: '节奏分析',
          content: '这里演示床戏描写与成人向张力控制。',
          rating_scope: 'general',
        },
        {
          craft_type: 'scene',
          title: '标签触发保守分级',
          content: '常规技巧',
          tags: ['节奏', 'R18'],
        },
        {
          craft_type: 'scene',
          title: '受限成人块注入',
          content: '普通段落\n<adult_only>隐藏限制段落</adult_only>',
        },
      ];

      for (const params of cases) {
        const res = await saveCraftDocHandler(makeCtx(publicDir, params));
        expect(isErrFlag(res)).toBe(true);
        expect(res.metadata).toMatchObject({
          ok: false,
          applied: false,
          reason: 'dual-track-adult-write-denied',
        });
      }
      expect(reindexCraftDocMock).not.toHaveBeenCalled();
    });

    it('allows clean general craft docs on all-ages track and locks rating_scope=general', async () => {
      const res = await saveCraftDocHandler(
        makeCtx(publicDir, {
          craft_type: 'shuangdian',
          title: '全龄干净节奏指南',
          content: '三段式起承转合节奏控制要点。',
          tags: ['节奏', '结构'],
        }),
      );
      expect(isErrFlag(res)).toBeUndefined();
      expect(res.metadata).toMatchObject({ ok: true, ratingScope: 'general' });
      const filePath = (res.metadata as { filePath: string }).filePath;
      const parsed = parseCraftMd(readFileSync(filePath, 'utf-8'));
      expect(parsed.frontmatter.rating_scope).toBe('general');
    });
  });

  // ── 4. [Macro P2-2] workbenchApply.ts rewrite_passage non-chapter self-write & derived sync ──
  describe('Macro P2-2: rewrite_passage non-chapter registerSelfWrite & setting derived sync', () => {
    it('calls registerSelfWrite BEFORE atomicWriteFileSync and publishDerivedSourceFileBestEffort AFTER write for settings/*.md', async () => {
      const settingFile = path.join(publicDir, 'settings', 'world.md');
      writeFileSync(settingFile, '# 世界观\n旧的灵气体系描述。\n', 'utf-8');
      assertNativeChapterSourceCurrentMock.mockResolvedValue({
        toolId: 'rewrite_passage',
        markEffectStarted: vi.fn(),
        recordSourceMutation: vi.fn(async () => undefined),
      });

      const res = await applyWorkbenchDescription(
        'rewrite_passage',
        makeCtx(publicDir, {
          filePath: 'settings/world.md',
          originalText: '旧的灵气体系描述。',
          replacement: '新的星轨灵力法则。',
        }),
        vi.fn(),
      );

      expect(res.metadata).toMatchObject({
        applied: true,
        filePath: 'settings/world.md',
        settingId: 'world',
      });
      expect(registerSelfWriteMock).toHaveBeenCalledWith(settingFile);
      expect(publishDerivedSourceFileBestEffortMock).toHaveBeenCalledWith(
        publicDir,
        settingFile,
        '# 世界观\n新的星轨灵力法则。\n',
      );
      expect(callOrder).toEqual([
        'registerSelfWrite:world.md',
        'atomicWrite:world.md',
        'publishDerived:world.md',
      ]);
      expect(readFileSync(settingFile, 'utf-8')).toBe('# 世界观\n新的星轨灵力法则。\n');
    });

    it('calls registerSelfWrite BEFORE atomicWriteFileSync and skips publishDerivedSourceFileBestEffort for non-indexed docs (notes/*.md)', async () => {
      mkdirSync(path.join(publicDir, 'notes'), { recursive: true });
      const notesFile = path.join(publicDir, 'notes', 'scratch.md');
      writeFileSync(notesFile, '# 随手笔记\n旧考据段落。\n', 'utf-8');
      assertNativeChapterSourceCurrentMock.mockResolvedValue({
        toolId: 'rewrite_passage',
        markEffectStarted: vi.fn(),
        recordSourceMutation: vi.fn(async () => undefined),
      });

      const res = await applyWorkbenchDescription(
        'rewrite_passage',
        makeCtx(publicDir, {
          filePath: 'notes/scratch.md',
          originalText: '旧考据段落。',
          replacement: '修订后的考据段落。',
        }),
        vi.fn(),
      );

      expect(res.metadata).toMatchObject({ applied: true, filePath: 'notes/scratch.md' });
      expect(registerSelfWriteMock).toHaveBeenCalledWith(notesFile);
      expect(publishDerivedSourceFileBestEffortMock).not.toHaveBeenCalled();
      expect(callOrder).toEqual(['registerSelfWrite:scratch.md', 'atomicWrite:scratch.md']);
      expect(readFileSync(notesFile, 'utf-8')).toBe('# 随手笔记\n修订后的考据段落。\n');
    });
  });
});
