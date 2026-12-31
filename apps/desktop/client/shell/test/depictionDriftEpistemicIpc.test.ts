import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_POST_WRITE_MODE,
  IPC_CHANNEL_POLICY_MAP,
  SETTING_MD_HEADING_LOCK_MARKER,
  SETTING_MD_LOCK_CLOSE_MARKER,
  SETTING_MD_LOCK_OPEN_MARKER,
  parseSettingMdLockedSegments,
  summarizeActivationGatesPlain,
  type ActivationGatePlainLabels,
} from '@closure/shared-contracts/renderer';
import {
  normalizeRevisionScope,
  resumeChapterChainInputSchema,
  worldSettingSchema,
  type RevisionIntent,
} from '@closure/shared-contracts';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
} from '@closure/storage-engine/db/projectDatabase';
import {
  confirmTemporalFact,
  proposeTemporalFactCandidate,
} from '@closure/storage-engine/db/projectLedgerTemporal';
import {
  upsertChapterDepictionExposures,
  type DepictionExposureRecord,
} from '@closure/storage-engine';
import { recordChapterDriftLedger } from '@closure/desktop-agent';
import { loadReadonlyTemporalFactsForLag } from '../main/db/projectLedgerTemporalLag';
import { resolveResumeRedoRevisionIntent } from '../main/ipc/closureChainIpc';
import {
  executeGetDriftLedger,
  executeListDepictionExposure,
  executeResetDepictionExposure,
  executeResetDriftLedger,
} from '../main/ipc/depictionAndDriftIpc';
import { executeGetEpistemicSummary } from '../main/ipc/worldEpistemicIpc';
import { executeMaterialTranscribeIpc } from '../main/ipc/materialTranscribeIpc';
import { readUserPreferences, writeUserPreferences } from '../main/config/userPreferencesStore';
import { getUserPreferencesPath } from '@closure/shell-core/config/configPathsAndSecrets';

const tempDirs: string[] = [];

function createTempProject(prefix = 'closure-w5a-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    [
      'version: 2',
      'meta:',
      '  name: Wave5A Test Book',
      '  type: novel',
      'novel:',
      '  chapters:',
      '    - id: ch01',
      '      title: 第一章 公开章',
      '      sort_order: 1',
      '      sections:',
      '        - content_file: chapters/ch01.md',
      '    - id: ch02',
      '      title: 第二章 解限番外',
      '      sort_order: 2',
      '      distribution_mode: internal_unlocked',
      '      sections:',
      '        - content_file: chapters/ch02.md',
      'asset_cards:',
      '  - id: char-pub',
      '    type: character',
      '    name: 林疏',
      '    tags: [主角]',
      '  - id: char-r18',
      '    type: character',
      '    name: 暗影魅魔',
      '    tags: [r18]',
      '    ratingScope: adult_only',
    ].join('\n'),
    'utf-8',
  );
  writeFileSync(path.join(dir, 'chapters', 'ch01.md'), '林疏推开木门，风铃轻响。', 'utf-8');
  writeFileSync(
    path.join(dir, 'chapters', 'ch02.md'),
    '---\ndistribution_mode: internal_unlocked\n---\n暗影魅魔私密章节内容。',
    'utf-8',
  );
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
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
});

describe('Wave 5A shell contracts & IPC guardrails', () => {
  it('physically retires volume-retrospective-* channels and registers all 6 new channels in policy map', () => {
    expect(IPC_CHANNEL_POLICY_MAP.has('cocreation:volume-retrospective-build')).toBe(false);
    expect(IPC_CHANNEL_POLICY_MAP.has('cocreation:volume-retrospective-get')).toBe(false);
    expect(IPC_CHANNEL_POLICY_MAP.has('cocreation:volume-retrospective-update-notes')).toBe(false);

    expect(IPC_CHANNEL_POLICY_MAP.get('world:list-depiction-exposure')).toMatchObject({
      risk: 'read',
      sandboxPolicy: 'allow',
    });
    expect(IPC_CHANNEL_POLICY_MAP.get('world:reset-depiction-exposure')).toMatchObject({
      risk: 'write',
      sandboxPolicy: 'deny-showcase-write',
    });
    expect(IPC_CHANNEL_POLICY_MAP.get('world:get-drift-ledger')).toMatchObject({
      risk: 'read',
      sandboxPolicy: 'allow',
    });
    expect(IPC_CHANNEL_POLICY_MAP.get('world:reset-drift-ledger')).toMatchObject({
      risk: 'write',
      sandboxPolicy: 'deny-showcase-write',
    });
    expect(IPC_CHANNEL_POLICY_MAP.get('world:get-epistemic-summary')).toMatchObject({
      risk: 'read',
      sandboxPolicy: 'allow',
    });
    expect(IPC_CHANNEL_POLICY_MAP.get('materials:transcribe-media')).toMatchObject({
      risk: 'billing',
      sandboxPolicy: 'deny-showcase-billing',
    });
  });

  it('enforces dual-track Fail-Closed filtering and selective/full reset on project_depiction_exposure', async () => {
    const projectPath = createTempProject('closure-w5a-dep-');
    const projectId = resolveAuthoritativeProjectId(projectPath);
    const db = openProjectSqliteDatabase(projectPath);
    const now = Date.now();
    const records: DepictionExposureRecord[] = [
      {
        projectId,
        chapterId: 'ch01',
        entityId: 'char-pub',
        facetId: 'facet-coat',
        facetKind: 'ironicProp',
        povTrack: 'main',
        inStoryTimeAnchor: 'day1',
        isFlashback: false,
        excerpt: '林疏披着洗旧的灰风衣。',
        sourceContentHash: 'h1',
        ratingScope: 'general',
        updatedAtMs: now,
      },
      {
        projectId,
        chapterId: 'ch02',
        entityId: 'char-r18',
        facetId: 'facet-secret',
        facetKind: 'ironicProp',
        povTrack: 'main',
        inStoryTimeAnchor: 'night2',
        isFlashback: false,
        excerpt: '成人解限专属描写。',
        sourceContentHash: 'h2',
        ratingScope: 'adult_only',
        updatedAtMs: now + 1,
      },
    ];
    upsertChapterDepictionExposures(db, records);

    const publicView = await executeListDepictionExposure(
      { projectPath, allowAdult: false, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(publicView.totalItems).toBe(1);
    expect(publicView.items[0]).toMatchObject({
      key: 'char-pub::facet-coat',
      entityId: 'char-pub',
      entityName: '林疏',
      exposureCount: 1,
      cooledDown: true,
      lastChapterId: 'ch01',
      lastChapterIndex: 1,
    });

    const adultView = await executeListDepictionExposure(
      { projectPath, allowAdult: true, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(adultView.totalItems).toBe(2);

    // Public reset must only delete general rows and never touch adult_only rows.
    const publicReset = await executeResetDepictionExposure(
      { projectPath, allowAdult: false, isShowcaseSandbox: false },
      { projectPath, clearAll: true },
    );
    expect(publicReset.deletedCount).toBe(1);
    expect(publicReset.state.totalItems).toBe(0);

    const afterAdultView = await executeListDepictionExposure(
      { projectPath, allowAdult: true, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(afterAdultView.totalItems).toBe(1);
    expect(afterAdultView.items[0]!.entityId).toBe('char-r18');
  });

  it('filters internal_unlocked chapters from drift-ledger summary and preserves them during public-track reset', async () => {
    const projectPath = createTempProject('closure-w5a-drift-');
    recordChapterDriftLedger({
      projectPath,
      chapterId: 'ch01',
      text: '风声掠过屋檐，林疏停下脚步。“谁在那里？”他低声问。无人应答。',
      permissionMode: 'execution',
    });
    recordChapterDriftLedger({
      projectPath,
      chapterId: 'ch02',
      text: '这是第二章内部解限内容，不应泄露给公开轨道统计。',
      permissionMode: 'execution',
    });

    const publicDrift = executeGetDriftLedger(
      { projectPath, allowAdult: false, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(publicDrift.totalEntries).toBe(1);
    expect(publicDrift.recentEntries.map((e) => e.chapterId)).toEqual(['ch01']);
    expect(publicDrift.recentEntries[0]!.chapterIndex).toBe(1);

    const resetPublic = await executeResetDriftLedger(
      { projectPath, allowAdult: false, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(resetPublic.clearedCount).toBe(1);
    expect(resetPublic.state.totalEntries).toBe(0);

    // Adult entry remains intact for adult track.
    const adultDriftAfter = executeGetDriftLedger(
      { projectPath, allowAdult: true, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(adultDriftAfter.totalEntries).toBe(1);
    expect(adultDriftAfter.recentEntries[0]!.chapterId).toBe('ch02');
  });

  it('returns empty sandbox-safe epistemic summary and routes materials:transcribe-media via shared core', async () => {
    const projectPath = createTempProject('closure-w5a-epi-');
    const sandboxSummary = executeGetEpistemicSummary(
      { projectId: '00000', projectPath, allowAdult: false, isShowcaseSandbox: true },
      { projectPath },
    );
    expect(sandboxSummary.allowAdult).toBe(false);
    expect(sandboxSummary.entries).toEqual([]);
    expect(Object.keys(sandboxSummary.tierCounts).sort()).toEqual([
      'ACTOR',
      'HEARSAY',
      'INFERRED',
      'RUMOR_FALSE',
      'WITNESS',
    ]);

    const notify = vi.fn();
    const res = await executeMaterialTranscribeIpc(
      { projectId: 'p1', projectPath, allowAdult: false, isShowcaseSandbox: false },
      { projectPath, materialId: 'mat-audio-1', mode: 'local' },
      {
        notify,
        transcribeCore: async () => ({
          modeUsed: 'local',
          providerLabel: 'whisper-local',
          srtRelativePath: 'materials/.derived/mat-audio-1.srt',
          cueCount: 2,
          cues: [
            { index: 1, startMs: 0, endMs: 1200, text: '第一句台词' },
            { index: 2, startMs: 1200, endMs: 2500, text: '第二句台词' },
          ],
          truncated: false,
          rangeTranscribed: { startMs: 0, endMs: 2500 },
          limitations: [],
        }),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.plainText).toBe('第一句台词\n第二句台词');
    expect(notify).toHaveBeenCalledWith({
      scope: 'project',
      projectId: 'p1',
      materialId: 'mat-audio-1',
      reason: 'reindexed',
    });
  });

  it('persists defaultPostWriteMode, validates society_and_ecology round-trip, normalizes revisionScope, and exports zero-Zod renderer helpers', () => {
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), 'closure-w5a-cfg-'));
    tempDirs.push(fakeHome);
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      expect(readUserPreferences().defaultPostWriteMode).toBe(DEFAULT_POST_WRITE_MODE);
      writeUserPreferences({
        ...readUserPreferences(),
        defaultPostWriteMode: 'compact_budgeted',
      });
      expect(readUserPreferences().defaultPostWriteMode).toBe('compact_budgeted');
      const prefPath = getUserPreferencesPath();
      expect(existsSync(prefPath)).toBe(true);
      expect(readFileSync(prefPath, 'utf-8')).toContain('defaultPostWriteMode');
    } finally {
      homeSpy.mockRestore();
    }

    const parsedWorld = worldSettingSchema.parse({
      premise: '蒸汽朋克浮空城',
      society_and_ecology: {
        power_regime: 'guild_oligarchy',
        social_hierarchy: ['云顶议会', '齿轮工匠', '底舱拾荒者'],
        functional_professions: ['钟表校准师', '气压调度员'],
        resource_currencies: ['以太晶票'],
      },
    });
    expect(parsedWorld.society_and_ecology?.power_regime).toBe('guild_oligarchy');
    expect(parsedWorld.society_and_ecology?.resource_currencies).toEqual(['以太晶票']);

    expect(normalizeRevisionScope('local_patch')).toBe('surgical');
    expect(normalizeRevisionScope('whole_chapter_reshape')).toBe('whole_chapter_reshape');

    const gateSummary = summarizeActivationGatesPlain({
      activationCondition: 'realm.level >= 3 && !isSealed',
      activationGates: [{ when: 'hp <= 0', effect: 'suppress', label: '重伤失效' }],
    });
    expect(gateSummary.hasGates).toBe(true);
    expect(gateSummary.totalCount).toBe(2);
    expect(gateSummary.activateCount).toBe(1);
    expect(gateSummary.suppressCount).toBe(1);
    expect(gateSummary.oneLineSummary).toContain('≥');
    expect(gateSummary.oneLineSummary).toContain('重伤失效');

    const lockedDoc = `# 人物\n${SETTING_MD_LOCK_OPEN_MARKER}\n不可改写段落\n${SETTING_MD_LOCK_CLOSE_MARKER}\n## 秘密 ${SETTING_MD_HEADING_LOCK_MARKER}\n锁定的章节`;
    const parsedLocks = parseSettingMdLockedSegments(lockedDoc);
    expect(parsedLocks.segments).toHaveLength(2);
    expect(parsedLocks.segments[0]!.kind).toBe('comment_fence');
    expect(parsedLocks.segments[1]!.kind).toBe('heading_section');
  });

  it('P0-2: propagates explicit revisionScope on redo both with and without existing revisionIntent', () => {
    // (a) Redo without revisionIntent (e.g., redoBriefPlan or feedback-only redo) synthesizes a valid minimal RevisionIntent.
    const synthesized = resolveResumeRedoRevisionIntent({
      action: 'redo',
      revisionScope: 'whole_chapter_reshape',
      feedback: '重排开场节奏并增强冲突',
    });
    expect(synthesized).toBeDefined();
    expect(
      resumeChapterChainInputSchema.safeParse({
        projectPath: '/tmp/book',
        sessionId: 'sess-1',
        action: 'redo',
        revisionIntent: synthesized,
      }).success,
    ).toBe(true);
    expect(synthesized?.revisionScope).toBe('whole_chapter_reshape');
    expect(synthesized?.scope).toBeUndefined();
    expect(synthesized?.change.summary).toBe('重排开场节奏并增强冲突');

    const synthesizedNoFeedback = resolveResumeRedoRevisionIntent({
      action: 'redo',
      revisionScope: 'local_patch',
    });
    expect(
      resumeChapterChainInputSchema.safeParse({
        projectPath: '/tmp/book',
        sessionId: 'sess-1',
        action: 'redo',
        revisionIntent: synthesizedNoFeedback,
      }).success,
    ).toBe(true);
    expect(synthesizedNoFeedback?.revisionScope).toBe('surgical');

    // (b) Explicit revisionScope overwrites stale revisionScope on an existing revisionIntent.
    const existingIntent: RevisionIntent = {
      change: { summary: '润色首段对白' },
      lockedItems: [{ field: '角色性格', authority: 'hard' }],
      rationale: { source: 'user-directive', note: '作者选区精修' },
      provenance: { rawUserInstruction: '改对白', compilerNote: 'compiled' },
      revisionScope: 'surgical',
    };
    const overriddenToReshape = resolveResumeRedoRevisionIntent({
      action: 'redo',
      revisionIntent: existingIntent,
      revisionScope: 'whole_chapter_reshape',
    });
    expect(overriddenToReshape?.revisionScope).toBe('whole_chapter_reshape');
    expect(overriddenToReshape?.lockedItems).toEqual(existingIntent.lockedItems);

    const overriddenToSurgical = resolveResumeRedoRevisionIntent({
      action: 'redo',
      revisionIntent: { ...existingIntent, revisionScope: 'whole_chapter_reshape' },
      revisionScope: 'local_patch',
    });
    expect(overriddenToSurgical?.revisionScope).toBe('surgical');

    // Plain redo without intent or scope returns undefined; non-redo actions return undefined.
    expect(
      resolveResumeRedoRevisionIntent({ action: 'redo', feedback: '再写一遍' }),
    ).toBeUndefined();
    expect(
      resolveResumeRedoRevisionIntent({
        action: 'continue',
        revisionScope: 'whole_chapter_reshape',
      }),
    ).toBeUndefined();
  });

  it('P0-3: filters internal_unlocked chapter temporal facts on public track in loadReadonlyTemporalFactsForLag', () => {
    const projectPath = createTempProject('closure-w5a-lag-');
    const projectId = resolveAuthoritativeProjectId(projectPath);
    const chapterOrder = ['ch01', 'ch02'];
    const db = openProjectSqliteDatabase(projectPath);
    const f1 = proposeTemporalFactCandidate(db, {
      factId: 'tf-gate-1',
      projectId,
      subjectKey: 'south_gate',
      subjectName: '南门',
      predicate: '守将',
      factKind: 'state',
      value: '李校尉',
      validFromChapterId: 'ch01',
      chapterOrder,
      ratingScope: 'general',
    });
    expect(confirmTemporalFact(db, { factId: f1.factId, projectId, chapterOrder }).confirmed).toBe(
      true,
    );
    const f2 = proposeTemporalFactCandidate(db, {
      factId: 'tf-gate-2-unlocked',
      projectId,
      subjectKey: 'south_gate',
      subjectName: '南门',
      predicate: '守将',
      factKind: 'state',
      value: '王统领',
      validFromChapterId: 'ch02',
      chapterOrder,
      ratingScope: 'general',
    });
    expect(confirmTemporalFact(db, { factId: f2.factId, projectId, chapterOrder }).confirmed).toBe(
      true,
    );

    const publicFacts = loadReadonlyTemporalFactsForLag({
      projectPath,
      projectId,
      allowAdult: false,
      orderedChapterIds: chapterOrder,
    });
    expect(publicFacts.map((r) => r.factId)).toEqual(['tf-gate-1']);

    const explicitFiltered = loadReadonlyTemporalFactsForLag({
      projectPath,
      projectId,
      allowAdult: false,
      orderedChapterIds: chapterOrder,
      adultChapterIds: ['ch01'],
    });
    expect(explicitFiltered).toEqual([]);

    const adultFacts = loadReadonlyTemporalFactsForLag({
      projectPath,
      projectId,
      allowAdult: true,
      orderedChapterIds: chapterOrder,
    });
    expect(adultFacts.map((r) => r.factId)).toEqual(['tf-gate-1', 'tf-gate-2-unlocked']);
  });

  it('P1-9: filters prefixed adult entity IDs and protects them during public-track list and reset', async () => {
    const projectPath = createTempProject('closure-w5a-prefixed-');
    const projectId = resolveAuthoritativeProjectId(projectPath);
    const db = openProjectSqliteDatabase(projectPath);
    const now = Date.now();
    upsertChapterDepictionExposures(db, [
      {
        projectId,
        chapterId: 'ch01',
        entityId: 'char-pub',
        facetId: 'facet-pub',
        facetKind: 'visualSignature',
        povTrack: 'main',
        inStoryTimeAnchor: 'day1',
        isFlashback: false,
        excerpt: '林疏披着灰风衣。',
        sourceContentHash: 'hp',
        ratingScope: 'general',
        updatedAtMs: now,
      },
      {
        projectId,
        chapterId: 'ch01',
        entityId: 'character:char-r18',
        facetId: 'facet-prefixed-r18',
        facetKind: 'visualSignature',
        povTrack: 'main',
        inStoryTimeAnchor: 'day1',
        isFlashback: false,
        excerpt: '无显式禁词但归属成人实体前缀 ID。',
        sourceContentHash: 'hr',
        ratingScope: 'general',
        updatedAtMs: now + 1,
      },
    ]);

    const publicView = await executeListDepictionExposure(
      { projectPath, allowAdult: false, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(publicView.items.map((item) => item.entityId)).toEqual(['char-pub']);

    const targetedReset = await executeResetDepictionExposure(
      { projectPath, allowAdult: false, isShowcaseSandbox: false },
      { projectPath, entityId: 'character:char-r18' },
    );
    expect(targetedReset.deletedCount).toBe(0);

    const clearAllPublic = await executeResetDepictionExposure(
      { projectPath, allowAdult: false, isShowcaseSandbox: false },
      { projectPath, clearAll: true },
    );
    expect(clearAllPublic.deletedCount).toBe(1);

    const adultViewAfter = await executeListDepictionExposure(
      { projectPath, allowAdult: true, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(adultViewAfter.items.map((item) => item.entityId)).toEqual(['character:char-r18']);
  });

  it('P2-12: hides adult-only ledger.updatedAt when public track has no visible drift entries', () => {
    const projectPath = createTempProject('closure-w5a-drift-ts-');
    recordChapterDriftLedger({
      projectPath,
      chapterId: 'ch02',
      text: '仅存在于内部解限番外章的文笔漂移记录，公开轨不得透出其更新时间。',
      permissionMode: 'execution',
    });

    const publicDrift = executeGetDriftLedger(
      { projectPath, allowAdult: false, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(publicDrift.totalEntries).toBe(0);
    expect(publicDrift.updatedAt).toBe('');

    const adultDrift = executeGetDriftLedger(
      { projectPath, allowAdult: true, isShowcaseSandbox: false },
      { projectPath },
    );
    expect(adultDrift.totalEntries).toBe(1);
    expect(adultDrift.updatedAt.length).toBeGreaterThan(0);
  });

  it('P2-10: renders locale-neutral default operators and respects custom ActivationGatePlainLabels', () => {
    const expr = {
      activationCondition: 'exists(token) && !isSealed || contains(tags, "a") && len(items) >= 2',
    };
    const defaultSummary = summarizeActivationGatesPlain(expr);
    expect(defaultSummary.clauses[0]!.plainPhrase).not.toMatch(/[\u4e00-\u9fff]/);
    expect(defaultSummary.oneLineSummary).not.toMatch(/[\u4e00-\u9fff]/);
    expect(defaultSummary.clauses[0]!.plainPhrase).toContain('&');
    expect(defaultSummary.clauses[0]!.plainPhrase).toContain('|');

    const enLabels: ActivationGatePlainLabels = {
      and: 'AND',
      or: 'OR',
      not: 'NOT',
      exists: 'EXISTS',
      contains: 'HAS',
      length: 'LEN',
    };
    const localized = summarizeActivationGatesPlain(expr, enLabels);
    expect(localized.clauses[0]!.plainPhrase).toContain('token EXISTS');
    expect(localized.clauses[0]!.plainPhrase).toContain('AND');
    expect(localized.clauses[0]!.plainPhrase).toContain('NOT isSealed');
    expect(localized.clauses[0]!.plainPhrase).toContain('OR');
    expect(localized.clauses[0]!.plainPhrase).toContain('tags HAS "a"');
  });
});
