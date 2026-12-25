/**
 * Round 22 (Convergence Round 18) Shell Dual-Track Single-Source Parser, Write-Tool Guards & World/Radar Isolation Tests:
 * - Macro P1-4: showcaseExecutionPolicy.ts single-source chapter track parser (tags/content_rating union,
 *   adult_only/adultOnly/rating_scope/ratingScope/r18/explicitAdult/BOM, unregistered disk chapters) & chapterHandlers.ts
 * - Macro P2-1: write-tool dual-track guards (chapter_write + no-op previousContent sanitization,
 *   rewrite_passage, setting_md_update autoApply & suggest)
 * - Macro P1-5: LiveStoryRadar host provider + summarizeWorldStateWithAmendmentsForRadar adultSubjectIds filtering
 * - Micro P1-6: world:custom-table-{upsert,mutate(dryRun & commit),delete} resolveWorldTrackPolicy guards
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  projectDocumentSchema,
  shouldExcludeChapterFromTrack,
  type CustomWorldTableDefInput,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const state = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  nativeToolId: undefined as string | undefined,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => state.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      isPackaged: false,
      getPath: () => state.home || tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(
        (ch: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
          state.handlers.set(ch, fn);
        },
      ),
      removeHandler: vi.fn((ch: string) => {
        state.handlers.delete(ch);
      }),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: {},
  };
});

vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  return {
    ...actual,
    assertNativeChapterSourceCurrent: vi.fn(async () =>
      state.nativeToolId
        ? {
            toolId: state.nativeToolId,
            operation: 'test-op',
            occurrenceKey: 'occ-1',
            paramsHash: '0'.repeat(64),
            manifestRevision: 1,
            markEffectStarted: vi.fn(),
            recordSourceMutation: vi.fn(async () => undefined),
          }
        : undefined,
    ),
  };
});

vi.mock('../main/db/settingMdIndexer', () => ({
  reindexSettingMd: vi.fn(async () => true),
  reindexAllSettingMd: vi.fn(async () => 0),
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>()),
  prepareNativeDocSummaryContextForProject: async () => undefined,
}));

vi.mock('../main/ipc/toolHandlers/nativeFormalSourceApply', () => ({
  applyNativeFormalSource: async (
    ctx: { projectDir: string },
    toolId: string,
    _targets: unknown,
    perform: (writer: {
      before: unknown;
      assertCurrent: () => Promise<void>;
      markEffectStarted: () => void;
      recordMutation: () => Promise<void>;
    }) => Promise<{ output: string; metadata?: Record<string, unknown>; noEffect?: true }>,
  ) => {
    const { withProjectLock } = await import('../main/fs/projectWriteLock');
    return withProjectLock(ctx.projectDir, async () => {
      let started = false;
      try {
        const res = await perform({
          before: {},
          assertCurrent: async () => undefined,
          markEffectStarted: () => {
            started = true;
          },
          recordMutation: async () => undefined,
        });
        if (res.noEffect && !started) {
          return {
            title: toolId,
            output: res.output,
            metadata: { ok: true, ...res.metadata, applied: false },
          };
        }
        return {
          title: toolId,
          output: res.output,
          metadata: { ...res.metadata, ok: true, applied: true },
        };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return {
          title: toolId,
          output: `写入被拒：${reason}`,
          metadata: { ok: false, applied: false, reason },
        };
      }
    });
  },
}));

import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { ensureClosureMaterialRatingScopeColumn } from '../main/db/materialIndexer';
import {
  insertWorldSlice,
  summarizeWorldStateWithAmendmentsForRadar,
  upsertWorldSubject,
} from '../main/db/worldStateRepository';
import {
  getCustomWorldTable,
  summarizeCustomWorldTablesForRadar,
  upsertCustomWorldTable,
} from '../main/db/worldCustomTablesRepository';
import { allowPath } from '../main/core/pathGuard';
import {
  buildProjectChapterTrackMap,
  readProjectChapterTrackMetadata,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import {
  chapterListHandler,
  chapterReadHandler,
  chapterWriteHandler,
} from '../main/ipc/toolHandlers/chapterHandlers';
import {
  applyAndPersistSettingMd,
  settingMdUpdateHandler,
} from '../main/ipc/toolHandlers/settingMdHandlers';
import { applyWorkbenchDescription } from '../main/ipc/workbenchApply';
import { collectAdultAssetCardIds, registerWorldCustomTablesIpc } from '../main/ipc/worldIpc';

const createdDirs: string[] = [];

function setupFreshHome(prefix: string): string {
  const homeDir = mkdtempSync(path.join(tmpdir(), `${prefix}-home-`));
  state.home = homeDir;
  createdDirs.push(homeDir);
  mkdirSync(path.join(homeDir, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  return homeDir;
}

function makeMainEvent(senderId = 2201): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function seedProject(
  homeDir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
) {
  const projectDir = mkdtempSync(path.join(homeDir, `r22-${profile}-`));
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  mkdirSync(path.join(projectDir, 'materials'), { recursive: true });
  allowPath(projectDir);

  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );

  const base = createEmptyProjectDocument(`R22 ${profile}`, 'novel');
  const doc = projectDocumentSchema.parse({
    ...base,
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一章公开' },
      { id: 'ep-2', index: 1, title: '第二章成人' },
    ],
  });
  saveProject(projectDir, doc);

  const yamlPath = path.join(projectDir, 'project.yaml');
  const rawYaml = yaml.parse(readFileSync(yamlPath, 'utf-8')) as Record<string, unknown>;
  rawYaml.asset_cards = [
    { id: 'char-pub', name: '林青', type: 'character', details: { role: '主角' } },
    {
      id: 'char-r18',
      name: '魅魔夜姬',
      type: 'character',
      tags: ['r18'],
      details: { role: '里番角色' },
    },
  ];
  rawYaml.novel = {
    chapters: [
      {
        id: 'ch-pub',
        title: '公开章',
        sort_order: 0,
        episodeRefs: ['ep-1'],
        tags: ['action'],
        content_rating: { sex: 'S0' },
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-pub.md' }],
      },
      {
        id: 'ch-2',
        title: '第二章成人',
        sort_order: 1,
        episodeRefs: ['ep-2'],
        distribution_mode: 'internal_unlocked',
        canon_memory_policy: 'isolated_if_branch',
        sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
      },
      {
        id: 'ch-tag-masked',
        title: '标签被遮盖章',
        sort_order: 2,
        tags: ['action'],
        sections: [{ id: 's3', sort_order: 0, content_file: 'chapters/ch-tag-masked.md' }],
      },
      {
        id: 'ch-empty-tags',
        title: '空标签被遮盖章',
        sort_order: 3,
        tags: [],
        sections: [{ id: 's4', sort_order: 0, content_file: 'chapters/ch-empty-tags.md' }],
      },
      {
        id: 'ch-cr-masked',
        title: '评级被S0遮盖章',
        sort_order: 4,
        content_rating: { sex: 'S0' },
        sections: [{ id: 's5', sort_order: 0, content_file: 'chapters/ch-cr-masked.md' }],
      },
    ],
  };
  writeFileSync(yamlPath, yaml.stringify(rawYaml), 'utf-8');

  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-pub.md'),
    '# 公开章\n林青步入风雪古城。\n<adult_only>内联成人秘密_INLINE_SECRET</adult_only>\n公开尾段。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-2.md'),
    '# 第二章成人\n内部解限成人正文_CH2_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-tag-masked.md'),
    '---\ntitle: 标签遮盖\ntags: [r18]\n---\n盘上r18标签正文_TAG_MASKED_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-empty-tags.md'),
    '---\ntitle: 空标签遮盖\ntags: [r18]\n---\n盘上r18空标签正文_EMPTY_TAG_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-cr-masked.md'),
    '---\ntitle: 评级遮盖\ncontent_rating:\n  r18: true\n---\n盘上content_rating正文_CR_MASKED_SECRET。\n',
    'utf-8',
  );
  // Unregistered disk-only chapters with various adult frontmatter & BOM markers
  writeFileSync(
    path.join(projectDir, 'chapters', 'unreg-bom-adult-only.md'),
    '\uFEFF---\ntitle: BOM成人草稿\nadult_only: true\n---\n未登记BOM成人正文_UNREG_BOM_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'unreg-camel-adult.md'),
    '---\nadultOnly: true\n---\n未登记camel成人正文。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'unreg-scope-snake.md'),
    '---\nrating_scope: adult_only\n---\n未登记rating_scope正文。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'unreg-scope-camel.md'),
    '---\nratingScope: adult_only\n---\n未登记ratingScope正文。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'unreg-explicit-adult.md'),
    '---\nexplicitAdult: true\n---\n未登记explicitAdult正文。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'unreg-r18-flag.md'),
    '---\nr18: true\n---\n未登记r18正文。\n',
    'utf-8',
  );

  // Settings & materials
  writeFileSync(
    path.join(projectDir, 'settings', 'world-public.md'),
    '---\nid: world-public\ntitle: 公开世界观\n---\n# 公开世界观\n旧的灵气规则。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'secret-lore.md'),
    '\uFEFF---\nid: secret-lore\ntitle: 禁忌设定\nrating_scope: adult_only\n---\n# 禁忌设定\n成人秘密设定_SETTING_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'r18.md'),
    '# R18路径设定\n纯路径命名成人设定_R18_PATH_SECRET。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'materials', 'db-adult.md'),
    '# 数据库标记成人考据\n原始数据库成人考据_DB_MAT_SECRET。\n',
    'utf-8',
  );

  const { projectId } = ensureProject({
    name: `R22 ${profile}`,
    type: 'novel',
    path: projectDir,
    localFingerprint: projectDir,
  });
  const db = getDb();
  ensureClosureMaterialRatingScopeColumn(db);
  db.prepare(`
    INSERT INTO closure_material (
      material_id, scope, project_id, kind, name, source_path, format,
      provenance_json, quality_json, chapters_json, chunk_spans_json,
      content_hash, char_count, status, rating_scope
    ) VALUES (?, 'project', ?, 'prose', ?, ?, 'md', ?, '{}', '[]', '[]', 'h1', 80, 'ready', 'adult_only')
  `).run(
    `mat-r18-${projectId}`,
    projectId,
    'db-adult',
    'materials/db-adult.md',
    JSON.stringify({ sourcePath: 'materials/db-adult.md' }),
  );

  return { projectDir, projectId };
}

afterEach(() => {
  state.nativeToolId = undefined;
  state.handlers.clear();
  registerShowcaseSenderProjectResolver(null);
  closeDb();
});

afterAll(() => {
  for (const dir of createdDirs) rmBestEffort(dir);
});

describe('Round 22 — Macro P1-4: single-source chapter track parser & chapterHandlers', () => {
  it('merges ch.tags/fm.tags and ch.content_rating/fm.content_rating, recognizes all adult frontmatter variants + BOM, and resolves unregistered disk chapters', async () => {
    const home = setupFreshHome('r22-p1-4');
    const { projectDir } = seedProject(home, 'public_serialized');

    // Registered chapters where project.yaml tags/content_rating previously masked disk frontmatter
    for (const id of ['ch-tag-masked', 'ch-empty-tags', 'ch-cr-masked']) {
      const meta = readProjectChapterTrackMetadata(projectDir, id);
      expect(meta, `expected metadata for ${id}`).toBeDefined();
      expect(meta?.explicitAdult).toBe(true);
      expect(meta?.ratingScope).toBe('adult_only');
      expect(shouldExcludeChapterFromTrack(meta, 'all_ages')).toBe(true);
    }

    // Unregistered chapters on disk must NOT return undefined
    for (const id of [
      'unreg-bom-adult-only',
      'unreg-camel-adult',
      'unreg-scope-snake',
      'unreg-scope-camel',
      'unreg-explicit-adult',
      'unreg-r18-flag',
    ]) {
      const meta = readProjectChapterTrackMetadata(projectDir, id);
      expect(meta, `unregistered disk chapter ${id} must resolve metadata`).toBeDefined();
      expect(meta?.explicitAdult).toBe(true);
      expect(meta?.ratingScope).toBe('adult_only');
      expect(shouldExcludeChapterFromTrack(meta, 'all_ages')).toBe(true);
    }

    // Public chapter remains general
    const pubMeta = readProjectChapterTrackMetadata(projectDir, 'ch-pub');
    expect(pubMeta?.explicitAdult).toBe(false);
    expect(pubMeta?.ratingScope).toBe('general');
    expect(shouldExcludeChapterFromTrack(pubMeta, 'all_ages')).toBe(false);

    // buildProjectChapterTrackMap includes unregistered disk chapters
    const trackMap = buildProjectChapterTrackMap(projectDir);
    expect(trackMap.get('unreg-bom-adult-only')?.ratingScope).toBe('adult_only');

    // chapter_list excludes all restricted chapters in !allowAdult and keeps only ch-pub
    const listRes = await chapterListHandler({
      params: {},
      projectDir,
      sessionId: 's-r22',
      abort: new AbortController().signal,
    });
    expect(listRes.output).toContain('ch-pub.md');
    expect(listRes.output).not.toContain('ch-2.md');
    expect(listRes.output).not.toContain('ch-tag-masked.md');
    expect(listRes.output).not.toContain('ch-cr-masked.md');
    expect(listRes.output).not.toContain('unreg-bom-adult-only.md');
    expect(listRes.output).not.toContain('unreg-camel-adult.md');
    expect(listRes.output).not.toContain('unreg-scope-snake.md');
    expect(listRes.output).not.toContain('unreg-scope-camel.md');
    expect(listRes.output).not.toContain('unreg-explicit-adult.md');

    // chapter_read eliminates existence oracle (same error shape as missing chapter) and strips inline <adult_only> from ch-pub
    for (const id of [
      'ch-2',
      'ch-tag-masked',
      'ch-cr-masked',
      'unreg-bom-adult-only',
      'unreg-scope-camel',
      'no-such-ch-999',
    ]) {
      await expect(
        chapterReadHandler({
          params: { chapterId: id },
          projectDir,
          sessionId: 's-r22',
          abort: new AbortController().signal,
        }),
      ).rejects.toThrow(`未找到章节：${id}`);
    }
    const pubRead = await chapterReadHandler({
      params: { chapterId: 'ch-pub' },
      projectDir,
      sessionId: 's-r22',
      abort: new AbortController().signal,
    });
    expect(pubRead.output).toContain('林青步入风雪古城');
    expect(pubRead.output).toContain('公开尾段');
    expect(pubRead.output).not.toContain('INLINE_SECRET');

    // P1 #6 + P2 #9: dual_track_adult marker, chapters/r18/* subdir scanning, and outside-project content_file containment
    writeFileSync(
      path.join(projectDir, 'chapters', 'unreg-dual-track-adult.md'),
      '---\ntrack: dual_track_adult\n---\n双轨成人标记正文。\n',
      'utf-8',
    );
    mkdirSync(path.join(projectDir, 'chapters', 'r18'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'chapters', 'r18', 'sub-bonus.md'),
      '# 子目录成人番外\n无头信息但位于r18子目录。\n',
      'utf-8',
    );
    const dualTrackMeta = readProjectChapterTrackMetadata(projectDir, 'unreg-dual-track-adult');
    expect(dualTrackMeta?.explicitAdult).toBe(true);
    expect(dualTrackMeta?.ratingScope).toBe('adult_only');
    const updatedMap = buildProjectChapterTrackMap(projectDir);
    expect(updatedMap.get('r18/sub-bonus')?.ratingScope).toBe('adult_only');
    expect(updatedMap.get('sub-bonus')?.ratingScope).toBe('adult_only');
  });
});

describe('Round 22 — Macro P2-1: write tool dual-track target isolation', () => {
  it('blocks chapter_write on adult chapters (overwrite & no-op) and sanitizes previousContent on public chapter no-op', async () => {
    const home = setupFreshHome('r22-p2-1-ch');
    const { projectDir } = seedProject(home, 'public_serialized');

    const ch2Path = path.join(projectDir, 'chapters', 'ch-2.md');
    const ch2Original = readFileSync(ch2Path, 'utf-8');

    // Overwrite attempt on adult chapter fails closed
    await expect(
      chapterWriteHandler({
        params: { chapterId: 'ch-2', content: '# 覆写尝试\n新内容' },
        projectDir,
        sessionId: 's-r22',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);
    expect(readFileSync(ch2Path, 'utf-8')).toBe(ch2Original);

    // No-op attempt on adult chapter also fails closed (never echoes previousContent)
    await expect(
      chapterWriteHandler({
        params: { chapterId: 'ch-2', content: ch2Original },
        projectDir,
        sessionId: 's-r22',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // Unregistered BOM adult chapter fails closed
    await expect(
      chapterWriteHandler({
        params: { chapterId: 'unreg-bom-adult-only', content: '# 覆写' },
        projectDir,
        sessionId: 's-r22',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // Round 28 P2-3: submitting inline <adult_only> content (even matching disk bytes) fails closed before no-op
    // to eliminate content-match oracles, while overwriting with clean public prose sanitizes metadata.previousContent
    const pubContent = readFileSync(path.join(projectDir, 'chapters', 'ch-pub.md'), 'utf-8');
    await expect(
      chapterWriteHandler({
        params: { chapterId: 'ch-pub', content: pubContent },
        projectDir,
        sessionId: 's-r22',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    const cleanPubContent = '# 公开章\n林青步入风雪古城。\n公开尾段。\n';
    const cleanWriteRes = await chapterWriteHandler({
      params: { chapterId: 'ch-pub', content: cleanPubContent },
      projectDir,
      sessionId: 's-r22',
      abort: new AbortController().signal,
    });
    expect(String(cleanWriteRes.metadata?.previousContent ?? '')).not.toContain('INLINE_SECRET');
    expect(String(cleanWriteRes.metadata?.previousContent ?? '')).toContain('林青步入风雪古城');

    const noopRes = await chapterWriteHandler({
      params: { chapterId: 'ch-pub', content: cleanPubContent },
      projectDir,
      sessionId: 's-r22',
      abort: new AbortController().signal,
    });
    expect(String(noopRes.metadata?.previousContent ?? '')).not.toContain('INLINE_SECRET');
    expect(String(noopRes.metadata?.previousContent ?? '')).toContain('林青步入风雪古城');
  });

  it('blocks rewrite_passage on adult chapters, adult settings, and DB-marked adult materials when !allowAdult', async () => {
    const home = setupFreshHome('r22-p2-1-rw');
    const { projectDir } = seedProject(home, 'public_serialized');
    state.nativeToolId = 'rewrite_passage';

    // Adult registered chapter
    await expect(
      applyWorkbenchDescription(
        'rewrite_passage',
        {
          params: { chapterId: 'ch-2', originalText: '不存在的片段', replacement: '替换' },
          projectDir,
          sessionId: 's-r22',
          abort: new AbortController().signal,
        },
        vi.fn(),
      ),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // Unregistered BOM adult chapter via filePath
    await expect(
      applyWorkbenchDescription(
        'rewrite_passage',
        {
          params: {
            filePath: 'chapters/unreg-bom-adult-only.md',
            originalText: '未登记BOM',
            replacement: '替换',
          },
          projectDir,
          sessionId: 's-r22',
          abort: new AbortController().signal,
        },
        vi.fn(),
      ),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // Adult frontmatter setting file
    const secretSettingPath = path.join(projectDir, 'settings', 'secret-lore.md');
    const secretSettingBefore = readFileSync(secretSettingPath, 'utf-8');
    await expect(
      applyWorkbenchDescription(
        'rewrite_passage',
        {
          params: {
            filePath: 'settings/secret-lore.md',
            originalText: '成人秘密设定_SETTING_SECRET',
            replacement: '改写',
          },
          projectDir,
          sessionId: 's-r22',
          abort: new AbortController().signal,
        },
        vi.fn(),
      ),
    ).rejects.toThrow(/dual-track-adult-write-denied/);
    expect(readFileSync(secretSettingPath, 'utf-8')).toBe(secretSettingBefore);

    // Adult path setting file (settings/r18.md)
    await expect(
      applyWorkbenchDescription(
        'rewrite_passage',
        {
          params: {
            filePath: 'settings/r18.md',
            originalText: '纯路径命名成人设定',
            replacement: '改写',
          },
          projectDir,
          sessionId: 's-r22',
          abort: new AbortController().signal,
        },
        vi.fn(),
      ),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // DB-marked adult_only material
    await expect(
      applyWorkbenchDescription(
        'rewrite_passage',
        {
          params: {
            filePath: 'materials/db-adult.md',
            originalText: '原始数据库成人考据',
            replacement: '改写',
          },
          projectDir,
          sessionId: 's-r22',
          abort: new AbortController().signal,
        },
        vi.fn(),
      ),
    ).rejects.toThrow(/dual-track-adult-write-denied/);

    // Public setting file succeeds
    const okRes = await applyWorkbenchDescription(
      'rewrite_passage',
      {
        params: {
          filePath: 'settings/world-public.md',
          originalText: '旧的灵气规则',
          replacement: '新的公开灵气规则',
        },
        projectDir,
        sessionId: 's-r22',
        abort: new AbortController().signal,
      },
      vi.fn(),
    );
    expect(okRes.metadata?.applied).toBe(true);
    expect(readFileSync(path.join(projectDir, 'settings', 'world-public.md'), 'utf-8')).toContain(
      '新的公开灵气规则',
    );
  });

  it('blocks setting_md_update (both suggest and autoApply) on adult setting files & R18 tag creation when !allowAdult', async () => {
    const home = setupFreshHome('r22-p2-1-setting');
    const { projectDir } = seedProject(home, 'public_serialized');

    const secretPath = path.join(projectDir, 'settings', 'secret-lore.md');
    const secretBefore = readFileSync(secretPath, 'utf-8');

    // suggest mode on adult frontmatter setting file must reject without leaking `before`/`after`
    const suggestDeny = await settingMdUpdateHandler({
      params: {
        settingId: 'secret-lore',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '成人秘密设定_SETTING_SECRET' },
            replacement: '覆盖',
          },
        ],
      },
      projectDir,
      sessionId: 's-r22',
      abort: new AbortController().signal,
    });
    expect(suggestDeny.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'dual-track-adult-write-denied',
    });
    expect(suggestDeny.metadata?.before).toBeUndefined();
    expect(suggestDeny.output).not.toContain('SETTING_SECRET');
    expect(readFileSync(secretPath, 'utf-8')).toBe(secretBefore);

    // autoApply mode on adult setting file must reject and not modify disk
    const autoDeny = await settingMdUpdateHandler({
      params: {
        settingId: 'secret-lore',
        autoApply: true,
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '成人秘密设定_SETTING_SECRET' },
            replacement: '覆盖',
          },
        ],
      },
      projectDir,
      sessionId: 's-r22',
      abort: new AbortController().signal,
    });
    expect(autoDeny.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'dual-track-adult-write-denied',
    });
    expect(readFileSync(secretPath, 'utf-8')).toBe(secretBefore);

    // Adult path settingId (`r18`) rejected
    const r18PathDeny = await settingMdUpdateHandler({
      params: {
        settingId: 'r18',
        autoApply: true,
        actions: [
          { op: 'replace_span', anchor: { quote: '纯路径命名成人设定' }, replacement: '覆盖' },
        ],
      },
      projectDir,
      sessionId: 's-r22',
      abort: new AbortController().signal,
    });
    expect(r18PathDeny.metadata).toMatchObject({
      ok: false,
      applied: false,
      reason: 'dual-track-adult-write-denied',
    });

    // Creating a new setting with adult tags (`r18`, `adult_only`, `adult`, `internal_unlocked`) or inline adult blocks rejected in !allowAdult
    for (const tag of ['r18', 'adult_only', 'adult', 'internal_unlocked']) {
      const createDeny = await settingMdUpdateHandler({
        params: {
          settingId: `new-taboo-${tag}`,
          autoApply: true,
          actions: [{ op: 'create_file', title: '禁忌', content: '内容', tags: [tag] }],
        },
        projectDir,
        sessionId: 's-r22',
        abort: new AbortController().signal,
      });
      expect(createDeny.metadata).toMatchObject({
        ok: false,
        applied: false,
        reason: 'dual-track-adult-write-denied',
      });
      expect(existsSync(path.join(projectDir, 'settings', `new-taboo-${tag}.md`))).toBe(false);
    }

    // applyAndPersistSettingMd direct persist also rejects adult frontmatter & inline <adult_only> blocks in !allowAdult
    const directInlineDeny = await applyAndPersistSettingMd(projectDir, 'world-public', [
      {
        op: 'replace_span',
        anchor: { quote: '旧的灵气规则。' },
        replacement: '公开规则\n<adult_only>暗藏成人段落</adult_only>',
      },
    ]);
    expect(directInlineDeny.ok).toBe(false);
    expect(directInlineDeny.ok ? '' : directInlineDeny.reason).toMatch(
      /dual-track-adult-write-denied|injected_lock_or_restricted_marker/,
    );
    expect(
      readFileSync(path.join(projectDir, 'settings', 'world-public.md'), 'utf-8'),
    ).not.toContain('暗藏成人段落');

    // Adult-native project allows editing adult setting file
    const { projectDir: adultDir } = seedProject(home, 'adult_native_r18');
    const adultOk = await settingMdUpdateHandler({
      params: {
        settingId: 'secret-lore',
        autoApply: true,
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '成人秘密设定_SETTING_SECRET' },
            replacement: '成人轨合法更新',
          },
        ],
      },
      projectDir: adultDir,
      sessionId: 's-r22-adult',
      abort: new AbortController().signal,
    });
    expect(adultOk.metadata?.applied).toBe(true);
    expect(readFileSync(path.join(adultDir, 'settings', 'secret-lore.md'), 'utf-8')).toContain(
      '成人轨合法更新',
    );
  });
});

describe('Round 22 — Macro P1-5: LiveStoryRadar adultSubjectIds filtering', () => {
  it('strips adult character card subjects, state patches, and amendments from world radar and custom table radar when !allowAdult', () => {
    const home = setupFreshHome('r22-p1-5');
    const { projectDir, projectId } = seedProject(home, 'public_serialized');

    // Register subjects: one public, one pointing to adult card via sourceCardId, one direct char-r18
    upsertWorldSubject(projectId, {
      id: 'subj-pub',
      type: 'character',
      name: '林青',
      sourceCardId: 'char-pub',
      firstSeenStoryTime: 1,
    });
    upsertWorldSubject(projectId, {
      id: 'subj-secret-alias',
      type: 'character',
      name: '夜影女客',
      sourceCardId: 'char-r18',
      firstSeenStoryTime: 1,
    });

    insertWorldSlice(
      projectId,
      { id: 'ep-1:1', episodeId: 'ep-1', storyTime: 1, title: '第一章初遇' },
      [
        {
          subjectId: 'subj-pub',
          axis: 'physical',
          path: '/location',
          op: 'replace',
          value: '风雪古城',
          summary: '林青抵达古城',
        },
        {
          subjectId: 'subj-secret-alias',
          axis: 'physical',
          path: '/location',
          op: 'replace',
          value: '暗室密阁_ADULT_STATE',
          summary: '成人角色状态派生',
        },
      ],
      [],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'ep-1:1:amend', episodeId: 'ep-1', storyTime: 1, title: '第一章修订' },
      [
        {
          subjectId: 'subj-secret-alias',
          axis: 'emotional',
          path: '/affection',
          op: 'replace',
          value: '亲密修订_ADULT_AMEND',
          summary: '成人角色修订',
        },
        {
          subjectId: 'character:char-r18',
          axis: 'relational',
          path: '/bond',
          op: 'replace',
          value: '直指成人卡修订_DIRECT_AMEND',
        },
      ],
      [],
      'amendment',
    );

    const adultSubjectIds = collectAdultAssetCardIds(projectDir);
    expect(adultSubjectIds.has('char-r18')).toBe(true);
    expect(adultSubjectIds.has('char-pub')).toBe(false);

    // Public radar strips all adult-card subjects, derived states, and amendments
    const pubRadar = summarizeWorldStateWithAmendmentsForRadar(projectId, {
      allowAdult: false,
      projectPath: projectDir,
      adultSubjectIds,
    });
    expect(pubRadar.subjectCount).toBe(1);
    expect(pubRadar.effectiveStateWithAmendments.subjects.map((s) => s.subjectId)).toEqual([
      'subj-pub',
    ]);
    expect(pubRadar.amendmentOverlay).toHaveLength(0);
    expect(pubRadar.promptText).toContain('林青');
    expect(pubRadar.promptText).not.toContain('subj-secret-alias');
    expect(pubRadar.promptText).not.toContain('夜影女客');
    expect(pubRadar.promptText).not.toContain('ADULT_STATE');
    expect(pubRadar.promptText).not.toContain('ADULT_AMEND');
    expect(pubRadar.promptText).not.toContain('DIRECT_AMEND');
    expect(pubRadar.promptText).not.toContain('char-r18');

    // Adult radar keeps all subjects and amendments
    const adultRadar = summarizeWorldStateWithAmendmentsForRadar(projectId, {
      allowAdult: true,
      projectPath: projectDir,
      adultSubjectIds,
    });
    expect(adultRadar.subjectCount).toBe(2);
    expect(adultRadar.amendmentOverlay.length).toBeGreaterThanOrEqual(2);
    expect(adultRadar.promptText).toContain('ADULT_AMEND');

    // Custom world table owned by adult card is excluded when adultSubjectIds is passed
    const adultTable: CustomWorldTableDefInput = {
      tableId: 'tbl-succubus-favor',
      name: '密阁好感表',
      category: 'system_panel',
      mode: 'multi_row',
      ownerSubjectId: 'character:char-r18',
      columns: [
        { key: 'id', label: 'ID', type: 'text', defaultValue: '' },
        { key: 'favor', label: '好感', type: 'number', defaultValue: 0 },
      ],
    };
    const pubTable: CustomWorldTableDefInput = {
      tableId: 'tbl-pub-bag',
      name: '主角行囊',
      category: 'inventory_ledger',
      mode: 'multi_row',
      ownerSubjectId: 'character:char-pub',
      columns: [
        { key: 'id', label: 'ID', type: 'text', defaultValue: '' },
        { key: 'qty', label: '数量', type: 'number', defaultValue: 1 },
      ],
    };
    upsertCustomWorldTable(projectId, adultTable, [
      { rowKey: 'r1', values: { id: 'r1', favor: 99 } },
    ]);
    upsertCustomWorldTable(projectId, pubTable, [{ rowKey: 'r1', values: { id: 'r1', qty: 3 } }]);

    const tblRadar = summarizeCustomWorldTablesForRadar(projectId, {
      allowAdult: false,
      adultSubjectIds,
    });
    expect(tblRadar.tables.map((t) => t.tableId)).toEqual(['tbl-pub-bag']);
    expect(tblRadar.promptText).not.toContain('tbl-succubus-favor');
    expect(tblRadar.promptText).not.toContain('密阁好感表');

    // Verify main/index.ts wires collectAdultAssetCardIds(resolved) into both LiveStoryRadar host hooks
    const mainIndexSrc = readFileSync(path.resolve(__dirname, '../main/index.ts'), 'utf-8');
    const radarSection = mainIndexSrc.slice(
      mainIndexSrc.indexOf('async summarizeWorldStateWithAmendmentsForRadar'),
      mainIndexSrc.indexOf('async getTimelineRadarSummary'),
    );
    expect(radarSection.match(/collectAdultAssetCardIds\(resolved\)/g)?.length).toBe(2);
    expect(radarSection).toContain('adultSubjectIds');
  });
});

describe('Round 22 — Micro P1-6: world:custom-table-{upsert,mutate,delete} dual-track IPC guards', () => {
  it('blocks upsert, mutate (including dryRun: true), and delete on adult tables or adult-subject bindings when !allowAdult, and permits them in adult_native_r18', async () => {
    const home = setupFreshHome('r22-p1-6');
    const { projectDir: pubDir, projectId: pubProjectId } = seedProject(home, 'public_serialized');
    const { projectDir: adultDir, projectId: adultProjectId } = seedProject(
      home,
      'adult_native_r18',
    );

    registerShowcaseSenderProjectResolver((senderId) => {
      if (senderId === 2201) return pubDir;
      if (senderId === 2202) return adultDir;
      return undefined;
    });
    registerWorldCustomTablesIpc();

    const upsertIpc = state.handlers.get('world:custom-table-upsert')!;
    const mutateIpc = state.handlers.get('world:custom-table-mutate')!;
    const deleteIpc = state.handlers.get('world:custom-table-delete')!;
    const pubEv = makeMainEvent(2201);
    const adultEv = makeMainEvent(2202);

    const makeDef = (
      tableId: string,
      name: string,
      ownerSubjectId?: string,
    ): CustomWorldTableDefInput => ({
      tableId,
      name,
      category: 'system_panel',
      mode: 'multi_row',
      ...(ownerSubjectId ? { ownerSubjectId } : {}),
      columns: [
        { key: 'id', label: 'ID', type: 'text', defaultValue: '' },
        { key: 'score', label: '数值', type: 'number', defaultValue: 0 },
      ],
    });

    // Seed public + adult-owned + adult-marked tables directly in DB for pubProjectId
    upsertCustomWorldTable(pubProjectId, makeDef('tbl-pub', '公开积分表', 'char-pub'), [
      { rowKey: 'r1', values: { id: 'r1', score: 10 } },
    ]);
    upsertCustomWorldTable(
      pubProjectId,
      makeDef('tbl-adult-owner', '夜姬专属表', 'character:char-r18'),
      [{ rowKey: 'r1', values: { id: 'r1', score: 88 } }],
    );
    upsertCustomWorldTable(pubProjectId, makeDef('tbl-adult-mark', '里番表 [ADULT_ONLY]'), [
      { rowKey: 'r1', values: { id: 'r1', score: 99 } },
    ]);

    // 1) world:custom-table-upsert blocks overwriting adult tables, creating adult-bound or adult_only-marked tables, and rebinding public table to adult subject
    await expect(
      upsertIpc(pubEv, {
        projectId: pubProjectId,
        schema: makeDef('tbl-adult-owner', '企图洗白表', 'char-pub'),
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    await expect(
      upsertIpc(pubEv, {
        projectId: pubProjectId,
        schema: makeDef('tbl-adult-mark', '企图覆盖标记表'),
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    await expect(
      upsertIpc(pubEv, {
        projectId: pubProjectId,
        schema: makeDef('tbl-new-adult-bind', '新建绑成人卡', 'char-r18'),
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    await expect(
      upsertIpc(pubEv, {
        projectId: pubProjectId,
        schema: { ...makeDef('tbl-new-adult-flag', '新建标记表'), adult_only: true },
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    await expect(
      upsertIpc(pubEv, {
        projectId: pubProjectId,
        schema: { ...makeDef('tbl-new-adult-scope', '新建Scope表'), ratingScope: 'adult_only' },
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    await expect(
      upsertIpc(pubEv, {
        projectId: pubProjectId,
        schema: makeDef('tbl-pub', '公开积分表', 'character:char-r18'),
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);

    // 2) world:custom-table-mutate blocks BOTH dryRun: true AND dryRun: false on adult tables, and blocks adult episodeId
    await expect(
      mutateIpc(pubEv, {
        projectId: pubProjectId,
        tableId: 'tbl-adult-owner',
        dryRun: true,
        op: { op: 'add', rowKey: 'r1', column: 'score', amount: 1 },
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    await expect(
      mutateIpc(pubEv, {
        projectId: pubProjectId,
        tableId: 'tbl-adult-mark',
        dryRun: false,
        op: { op: 'add', rowKey: 'r1', column: 'score', amount: 1 },
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    await expect(
      mutateIpc(pubEv, {
        projectId: pubProjectId,
        tableId: 'tbl-pub',
        episodeId: 'ep-2',
        op: { op: 'add', rowKey: 'r1', column: 'score', amount: 1 },
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);

    // 3) world:custom-table-delete blocks deleting adult tables and preserves them in SQLite
    await expect(
      deleteIpc(pubEv, { projectId: pubProjectId, tableId: 'tbl-adult-owner' }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    await expect(
      deleteIpc(pubEv, { projectId: pubProjectId, tableId: 'tbl-adult-mark' }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    expect(
      getCustomWorldTable(pubProjectId, 'tbl-adult-owner', { allowAdult: true }),
    ).not.toBeNull();
    expect(
      getCustomWorldTable(pubProjectId, 'tbl-adult-mark', { allowAdult: true }),
    ).not.toBeNull();

    // Public table upsert, mutate (dryRun + commit), and delete still succeed in !allowAdult
    // P1 #5: upsert_row with nested adult values & upgrade_schema with adult backfillValues/addColumns are rejected
    await expect(
      mutateIpc(pubEv, {
        projectId: pubProjectId,
        tableId: 'tbl-pub',
        op: {
          op: 'upsert_row',
          rowKey: 'r2',
          values: { id: 'r2', score: 5, note: '<adult_only>NESTED_UPSERT_SECRET</adult_only>' },
        },
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
    await expect(
      mutateIpc(pubEv, {
        projectId: pubProjectId,
        tableId: 'tbl-pub',
        op: {
          op: 'upgrade_schema',
          nextSchemaVersion: 2,
          addColumns: [
            { key: 'secret_col', label: '隐藏 [ADULT_ONLY]', type: 'text', defaultValue: '' },
          ],
          backfillValues: { secret_col: '<!-- ADULT_ONLY -->BACKFILL_SECRET<!-- /ADULT_ONLY -->' },
        },
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);

    // P1 #5: mutate response on a mixed public table scrubs historical adult rows so no adult data leaks in response/preview/renderedFull
    upsertCustomWorldTable(pubProjectId, makeDef('tbl-mixed', '混合公开表', 'char-pub'), [
      { rowKey: 'r-pub', values: { id: 'r-pub', score: 10 } },
      {
        rowKey: 'r-hist-adult',
        values: { id: '<adult_only>HIST_ADULT_ROW_SECRET</adult_only>', score: 77 },
      },
    ]);
    const mixedMut = (await mutateIpc(pubEv, {
      projectId: pubProjectId,
      tableId: 'tbl-mixed',
      dryRun: true,
      op: { op: 'add', rowKey: 'r-pub', column: 'score', amount: 3 },
    })) as {
      ok: boolean;
      rows: Array<{ rowKey: string }>;
      previousRows: Array<{ rowKey: string }>;
      renderedFull: string;
      renderedCompact: string;
    };
    expect(mixedMut.ok).toBe(true);
    expect(mixedMut.rows.map((r) => r.rowKey)).toEqual(['r-pub']);
    expect(mixedMut.previousRows.map((r) => r.rowKey)).toEqual(['r-pub']);
    expect(mixedMut.renderedFull).not.toContain('HIST_ADULT_ROW_SECRET');
    expect(mixedMut.renderedCompact).not.toContain('HIST_ADULT_ROW_SECRET');

    // P1 #5: collectAdultAssetCardIds strips UTF-8 BOM and honors card-schema.yaml adultOnly customCategory
    mkdirSync(path.join(pubDir, '.closure', 'setting'), { recursive: true });
    writeFileSync(
      path.join(pubDir, '.closure', 'setting', 'card-schema.yaml'),
      yaml.stringify({
        schemaVersion: 1,
        appliedPresetIds: [],
        customCategories: [
          { id: 'taboo_faction', label: '禁忌势力', baseType: 'character', adultOnly: true },
        ],
        customFields: [],
      }),
      'utf-8',
    );
    const bomYamlPath = path.join(pubDir, 'project.yaml');
    const bomDoc = yaml.parse(readFileSync(bomYamlPath, 'utf-8')) as { asset_cards?: unknown[] };
    bomDoc.asset_cards = [
      ...(bomDoc.asset_cards ?? []),
      {
        id: 'card-cat-adult',
        name: '普通名字',
        type: 'character',
        customCategory: 'taboo_faction',
      },
    ];
    writeFileSync(bomYamlPath, `\uFEFF${yaml.stringify(bomDoc)}`, 'utf-8');
    const bomAdultIds = collectAdultAssetCardIds(pubDir);
    expect(bomAdultIds.has('char-r18')).toBe(true);
    expect(bomAdultIds.has('card-cat-adult')).toBe(true);
    expect(bomAdultIds.has('char-pub')).toBe(false);

    const pubMutDry = (await mutateIpc(pubEv, {
      projectId: pubProjectId,
      tableId: 'tbl-pub',
      dryRun: true,
      op: { op: 'add', rowKey: 'r1', column: 'score', amount: 5 },
    })) as { ok: boolean; committed: boolean };
    expect(pubMutDry.ok).toBe(true);
    expect(pubMutDry.committed).toBe(false);

    const pubDel = (await deleteIpc(pubEv, { projectId: pubProjectId, tableId: 'tbl-pub' })) as {
      deleted: boolean;
    };
    expect(pubDel.deleted).toBe(true);

    // 4) In adult_native_r18, adult-owned table upsert, mutate (dryRun & commit), and delete all succeed
    await expect(
      upsertIpc(adultEv, {
        projectId: adultProjectId,
        schema: makeDef('tbl-r18-ok', '成人轨专属表', 'character:char-r18'),
        rows: [{ rowKey: 'r1', values: { id: 'r1', score: 50 } }],
      }),
    ).resolves.toBeTruthy();
    const adultMut = (await mutateIpc(adultEv, {
      projectId: adultProjectId,
      tableId: 'tbl-r18-ok',
      dryRun: false,
      op: { op: 'add', rowKey: 'r1', column: 'score', amount: 10 },
    })) as { ok: boolean; committed: boolean };
    expect(adultMut.ok).toBe(true);
    expect(adultMut.committed).toBe(true);
    const adultDel = (await deleteIpc(adultEv, {
      projectId: adultProjectId,
      tableId: 'tbl-r18-ok',
    })) as { deleted: boolean };
    expect(adultDel.deleted).toBe(true);
  });
});
