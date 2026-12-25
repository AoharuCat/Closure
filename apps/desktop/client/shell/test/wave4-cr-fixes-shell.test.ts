import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_HYDRATION_CHANNELS, type DeepInquiryRunSummary } from '@closure/shared-contracts';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

const testState = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const wrapped = { ...actual, homedir: () => testState.home || actual.homedir() };
  return { ...wrapped, default: wrapped };
});

vi.mock('../main/db/registryStateRoot', () => ({
  resolveRegistryStateRoot: () => path.join(testState.home, '.closure', 'data'),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (key: string) => path.join(testState.home, key),
    on: vi.fn(),
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      testState.handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      testState.handlers.delete(channel);
    },
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  },
  shell: {
    trashItem: async () => undefined,
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
}));

import { closeDb, getDb } from '../main/db';
import { queryDeconCanonEntries } from '../main/db/closure-canon';
import { queryApprovedCraftTerms } from '../main/db/closureCraftTermRepository';
import { ensureProject } from '../main/db/projectRepository';
import { allowPath, initProjectsRoot } from '../main/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { registerImportedChapterUnderLock } from '../main/ipc/projectMetaIpc';
import { handleToolExecute } from '../main/ipc/toolExecution';
import {
  _setEpisodeBatchReviewerForTest,
  runAuditRescueForProject,
  runEpisodeBatchReviewForProject,
  saveProjectWritingRules,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import { queryNovelTemporalContext } from '../main/runtime/deepInquiry/novelContextTools';
import { controlInquiryRun } from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  buildCreativeFieldApplyTarget,
  stageInquiryApplyPlan,
} from '../main/runtime/deepInquiry/producerV2';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';
import { withNativeEnhancedSolverVisibility } from '../main/runtime/piDurable/nativeEnhancedVisibility';

const tempRoots: string[] = [];

function createWorkspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'closure-w4-cr7-'));
  tempRoots.push(root);
  testState.home = root;
  const projectsRoot = path.join(root, 'Projects');
  mkdirSync(projectsRoot, { recursive: true });
  initProjectsRoot(projectsRoot);
  return root;
}

function makeProject(wsRoot: string, name: string): { projectDir: string; projectId: string } {
  const projectDir = path.join(wsRoot, 'Projects', name);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  const doc = createEmptyProjectDocument(name, 'novel') as Record<string, unknown>;
  saveProject(projectDir, doc as never);
  const reg = ensureProject({
    name,
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
  allowPath(projectDir);
  return { projectDir, projectId: reg.projectId };
}

describe('CR-wave4-7 Shell Negative Regression Suite', () => {
  afterEach(() => {
    _setEpisodeBatchReviewerForTest(null);
    vi.restoreAllMocks();
    closeAllDeepInquiryStores();
    closeDb();
  });

  afterAll(() => {
    for (const dir of tempRoots) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup races on Windows file locks
      }
    }
  });

  it('CR7-1: novelContextTools fail-closes unknown asOfEpisodeId, rejects ch1->ch10 prefix match, and strips visibleToPov===false + isolatedTruths', async () => {
    const ws = createWorkspace();
    const { projectDir } = makeProject(ws, 'ctx-gate');
    writeFileSync(path.join(projectDir, 'chapters', 'ch1.md'), '# 第一章\n主线起点。', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch10.md'), '# 第十章\n后期绝密剧透。', 'utf8');
    writeFileSync(
      path.join(projectDir, 'settings', 'secret.md'),
      '[作者底牌] 幕后主谋为亲兄林渊。',
      'utf8',
    );

    const unknownGate = await queryNovelTemporalContext({
      projectPath: projectDir,
      query: '主线 林渊',
      asOfEpisodeId: 'totally-unknown-episode',
      povCharacterId: '林澈',
    });
    expect(unknownGate.items.some((i) => i.sourceKind === 'chapter')).toBe(false);
    expect(unknownGate.formattedContextMarkdown).not.toContain('后期绝密剧透');

    const ch1Gate = await queryNovelTemporalContext({
      projectPath: projectDir,
      query: '主线 林渊',
      asOfEpisodeId: 'ch1',
      povCharacterId: '林澈',
    });
    expect(ch1Gate.items.some((i) => i.title === 'ch1')).toBe(true);
    expect(ch1Gate.items.some((i) => i.title === 'ch10')).toBe(false);
    expect(ch1Gate.formattedContextMarkdown).not.toContain('后期绝密剧透');
    expect(ch1Gate.items.some((i) => i.visibleToPov === false)).toBe(false);
    expect(ch1Gate.formattedContextMarkdown).not.toContain('幕后主谋为亲兄林渊');
    expect(ch1Gate.formattedContextMarkdown).not.toContain('secret');
  });

  it('CR7-2: producerV2 rejects invalid existing episode_outlines & preserves chapterBriefPatch; inquiryGraphV20 rejects resume on completed run; sqliteStore clears summaryExcerpt explicitly', async () => {
    const ws = createWorkspace();
    const { projectDir } = makeProject(ws, 'producer-v2');

    const store = getDeepInquiryStore(projectDir);
    const now = Date.now();
    const runSummary: DeepInquiryRunSummary = {
      runId: 'run-cr7-2',
      projectPath: projectDir,
      slug: 'cr7-2',
      mode: 'research',
      title: 'T',
      rootQuestion: 'Q',
      genrePreset: 'auto',
      scalePreset: 'standard',
      status: 'completed',
      currentPhase: 'report',
      dualLoopRound: 1,
      activeSistersCount: 0,
      unreadResults: 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 0,
      unlimitedCeiling: true,
      leaseHealth: 'healthy',
      artifactDirRelPath: 'research/cr7-2',
      createdAtMs: now,
      updatedAtMs: now,
    };
    store.insertRun({
      summary: runSummary,
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    const resumeCompleted = await controlInquiryRun({
      projectPath: projectDir,
      runId: 'run-cr7-2',
      action: 'resume',
    });
    expect(resumeCompleted.ok).toBe(false);
    expect(resumeCompleted.error).toBe('run-already-completed');

    store.upsertNode({
      nodeId: 'node-clear-1',
      runId: 'run-cr7-2',
      kind: 'card_pack',
      depth: 1,
      status: 'completed',
      title: 'N1',
      question: 'Q1',
      coveredByCardIds: [],
      summaryExcerpt: '旧摘要残影',
      updatedAtMs: now,
    });
    store.upsertNode({
      nodeId: 'node-clear-1',
      runId: 'run-cr7-2',
      kind: 'card_pack',
      depth: 1,
      status: 'pending',
      title: 'N1',
      question: 'Q1',
      coveredByCardIds: [],
      summaryExcerpt: undefined,
      updatedAtMs: now + 1,
    });
    expect(store.getNode('node-clear-1')?.summaryExcerpt).toBeUndefined();

    const invalidEpTarget = buildCreativeFieldApplyTarget(
      {
        candidateId: 'cand-invalid-ep',
        targetKind: 'creative-field',
        creativeField: 'episode_outlines',
        title: '更新集纲',
        targetLabel: 'episode_outlines',
        summary: 'patch',
        markdownBody: '',
        structuredPayload: { actions: [] },
        sourceCardIds: [],
      },
      runSummary,
      { episode_outlines: [{ broken: 'missing-id-and-title' }] },
      true,
    );
    expect(invalidEpTarget).toEqual({ ok: false, error: 'existing-episode-outlines-invalid' });

    store.updateRun('run-cr7-2', {
      status: 'completed',
      currentPhase: 'report',
      applyPlanCandidates: [
        {
          candidateId: 'cand-brief',
          targetKind: 'creative-field',
          creativeField: 'creative_brief',
          title: '章节简报补丁',
          targetLabel: 'creative_brief',
          summary: 'brief patch',
          markdownBody: '',
          structuredPayload: {
            episodeId: 'ep-2',
            chapterBriefPatch: {
              goal: '夺回码头密账',
              nextHook: '船底暗舱传出敲击声',
              doNotWrite: '勿直接揭穿林渊生还',
            },
          },
          sourceCardIds: [],
        },
      ],
    });

    const briefRes = await stageInquiryApplyPlan({
      projectPath: projectDir,
      runId: 'run-cr7-2',
      selectedCandidateIds: ['cand-brief'],
    });
    expect(briefRes.ok).toBe(false);
    expect(briefRes.error).toBe('author-application-lane-unavailable');
    const stagedBundlePath = path.join(
      projectDir,
      '.closure',
      'inquiry',
      'staged-applications',
      `${briefRes.applicationId}.json`,
    );
    const bundleText = readFileSync(stagedBundlePath, 'utf8');
    expect(bundleText).toContain('夺回码头密账');
    expect(bundleText).toContain('船底暗舱传出敲击声');
    expect(bundleText).toContain('勿直接揭穿林渊生还');
  });

  it('CR7-3: writingRulesAndBatchHandlers rejects unmatched episodeIds, fails on unparseable string override without LLM fallback, blocks chapters/ path traversal, and rolls back rules on project.yaml failure', async () => {
    const ws = createWorkspace();
    const { projectDir } = makeProject(ws, 'handlers-cr7');
    const doc = loadProject(projectDir) as Record<string, unknown>;
    doc.episode_outlines = [
      {
        id: 'ep-1',
        index: 0,
        title: '第1集',
        summary: 'x',
        character_progressions: [],
        emotional_beats: [],
        pacing_beats: [],
        foreshadowing: [],
        payoffs: [],
      },
    ];
    saveProject(projectDir, doc as never);

    const unmatched = await runEpisodeBatchReviewForProject(projectDir, {
      episodeIds: ['nonexistent-ep-999'],
    });
    expect(unmatched.ok).toBe(false);

    _setEpisodeBatchReviewerForTest(async () => 'NOT VALID JSON AT ALL {{{');
    const badOverride = await runEpisodeBatchReviewForProject(projectDir, {
      episodeIds: ['ep-1'],
    });
    expect(badOverride.ok).toBe(false);

    await expect(
      runAuditRescueForProject(projectDir, {
        chapterId: '../settings/writing-rules',
        manuscriptText: 'anything',
      }),
    ).rejects.toThrow(/escapes/i);

    // Corrupt project.yaml on disk while keeping rules writable -> mode switch must fail and roll back writing-rules.json
    const rulesPath = path.join(projectDir, 'settings', 'writing-rules.json');
    writeFileSync(
      rulesPath,
      JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      'utf8',
    );
    writeFileSync(path.join(projectDir, 'project.yaml'), ':::invalid_yaml:::[', 'utf8');
    await expect(
      saveProjectWritingRules(
        projectDir,
        { bookDistributionProfile: 'adult_native_r18' },
        { confirmedByUser: true },
      ),
    ).rejects.toThrow(/PROJECT_YAML_SYNC_FAILED/);
    expect(JSON.parse(readFileSync(rulesPath, 'utf8')).bookDistributionProfile).toBe(
      'public_serialized',
    );
  });

  it('CR7-4: cleans up orphan imported chapter on registration failure, preserves multi-section & excludes frontmatter from wordCount, guards solverRawReadScope inputs, survives malformed canon JSON, and enforces r18 fallback without rating_scope column', async () => {
    const ws = createWorkspace();
    const { projectDir } = makeProject(ws, 'shell-db-cr7');

    // 1. projectMetaIpc orphan cleanup on corrupted project.yaml
    const orphanMd = path.join(projectDir, 'chapters', 'ch_orphan.md');
    writeFileSync(orphanMd, '# 孤儿章\n\n待清理正文', 'utf8');
    const savedYaml = readFileSync(path.join(projectDir, 'project.yaml'), 'utf8');
    rmSync(path.join(projectDir, 'project.yaml'));
    await expect(
      registerImportedChapterUnderLock(projectDir, orphanMd, '# 孤儿章\n\n待清理正文', '孤儿章'),
    ).rejects.toThrow();
    expect(existsSync(orphanMd)).toBe(false);
    writeFileSync(path.join(projectDir, 'project.yaml'), savedYaml, 'utf8');

    // 2. projectIpc multi-segment sections + frontmatter-excluded wordCount
    const doc = loadProject(projectDir) as Record<string, unknown>;
    doc.novel = {
      chapters: [
        {
          id: 'ch-multi',
          title: '第12.5章 多段章',
          sort_order: 0,
          chapter_kind: 'interlude_bonus',
          display_number: '12.5',
          sections: [
            {
              id: 'sec-1',
              title: '上段',
              sort_order: 0,
              content_file: 'chapters/ch-multi.md',
              word_count: 1,
            },
            {
              id: 'sec-2',
              title: '下段',
              sort_order: 1,
              content_file: 'chapters/ch-multi-part2.md',
              word_count: 99,
            },
          ],
        },
      ],
    };
    saveProject(projectDir, doc as never);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-multi.md'),
      '---\norder: 0\nchapter_kind: interlude\n---\n正文十个字测试一下吧',
      'utf8',
    );
    registerProjectIpc();
    const reconcile = testState.handlers.get(PROJECT_HYDRATION_CHANNELS.reconcileChaptersMeta) as (
      e: IpcMainInvokeEvent,
      p: string,
    ) => Promise<{
      chapters: Array<{
        id: string;
        chapterKind?: string;
        sections: Array<{ id: string; wordCount?: number }>;
      }>;
    } | null>;
    const mainFrame = { isDestroyed: () => false };
    const mainFrameEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    } as unknown as IpcMainInvokeEvent;
    const reconciled = await reconcile(mainFrameEvent, projectDir);
    const multi = reconciled?.chapters.find((c) => c.id === 'ch-multi');
    expect(multi?.chapterKind).toBe('interlude_bonus');
    expect(multi?.sections).toHaveLength(2);
    expect(multi?.sections[0]?.wordCount).toBe('正文十个字测试一下吧'.length);

    // 3. toolExecution solverRawReadScope filePath & pagination checks
    await expect(
      withNativeEnhancedSolverVisibility(
        {
          projectPath: projectDir,
          materials: [],
          assertCurrent: async () => undefined,
          readFile: vi.fn(async () => ({ title: 'read_file', output: '' })),
        },
        () =>
          handleToolExecute({
            toolId: 'read_file',
            params: { filePath: '' },
            projectDir,
            sessionId: 's1',
            abort: new AbortController().signal,
            nativeTurnReference: {
              sessionId: 's1',
              originalRequestId: 'req-1',
              toolOccurrence: { toolId: 'read_file', callId: 'c1', argsHash: 'h1' },
            },
          } as never),
      ),
    ).rejects.toThrow(/native-enhanced-material-path-invalid/);

    await expect(
      withNativeEnhancedSolverVisibility(
        {
          projectPath: projectDir,
          materials: [],
          assertCurrent: async () => undefined,
          readFile: vi.fn(async () => ({ title: 'read_file', output: '' })),
        },
        () =>
          handleToolExecute({
            toolId: 'read_file',
            params: { filePath: 'chapters/ch-multi.md', offset: -1 },
            projectDir,
            sessionId: 's1',
            abort: new AbortController().signal,
            nativeTurnReference: {
              sessionId: 's1',
              originalRequestId: 'req-1',
              toolOccurrence: { toolId: 'read_file', callId: 'c1', argsHash: 'h1' },
            },
          } as never),
      ),
    ).rejects.toThrow(/native-enhanced-material-pagination-invalid/);

    // 4. closure-canon queryDeconCanonEntries survives malformed JSON rows
    const db = getDb();
    const canonProj = ensureProject({
      name: 's',
      type: 'novel',
      localFingerprint: `${projectDir}#canon`,
      path: projectDir,
    });
    db.prepare(
      `INSERT OR REPLACE INTO closure_decon_job (job_id, material_ref, tier, dimensions_json, status, budget_json, cost_json, material_content_hash, derived_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'job-bad-json',
      `project:${canonProj.projectId}:m1`,
      'coarse',
      '[]',
      'done',
      '{}',
      '{}',
      'h1',
      'h2',
    );
    db.prepare(
      `INSERT INTO closure_canon_entry (job_id, domain, name, payload_json, anchors_json, provenance_json) VALUES (?,?,?,?,?,?)`,
    ).run('job-bad-json', 'rule', '坏行', '{broken json', '[]', '{}');
    db.prepare(
      `INSERT INTO closure_canon_entry (job_id, domain, name, payload_json, anchors_json, provenance_json) VALUES (?,?,?,?,?,?)`,
    ).run(
      'job-bad-json',
      'rule',
      '好行',
      JSON.stringify({ evidence: 'exact', summary: 'valid' }),
      '[]',
      JSON.stringify({ source: 'decon', materialId: 'm1', bookTitle: null }),
    );
    const canonOut = queryDeconCanonEntries({ jobId: 'job-bad-json' });
    expect(canonOut.entries).toHaveLength(1);
    expect(canonOut.entries[0]?.name).toBe('好行');

    // 5. closureCraftTermRepository enforces adult isolation when closure_craft_entry lacks rating_scope column
    db.exec('DROP TABLE IF EXISTS closure_craft_entry');
    db.exec(
      `CREATE TABLE closure_craft_entry (craft_id TEXT PRIMARY KEY, craft_type TEXT, name TEXT, body_text TEXT, tags TEXT, source TEXT)`,
    );
    db.prepare(
      `INSERT INTO closure_craft_entry (craft_id, craft_type, name, body_text, tags, source) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'card:c-adult-legacy',
      'technique',
      '成人技法',
      'rating_scope: adult_only',
      'adult_only',
      'r18-book',
    );
    db.prepare(
      `INSERT OR REPLACE INTO closure_craft_term (term_id, category, name, status) VALUES (?, ?, ?, 'active')`,
    ).run('term-adult-linked', 'tension', '敏感暗喻词条');
    db.prepare(
      `INSERT OR REPLACE INTO closure_craft_card (card_id, category, term_id, title, claim_json, tags_json, teachings_json, status, confidence, created_at, updated_at) VALUES (?, 'tension', ?, '成人技法', '{}', '[]', '[]', 'verified', 0.9, datetime('now'), datetime('now'))`,
    ).run('c-adult-legacy', 'term-adult-linked');
    const terms = queryApprovedCraftTerms({ allowAdult: false });
    expect(terms.terms.some((t) => t.termId === 'term-adult-linked')).toBe(false);
  });
});
