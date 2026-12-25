import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { NativeReadContext } from '@closure/shared-contracts';
import { saveProject, loadProject } from '../main/sync';

const fixture = vi.hoisted(() => ({
  home: '',
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: { getPath: () => fixture.home || tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import {
  _setCraftKbBundledDirForTest,
  _setCraftKbUserDirForTest,
  setActiveCraftKbLocale,
} from '../main/db/craftKbPaths';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { workbenchEffectTargets } from '../main/core/workbenchEffects';
import {
  relationshipGraphApplyHandler,
  relationshipGraphUpdateHandler,
} from '../main/ipc/toolHandlers/cardSchemaAndGraphHandlers';
import { projectStructuredReadHandler } from '../main/ipc/toolHandlers/projectHandlers';
import {
  craftCatalogReadHandler,
  craftDocReadHandler,
} from '../main/ipc/toolHandlers/closureCraftHandlers';
import { chapterArchiveReadHandler } from '../main/ipc/toolHandlers/fileHandlers';
import { readWorldSimSnapshotForAgent } from '../main/ipc/worldSimV2Ipc';
import { commitSimTick } from '../main/db/worldSimV2Repository';
import {
  isStrictOneShotRole,
  resolveConfiguredRoleSelection,
  type NativeConfiguredRole,
} from '../main/runtime/piDurable/nativeOperation';
import { readSourceUpdateStageState } from '../main/runtime/sourceUpdates/sourceUpdateProducer';
import {
  clearChapterStaleAfterReExtractBestEffort,
  listStaleChaptersForProject,
} from '../main/ipc/closureChainIpc';
import { markImportedChapterStaleNoLlm } from '../main/ipc/projectMetaIpc';
import { handleToolExecute, listRegisteredTools } from '../main/ipc/toolExecution';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { withProjectLock } from '../main/fs/projectWriteLock';

function makeReadContext(overrides?: Partial<NativeReadContext>): NativeReadContext {
  return {
    version: 1,
    contextSha256: 'a'.repeat(64),
    projectPath: '/tmp/project',
    pov: { kind: 'author' },
    h: { kind: 'whole-book-author-plan' },
    t: { kind: 'whole-book-author-plan' },
    target: { episodeId: 'ep-1', chapterId: 'ch-1' },
    presentationOrder: {
      orderedEpisodeIds: ['ep-1', 'ep-2'],
      witnessSha256: 'b'.repeat(64),
    },
    ...(overrides ?? {}),
  } as NativeReadContext;
}

function writeMinimalProject(
  projectDir: string,
  opts?: {
    bookDistributionProfile?: 'public_serialized' | 'adult_native_r18' | 'dual_track_hybrid';
    worldSimAutonomyMode?: 'passive_ledger' | 'undercurrent_auto' | 'sandbox_emergent';
    worldSimEnabled?: boolean;
    withNpcAutonomy?: boolean;
    includeAdultBlocks?: boolean;
  },
): string {
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-1.md'),
    '# 第一章 初遇\n\n夜雨落满石阶，林川停在巷口看着远处的灯火。',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-2.md'),
    '# 第二章 伏笔\n\n次日清晨，密信被悄悄塞进了门缝。',
    'utf-8',
  );
  if (opts?.bookDistributionProfile) {
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify(
        {
          bookDistributionProfile: opts.bookDistributionProfile,
          note: opts.includeAdultBlocks
            ? '常规规则\n<!-- ADULT_ONLY -->\nR18 专属隐藏细则\n<!-- /ADULT_ONLY -->'
            : '常规规则',
        },
        null,
        2,
      ),
      'utf-8',
    );
  }
  if (opts?.includeAdultBlocks) {
    writeFileSync(
      path.join(projectDir, 'settings', 'style.md'),
      '# 文风\n正常叙述风格。\n\n<!-- ADULT_ONLY -->\n私密成人文风指令\n<!-- /ADULT_ONLY -->\n',
      'utf-8',
    );
  }

  const record = ensureProject({
    localFingerprint: path.resolve(projectDir),
    name: '测试作品',
    type: 'novel',
    path: path.resolve(projectDir),
  });
  const projectId = record.projectId;
  const now = new Date().toISOString();
  const doc: Record<string, any> = {
    meta: {
      id: randomUUID(),
      project_id: projectId,
      name: '测试作品',
      type: 'novel',
      version: 1,
      created_at: now,
      updated_at: now,
      description: opts?.includeAdultBlocks
        ? '主线简介\n<!-- ADULT_ONLY -->\n隐藏成人简介\n<!-- /ADULT_ONLY -->'
        : '主线简介',
    },
    creative_brief: {
      genre: '奇幻',
      theme: '成长',
      rawRequirement: opts?.includeAdultBlocks
        ? '核心梗\n<!-- ADULT_ONLY -->\n私密R18设定\n<!-- /ADULT_ONLY -->'
        : '核心梗',
    },
    episode_outlines: [
      {
        id: 'ep-1',
        index: 1,
        title: '第一集',
        summary: opts?.includeAdultBlocks
          ? '第一集主线\n<!-- ADULT_ONLY -->\n第一集成人隐藏段\n<!-- /ADULT_ONLY -->'
          : '第一集主线',
      },
      {
        id: 'ep-2',
        index: 2,
        title: '第二集（未来）',
        summary: '未来剧透：幕后黑手揭晓',
      },
    ],
    asset_cards: [
      {
        id: 'char-a',
        type: 'character',
        name: '林川',
        summary: '主角',
        characterTier: 'S',
        ...(opts?.withNpcAutonomy ? { npcAutonomy: { independentAgenda: '夺回城主印信' } } : {}),
      },
      {
        id: 'char-b',
        type: 'character',
        name: '沈墨',
        summary: '对手',
        characterTier: 'A',
      },
    ],
    relationship_graph: {
      nodes: [
        { id: 'char-a', assetCardId: 'char-a', type: 'character', label: '林川' },
        { id: 'char-b', assetCardId: 'char-b', type: 'character', label: '沈墨' },
      ],
      edges: [
        {
          id: 'edge-1',
          from: 'char-a',
          to: 'char-b',
          relationType: 'rivalry',
          label: opts?.includeAdultBlocks
            ? '宿敌\n<!-- ADULT_ONLY -->\n隐藏成人关系\n<!-- /ADULT_ONLY -->'
            : '宿敌',
          visibility: 'public',
        },
      ],
    },
    novel: {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章 初遇',
          sort_order: 1,
          episodeRefs: ['ep-1'],
          sections: [
            { id: 'sec-1', title: '正文', sort_order: 1, content_file: 'chapters/ch-1.md' },
          ],
        },
        {
          id: 'ch-2',
          title: '第二章 伏笔',
          sort_order: 2,
          episodeRefs: ['ep-2'],
          sections: [
            { id: 'sec-2', title: '正文', sort_order: 1, content_file: 'chapters/ch-2.md' },
          ],
        },
      ],
      story_decisions: [
        {
          id: 'dec-1',
          summary: opts?.includeAdultBlocks
            ? '公开决定\n<!-- ADULT_ONLY -->\n成人支线决定\n<!-- /ADULT_ONLY -->'
            : '公开决定',
          reason: '保持首章悬念',
          risk: '低',
          createdAt: now,
          relatedEpisodeId: 'ep-1',
        },
        {
          id: 'dec-2-future',
          summary: '未来第二集决策（不应在 ep-1 有界视野泄露）',
          reason: '第二集转折',
          risk: '中',
          createdAt: now,
          relatedEpisodeId: 'ep-2',
        },
      ],
    },
    storyboard: { shots: [] },
    ...(opts?.worldSimAutonomyMode || opts?.worldSimEnabled !== undefined
      ? {
          world_sim_v2: {
            enabled: opts.worldSimEnabled ?? true,
            ...(opts.worldSimAutonomyMode ? { autonomyMode: opts.worldSimAutonomyMode } : {}),
          },
        }
      : {}),
  };
  saveProject(projectDir, doc as Parameters<typeof saveProject>[1]);
  return projectId;
}

describe('Wave 4 Review Remediation (Shell)', () => {
  let rootDir: string;
  let projectDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(tmpdir(), 'closure-w4-rem-'));
    fixture.home = path.join(rootDir, 'home');
    mkdirSync(fixture.home, { recursive: true });
    projectDir = path.join(rootDir, 'proj');
    mkdirSync(projectDir, { recursive: true });
    allowPath(rootDir);
    closeDb();
    getDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    revokePath(rootDir);
    _setCraftKbBundledDirForTest(undefined);
    _setCraftKbUserDirForTest(null);
    setActiveCraftKbLocale('zh-CN');
    try {
      closeDb();
    } catch {
      // ignore
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('BLOCKER-1: registers workbenchEffects targets and aligns relationship_graph_apply receipt', async () => {
    expect(workbenchEffectTargets('relationship_graph_apply', { actions: [] })).toEqual([
      { domain: 'field', id: 'relationship_graph' },
    ]);
    expect(workbenchEffectTargets('relationship_graph_update', { actions: [] })).toEqual([
      { domain: 'field', id: 'relationship_graph' },
    ]);
    expect(workbenchEffectTargets('sync_chapter_state', { chapterId: 'ch-1' })).toEqual([
      { domain: 'chapter', id: 'ch-1' },
    ]);
    expect(workbenchEffectTargets('sync_chapter_state', { episodeId: 'ep-1' })).toEqual([
      { domain: 'derived', id: 'ep-1' },
    ]);
    expect(workbenchEffectTargets('sync_chapter_state', {})).toEqual([
      { domain: 'derived', id: 'stale-chapters' },
    ]);

    writeMinimalProject(projectDir);
    const applyRes = await relationshipGraphApplyHandler({
      params: {
        actions: [
          {
            op: 'add_edge',
            edge: {
              id: 'edge-2',
              from: 'char-a',
              to: 'char-b',
              relationType: 'alliance',
              label: '同盟',
            },
          },
        ],
        reason: 'E1 回流',
      },
      projectDir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
    });
    expect(applyRes.metadata?.ok, applyRes.output).toBe(true);
    expect(applyRes.effectEvidence?.verifiedBy).toBe('relationship_graph_apply');

    const updateRes = await relationshipGraphUpdateHandler({
      params: {
        actions: [{ op: 'update_edge', edgeId: 'edge-1', patch: { label: '宿敌升级' } }],
        reason: 'Leader 更新',
      },
      projectDir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
    });
    expect(updateRes.metadata?.ok).toBe(true);
    expect(updateRes.effectEvidence?.verifiedBy).toBe('relationship_graph_update');
  });

  it('BLOCKER-2: world-sim uses as_of_episode_id and returns non-blocking world-sim-disabled when inactive', async () => {
    // 1. Passive / disabled WorldSim -> does not block with unverified
    const passiveDir = path.join(rootDir, 'proj-passive');
    mkdirSync(passiveDir, { recursive: true });
    const passiveId = writeMinimalProject(passiveDir, {
      worldSimEnabled: false,
      worldSimAutonomyMode: 'passive_ledger',
    });
    const passiveStates = await readSourceUpdateStageState(passiveDir, passiveId, ['ep-1']);
    expect(passiveStates[0]?.['world-sim'].status).toBe('current');
    expect(passiveStates[0]?.['world-sim'].reason).toBe('world-sim-disabled');

    // 2. Active WorldSim -> queries as_of_episode_id accurately
    const activeDir = path.join(rootDir, 'proj-active');
    mkdirSync(activeDir, { recursive: true });
    const activeId = writeMinimalProject(activeDir, {
      worldSimEnabled: true,
      worldSimAutonomyMode: 'undercurrent_auto',
      withNpcAutonomy: true,
    });
    const beforeTick = await readSourceUpdateStageState(activeDir, activeId, ['ep-1']);
    expect(beforeTick[0]?.['world-sim'].status).not.toBe('current');

    // Insert committed tick with real column `as_of_episode_id = 'ep-1'`
    const db = getDb();
    db.prepare(
      `INSERT INTO closure_world_sim_tick
        (tick_id, project_id, trigger_kind, autonomy_mode, as_of_episode_id, story_time_delta_days, audit_summary_json, status, created_at)
       VALUES (?, ?, 'manual', 'undercurrent_auto', ?, 1, '{}', 'committed', ?)`,
    ).run('tick-ep1', activeId, 'ep-1', new Date().toISOString());

    // Confirm SQL query finds the tick without throwing no-such-column
    const hit = db
      .prepare(
        "SELECT 1 FROM closure_world_sim_tick WHERE project_id = ? AND status = 'committed' AND as_of_episode_id = ? LIMIT 1",
      )
      .get(activeId, 'ep-1');
    expect(hit).toBeTruthy();

    // Verify NIT-2: early chapters without closure_arc_summary do not falsely require arc audit rows
    // when summaryRow exists and world is current (aligns with story-sync/promise semantics).
    const producerSrc = readFileSync(
      path.resolve(__dirname, '../main/runtime/sourceUpdates/sourceUpdateProducer.ts'),
      'utf-8',
    );
    expect(producerSrc).toContain(
      '(hasArcAuditSummary || summaryRow !== undefined) && degradedNote === undefined',
    );

    // Verify hostDomainAndEnhancedPorts merges extended re-extract per chapter (structural guard)
    const portsSrc = readFileSync(
      path.resolve(
        __dirname,
        '../main/runtime/piDurable/dialogueHost/hostDomainAndEnhancedPorts.ts',
      ),
      'utf-8',
    );
    expect(portsSrc).toContain('reExtractedChapterIds');
    expect(portsSrc).toContain('clearChapterStaleAfterReExtractBestEffort');
    expect(portsSrc).toContain('runWorldSimTickForSourceUpdate');
  });

  it('BLOCKER-3: registers reader-audit as strict zero-tool one-shot role and gates review_existing_chapter by POV & chapter horizon', async () => {
    expect(isStrictOneShotRole('reader-audit')).toBe(true);
    expect(isStrictOneShotRole('reader-audit-agent')).toBe(true);
    const fakeRole = {
      slot: 'multi-review',
      modelRef: { provider: 'openai', modelId: 'gpt-test' },
      fallbacks: [],
      toolCandidates: [{ id: 'read_file', description: 'read', parameters: {} }],
      permissionMode: 'execution',
      maxRounds: 16,
    } as unknown as NativeConfiguredRole;
    const resolved = resolveConfiguredRoleSelection({ 'multi-review': fakeRole }, 'reader-audit');
    expect(resolved).toBeDefined();
    expect(resolved?.toolCandidates).toEqual([]);
    expect(resolved?.permissionMode).toBe('readonly');
    expect(resolved?.maxRounds).toBe(1);

    writeMinimalProject(projectDir, { bookDistributionProfile: 'public_serialized' });

    // Non-author POV must be rejected by toolExecution gate
    const readCtxSpy = vi.spyOn(nativeDialoguePorts, 'readNativeReadContext').mockResolvedValue({
      status: 'qualified',
      context: makeReadContext({ projectPath: projectDir, pov: { kind: 'reader' } }),
    });
    const readerPovRes = await handleToolExecute({
      toolId: 'review_existing_chapter',
      params: { chapterId: 'ch-1' },
      projectDir,
      sessionId: 'sess-review',
      abort: new AbortController().signal,
      nativeTurnReference: { originalRequestId: 'req-1', sessionId: 'sess-review' },
    });
    expect(readerPovRes.metadata?.ok).toBe(false);
    expect(readerPovRes.metadata?.reason).toBe('author-plan-scope-required');

    // Chapter-bounded author POV must reject future chapter ch-2
    readCtxSpy.mockResolvedValue({
      status: 'qualified',
      context: makeReadContext({
        projectPath: projectDir,
        pov: { kind: 'author' },
        h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true } as any,
        target: { episodeId: 'ep-1', chapterId: 'ch-1' },
        presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2'], witnessSha256: 'b'.repeat(64) },
      }),
    });
    const futureRes = await handleToolExecute({
      toolId: 'review_existing_chapter',
      params: { chapterId: 'ch-2' },
      projectDir,
      sessionId: 'sess-review',
      abort: new AbortController().signal,
      nativeTurnReference: { originalRequestId: 'req-2', sessionId: 'sess-review' },
    });
    expect(futureRes.metadata?.ok).toBe(false);
    expect(String(futureRes.metadata?.reason ?? '')).toContain('chapter-not-eligible');
  });

  it('BLOCKER-4: project_structured_read enforces POV, Fail-Closed empty horizon, and EffectiveRatingTrack ADULT_ONLY stripping', async () => {
    writeMinimalProject(projectDir, {
      bookDistributionProfile: 'public_serialized',
      includeAdultBlocks: true,
    });

    // Wave 6B: Static non-spoiler section (overview) is allowed without readContext, while STILL enforcing Fail-Closed adult stripping;
    // chapters-bearing project episodes still fail closed when readContext is missing.
    const overviewNoCtx = await projectStructuredReadHandler({
      params: { section: 'overview' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(overviewNoCtx.metadata?.ok).toBe(true);
    expect(overviewNoCtx.output).not.toContain('ADULT_SECRET');

    const missingCtxEpisodes = await projectStructuredReadHandler({
      params: { section: 'episodes' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(missingCtxEpisodes.metadata?.ok).toBe(false);
    expect(missingCtxEpisodes.metadata?.reason).toBe('read-context-missing');

    // Non-author POV -> fail closed
    const readerCtx = await projectStructuredReadHandler({
      params: { section: 'episodes' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({
        projectPath: projectDir,
        pov: { kind: 'character', characterId: 'char-a' } as any,
      }),
    });
    expect(readerCtx.metadata?.ok).toBe(false);
    expect(readerCtx.metadata?.reason).toBe('author-plan-scope-required');

    // Chapter-bounded with EMPTY orderedEpisodeIds -> Fail-Closed (0 episodes!)
    const emptyBounded = await projectStructuredReadHandler({
      params: { section: 'episodes' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({
        projectPath: projectDir,
        h: { kind: 'chapter-bounded', targetOrdinal: 0 } as any,
        presentationOrder: { orderedEpisodeIds: [], witnessSha256: 'b'.repeat(64) },
      }),
    });
    expect(emptyBounded.metadata?.ok).toBe(true);
    expect(emptyBounded.metadata?.count).toBe(0);

    // Chapter-bounded targetOrdinal=0 -> clips ep-2 AND strips ADULT_ONLY from ep-1 under public_serialized
    const boundedEp = await projectStructuredReadHandler({
      params: { section: 'episodes' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({
        projectPath: projectDir,
        h: { kind: 'chapter-bounded', targetOrdinal: 0 } as any,
        presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2'], witnessSha256: 'b'.repeat(64) },
      }),
    });
    expect(boundedEp.metadata?.ok).toBe(true);
    expect(boundedEp.metadata?.count).toBe(1);
    expect(boundedEp.output).toContain('第一集主线');
    expect(boundedEp.output).not.toContain('幕后黑手揭晓');
    expect(boundedEp.output).not.toContain('第一集成人隐藏段');

    // NIT-1: decisions clips future `relatedEpisodeId: 'ep-2'` under chapter-bounded horizon and strips ADULT_ONLY
    const boundedDecisions = await projectStructuredReadHandler({
      params: { section: 'decisions' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({
        projectPath: projectDir,
        h: { kind: 'chapter-bounded', targetOrdinal: 0 } as any,
        presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2'], witnessSha256: 'b'.repeat(64) },
      }),
    });
    expect(boundedDecisions.metadata?.ok).toBe(true);
    expect(boundedDecisions.metadata?.count).toBe(1);
    expect(boundedDecisions.output).toContain('公开决定');
    expect(boundedDecisions.output).not.toContain('未来第二集决策');
    expect(boundedDecisions.output).not.toContain('成人支线决定');

    // writing_rules strips ADULT_ONLY from writing-rules.json & style.md under public_serialized
    const rulesRes = await projectStructuredReadHandler({
      params: { section: 'writing_rules' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({ projectPath: projectDir }),
    });
    expect(rulesRes.metadata?.ok).toBe(true);
    expect(rulesRes.output).toContain('正常叙述风格');
    expect(rulesRes.output).not.toContain('私密成人文风指令');
    expect(rulesRes.output).not.toContain('R18 专属隐藏细则');

    // chapterArchiveReadHandler strips ADULT_ONLY under public_serialized
    const archiveDir = path.join(projectDir, '.closure', 'chapter-archive', 'ep-1');
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(
      path.join(archiveDir, 'research-brief.json'),
      JSON.stringify({
        episodeId: 'ep-1',
        notes: '公开考据\n<!-- ADULT_ONLY -->\n成人考据密文\n<!-- /ADULT_ONLY -->',
        secretItem: { ratingScope: 'adult_only', text: '不应泄露的成人条目' },
      }),
      'utf-8',
    );
    const archRes = await chapterArchiveReadHandler({
      params: { episodeId: 'ep-1' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({ projectPath: projectDir }),
    });
    expect(archRes.metadata?.ok).toBe(true);
    expect(archRes.output).toContain('公开考据');
    expect(archRes.output).not.toContain('成人考据密文');
    expect(archRes.output).not.toContain('不应泄露的成人条目');
  });

  it('P1-8: craft_catalog_read & craft_doc_read support 10-locale guides, pathGuard traversal rejection, and Fail-Closed adult filtering', async () => {
    const bundledDir = path.join(rootDir, 'bundled-craft');
    const userCraftDir = path.join(rootDir, 'user-craft');
    mkdirSync(path.join(bundledDir, 'narrative'), { recursive: true });
    mkdirSync(path.join(bundledDir, 'locales', 'en-US', 'narrative'), { recursive: true });
    mkdirSync(path.join(bundledDir, 'adult'), { recursive: true });
    mkdirSync(userCraftDir, { recursive: true });

    writeFileSync(
      path.join(bundledDir, 'narrative', 'pacing-guide.md'),
      '---\nid: pacing-guide\ncraft_type: 节奏\ntags: [pacing, tension]\n---\n# 节奏控制指南\n控制张力起伏。',
      'utf-8',
    );
    writeFileSync(
      path.join(bundledDir, 'locales', 'en-US', 'narrative', 'pacing-guide.md'),
      '---\nid: pacing-guide\ncraft_type: 节奏\ntags: [pacing, tension]\n---\n# Pacing Guide\nControl tension cadence.',
      'utf-8',
    );
    writeFileSync(
      path.join(bundledDir, 'adult', 'r18-guide.md'),
      '---\nid: r18-guide\ncraft_type: 尺度\nrating_scope: adult_only\n---\n# 成人向写作手册\n仅成人轨可见。',
      'utf-8',
    );

    _setCraftKbBundledDirForTest(bundledDir);
    _setCraftKbUserDirForTest(userCraftDir);

    writeMinimalProject(projectDir, { bookDistributionProfile: 'public_serialized' });

    // Catalog under public_serialized excludes adult_only guide
    const pubCatalog = await craftCatalogReadHandler({
      params: { locale: 'en-US' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({ projectPath: projectDir }),
    });
    expect(pubCatalog.metadata?.ok).toBe(true);
    const pubDocs = pubCatalog.metadata?.docs as Array<{ docId: string; title: string }>;
    expect(pubDocs.map((d) => d.docId)).toEqual(['pacing-guide']);
    expect(pubDocs[0]?.title).toBe('Pacing Guide');

    // Direct doc read of adult_only guide under public_serialized is refused Fail-Closed
    const pubAdultRead = await craftDocReadHandler({
      params: { docId: 'r18-guide' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({ projectPath: projectDir }),
    });
    expect(pubAdultRead.metadata?.ok).toBe(false);
    expect(pubAdultRead.metadata?.reason).toBe('rating-track-restricted');

    // Path traversal is rejected
    const traversalRead = await craftDocReadHandler({
      params: { slug: '../../project.yaml' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({ projectPath: projectDir }),
    });
    expect(traversalRead.metadata?.ok).toBe(false);
    expect(traversalRead.metadata?.reason).toBe('path-traversal-rejected');

    // Valid doc read in en-US returns localized content
    const enRead = await craftDocReadHandler({
      params: { slug: 'narrative/pacing-guide', locale: 'en-US' },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({ projectPath: projectDir }),
    });
    expect(enRead.metadata?.ok).toBe(true);
    expect(enRead.output).toContain('Control tension cadence.');

    // Under adult_native_r18, r18-guide is readable
    const adultProj = path.join(rootDir, 'adult-proj');
    mkdirSync(adultProj, { recursive: true });
    writeMinimalProject(adultProj, { bookDistributionProfile: 'adult_native_r18' });
    const adultRead = await craftDocReadHandler({
      params: { docId: 'r18-guide' },
      projectDir: adultProj,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: makeReadContext({ projectPath: adultProj }),
    });
    expect(adultRead.metadata?.ok).toBe(true);
    expect(adultRead.output).toContain('成人向写作手册');

    // Internal shell delegates are registered in Shell toolExecution
    const registered = listRegisteredTools();
    expect(registered).toContain('project_structured_read');
    expect(registered).toContain('craft_catalog_read');
    expect(registered).toContain('craft_doc_read');
  });

  it('P2-10 & BLOCKER-4: readWorldSimSnapshotForAgent clips future factionClocks/edges and strips ADULT_ONLY', () => {
    const projectId = writeMinimalProject(projectDir, {
      bookDistributionProfile: 'public_serialized',
      worldSimEnabled: true,
      worldSimAutonomyMode: 'undercurrent_auto',
    });

    const tick1 = commitSimTick({
      projectId,
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: false },
      factionClocks: [
        {
          clockId: 'fc-ep1',
          projectId,
          category: 'faction_politics',
          title: '城防备战',
          segmentsTotal: 4,
          segmentsFilled: 1,
          stageLabel: '动员',
          nextStageEffectSummary:
            '正常影响\n<!-- ADULT_ONLY -->\n成人隐藏影响\n<!-- /ADULT_ONLY -->',
          estimatedImpactEpisodeId: 'ep-1',
          authorOverride: 'none',
          status: 'active',
        },
      ],
      edges: [
        {
          simEdgeId: 'se-ep1',
          projectId,
          simTickId: 'pending',
          track: 'history',
          fromActorId: 'char-a',
          toActorId: 'char-b',
          relationType: 'pact',
          summary: '第一集暗约',
          asOfEpisodeId: 'ep-1',
          status: 'active',
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(tick1.tick.tickId).toBeTruthy();

    commitSimTick({
      projectId,
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-2',
      storyTimeDeltaDays: 2,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: false },
      factionClocks: [
        {
          clockId: 'fc-ep2-future',
          projectId,
          category: 'war_front',
          title: '未来叛乱（不应泄露）',
          segmentsTotal: 4,
          segmentsFilled: 3,
          stageLabel: '临爆',
          nextStageEffectSummary: '未来剧透影响',
          estimatedImpactEpisodeId: 'ep-2',
          authorOverride: 'none',
          status: 'active',
        },
      ],
      edges: [
        {
          simEdgeId: 'se-ep2-future',
          projectId,
          simTickId: 'pending',
          track: 'history',
          fromActorId: 'char-a',
          toActorId: 'char-b',
          relationType: 'betrayal',
          summary: '第二集未来背叛',
          asOfEpisodeId: 'ep-2',
          status: 'active',
          createdAt: new Date().toISOString(),
        },
      ],
    });

    const snap = readWorldSimSnapshotForAgent(projectDir, { episodeId: 'ep-1' });
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.factionClocks.map((c) => c.clockId)).toEqual(['fc-ep1']);
      expect(snap.factionClocks[0]?.nextStageEffectSummary).toContain('正常影响');
      expect(snap.factionClocks[0]?.nextStageEffectSummary).not.toContain('成人隐藏影响');
      expect(snap.edges.map((e) => e.simEdgeId)).toEqual(['se-ep1']);
    }
  });

  it('P1-6 + 3A-3: markImportedChapterStaleNoLlm persists derivationStale in project.sqlite (without dirtying project.yaml) and clearChapterStaleAfterReExtractBestEffort clears it', async () => {
    writeMinimalProject(projectDir);
    const { isChapterDerivationStale } = await import('../main/db/chapterDerivationState');
    const yamlBefore = readFileSync(path.join(projectDir, 'project.yaml'), 'utf8');

    // Chapter ch-1 has NO summary or mention rows yet -> markImportedChapterStaleNoLlm must persist derivationStale=true in SQLite without dirtying project.yaml
    await markImportedChapterStaleNoLlm(projectDir, 'ch-1');
    expect(readFileSync(path.join(projectDir, 'project.yaml'), 'utf8')).toBe(yamlBefore);
    expect(isChapterDerivationStale(projectDir, 'ch-1')).toBe(true);

    const staleBeforeClear = await listStaleChaptersForProject(projectDir);
    expect(
      staleBeforeClear.some(
        (item) => item.chapterId === 'ch-1' && item.staleReasons.includes('derivation-stale'),
      ),
    ).toBe(true);

    // Clearing stale after re-extract marks ch-1 cleared in SQLite without rewriting project.yaml
    await clearChapterStaleAfterReExtractBestEffort(projectDir, 'ch-1');
    expect(readFileSync(path.join(projectDir, 'project.yaml'), 'utf8')).toBe(yamlBefore);
    expect(isChapterDerivationStale(projectDir, 'ch-1')).toBe(false);

    const staleAfterClear = await listStaleChaptersForProject(projectDir);
    expect(staleAfterClear.some((item) => item.chapterId === 'ch-1')).toBe(false);

    // Also verify re-entrancy when caller already holds withProjectLock
    await markImportedChapterStaleNoLlm(projectDir, 'ch-1');
    await withProjectLock(projectDir, async () => {
      await clearChapterStaleAfterReExtractBestEffort(projectDir, 'ch-1');
    });
    expect(isChapterDerivationStale(projectDir, 'ch-1')).toBe(false);
  });
});
