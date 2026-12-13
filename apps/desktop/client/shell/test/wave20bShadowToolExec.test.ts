import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { sendMock, mockUserDataRef } = vi.hoisted(() => ({
  sendMock: vi.fn(),
  mockUserDataRef: { current: '' },
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? mockUserDataRef.current : os.tmpdir()),
    isPackaged: false,
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: sendMock },
      },
    ],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn(), once: vi.fn(), removeHandler: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));

import {
  BRANCH_JOURNAL_FILENAME,
  WORKSPACE_DIRECTORY_NAME,
  projectDocumentSchema,
} from '@closure/shared-contracts';
import { withProjectLock } from '../main/fs/projectWriteLock';
import { allowWritableProjectRoot, revokeWritableProjectRoot } from '../main/ipc/pathGuard';
import {
  executeShadowBranchToolCall,
  isShadowWorkspacePath,
} from '../main/ipc/shadowToolExecution';
import { resolveProjectEffectiveRatingTrack } from '../main/ipc/showcaseExecutionPolicy';
import { handleToolExecute, listRegisteredTools } from '../main/ipc/toolExecution';
import { notifyUI, subscribeToolEventsInternal } from '../main/ipc/toolNotify';
import {
  cleanupShadowBranchWorkspace,
  createShadowBranchWorkspace,
  readBranchJournal,
  type ShadowWorkspaceRegistration,
} from '../main/runtime/deepInquiry/branchShadowWorkspace';
import {
  HINDSIGHT_GLOBAL_DB_FILENAME,
  HINDSIGHT_PROJECT_DB_FILENAME,
} from '../main/runtime/hindsight/schema';
import {
  acquireProjectHindsightDbForRead,
  closeAllHindsightDbs,
} from '../main/runtime/hindsight/store';
import { withWorkbenchWriteGuard } from '../main/runtime/piDurable/workbenchWriteGuard';
import { loadProject, saveProject } from '../main/sync';

function createTempProject(rootDir: string, name: string): string {
  const projectDir = path.join(rootDir, name);
  mkdirSync(path.join(projectDir, 'materials'), { recursive: true });
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(projectDir, 'materials', 'ref.md'),
    '# Reference Material\nRead-only canon.\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-0001.md'),
    '# Chapter 1\nOriginal manuscript.\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: 'public_serialized' }, null, 2),
    'utf8',
  );
  const nowIso = new Date().toISOString();
  const doc = projectDocumentSchema.parse({
    meta: {
      id: 'proj-w20b-test',
      name: 'Wave 20B Test Book',
      type: 'novel',
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    },
    outline_v2: {
      main_goal: 'Initial goal',
      central_conflict: 'Initial conflict',
      phases: [{ id: 'phase-1', title: 'Phase 1', summary: 'Opening', estimated_episodes: 3 }],
    },
    novel: { chapters: [{ id: 'ch-0001', title: 'Chapter 1', sort_order: 1 }] },
    storyboard: { shots: [] },
  });
  saveProject(projectDir, doc);
  return projectDir;
}

describe('Wave 20B Lane 1: Shadow-Scoped Tool Execution & Isolation', () => {
  let tmpRoot = '';
  let userDataDir = '';
  let mainProjectPath = '';
  let shadowReg: ShadowWorkspaceRegistration;

  beforeAll(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w20b-shadow-'));
    userDataDir = path.join(tmpRoot, 'userData');
    mkdirSync(userDataDir, { recursive: true });
    mockUserDataRef.current = userDataDir;

    mainProjectPath = createTempProject(tmpRoot, 'main-project');
    allowWritableProjectRoot(tmpRoot);

    shadowReg = await createShadowBranchWorkspace({
      mainProjectPath,
      parentProjectId: '10042',
      runId: 'run-w20b-001',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
  });

  afterAll(async () => {
    try {
      closeAllHindsightDbs();
      if (shadowReg) {
        await cleanupShadowBranchWorkspace({
          mainProjectPath,
          runId: shadowReg.runId,
          shadowWorkspacePath: shadowReg.shadowWorkspacePath,
        });
      }
    } finally {
      revokeWritableProjectRoot(tmpRoot);
      try {
        rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  beforeEach(() => {
    sendMock.mockClear();
  });

  it('rejects all forbidden shadow tools Fail-Closed before touching disk', async () => {
    const forbidden = [
      'write_chapter',
      'chapter_write',
      'start_batch',
      'draw_variants',
      'deep_inquiry_start',
      'author_profile_update',
      'ask_author',
      'save_craft_doc',
      'deep_inquiry_merge',
      'deep_inquiry_discard_branch',
      'accept_chapter_candidate',
      'sync_chapter_state',
      'review_existing_chapter',
      'review_episode_batch',
      'materialize_chapter_summary',
      'record_episode_mentions',
      'degrade_episode_mentions',
      'record_arc_audit',
      'card_schema_update',
      'browser_navigate',
      'browser_click',
    ];
    for (const toolName of forbidden) {
      const res = await executeShadowBranchToolCall({
        shadowWorkspacePath: shadowReg.shadowWorkspacePath,
        toolName,
        args: { chapterId: 'ch-0001', content: 'illegal' },
      });
      expect(res.ok).toBe(false);
      expect(res.blockedReason).toBe('shadow-tool-forbidden');
    }
    expect(readFileSync(path.join(mainProjectPath, 'chapters', 'ch-0001.md'), 'utf8')).toContain(
      'Original manuscript',
    );
  });

  it('rejects unregistered directories, main project dir, forged shadowContext, and 00000 showcase sandbox', async () => {
    expect(isShadowWorkspacePath(shadowReg.shadowWorkspacePath)).toBe(true);
    expect(isShadowWorkspacePath(mainProjectPath)).toBe(false);

    const onMain = await executeShadowBranchToolCall({
      shadowWorkspacePath: mainProjectPath,
      toolName: 'write_file',
      args: { filePath: 'research/nope.md', content: 'blocked' },
    });
    expect(onMain.ok).toBe(false);
    expect(onMain.blockedReason).toBe('shadow-workspace-unregistered');

    const unregisteredDir = path.join(tmpRoot, 'unregistered-dir');
    mkdirSync(unregisteredDir, { recursive: true });
    const onUnregistered = await executeShadowBranchToolCall({
      shadowWorkspacePath: unregisteredDir,
      toolName: 'write_file',
      args: { filePath: 'research/nope.md', content: 'blocked' },
    });
    expect(onUnregistered.ok).toBe(false);
    expect(onUnregistered.blockedReason).toBe('shadow-workspace-unregistered');

    // Forged shadowContext escalating track to `adult_only` MUST fail closed in toolExecution.
    await expect(
      handleToolExecute({
        toolId: 'write_file',
        params: { filePath: 'research/forged.md', content: 'forged' },
        projectDir: shadowReg.shadowWorkspacePath,
        sessionId: 'shadow:forged',
        abort: new AbortController().signal,
        shadowContext: { ...shadowReg, effectiveRatingTrack: 'adult_only' },
      }),
    ).rejects.toThrow('shadow-context-unverified');

    // 00000 showcase sandbox MUST be rejected at workspace creation and Leader merge/discard dispatch.
    await expect(
      createShadowBranchWorkspace({
        mainProjectPath,
        parentProjectId: '00000',
        runId: 'run-showcase-blocked',
        effectiveRatingTrack: 'all_ages',
        userDataDir,
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');

    const showcaseDir = path.join(tmpRoot, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(showcaseDir, { recursive: true });
    await expect(
      handleToolExecute({
        toolId: 'deep_inquiry_merge',
        params: { runId: 'run-1' },
        projectDir: showcaseDir,
        sessionId: 'sess-1',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');
  });

  it('blocks write_file on materials/, chapters/, internal/.env, and R18 paths on all_ages; allows research/note.md', async () => {
    const blockedTargets = [
      {
        filePath: 'materials/ref.md',
        content: 'overwrite',
        expectedReason: 'shadow-write-materials-readonly',
      },
      {
        filePath: 'chapters/ch-0001.md',
        content: 'overwrite',
        expectedReason: 'shadow-write-chapters-forbidden',
      },
      {
        filePath: '.git/HEAD',
        content: 'corrupt',
        expectedReason: 'shadow-write-internal-forbidden',
      },
      {
        filePath: '.closure/evil.txt',
        content: 'corrupt',
        expectedReason: 'shadow-write-internal-forbidden',
      },
      {
        filePath: '.orison/evil.txt',
        content: 'corrupt',
        expectedReason: 'shadow-write-internal-forbidden',
      },
      {
        filePath: '.env.local',
        content: 'API_KEY=123',
        expectedReason: 'shadow-write-env-forbidden',
      },
      {
        filePath: BRANCH_JOURNAL_FILENAME,
        content: '{"ops":[]}',
        expectedReason: 'shadow-write-internal-forbidden',
      },
      {
        filePath: 'settings/writing-rules.json',
        content: '{"bookDistributionProfile":"adult_native_r18"}',
        expectedReason: 'shadow-write-managed-doc-forbidden',
      },
      {
        filePath: 'settings/chapter-rule-overrides.json',
        content: '{}',
        expectedReason: 'shadow-write-managed-doc-forbidden',
      },
      {
        filePath: 'settings/leader-persona.json',
        content: '{}',
        expectedReason: 'shadow-write-managed-doc-forbidden',
      },
      {
        filePath: 'maps/atlas.json',
        content: '{}',
        expectedReason: 'shadow-write-managed-doc-forbidden',
      },
      {
        filePath: 'settings/r18/secret.md',
        content: 'hidden',
        expectedReason: 'shadow-dual-track-denied',
      },
      {
        filePath: 'research/nsfw-leak.md',
        content: '---\nrating_scope: adult_only\n---\nR18 text',
        expectedReason: 'shadow-dual-track-denied',
      },
    ];

    for (const tc of blockedTargets) {
      const res = await executeShadowBranchToolCall({
        shadowWorkspacePath: shadowReg.shadowWorkspacePath,
        toolName: 'write_file',
        args: { filePath: tc.filePath, content: tc.content },
      });
      expect(res.ok, `expected blocked for ${tc.filePath}`).toBe(false);
      expect(res.blockedReason).toBe(tc.expectedReason);
    }

    expect(readFileSync(path.join(mainProjectPath, 'materials', 'ref.md'), 'utf8')).toContain(
      'Read-only canon',
    );

    const allowed = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'write_file',
      args: { filePath: 'research/note.md', content: '# Shadow Research Note\nClue A -> Clue B\n' },
    });
    expect(allowed.ok).toBe(true);
    expect(
      readFileSync(path.join(shadowReg.shadowWorkspacePath, 'research', 'note.md'), 'utf8'),
    ).toContain('Clue A -> Clue B');
    expect(existsSync(path.join(mainProjectPath, 'research', 'note.md'))).toBe(false);

    // Shadow read_file works without PiDurable nativeTurnReference.
    const readBack = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'read_file',
      args: { filePath: 'research/note.md' },
    });
    expect(readBack.ok).toBe(true);
    expect(readBack.output).toContain('Clue A -> Clue B');
  });

  it('allows outline_update on shadow project.yaml without PiDurable main lease while keeping main untouched', async () => {
    const failingMainQualify = async () => {
      throw new Error('main-workbench-lease-must-not-be-invoked-for-shadow');
    };
    const res = await withWorkbenchWriteGuard(mainProjectPath, failingMainQualify, () =>
      executeShadowBranchToolCall({
        shadowWorkspacePath: shadowReg.shadowWorkspacePath,
        toolName: 'outline_update',
        args: {
          actions: [
            {
              op: 'add_phase',
              phase: {
                id: 'phase-shadow-2',
                title: 'Shadow Phase 2',
                summary: 'Branch twist',
                estimated_episodes: 4,
              },
            },
          ],
        },
      }),
    );
    expect(res.ok).toBe(true);

    const shadowDoc = loadProject(shadowReg.shadowWorkspacePath);
    const mainDoc = loadProject(mainProjectPath);
    expect(shadowDoc?.outline_v2?.phases.some((p) => p.id === 'phase-shadow-2')).toBe(true);
    expect(mainDoc?.outline_v2?.phases.some((p) => p.id === 'phase-shadow-2')).toBe(false);

    // Direct withProjectLock on shadow dir succeeds without triggering mainPiDurable guard.
    const lockedResult = await withWorkbenchWriteGuard(mainProjectPath, failingMainQualify, () =>
      withProjectLock(shadowReg.shadowWorkspacePath, async () => 'shadow-lock-ok'),
    );
    expect(lockedResult).toBe('shadow-lock-ok');
  });

  it('suppresses BOTH renderer webContents.send and internal listeners for shadow paths, but still fires for main paths', () => {
    const internalListener = vi.fn();
    const unsub = subscribeToolEventsInternal(internalListener);
    try {
      notifyUI({ type: 'outline:changed', projectPath: shadowReg.shadowWorkspacePath });
      notifyUI({
        type: 'file:changed',
        projectPath: path.join(shadowReg.shadowWorkspacePath, 'research'),
        path: 'research/note.md',
      });
      expect(sendMock).not.toHaveBeenCalled();
      expect(internalListener).not.toHaveBeenCalled();

      notifyUI({ type: 'outline:changed', projectPath: mainProjectPath });
      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(sendMock).toHaveBeenCalledWith('tool:event', {
        type: 'outline:changed',
        projectPath: mainProjectPath,
      });
      expect(internalListener).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }
  });

  it('mirrors SQLite world_table_define & record_author_opinion (global->proposal, project->shadow DB + journal)', async () => {
    // 1. world_table_define -> mirrored to `.closure-branch-journal.json` with ratingTrack
    const tableRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'world_table_define',
      args: {
        tableId: 'cultivation_realm',
        name: '境界体系表',
        category: 'attribute_sheet',
        mode: 'singleton_kv',
        columns: [
          { key: 'realm', label: '境界', type: 'text' },
          { key: 'power', label: '战力值', type: 'number' },
        ],
        rows: [{ rowKey: 'row-1', values: { realm: '炼气期', power: 100 } }],
      },
    });
    expect(tableRes.ok).toBe(true);
    expect(tableRes.journaledOpId).toBeTruthy();

    // 2. record_author_opinion (scope: 'global') -> NEVER writes `<userData>/author-hindsight.sqlite`; queues `global_proposal_note`
    const globalRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'record_author_opinion',
      args: {
        action: 'retain',
        scope: 'global',
        domain: 'prose_style',
        content: '对话节奏保持利落，少用冗长旁白。',
      },
    });
    expect(globalRes.ok).toBe(true);
    expect(globalRes.journaledOpId).toBeTruthy();
    expect(globalRes.output).toContain('提案');
    expect(existsSync(path.join(userDataDir, HINDSIGHT_GLOBAL_DB_FILENAME))).toBe(false);

    // 3. record_author_opinion (scope: 'project') -> writes shadow `.closure/hindsight.sqlite` AND mirrors `hindsight_retain_project`
    const projRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'record_author_opinion',
      args: {
        action: 'retain',
        scope: 'project',
        domain: 'character_voice',
        content: '主角在紧要关头说话总是短促果断。',
      },
    });
    expect(projRes.ok).toBe(true);
    expect(projRes.journaledOpId).toBeTruthy();

    expect(
      existsSync(
        path.join(
          shadowReg.shadowWorkspacePath,
          WORKSPACE_DIRECTORY_NAME,
          HINDSIGHT_PROJECT_DB_FILENAME,
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(mainProjectPath, WORKSPACE_DIRECTORY_NAME, HINDSIGHT_PROJECT_DB_FILENAME),
      ),
    ).toBe(false);

    const reader = acquireProjectHindsightDbForRead(shadowReg.shadowWorkspacePath);
    expect(reader).not.toBeNull();
    try {
      const countRow = reader!.db.prepare('SELECT COUNT(*) AS cnt FROM hs_memory_units').get() as {
        cnt: number;
      };
      expect(countRow.cnt).toBeGreaterThanOrEqual(1);
    } finally {
      reader!.dispose();
    }

    // 4. screenwriting_blueprint_commit -> splits project vs global craftPreferences cleanly
    const bpRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'screenwriting_blueprint_commit',
      args: {
        conception: { coreSellingPoint: '影子分支验证核心卖点' },
        craftPreferences: [
          { scope: 'project', domain: 'narrative_craft', content: '每章结尾保留悬念钩子。' },
          { scope: 'global', domain: 'character_voice', content: '全书通用对话简洁不水字数。' },
        ],
      },
    });
    expect(bpRes.ok).toBe(true);
    expect(bpRes.output).toContain('提案');
    expect(existsSync(path.join(userDataDir, HINDSIGHT_GLOBAL_DB_FILENAME))).toBe(false);
    expect(loadProject(shadowReg.shadowWorkspacePath)?.creative_brief?.core_selling_point).toBe(
      '影子分支验证核心卖点',
    );
    expect(loadProject(mainProjectPath)?.creative_brief?.core_selling_point).toBeUndefined();

    // 5. world_table_mutate (dryRun does NOT journal; real call journals) + feedback_ledger_write
    const dryMut = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'world_table_mutate',
      args: {
        tableId: 'cultivation_realm',
        dryRun: true,
        op: { op: 'add', rowKey: 'row-1', column: 'power', amount: 50 },
      },
    });
    expect(dryMut.ok).toBe(true);
    expect(dryMut.journaledOpId).toBeUndefined();

    const realMut = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'world_table_mutate',
      args: {
        tableId: 'cultivation_realm',
        storyTime: 1,
        op: { op: 'add', rowKey: 'row-1', column: 'power', amount: 50 },
      },
    });
    expect(realMut.ok).toBe(true);
    expect(realMut.journaledOpId).toBeTruthy();

    // 6. Adult opinion on `all_ages` shadow MUST be blocked.
    const adultRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'record_author_opinion',
      args: {
        action: 'retain',
        scope: 'project',
        domain: 'prose_style',
        ratingScope: 'adult_only',
        content: '成人向限制级偏好测试',
      },
    });
    expect(adultRes.ok).toBe(false);
    expect(adultRes.blockedReason).toBe('shadow-dual-track-denied');

    // 7. Verify `.closure-branch-journal.json` contains all 6 mirrored ops with `all_ages` track.
    expect(existsSync(path.join(shadowReg.shadowWorkspacePath, BRANCH_JOURNAL_FILENAME))).toBe(
      true,
    );
    const journal = await readBranchJournal(shadowReg.shadowWorkspacePath);
    expect(journal).not.toBeNull();
    expect(journal!.ops.map((o) => o.kind)).toEqual([
      'world_table_define',
      'global_proposal_note',
      'hindsight_retain_project',
      'hindsight_retain_project',
      'global_proposal_note',
      'world_table_mutate',
    ]);
    for (const op of journal!.ops) {
      expect(op.ratingTrack).toBe('all_ages');
    }

    // 8. Verify Leader dispatch tools are registered.
    const registered = listRegisteredTools();
    expect(registered).toContain('deep_inquiry_merge');
    expect(registered).toContain('deep_inquiry_discard_branch');
  });

  it('executes unified read facades, materials/ read-only mount, query_world_tables, and atlas_operation/atlas_edit in shadow', async () => {
    // 1. Unified read facades (P0 #1): inspect_plot, search_craft, recall_story(materials)
    const plotRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'inspect_plot',
      args: { mode: 'outline' },
    });
    expect(plotRes.ok).toBe(true);
    expect(plotRes.output).toContain('Shadow Phase 2');

    const craftRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'search_craft',
      args: { mode: 'catalog' },
    });
    expect(craftRes.ok).toBe(true);
    expect(craftRes.output.length).toBeGreaterThan(0);

    const matFacadeRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'recall_story',
      args: { mode: 'materials' },
    });
    expect(matFacadeRes.ok).toBe(true);
    expect(matFacadeRes.output).toContain('ref.md');

    // 2. Read-only materials/ mount via read_file & parse_document (P0 #2)
    const matReadRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'read_file',
      args: { filePath: 'materials/ref.md' },
    });
    expect(matReadRes.ok).toBe(true);
    expect(matReadRes.output).toContain('Read-only canon');

    const matParseRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'parse_document',
      args: { filePath: 'materials/ref.md' },
    });
    expect(matParseRes.ok).toBe(true);
    expect(matParseRes.output).toContain('Read-only canon');

    // 3. query_world_tables succeeds without read-context-t-unknown or not-registered (P1 #7a)
    const wtQuery = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'query_world_tables',
      args: {},
    });
    expect(wtQuery.ok).toBe(true);
    expect(wtQuery.blockedReason).toBeUndefined();

    // 4. atlas_operation(bootstrap_workspace) + atlas_edit(design_revision) write shadow maps/atlas.json only (P1 #7b)
    const bootRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'atlas_operation',
      args: { action: 'bootstrap_workspace', title: 'Shadow Atlas' },
    });
    expect(bootRes.ok).toBe(true);
    const shadowAtlasPath = path.join(shadowReg.shadowWorkspacePath, 'maps', 'atlas.json');
    expect(existsSync(shadowAtlasPath)).toBe(true);
    expect(existsSync(path.join(mainProjectPath, 'maps', 'atlas.json'))).toBe(false);

    const bootDoc = JSON.parse(readFileSync(shadowAtlasPath, 'utf8')) as {
      revision: number;
      domains: Record<string, { domainId: string }>;
      frames: Record<string, { frameId: string }>;
    };
    const domainId = Object.keys(bootDoc.domains)[0]!;
    const frameId = Object.keys(bootDoc.frames)[0]!;
    const editRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'atlas_edit',
      args: {
        intent: 'design_revision',
        baseRevision: bootDoc.revision,
        preconditions: [{ collection: 'objects', id: 'obj_citadel', version: null }],
        deltas: [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj_citadel',
            value: {
              objectId: 'obj_citadel',
              version: 1,
              kind: 'settlement',
              title: '铁钟要塞',
              domainId,
              frameId,
              geometry: { type: 'point', point: { x: 100, y: 200 } },
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
        ],
      },
    });
    expect(editRes.ok, editRes.output).toBe(true);
    const updatedAtlas = JSON.parse(readFileSync(shadowAtlasPath, 'utf8')) as {
      revision: number;
      objects: Record<string, { title: string }>;
    };
    expect(updatedAtlas.revision).toBe(bootDoc.revision + 1);
    expect(updatedAtlas.objects.obj_citadel?.title).toBe('铁钟要塞');
    expect(existsSync(path.join(mainProjectPath, 'maps', 'atlas.json'))).toBe(false);
  });

  it('isolates Hindsight retract/promote_scope, clamps configure_writing_style_and_rules, rating track, and outline_v2.locked', async () => {
    // 1. P0 #3: retract & promote_scope NEVER create or mutate <userData>/author-hindsight.sqlite
    const globalDbPath = path.join(userDataDir, HINDSIGHT_GLOBAL_DB_FILENAME);
    const reader = acquireProjectHindsightDbForRead(shadowReg.shadowWorkspacePath);
    expect(reader).not.toBeNull();
    let localUnitId = '';
    try {
      const row = reader!.db
        .prepare('SELECT unit_id FROM hs_memory_units WHERE status = ? LIMIT 1')
        .get('active') as { unit_id: string } | undefined;
      localUnitId = row?.unit_id ?? '';
    } finally {
      reader!.dispose();
    }
    expect(localUnitId).toBeTruthy();

    const localPromote = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'record_author_opinion',
      args: {
        action: 'promote_scope',
        unitId: localUnitId,
        targetScope: 'chapter',
        chapterId: 'ch-0001',
      },
    });
    expect(localPromote.ok).toBe(true);
    expect(existsSync(globalDbPath)).toBe(false);

    const localRetract = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'record_author_opinion',
      args: { action: 'retract', unitId: localUnitId, reason: 'shadow branch local test' },
    });
    expect(localRetract.ok).toBe(true);
    expect(existsSync(globalDbPath)).toBe(false);

    const missingRetract = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'record_author_opinion',
      args: { action: 'retract', unitId: 'global-only-unit-id' },
    });
    expect(missingRetract.ok).toBe(false);
    expect(missingRetract.blockedReason).toBe('shadow-global-hindsight-forbidden');
    expect(existsSync(globalDbPath)).toBe(false);

    // 2. P0 #5: configure_writing_style_and_rules blocks saveAsPreset, bookDistributionProfile/projectContentMode, and adultIntimacy
    const presetBlocked = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'configure_writing_style_and_rules',
      args: { saveAsPreset: { presetId: 'p-leak', name: 'Global Leak' } },
    });
    expect(presetBlocked.ok).toBe(false);
    expect(presetBlocked.blockedReason).toBe('shadow-global-preset-forbidden');

    const profileBlocked = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'configure_writing_style_and_rules',
      args: { bookDistributionProfile: 'dual_track_hybrid' },
    });
    expect(profileBlocked.ok).toBe(false);
    expect(profileBlocked.blockedReason).toBe('shadow-content-mode-forbidden');

    const modeBlocked = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'configure_writing_style_and_rules',
      args: { projectContentMode: 'r18' },
    });
    expect(modeBlocked.ok).toBe(false);
    expect(modeBlocked.blockedReason).toBe('shadow-content-mode-forbidden');

    const nlBlocked = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'configure_writing_style_and_rules',
      args: { instruction: '切换为纯R18模式' },
    });
    expect(nlBlocked.ok).toBe(false);
    expect(nlBlocked.blockedReason).toBe('shadow-content-mode-forbidden');

    const adultStyleBlocked = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'configure_writing_style_and_rules',
      args: { adultIntimacy: { dictionTier: 'direct_candid' } },
    });
    expect(adultStyleBlocked.ok).toBe(false);
    expect(adultStyleBlocked.blockedReason).toBe('shadow-dual-track-denied');

    // 3. P1 #7d: all_ages shadow on an adult_native_r18 main project MUST NEVER escalate resolveProjectEffectiveRatingTrack
    const r18MainPath = createTempProject(tmpRoot, 'r18-main-project');
    writeFileSync(
      path.join(r18MainPath, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }, null, 2),
      'utf8',
    );
    const r18Shadow = await createShadowBranchWorkspace({
      mainProjectPath: r18MainPath,
      parentProjectId: '10099',
      runId: 'run-r18-clamped',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    try {
      expect(resolveProjectEffectiveRatingTrack(r18MainPath).allowAdult).toBe(true);
      const clampedDecision = resolveProjectEffectiveRatingTrack(r18Shadow.shadowWorkspacePath);
      expect(clampedDecision.allowAdult).toBe(false);
      expect(clampedDecision.track).toBe('all_ages');
    } finally {
      await cleanupShadowBranchWorkspace({
        mainProjectPath: r18MainPath,
        runId: r18Shadow.runId,
        shadowWorkspacePath: r18Shadow.shadowWorkspacePath,
      });
    }

    // 4. P2 #11: field_metadata.outline.locked = true blocks outline_update in shadow
    const shadowDoc = loadProject(shadowReg.shadowWorkspacePath)!;
    const lockedDoc = projectDocumentSchema.parse({
      ...shadowDoc,
      field_metadata: {
        ...(shadowDoc.field_metadata ?? {}),
        outline: {
          ...(shadowDoc.field_metadata?.outline ?? { source: 'user', version: 1 }),
          locked: true,
        },
      },
    });
    saveProject(shadowReg.shadowWorkspacePath, lockedDoc);
    const lockedRes = await executeShadowBranchToolCall({
      shadowWorkspacePath: shadowReg.shadowWorkspacePath,
      toolName: 'outline_update',
      args: {
        actions: [
          {
            op: 'add_phase',
            phase: {
              id: 'phase-locked-fail',
              title: 'Locked',
              summary: 'Should fail',
              estimated_episodes: 2,
            },
          },
        ],
      },
    });
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.blockedReason).toBe('field-locked:outline');
  });
});
