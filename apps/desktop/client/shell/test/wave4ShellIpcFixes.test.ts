import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { setTaskSlotResolver } from '@closure/desktop-agent';

const testState = vi.hoisted(() => ({
  home: '',
  dialogPaths: [] as string[],
  dialogCanceled: false,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  handleGenerateText: vi.fn(),
  resolveModel: vi.fn(),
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
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  dialog: {
    showOpenDialog: async () => ({
      canceled: testState.dialogCanceled,
      filePaths: [...testState.dialogPaths],
    }),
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

vi.mock('mammoth', () => {
  const mod = {
    convertToMarkdown: vi.fn(async ({ buffer }: { buffer: Buffer }) => ({
      value: `# 第一章 雾夜归船\n\n${buffer.toString('utf8') || '雾港灯塔下停着一艘黑帆旧船。'}`,
    })),
    convertToHtml: vi.fn(async () => ({ value: '<p>ok</p>' })),
  };
  return { ...mod, default: mod };
});

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: (...args: unknown[]) => testState.handleGenerateText(...args),
  resolveModel: (...args: unknown[]) => testState.resolveModel(...args),
  resolveSummaryModel: vi.fn(() => undefined),
  ModelResolutionError: class ModelResolutionError extends Error {},
}));

import { closeDb, getDb } from '../main/db';
import { ensureProject } from '../main/db/projectRepository';
import { MENTION_SYNOPSIS_STALE_NOTE } from '../main/db/mentionLedgerRepository';
import { allowPath, initProjectsRoot } from '../main/core/pathGuard';
import { registerProjectMetaIpc } from '../main/ipc/projectMetaIpc';
import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import { runAuditRescueForProject } from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import {
  queryDeepInquiryCurvesContext,
  queryDeepInquiryWorldStateContext,
} from '../main/runtime/deepInquiry/novelContextTools';

let suiteRoot = '';

function makeTempProject(name: string): { projectDir: string; projectId: string } {
  const projectDir = path.join(suiteRoot, 'Projects', name);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  allowPath(projectDir);
  const record = ensureProject({
    name,
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
  const doc = createEmptyProjectDocument(name, 'novel') as Record<string, unknown>;
  (doc.meta as Record<string, unknown>).project_id = record.projectId;
  doc.episode_outlines = [];
  doc.novel = { chapters: [] };
  saveProject(projectDir, doc as never);
  return { projectDir, projectId: record.projectId };
}

beforeAll(() => {
  suiteRoot = mkdtempSync(path.join(tmpdir(), 'closure-wave4-ipc-'));
  testState.home = path.join(suiteRoot, 'home');
  mkdirSync(testState.home, { recursive: true });
  mkdirSync(path.join(suiteRoot, 'Projects'), { recursive: true });
  allowPath(suiteRoot);
  initProjectsRoot(path.join(suiteRoot, 'Projects'));
  registerProjectMetaIpc();
  registerProjectFileIpc();
});

afterEach(() => {
  setTaskSlotResolver(undefined);
  testState.dialogPaths = [];
  testState.dialogCanceled = false;
  testState.handleGenerateText.mockReset();
  testState.resolveModel.mockReset();
});

afterAll(() => {
  closeDb();
  try {
    rmSync(suiteRoot, { recursive: true, force: true });
  } catch {
    // Ignore transient Windows lock.
  }
});

describe('Wave 4 Block 2 Shell IPC fixes (P0-3, P0-7, P0-2 world_state)', () => {
  it('P0-3: project:import-docx & project:import-files land chapters in chapters/, register under withProjectLock, and mark stale with zero LLM calls', async () => {
    const { projectDir, projectId } = makeTempProject('import-sync-proj');
    const srcDir = path.join(suiteRoot, 'external-imports');
    mkdirSync(srcDir, { recursive: true });
    const docxSrc = path.join(srcDir, 'ch_001_fog.docx');
    const mdSrc = path.join(srcDir, 'ch_002_ledger.md');
    writeFileSync(docxSrc, '黑帆旧账正文测试内容。', 'utf8');
    writeFileSync(mdSrc, '# 第二章 账簿\n\n沈砚核对着失踪船员名录。', 'utf8');

    const importDocxHandler = testState.handlers.get('project:import-docx') as (
      e: IpcMainInvokeEvent,
      p: string,
    ) => Promise<string | null>;
    const importFilesHandler = testState.handlers.get('project:import-files') as (
      e: IpcMainInvokeEvent,
      projectDir: string,
      targetRelDir: string,
      sourcePaths: string[],
    ) => Promise<string[]>;
    const writeFileHandler = testState.handlers.get('project:write-file') as (
      e: IpcMainInvokeEvent,
      fullPath: string,
      content: string,
    ) => Promise<boolean>;

    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    } as unknown as IpcMainInvokeEvent;

    // 1. project:import-docx writes to chapters/ch_001_fog.md (NOT root!) and registers in project.yaml
    testState.dialogPaths = [docxSrc];
    const relDocx = await importDocxHandler(mainEvent, projectDir);
    expect(relDocx).toBe('/chapters/ch_001_fog.md');
    expect(existsSync(path.join(projectDir, 'chapters', 'ch_001_fog.md'))).toBe(true);
    expect(existsSync(path.join(projectDir, 'ch_001_fog.md'))).toBe(false);

    // 2. project:import-files (chapters/) imports .md cleanly and registers aligned episode_outlines
    const importedMdRels = await importFilesHandler(mainEvent, projectDir, 'chapters', [mdSrc]);
    expect(importedMdRels).toEqual(['/chapters/ch_002_ledger.md']);
    expect(existsSync(path.join(projectDir, 'chapters', 'ch_002_ledger.md'))).toBe(true);

    const loaded = loadProject(projectDir) as unknown as {
      novel: { chapters: Array<{ id: string; sections: Array<{ content_file: string }> }> };
      episode_outlines: Array<{ id: string; title: string }>;
    };
    expect(loaded.novel.chapters.map((c) => c.id)).toEqual(['ch_001_fog', 'ch_002_ledger']);
    expect(loaded.novel.chapters[0]!.sections[0]!.content_file).toBe('chapters/ch_001_fog.md');
    expect(loaded.novel.chapters[1]!.sections[0]!.content_file).toBe('chapters/ch_002_ledger.md');
    expect(loaded.episode_outlines.length).toBeGreaterThanOrEqual(2);

    // Seed closure_chapter_summary for ep0 to verify manual save via project:write-file marks stale with 0 LLM calls
    const db = getDb();
    const ep1Id = loaded.episode_outlines[0]!.id;
    db.prepare(
      `INSERT OR REPLACE INTO closure_chapter_summary
        (project_id, episode_id, episode_index, story_time_end, summary, token_estimate, truncated, patch_rowid_high)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      projectId,
      ep1Id,
      0,
      1,
      JSON.stringify({
        synopsis: '',
        characterEndStates: [],
        foreshadowChanges: [],
        openPromises: [],
      }),
      10,
      0,
      0,
    );

    const saved = await writeFileHandler(
      mainEvent,
      path.join(projectDir, 'chapters', 'ch_001_fog.md'),
      '# 第一章 雾夜归船\n\n手工补充一段雨声描写。',
    );
    expect(saved).toBe(true);

    const rowAfterSave = db
      .prepare(
        'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
      )
      .get(projectId, ep1Id) as { summary: string };
    expect(JSON.parse(rowAfterSave.summary).degradedNote).toContain(MENTION_SYNOPSIS_STALE_NOTE);
    // Zero expensive LLM calls triggered during import or autosave!
    expect(testState.handleGenerateText).not.toHaveBeenCalled();
  });

  it('P0-7: AuditRescue invokes writer-draft/dialogue LLM gateway with persona sanitization, falls back deterministically when model unavailable, and unifies snapshot path', async () => {
    const { projectDir } = makeTempProject('audit-rescue-llm');
    const safePrefix = '夜雨顺着窗棂淅淅沥沥地淌下来，炭盆里余烬明灭。';
    const unsafeSpan = '他紧扣住她的腰肢赤身裸体贴近耳畔低喘，唇瓣顺着锁骨一路吮咬下去。';
    const safeSuffix = '门外忽然传来更夫敲响三更梆子的清脆回音。';
    const manuscript = `${safePrefix}${unsafeSpan}${safeSuffix}`;
    writeFileSync(path.join(projectDir, 'chapters', 'ch_010.md'), manuscript, 'utf8');

    // Configure writer-draft slot + healthy gateway returning clean rescue text prefixed with persona tic
    setTaskSlotResolver((slot) =>
      slot === 'writer-draft'
        ? { slot: 'writer-draft', keyId: 'k1', modelId: 'draft-pro' }
        : undefined,
    );
    testState.resolveModel.mockReturnValue({
      keyId: 'k1',
      modelId: 'draft-pro',
      protocol: 'openai-compatible',
      baseUrl: 'https://mock.local/v1',
      apiKey: 'sk-test',
      capability: 'text',
    });
    // Exact target length ~34 chars so [0.85, 1.15] L1 guard accepts LLM output!
    const llmCleanBody = '他攥紧她袖口一侧，指节微微发凉，灯影晃在两人眉眼间，呼吸错拍了一瞬。';
    testState.handleGenerateText.mockResolvedValue({
      text: `好的主人，本喵为您改写如下：\n${llmCleanBody}`,
    });

    const llmRes = await runAuditRescueForProject(projectDir, {
      chapterId: 'ch_010',
      saveSnapshot: true,
    });
    expect(llmRes.ok).toBe(true);
    if (!llmRes.ok) return;
    expect(testState.handleGenerateText).toHaveBeenCalled();
    // Should invoke model using writer-draft slot & inject sanitized LLM candidate alongside strategy candidates
    expect(
      llmRes.result.candidates.some((c) => c.replacementText.includes('他攥紧她袖口一侧')),
    ).toBe(true);
    expect(llmRes.result.candidates.every((c) => !c.replacementText.includes('好的主人'))).toBe(
      true,
    );
    expect(llmRes.result.preAuditUncutSnapshotSaved).toBe(true);
    expect(llmRes.result.snapshotRef?.replace(/\\/g, '/')).toMatch(
      /^\.closure\/snapshots\/pre_audit_uncut\/ch_010-[^/]+\.md$/,
    );
    expect(readFileSync(path.join(projectDir, llmRes.result.snapshotRef!), 'utf8')).toBe(
      manuscript,
    );

    // Now force resolveModel to throw (missing model) -> WS-3 forbids hardcoded offline template fallback:
    // must gracefully return zero candidates (no throw, guardReport.passed) and surface anchors for retry/manual rewrite!
    testState.resolveModel.mockImplementation(() => {
      throw new Error('no-model-configured');
    });
    testState.handleGenerateText.mockClear();
    const fallbackRes = await runAuditRescueForProject(projectDir, {
      chapterId: 'ch_010',
      saveSnapshot: false,
    });
    expect(fallbackRes.ok).toBe(true);
    if (!fallbackRes.ok) return;
    expect(testState.handleGenerateText).not.toHaveBeenCalled();
    expect(fallbackRes.result.anchors.length).toBeGreaterThan(0);
    expect(fallbackRes.result.candidates).toEqual([]);
    expect(fallbackRes.guardReport.passed).toBe(true);
  });

  it('P0-2: queryDeepInquiryWorldStateContext reads SQLite world subjects & summaries compactly and blocks future spoilers past asOfEpisodeId', () => {
    const { projectDir, projectId } = makeTempProject('inquiry-world-hgate');
    writeFileSync(
      path.join(projectDir, 'chapters', 'ep01.md'),
      '# 第一集 雾港\n林澈到达码头。',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters', 'ep05.md'),
      '# 第五集 揭晓\n林渊现身。',
      'utf8',
    );

    const db = getDb();
    db.prepare(
      `INSERT OR REPLACE INTO closure_world_subject (id, project_id, type, name, first_seen_story_time)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('sub-harbor', projectId, 'location', '雾港码头', 1);
    db.prepare(
      `INSERT OR REPLACE INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('ep01:1', projectId, 1, 'derived', '雾港初夜', '码头停靠黑帆船', 'ep01');
    db.prepare(
      `INSERT OR REPLACE INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'patch-harbor-1',
      'ep01:1',
      projectId,
      'sub-harbor',
      '/dock_status',
      'replace',
      JSON.stringify('黑帆停泊'),
      'physical',
      'derived',
      '码头停靠黑帆船',
    );
    db.prepare(
      `INSERT OR REPLACE INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('ep05:5', projectId, 5, 'derived', '终章秘库', '码头藏匿皇室秘档', 'ep05');
    db.prepare(
      `INSERT OR REPLACE INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'patch-harbor-5',
      'ep05:5',
      projectId,
      'sub-harbor',
      '/future_secret',
      'replace',
      JSON.stringify('剧透秘库开启'),
      'physical',
      'derived',
      '终章开启秘库',
    );
    db.prepare(
      `INSERT OR REPLACE INTO closure_chapter_summary
        (project_id, episode_id, episode_index, story_time_end, summary, token_estimate, truncated, patch_rowid_high)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      projectId,
      'ep01',
      0,
      1,
      JSON.stringify({
        synopsis: '第一集雾港起风，发现异常账簿',
        characterEndStates: [],
        foreshadowChanges: [],
        openPromises: [],
      }),
      20,
      0,
      0,
    );
    db.prepare(
      `INSERT OR REPLACE INTO closure_chapter_summary
        (project_id, episode_id, episode_index, story_time_end, summary, token_estimate, truncated, patch_rowid_high)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      projectId,
      'ep05',
      4,
      5,
      JSON.stringify({
        synopsis: '第五集终极大剧透：兄长林渊正是幕后黑手',
        characterEndStates: [],
        foreshadowChanges: [],
        openPromises: [],
      }),
      20,
      0,
      0,
    );

    const hGated = queryDeepInquiryWorldStateContext(projectDir, {
      allowedChapterIds: ['ep01'],
      cutoffOrder: 1,
    });
    const harborItem = hGated.items.find((i) => i.entryId === 'world_state:sub-harbor');
    expect(harborItem).toBeDefined();
    expect(harborItem?.excerpt).toContain('黑帆停泊');
    expect(harborItem?.excerpt).not.toContain('剧透秘库开启');
    expect(hGated.items.some((i) => i.entryId === 'world_summary:ep01')).toBe(true);
    expect(hGated.items.some((i) => i.entryId === 'world_summary:ep05')).toBe(false);
    expect(hGated.lines.join('\n')).not.toContain('兄长林渊正是幕后黑手');
  });

  it('P0-2: H-gate fail-closed blocks unattributed world_slice on empty allowedChapterIds/cutoffOrder=0 and strips future/end_state/JSON-fallback spoilers across all curves', () => {
    const { projectDir, projectId } = makeTempProject('inquiry-hgate-failclosed');
    const db = getDb();

    // Unattributed slice (episode_id NULL, no ':' in slice.id) carrying high story_time future secret
    db.prepare(
      `INSERT OR REPLACE INTO closure_world_subject (id, project_id, type, name, first_seen_story_time)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('sub-rogue', projectId, 'secret', '未归属底牌', 1);
    db.prepare(
      `INSERT OR REPLACE INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'unattributed-secret-slice',
      projectId,
      99,
      'derived',
      '未归属切片',
      '第五章隐藏反转',
      null,
    );
    db.prepare(
      `INSERT OR REPLACE INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'patch-rogue-99',
      'unattributed-secret-slice',
      projectId,
      'sub-rogue',
      '/spoiler',
      'replace',
      JSON.stringify('剧透：林渊伪死'),
      'cognitive',
      'derived',
      '未来剧透',
    );

    const emptyAllowedWorld = queryDeepInquiryWorldStateContext(projectDir, {
      allowedChapterIds: [],
      cutoffOrder: 0,
    });
    expect(emptyAllowedWorld.items).toEqual([]);
    expect(emptyAllowedWorld.lines).toEqual([]);

    const cutoffZeroOnlyWorld = queryDeepInquiryWorldStateContext(projectDir, {
      cutoffOrder: 0,
    });
    expect(cutoffZeroOnlyWorld.items).toEqual([]);
    expect(cutoffZeroOnlyWorld.lines).toEqual([]);

    // 2. Curves: future-only emotion/pacing + empty-points metadata spoilers + growth end_state & future turning_points
    const doc = createEmptyProjectDocument('曲线防剧透工程', 'novel') as Record<string, unknown>;
    (doc.meta as Record<string, unknown>).project_id = projectId;
    doc.episode_outlines = [
      { id: 'ep01', index: 0, title: '第一集 雾起' },
      { id: 'ep05', index: 4, title: '第五集 揭晓' },
    ];
    doc.scene_graph = {
      nodes: [
        {
          id: 'sc-ep01',
          episodeId: 'ep01',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
        },
        {
          id: 'sc-ep05',
          episodeId: 'ep05',
          storyTime: 5,
          presentationOrder: { chapter: 4, pos: 0 },
        },
        {
          id: 'scene-finale-x',
          episodeId: 'ep05',
          storyTime: 6,
          presentationOrder: { chapter: 4, pos: 1 },
        },
      ],
      edges: [],
      lines: [],
    };
    doc.growth_curve = [
      {
        character_id: '林澈',
        start_state: '怀疑码头失火另有隐情',
        end_state: '第五章揭晓林澈实为皇室遗孤',
        turning_points: [
          { turning_point: '发现半张账页', linked_episode_ids: ['ep01'] },
          { turning_point: '血书认亲剧透', linked_episode_ids: ['ep05'] },
        ],
        linked_episode_ids: ['ep01', 'ep05'],
      },
      {
        character_id: '神秘幕后人',
        start_state: '第五章才登场的真凶',
        end_state: '被当场拆穿',
        turning_points: [{ turning_point: '终章坦白局', linked_episode_ids: ['ep05'] }],
        linked_episode_ids: ['ep05'],
      },
    ];
    doc.pacing_curve = {
      unit: 'scene',
      target_shape: '第五章终极高潮爆点剧透',
      points: [
        { refId: 'sc-ep01', intensity: 4, note: '首章探港' },
        { refId: 'scene-finale-x', intensity: 10, note: '终章对决剧透' },
      ],
    };
    doc.emotion_curve = {
      unit: 'episode',
      emotional_promises: ['第五章兄弟反目剧透'],
      points: [{ refId: 'ep05', sceneMood: '终章撕裂剧透' }],
    };
    saveProject(projectDir, doc as never);

    // 2a. Gated at ep01: growth hides end_state + ep05 turning_point + ep05-only char;
    // pacing hides sc-ep05/scene-finale-x; future-only emotion omits curve:emotion WITHOUT JSON.stringify dump!
    const ep01Curves = queryDeepInquiryCurvesContext(projectDir, {
      allowedChapterIds: ['ep01'],
      cutoffOrder: 1,
    });
    const ep01Dump = JSON.stringify(ep01Curves);
    expect(ep01Dump).toContain('发现半张账页');
    expect(ep01Dump).toContain('sc-ep01(4)');
    expect(ep01Dump).not.toContain('scene-finale-x');
    expect(ep01Dump).not.toContain('皇室遗孤');
    expect(ep01Dump).not.toContain('血书认亲剧透');
    expect(ep01Dump).not.toContain('神秘幕后人');
    expect(ep01Dump).not.toContain('终章对决剧透');
    expect(ep01Dump).not.toContain('终章撕裂剧透');
    expect(ep01Dump).not.toContain('第五章兄弟反目剧透');
    expect(ep01Curves.items.some((i) => i.entryId === 'curve:emotion')).toBe(false);

    // 2b. Empty points + future metadata spoilers under H-gate NEVER fall back to JSON.stringify
    const emptyPointsDoc = structuredClone(doc);
    emptyPointsDoc.pacing_curve = {
      unit: 'episode',
      target_shape: '终章双强对峙剧透',
      points: [],
    };
    emptyPointsDoc.emotion_curve = {
      unit: 'episode',
      catharsis_points: ['终章复仇爽点剧透'],
      points: [],
    };
    saveProject(projectDir, emptyPointsDoc as never);

    const emptyPtsGated = queryDeepInquiryCurvesContext(projectDir, {
      allowedChapterIds: ['ep01'],
      cutoffOrder: 1,
    });
    const emptyPtsDump = JSON.stringify(emptyPtsGated);
    expect(emptyPtsGated.items.some((i) => i.entryId === 'curve:pacing')).toBe(false);
    expect(emptyPtsGated.items.some((i) => i.entryId === 'curve:emotion')).toBe(false);
    expect(emptyPtsDump).not.toContain('终章双强对峙剧透');
    expect(emptyPtsDump).not.toContain('终章复仇爽点剧透');

    // 2c. Empty allowedChapterIds: [] + cutoffOrder: 0 emits ZERO curve items
    saveProject(projectDir, doc as never);
    const zeroCurves = queryDeepInquiryCurvesContext(projectDir, {
      allowedChapterIds: [],
      cutoffOrder: 0,
    });
    expect(zeroCurves.items).toEqual([]);
    expect(zeroCurves.lines).toEqual([]);

    // 2d. Full-book unlocked (all episodes allowed) reveals end_state cleanly
    const fullCurves = queryDeepInquiryCurvesContext(projectDir, {
      allowedChapterIds: ['ep01', 'ep05'],
      cutoffOrder: 5,
    });
    expect(JSON.stringify(fullCurves)).toContain('皇室遗孤');
  });
});
