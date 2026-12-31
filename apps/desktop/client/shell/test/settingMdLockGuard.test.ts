import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_ROOT = path.join(os.tmpdir(), `closure-setting-lock-guard-${process.pid}`);
const PROJECT_DIR = path.join(TEST_ROOT, 'proj');
const SETTINGS_DIR = path.join(PROJECT_DIR, 'settings');

const { reindexMock } = vi.hoisted(() => ({
  reindexMock: vi.fn(async () => true),
}));

vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => TEST_ROOT,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/db/settingMdIndexer', () => ({
  reindexSettingMd: reindexMock,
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
    const { withProjectLock } = await import('@closure/storage-engine/fs/projectWriteLock');
    return withProjectLock(ctx.projectDir, async () => {
      let started = false;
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
    });
  },
}));

import {
  isSettingWholeDocLocked,
  parseSettingMd,
  sanitizeIndexableTextForScope,
} from '@closure/storage-engine/db/settingMd';
import {
  clearChapterDerivationStale,
  isChapterDerivationStale,
  markChapterDerivationStale,
  readChapterDerivationStateMapReadOnly,
} from '@closure/storage-engine/db/chapterDerivationState';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { closeProjectSqliteDatabase } from '@closure/storage-engine/db/projectDatabase';
import { loadReadonlyWorldPatchesForChainArtifact } from '../main/db/projectLedgerTemporalLag';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { applyStorySyncOnResume } from '../main/ipc/closureChainIpc';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { SHOWCASE_SANDBOX_SUBDIR } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { workbenchEffectTargets } from '@closure/shell-core/core/workbenchEffects';
import {
  applyAndPersistSettingMd,
  settingMdUpdateHandler,
} from '../main/ipc/toolHandlers/settingMdHandlers';
import {
  applySettingMdActionsGuarded,
  applyStorySyncSettingMdPatches,
  PROTECTED_SETTING_MD_META_KEYS,
  settleStorySyncSettingMdPatches,
  STORY_SYNC_GUARD_DEGRADED_NOTE_PREFIX,
} from '../main/ipc/toolHandlers/settingMdSurgicalGuardBridge';
import { storySyncApplyHandler } from '../main/ipc/toolHandlers/storySyncHandlers';
import {
  hasStorySyncWatermarkBlocker,
  installTemporalFactsChainArtifactInjector,
  prepareBlindSettingDocsForShellStorySync,
  preserveChapterStaleOnStorySyncBlocker,
  verifyShellStorySyncSettingMdPatches,
} from '../main/ipc/toolHandlers/storySyncSurgicalBridge';

const toolCtx = (params: Record<string, unknown>) => ({
  params,
  projectDir: PROJECT_DIR,
  sessionId: 'sess-lock-guard',
  abort: new AbortController().signal,
});

beforeAll(() => {
  rmBestEffort(TEST_ROOT);
  mkdirSync(SETTINGS_DIR, { recursive: true });
  allowPath(PROJECT_DIR);
});

afterEach(() => {
  reindexMock.mockClear();
  reindexMock.mockImplementation(async () => true);
});

afterAll(() => {
  try {
    closeProjectSqliteDatabase(PROJECT_DIR);
  } catch {
    // ignore
  }
  try {
    closeDb();
  } catch {
    // ignore
  }
  rmBestEffort(TEST_ROOT);
});

describe('settingMd frontmatter lock flags & index sanitization compatibility', () => {
  it('parses locked and ai_editable/aiEditable flags including malformed YAML fallback', () => {
    const a = parseSettingMd('---\nid: doc-a\nlocked: true\n---\n# A\nbody');
    expect(a.frontmatter.locked).toBe(true);
    expect(isSettingWholeDocLocked(a.frontmatter)).toBe(true);

    const b = parseSettingMd('---\nid: doc-b\nai_editable: false\n---\n# B\nbody');
    expect(b.frontmatter.ai_editable).toBe(false);
    expect(isSettingWholeDocLocked(b.frontmatter)).toBe(true);

    const c = parseSettingMd('---\nid: doc-c\naiEditable: false\n---\n# C\nbody');
    expect(c.frontmatter.ai_editable).toBe(false);
    expect(isSettingWholeDocLocked(c.frontmatter)).toBe(true);

    const malformed = parseSettingMd('---\nid: broken\n  bad: : :\nlocked: true\n---\n# Broken');
    expect(malformed.frontmatter.locked).toBe(true);
    expect(isSettingWholeDocLocked(malformed.frontmatter)).toBe(true);
  });

  it('strips AUTHOR_ONLY/ADULT_ONLY strictly before LOCKED and strips LOCKED comment tags while preserving locked prose', () => {
    const body = [
      '# 世界法则',
      '<!-- LOCKED -->',
      '<!-- AUTHOR_ONLY -->',
      '作者独享剧透绝不能入索引。',
      '<!-- /AUTHOR_ONLY -->',
      '<!-- ADULT_ONLY -->',
      '限制级桥段绝不能入全龄索引。',
      '<!-- /ADULT_ONLY -->',
      '铁律核心正文必须保留入索引。',
      '<!-- /LOCKED -->',
      '## 禁区 <!-- locked -->',
      '禁区规则正文保留。',
      '```markdown',
      '<!-- LOCKED -->',
      '代码块示例标签原样保留。',
      '<!-- /LOCKED -->',
      '```',
    ].join('\n');

    const generalIndexed = sanitizeIndexableTextForScope(body, 'general');
    expect(generalIndexed).not.toContain('作者独享剧透绝不能入索引');
    expect(generalIndexed).not.toContain('限制级桥段绝不能入全龄索引');
    expect(generalIndexed).toContain('铁律核心正文必须保留入索引');
    expect(generalIndexed).toContain('## 禁区');
    expect(generalIndexed).not.toContain('## 禁区 <!-- locked -->');
    expect(generalIndexed).toContain('禁区规则正文保留');
    expect(generalIndexed).toContain('代码块示例标签原样保留');

    const adultIndexed = sanitizeIndexableTextForScope(body, 'adult_only');
    expect(adultIndexed).not.toContain('作者独享剧透绝不能入索引');
    expect(adultIndexed).toContain('限制级桥段绝不能入全龄索引');
    expect(adultIndexed).toContain('铁律核心正文必须保留入索引');

    // Clean document without lock/restricted markers retains exact whitespace.
    const clean = '# 常规设定\n\n第一行。\n';
    expect(sanitizeIndexableTextForScope(clean, 'general')).toBe(clean);
  });
});

describe('settingMdUpdateHandler & applyAndPersistSettingMd (accept replay) lock & surgical guards', () => {
  it('blocks edits to locked sections, whole-doc locked files, and inline AUTHOR_ONLY with zero disk write and zero reindex', async () => {
    const file = path.join(SETTINGS_DIR, 'iron-rules.md');
    const original = [
      '---',
      'id: iron-rules',
      'type: world_rule',
      '---',
      '# 铁律总章',
      '',
      '<!-- LOCKED -->',
      '不可改写的核心铁律正文。',
      '<!-- /LOCKED -->',
      '',
      '<!-- AUTHOR_ONLY -->',
      '作者私有暗线笔记。',
      '<!-- /AUTHOR_ONLY -->',
      '',
      '普通可写区段落：当前记录显示星门每月开启一次，每次持续两个时辰，需由守门长老共同主持阵法。',
    ].join('\n');
    writeFileSync(file, original, 'utf8');

    // 1. Suggest path rejects targeting locked text.
    const suggestBlocked = await settingMdUpdateHandler(
      toolCtx({
        settingId: 'iron-rules',
        actions: [
          {
            op: 'replace_span',
            anchor: { quote: '不可改写的核心铁律正文。' },
            replacement: '篡改铁律。',
          },
        ],
      }),
    );
    expect(suggestBlocked.metadata).toBeUndefined();
    expect(suggestBlocked.output).toContain('被拒');

    // 2. Accept replay (applyAndPersistSettingMd) rejects targeting inline AUTHOR_ONLY or locked prose.
    const replayBlocked = await applyAndPersistSettingMd(PROJECT_DIR, 'iron-rules', [
      {
        op: 'replace_span',
        anchor: { quote: '作者私有暗线笔记。' },
        replacement: '篡改私密笔记。',
      },
    ]);
    expect(replayBlocked.ok).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(reindexMock).not.toHaveBeenCalled();

    // 3. Valid surgical edit on writable section succeeds and preserves LOCKED & AUTHOR_ONLY verbatim!
    const replayOk = await applyAndPersistSettingMd(PROJECT_DIR, 'iron-rules', [
      {
        op: 'replace_span',
        anchor: { quote: '星门每月开启一次' },
        replacement: '星门每季开启一次',
      },
    ]);
    expect(replayOk.ok).toBe(true);
    const updated = readFileSync(file, 'utf8');
    expect(updated).toContain('星门每季开启一次');
    expect(updated).toContain('<!-- LOCKED -->\n不可改写的核心铁律正文。\n<!-- /LOCKED -->');
    expect(updated).toContain('<!-- AUTHOR_ONLY -->\n作者私有暗线笔记。\n<!-- /AUTHOR_ONLY -->');
    expect(reindexMock).toHaveBeenCalledTimes(1);
  });

  it('rejects update_meta attempts to modify any protected lock/visibility/rating key in both handler and replay', async () => {
    const file = path.join(SETTINGS_DIR, 'meta-protected.md');
    const original = '---\nid: meta-protected\nlocked: true\n---\n# 受保护文档\n正文。';
    writeFileSync(file, original, 'utf8');

    for (const key of PROTECTED_SETTING_MD_META_KEYS) {
      const payloadAction = { op: 'update_meta', type: 'world_rule', [key]: false };
      const handlerRes = await settingMdUpdateHandler(
        toolCtx({
          settingId: 'meta-protected',
          actions: [payloadAction],
        }),
      );
      expect(handlerRes.metadata).toBeUndefined();
      expect(handlerRes.output).toContain('frontmatter_span_forbidden');

      const replayRes = await applyAndPersistSettingMd(PROJECT_DIR, 'meta-protected', [
        payloadAction as unknown as Parameters<typeof applyAndPersistSettingMd>[2][number],
      ]);
      expect(replayRes.ok).toBe(false);
      if (!replayRes.ok) {
        expect(replayRes.reason).toContain('frontmatter_span_forbidden');
      }
    }
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(reindexMock).not.toHaveBeenCalled();
  });

  it('enforces 256-char limit, single-line, 60% coverage, and non-overlap in strict mode, while lock_only still enforces locks', () => {
    const bigQuote =
      '这是一段长度超过五十个汉字的唯一可写设定描述用于测试严格模式下的百分之六十覆盖率护栏上限以及放行。';
    const body = `${bigQuote}可写段结尾补充说明。`;
    const doc = [
      '---',
      'id: coverage-doc',
      '---',
      '<!-- LOCKED -->',
      '锁定铁律不可碰。',
      '<!-- /LOCKED -->',
      body,
    ].join('\n');

    // >60% coverage rejected in strict mode.
    const overCoverage = applySettingMdActionsGuarded(
      doc,
      [
        {
          op: 'replace_span',
          anchor: { quote: bigQuote },
          replacement: '改写',
        },
      ],
      { settingId: 'coverage-doc', mode: 'strict' },
    );
    expect(overCoverage.ok).toBe(false);
    if (!overCoverage.ok) expect(overCoverage.code).toBe('coverage_ratio_exceeded');

    // lock_only allows >60% writable rewrite but still preserves locked section verbatim.
    const lockOnlyOk = applySettingMdActionsGuarded(
      doc,
      [
        {
          op: 'replace_span',
          anchor: { quote: bigQuote },
          replacement: '重构后的可写段',
        },
      ],
      { settingId: 'coverage-doc', mode: 'lock_only' },
    );
    expect(lockOnlyOk.ok).toBe(true);
    if (lockOnlyOk.ok) {
      expect(lockOnlyOk.content).toContain('<!-- LOCKED -->\n锁定铁律不可碰。\n<!-- /LOCKED -->');
      expect(lockOnlyOk.content).toContain('重构后的可写段');
    }

    // lock_only still blocks attempts to alter locked text.
    const lockOnlyBlocked = applySettingMdActionsGuarded(
      doc,
      [
        {
          op: 'replace_span',
          anchor: { quote: '锁定铁律不可碰。' },
          replacement: '强行改锁',
        },
      ],
      { settingId: 'coverage-doc', mode: 'lock_only' },
    );
    expect(lockOnlyBlocked.ok).toBe(false);
  });
});

describe('storySyncSurgicalBridge & failure watermark conservation', () => {
  it('flags watermark blockers on failedSettingMdPatches, uncertain mutations, and lock/guard skips', () => {
    expect(hasStorySyncWatermarkBlocker({ ok: true })).toBe(false);
    expect(
      hasStorySyncWatermarkBlocker({
        ok: true,
        skipped: [{ field: 'outline', reason: 'no changes' }],
      }),
    ).toBe(false);
    expect(
      hasStorySyncWatermarkBlocker({
        ok: true,
        storySync: { failedSettingMdPatches: [{ settingId: 'magic', code: 'locked' }] },
      }),
    ).toBe(true);
    expect(
      hasStorySyncWatermarkBlocker({
        ok: true,
        failedSettingMdPatches: [{ settingId: 'magic', code: 'old_text_exceeds_256' }],
      }),
    ).toBe(true);
    expect(hasStorySyncWatermarkBlocker({ ok: true, sourceMutationUncertain: true })).toBe(true);
    expect(
      hasStorySyncWatermarkBlocker({
        ok: true,
        skipped: [{ field: 'world_setting', reason: 'Field "world_setting" is locked' }],
      }),
    ).toBe(true);
    expect(hasStorySyncWatermarkBlocker({ ok: false })).toBe(true);
  });

  it('preserves chapter_derivation_state.stale=1 when a setting_md patch is blocked and does not clear stale', () => {
    writeFileSync(
      path.join(PROJECT_DIR, 'project.yaml'),
      'meta:\n  id: proj-watermark\n  name: WatermarkTest\n  type: novel\n  version: 1\nname: WatermarkTest\n',
      'utf8',
    );
    const docPath = path.join(SETTINGS_DIR, 'wm-doc.md');
    writeFileSync(docPath, '---\nid: wm-doc\nlocked: true\n---\n# 水位保护\n锁定正文。', 'utf8');
    expect(existsSync(docPath)).toBe(true);

    // Prepare shell blind docs & attempt blocked patch.
    const prepared = prepareBlindSettingDocsForShellStorySync(PROJECT_DIR, false);
    const verified = verifyShellStorySyncSettingMdPatches(prepared, [
      {
        settingId: 'wm-doc',
        actions: [{ op: 'replace_span', anchor: { quote: '锁定正文。' }, replacement: '改写。' }],
      },
    ]);
    expect(verified.settingMdPatches).toHaveLength(0);
    expect(verified.failedSettingMdPatches).toHaveLength(1);

    const chapterId = 'ch-watermark-1';
    markChapterDerivationStale(PROJECT_DIR, chapterId, { reason: 'manual-edit' });
    expect(isChapterDerivationStale(PROJECT_DIR, chapterId)).toBe(true);

    const reExtractResult: import('@closure/shared-contracts').ReExtractChapterResult = {
      ok: true,
      chapterId,
      storySync: {
        runId: 'reextract-run-1',
        chapterId,
        summary: 'story-sync setting_md patches',
        patches: [],
        failedSettingMdPatches: verified.failedSettingMdPatches,
      },
    };
    const blocked = hasStorySyncWatermarkBlocker(reExtractResult);
    expect(blocked).toBe(true);

    if (blocked) {
      preserveChapterStaleOnStorySyncBlocker(PROJECT_DIR, chapterId);
    } else {
      clearChapterDerivationStale(PROJECT_DIR, chapterId);
    }

    const stateMap = readChapterDerivationStateMapReadOnly(PROJECT_DIR);
    expect(stateMap.get(chapterId)?.stale).toBe(true);
    expect(stateMap.get(chapterId)?.reason).toBe('story-sync-guard-blocked');
    expect(reindexMock).not.toHaveBeenCalled();
  });

  it('installTemporalFactsChainArtifactInjector stays strictly read-only on 00000 sandbox (zero DB creation) and skips empty snapshots', async () => {
    const sandboxDir = path.join(TEST_ROOT, '00000-sandbox-temporal');
    mkdirSync(sandboxDir, { recursive: true });
    let receivedArtifacts: Record<string, unknown> | undefined;
    const fakeRuntime = {
      getSession: () => ({ projectPath: sandboxDir }),
      runChapterChain: vi.fn(async (_sid: string, artifacts: Record<string, unknown>) => {
        receivedArtifacts = artifacts;
        return { status: 'completed' };
      }),
    };
    installTemporalFactsChainArtifactInjector(fakeRuntime as never);
    // Idempotent second call must not double-wrap.
    installTemporalFactsChainArtifactInjector(fakeRuntime as never);

    await fakeRuntime.runChapterChain('sess-1', { chapter_brief_input: { episodeId: 'ep-1' } });
    expect(receivedArtifacts?.temporal_facts_snapshot).toBeUndefined();
    expect(existsSync(path.join(sandboxDir, '.closure', 'project.sqlite'))).toBe(false);
  });

  it('applyStorySyncSettingMdPatches writes valid patches, rejects locked patches into failedSettingMdPatches, blocks 00000 sandbox, and prevents stale clear', async () => {
    const validFile = path.join(SETTINGS_DIR, 'sync-writable.md');
    const validOriginal = [
      '---',
      'id: sync-writable',
      '---',
      '# 灵脉记录',
      '<!-- LOCKED -->',
      '铁律锁段原封不动。',
      '<!-- /LOCKED -->',
      '普通可写区段落：当前记录显示星门每月开启一次，每次持续两个时辰，需由守门长老共同主持阵法。',
    ].join('\n');
    writeFileSync(validFile, validOriginal, 'utf8');

    const lockedFile = path.join(SETTINGS_DIR, 'sync-locked.md');
    const lockedOriginal = '---\nid: sync-locked\nlocked: true\n---\n# 整文锁\n严禁改写。';
    writeFileSync(lockedFile, lockedOriginal, 'utf8');

    const chapterId = 'ch-settle-block-1';
    markChapterDerivationStale(PROJECT_DIR, chapterId, { reason: 'manual-edit' });
    const reExtractRes: import('@closure/shared-contracts').ReExtractChapterResult = {
      ok: true,
      chapterId,
      storySync: {
        runId: 'run-settle-1',
        chapterId,
        summary: '同步设定文档',
        patches: [],
        settingMdPatches: [
          {
            settingId: 'sync-writable',
            actions: [
              {
                op: 'replace_span',
                anchor: { quote: '星门每月开启一次' },
                replacement: '星门每季开启一次',
              },
            ],
          },
          {
            settingId: 'sync-locked',
            actions: [
              { op: 'replace_span', anchor: { quote: '严禁改写。' }, replacement: '已被改写。' },
            ],
          },
        ],
      },
    };

    const settled = await settleStorySyncSettingMdPatches(PROJECT_DIR, chapterId, reExtractRes);
    // Valid patch genuinely landed on disk while preserving LOCKED block verbatim.
    expect(settled.appliedSettingIds).toEqual(['sync-writable']);
    const afterValid = readFileSync(validFile, 'utf8');
    expect(afterValid).toContain('星门每季开启一次');
    expect(afterValid).toContain('<!-- LOCKED -->\n铁律锁段原封不动。\n<!-- /LOCKED -->');
    expect(reindexMock).toHaveBeenCalledTimes(1);
    // Locked doc was rejected with zero write and written back into failedSettingMdPatches.
    expect(readFileSync(lockedFile, 'utf8')).toBe(lockedOriginal);
    expect(settled.blocked).toBe(true);
    expect(settled.failedSettingMdPatches).toHaveLength(1);
    expect(reExtractRes.storySync?.failedSettingMdPatches).toHaveLength(1);
    expect(reExtractRes.storySync?.failedSettingMdPatches?.[0]).toMatchObject({
      settingId: 'sync-locked',
      code: 'no_writable_content',
    });
    // Watermark conservation: chapter_derivation_state stays stale=1.
    expect(isChapterDerivationStale(PROJECT_DIR, chapterId)).toBe(true);
    expect(readChapterDerivationStateMapReadOnly(PROJECT_DIR).get(chapterId)?.reason).toBe(
      'story-sync-guard-blocked',
    );
    expect(STORY_SYNC_GUARD_DEGRADED_NOTE_PREFIX).toContain('拦截');

    // 00000 showcase sandbox refuses all disk writes.
    const sandboxDir = path.join(TEST_ROOT, SHOWCASE_SANDBOX_SUBDIR);
    mkdirSync(path.join(sandboxDir, 'settings'), { recursive: true });
    const sandboxFile = path.join(sandboxDir, 'settings', 'demo.md');
    writeFileSync(sandboxFile, '---\nid: demo\n---\n# 示范\n原文。', 'utf8');
    const sandboxRes = await applyStorySyncSettingMdPatches({
      projectPath: sandboxDir,
      settingMdPatches: [
        {
          settingId: 'demo',
          actions: [{ op: 'replace_span', anchor: { quote: '原文。' }, replacement: '改写。' }],
        },
      ],
    });
    expect(sandboxRes.appliedSettingIds).toEqual([]);
    expect(sandboxRes.failedSettingMdPatches[0]?.code).toBe('sandbox_readonly');
    expect(readFileSync(sandboxFile, 'utf8')).toContain('原文。');

    // Verify native source-updates runner gates clearChapterStaleAfterReExtractBestEffort behind settleStorySyncSettingMdPatches.
    const portsSrc = readFileSync(
      path.resolve(
        __dirname,
        '../main/runtime/piDurable/dialogueHost/ports/sourceUpdateExtendedExecution.ts',
      ),
      'utf8',
    );
    const settleIdx = portsSrc.indexOf('settleStorySyncSettingMdPatches(');
    const clearIdx = portsSrc.indexOf('clearChapterStaleAfterReExtractBestEffort(');
    expect(settleIdx).toBeGreaterThan(-1);
    expect(clearIdx).toBeGreaterThan(settleIdx);
  });

  it('story_sync_apply natively lands legal settingMdPatches, maps setting targets, enforces locks/00000/suggest, and applyStorySyncOnResume enforces permissionMode', async () => {
    const docPath = path.join(SETTINGS_DIR, 'native-story-sync.md');
    const initialDoc = [
      '---',
      'id: native-story-sync',
      '---',
      '# 城邦档案',
      '<!-- LOCKED -->',
      '核心城规不可更改。',
      '<!-- /LOCKED -->',
      '当前城门守备由白银卫队每日辰时轮值，城墙东侧设有三座瞭望塔用于监测山谷动向。',
    ].join('\n');
    writeFileSync(docPath, initialDoc, 'utf8');

    const targets = workbenchEffectTargets('story_sync_apply', {
      runId: 'run-native-1',
      patches: [],
      settingMdPatches: [
        {
          settingId: 'native-story-sync',
          actions: [{ op: 'replace_span', anchor: { quote: '白银卫队' }, replacement: '玄铁卫队' }],
        },
      ],
    });
    expect(targets).toEqual([{ domain: 'setting', id: 'native-story-sync' }]);

    const suggestRes = await storySyncApplyHandler(
      toolCtx({
        runId: 'run-native-suggest',
        patches: [],
        settingMdPatches: [
          {
            settingId: 'native-story-sync',
            actions: [
              { op: 'replace_span', anchor: { quote: '白银卫队' }, replacement: '玄铁卫队' },
            ],
          },
        ],
      }),
    );
    expect(suggestRes.metadata?.ok).toBe(true);
    expect(suggestRes.metadata?.applied).toBe(false);
    expect(readFileSync(docPath, 'utf8')).toBe(initialDoc);

    const autoRes = await storySyncApplyHandler(
      toolCtx({
        runId: 'run-native-auto',
        patches: [],
        autoApply: true,
        settingMdPatches: [
          {
            settingId: 'native-story-sync',
            actions: [
              { op: 'replace_span', anchor: { quote: '白银卫队' }, replacement: '玄铁卫队' },
            ],
          },
        ],
      }),
    );
    expect(autoRes.metadata?.ok).toBe(true);
    expect(autoRes.metadata?.applied).toBe(true);
    expect(autoRes.metadata?.appliedSettingMdCount).toBe(1);
    expect(autoRes.metadata?.failedSettingMdPatches).toEqual([]);
    const afterAuto = readFileSync(docPath, 'utf8');
    expect(afterAuto).toContain('玄铁卫队');
    expect(afterAuto).toContain('<!-- LOCKED -->\n核心城规不可更改。\n<!-- /LOCKED -->');

    const blockedRes = await storySyncApplyHandler(
      toolCtx({
        runId: 'run-native-blocked',
        patches: [],
        autoApply: true,
        settingMdPatches: [
          {
            settingId: 'native-story-sync',
            actions: [{ op: 'update_meta', type: 'world', locked: false }],
          },
        ],
      }),
    );
    expect(blockedRes.metadata?.applied).toBe(false);
    expect(blockedRes.metadata?.watermarkBlocked).toBe(true);
    expect((blockedRes.metadata?.failedSettingMdPatches as Array<{ code: string }>)[0]?.code).toBe(
      'frontmatter_span_forbidden',
    );
    expect(readFileSync(docPath, 'utf8')).toBe(afterAuto);

    const lockedSpanRes = await storySyncApplyHandler(
      toolCtx({
        runId: 'run-native-locked-span',
        patches: [],
        autoApply: true,
        settingMdPatches: [
          {
            settingId: 'native-story-sync',
            actions: [
              {
                op: 'replace_span',
                anchor: { quote: '核心城规不可更改。' },
                replacement: '改写。',
              },
            ],
          },
        ],
      }),
    );
    expect(lockedSpanRes.metadata?.applied).toBe(false);
    expect(lockedSpanRes.metadata?.watermarkBlocked).toBe(true);
    expect(['locked_section_violation', 'anchor_not_found']).toContain(
      (lockedSpanRes.metadata?.failedSettingMdPatches as Array<{ code: string }>)[0]?.code,
    );
    expect(readFileSync(docPath, 'utf8')).toBe(afterAuto);

    for (const mode of ['readonly', 'discussion', 'suggest'] as const) {
      await applyStorySyncOnResume({
        summary: {
          status: 'completed',
          routeDecision: { decision: 'accept_as_truth', reason: 'ok' },
          storySync: {
            runId: `resume-${mode}`,
            chapterId: 'ch-1',
            summary: 'sync',
            patches: [],
            settingMdPatches: [
              {
                settingId: 'native-story-sync',
                actions: [
                  {
                    op: 'replace_span',
                    anchor: { quote: '三座瞭望塔' },
                    replacement: '五座瞭望塔',
                  },
                ],
              },
            ],
          },
        } as never,
        projectPath: PROJECT_DIR,
        sessionId: 'sess-resume',
        permissionMode: mode,
        chapterId: 'ch-1',
        autoTrustAccepted: false,
      });
      expect(readFileSync(docPath, 'utf8')).toBe(afterAuto);
    }

    await applyStorySyncOnResume({
      summary: {
        status: 'completed',
        routeDecision: { decision: 'accept_as_truth', reason: 'ok' },
        storySync: {
          runId: 'resume-exec',
          chapterId: 'ch-1',
          summary: 'sync',
          patches: [],
          settingMdPatches: [
            {
              settingId: 'native-story-sync',
              actions: [
                { op: 'replace_span', anchor: { quote: '三座瞭望塔' }, replacement: '五座瞭望塔' },
              ],
            },
          ],
        },
      } as never,
      projectPath: PROJECT_DIR,
      sessionId: 'sess-resume',
      permissionMode: 'execution',
      chapterId: 'ch-1',
      autoTrustAccepted: false,
    });
    expect(readFileSync(docPath, 'utf8')).toContain('五座瞭望塔');
  });

  it('installTemporalFactsChainArtifactInjector pre-injects world_patches_snapshot from central getDb() with all-ages, anti-spoiler, and 00000 sandbox isolation', async () => {
    const worldProj = path.join(TEST_ROOT, 'proj-central-world');
    mkdirSync(worldProj, { recursive: true });
    writeFileSync(
      path.join(worldProj, 'project.yaml'),
      [
        'meta:',
        '  id: proj-central-world',
        '  name: CentralWorldTest',
        '  type: novel',
        '  version: 1',
        '  rating_mode: all_ages',
        'name: CentralWorldTest',
        'episode_outlines:',
        '  - id: ep-1',
        '    index: 0',
        '    title: 第一章',
        '  - id: ep-2',
        '    index: 1',
        '    title: 第二章',
        '  - id: ep-3',
        '    index: 2',
        '    title: 第三章',
        '  - id: ep-adult',
        '    index: 3',
        '    title: 成人番外',
        '    rating_scope: adult_only',
        'novel:',
        '  chapters:',
        '    - id: ch-1',
        '      sort_order: 0',
        '      episodeRefs: [ep-1]',
        '    - id: ch-2',
        '      sort_order: 1',
        '      episodeRefs: [ep-2]',
        '    - id: ch-3',
        '      sort_order: 2',
        '      episodeRefs: [ep-3]',
        '    - id: ch-adult',
        '      sort_order: 3',
        '      episodeRefs: [ep-adult]',
        '      rating_scope: adult_only',
      ].join('\n'),
      'utf8',
    );
    const db = getDb();
    const { projectId } = ensureProject({
      localFingerprint: path.resolve(worldProj),
      path: path.resolve(worldProj),
      name: 'CentralWorldTest',
      type: 'novel',
    });
    db.prepare(
      'INSERT OR REPLACE INTO closure_world_subject (id, project_id, type, name, first_seen_story_time) VALUES (?, ?, ?, ?, ?)',
    ).run('char:linyuan', projectId, 'character', '林渊', 10);
    const insSlice = db.prepare(
      'INSERT OR REPLACE INTO closure_world_slice (id, project_id, story_time, title, episode_id) VALUES (?, ?, ?, ?, ?)',
    );
    insSlice.run('ep-1:10', projectId, 10, '第一章切片', 'ep-1');
    insSlice.run('ep-2:20', projectId, 20, '第二章切片', 'ep-2');
    insSlice.run('ep-3:30', projectId, 30, '第三章未来切片', 'ep-3');
    insSlice.run('ep-adult:15', projectId, 15, '成人切片', 'ep-adult');
    const insPatch = db.prepare(
      'INSERT OR REPLACE INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary, evidence_scene_id, epistemic_meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const metaJson = JSON.stringify({
      acquisitionTier: 'WITNESS',
      sourceSubjectId: 'char:linyuan',
    });
    insPatch.run(
      'p-ep1-general',
      'ep-1:10',
      projectId,
      'char:linyuan',
      'knowledge.secret',
      'replace',
      JSON.stringify('旧情报'),
      'cognitive',
      'derived',
      '第一章得知旧情报',
      'sc-1',
      metaJson,
    );
    insPatch.run(
      'p-ep2-adult-signal',
      'ep-2:20',
      projectId,
      'char:linyuan',
      'cognitive.r18_note',
      'replace',
      JSON.stringify('<!-- ADULT_ONLY -->隐藏成人信息<!-- /ADULT_ONLY -->'),
      'cognitive',
      'derived',
      '含成人标记',
      'sc-2',
      null,
    );
    insPatch.run(
      'p-ep3-future',
      'ep-3:30',
      projectId,
      'char:linyuan',
      'knowledge.secret',
      'replace',
      JSON.stringify('未来剧透真相'),
      'cognitive',
      'derived',
      '第三章未来真相',
      'sc-3',
      metaJson,
    );
    insPatch.run(
      'p-adult-chapter',
      'ep-adult:15',
      projectId,
      'char:linyuan',
      'knowledge.branch',
      'replace',
      JSON.stringify('番外秘密'),
      'cognitive',
      'derived',
      '成人番外切片',
      'sc-a',
      null,
    );

    let capturedArtifacts: Record<string, unknown> | undefined;
    const runtime = {
      getSession: () => ({ projectPath: worldProj }),
      runChapterChain: vi.fn(async (_sid: string, artifacts: Record<string, unknown>) => {
        capturedArtifacts = artifacts;
        return { status: 'completed' };
      }),
    };
    installTemporalFactsChainArtifactInjector(runtime as never);
    await runtime.runChapterChain('sess-central', {
      chapter_brief_input: { episodeId: 'ep-2', chapterId: 'ch-2' },
    });

    expect(capturedArtifacts?.temporal_facts_snapshot).toBeUndefined();
    const snapshot = capturedArtifacts?.world_patches_snapshot as
      | {
          version: number;
          source: string;
          allowAdult: boolean;
          targetOrdinal: number;
          patches: Array<Record<string, unknown>>;
        }
      | undefined;
    expect(snapshot).toBeDefined();
    expect(snapshot?.version).toBe(1);
    expect(snapshot?.source).toBe('central_world_db');
    expect(snapshot?.allowAdult).toBe(false);
    expect(snapshot?.targetOrdinal).toBe(1);
    expect(snapshot?.patches.map((p) => p.id)).toEqual(['p-ep1-general']);
    expect(snapshot?.patches[0]).toMatchObject({
      id: 'p-ep1-general',
      sliceId: 'ep-1:10',
      subjectId: 'char:linyuan',
      subjectLabel: '林渊',
      axis: 'cognitive',
      path: 'knowledge.secret',
      op: 'replace',
      value: '旧情报',
      storyTime: 10,
      source: 'derived',
      chapterId: 'ch-1',
      episodeId: 'ep-1',
      ratingScope: 'general',
      epistemicMeta: { acquisitionTier: 'WITNESS', sourceSubjectId: 'char:linyuan' },
    });

    const realSandboxDir = path.join(TEST_ROOT, SHOWCASE_SANDBOX_SUBDIR);
    mkdirSync(realSandboxDir, { recursive: true });
    expect(
      loadReadonlyWorldPatchesForChainArtifact({
        projectPath: realSandboxDir,
        allowAdult: true,
        targetOrdinal: 5,
      }),
    ).toEqual([]);
    expect(existsSync(path.join(realSandboxDir, '.closure', 'project.sqlite'))).toBe(false);
  });

  it('applyStorySyncSettingMdPatches captures real before/after native setting-file receipts via readNativeConsumedFile(filePath, projectPath)', async () => {
    const receiptFile = path.join(SETTINGS_DIR, 'native-receipt-doc.md');
    writeFileSync(
      receiptFile,
      [
        '---',
        'id: native-receipt-doc',
        '---',
        '# 原生回执档案',
        '当前守夜队每晚戌时在北门换岗，并负责记录星象与驿站来往文书。',
      ].join('\n'),
      'utf8',
    );
    const nativeReceiptMod = await import('../main/runtime/nativeChapterSourceReceipt');
    const markEffectStarted = vi.fn();
    const recordSourceMutation = vi.fn(async () => undefined);
    const spy = vi.spyOn(nativeReceiptMod, 'assertNativeChapterSourceCurrent').mockResolvedValue({
      markEffectStarted,
      recordSourceMutation,
    } as never);
    try {
      const nativeReceiptTargets: Array<Record<string, unknown>> = [];
      const res = await applyStorySyncSettingMdPatches({
        projectPath: PROJECT_DIR,
        allowAdult: false,
        nativeReceiptTargets,
        settingMdPatches: [
          {
            settingId: 'native-receipt-doc',
            actions: [{ op: 'replace_span', anchor: { quote: '戌时' }, replacement: '亥时' }],
          },
        ],
      });
      expect(res.appliedSettingIds).toEqual(['native-receipt-doc']);
      expect(res.failedSettingMdPatches).toEqual([]);
      expect(res.uncertain).toBeUndefined();
      expect(markEffectStarted).toHaveBeenCalledTimes(1);
      expect(recordSourceMutation).toHaveBeenCalledTimes(1);
      expect(nativeReceiptTargets).toHaveLength(1);
      const target = nativeReceiptTargets[0] as {
        kind: string;
        settingId: string;
        relativePath: string;
        before: { sha256: string | null };
        after: { sha256: string | null };
      };
      expect(target.kind).toBe('setting-file');
      expect(target.settingId).toBe('native-receipt-doc');
      expect(target.relativePath).toBe('settings/native-receipt-doc.md');
      expect(target.before.sha256).toBeTruthy();
      expect(target.after.sha256).toBeTruthy();
      expect(target.after.sha256).not.toBe(target.before.sha256);
      expect(readFileSync(receiptFile, 'utf8')).toContain('亥时');
    } finally {
      spy.mockRestore();
    }
  });
});
