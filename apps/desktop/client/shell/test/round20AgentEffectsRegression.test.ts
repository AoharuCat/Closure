import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyTool, SHELL_EFFECT_EVIDENCE_ADAPTER } from '@closure/desktop-agent';
import {
  buildNativeReadContext,
  workbenchTargetSchema,
  type NativeDialoguePorts,
  type NativeReadContext,
  type WorkbenchEffect,
} from '@closure/shared-contracts';

const mockState = vi.hoisted(() => ({
  ports: {} as Partial<NativeDialoguePorts>,
  homeDir: '',
  sessionOverride: undefined as
    | { id: string; projectPath: string; permissionMode: string; behaviorMode: string }
    | undefined,
  kernelOverride: undefined as unknown,
  assertedEffects: [] as Array<{ toolId: string; targets: WorkbenchEffect['targets'] }>,
  preparedEffects: [] as Array<{ toolId: string }>,
  readContextQueries: [] as Array<{ sessionId: string; originalRequestId: string }>,
}));

vi.mock('electron', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const p = await import('node:path');
  const fallbackDir = fs.mkdtempSync(p.join(os.tmpdir(), 'closure-r20-electron-'));
  return {
    app: {
      getPath: () => mockState.homeDir || fallbackDir,
      isPackaged: false,
    },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    shell: { trashItem: vi.fn(async () => undefined) },
  };
});

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const original = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...original,
    getAgentSession: (id: string) =>
      mockState.sessionOverride && mockState.sessionOverride.id === id
        ? mockState.sessionOverride
        : original.getAgentSession(id),
  };
});

vi.mock('../main/runtime/cocreationKernelService', async (importOriginal) => {
  const original = await importOriginal<typeof import('../main/runtime/cocreationKernelService')>();
  return {
    ...original,
    getSharedCocreationKernelService: () =>
      (mockState.kernelOverride as ReturnType<typeof original.getSharedCocreationKernelService>) ??
      original.getSharedCocreationKernelService(),
  };
});

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...original,
    nativeDialoguePorts: new Proxy({} as NativeDialoguePorts, {
      get: (_target, key) => mockState.ports[key as keyof NativeDialoguePorts],
    }),
    prepareNativeDocSummaryContextForProject: vi.fn(async () => undefined),
  };
});

vi.mock('../main/db/closureCraftIndexer', () => ({
  reindexCraftDoc: vi.fn(async () => undefined),
}));

vi.mock('../main/ipc/milestoneCheckpointService', () => ({
  createMilestoneCheckpoint: vi.fn(async (input: { label: string }) => ({
    ok: true,
    committed: true,
    skipped: false,
    oid: 'abcdef1234567890abcdef1234567890abcdef12',
    message: input.label,
    stagedFilesCount: 2,
  })),
}));

vi.mock('../main/ipc/closureChainIpc', async (importOriginal) => {
  const original = await importOriginal<typeof import('../main/ipc/closureChainIpc')>();
  return {
    ...original,
    executeSyncChapterStateForTool: vi.fn(async (input: { chapterId?: string }) => ({
      ok: true,
      chapterId: input.chapterId ?? 'ch-1',
      episodeId: 'ep-1',
      result: {
        stats: {
          worldWrites: 1,
          worldPatches: 2,
          promiseActions: 0,
          arcBeats: 0,
          driftWarnings: 0,
        },
      },
    })),
  };
});

import { workbenchEffectTargets } from '../main/core/workbenchEffects';
import { handleToolExecute, listRegisteredTools } from '../main/ipc/toolExecution';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { closeDb, getDb } from '../main/db';
import { ensureProject } from '../main/db/projectRepository';
import { _setCraftKbUserDirForTest } from '../main/db/craftKbPaths';

const SAMPLE_TURN_REF = {
  sessionId: 'sess-r20',
  originalRequestId: 'req-r20-001',
  toolOccurrence: {
    kind: 'live-tool' as const,
    sourceMessageId: 'msg-r20',
    callIndex: 0,
    callId: 'call-r20',
    toolName: 'r20_tool',
  },
};

function makeAuthorReadContext(projectDir: string, workId: string): NativeReadContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'target-chapter', pov: 'author', storyTime: 10 },
    projectPath: projectDir,
    workId,
    sessionId: 'sess-r20',
    originalRequestId: 'req-r20-001',
    targetEpisodeId: 'ep-1',
    episodeOutlines: [{ id: 'ep-1', index: 1 }],
    novelChapters: [{ id: 'ch-1', sort_order: 0 }],
    characterCardIds: ['char-1'],
    characterSubjects: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'm-r20' },
    hash: (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!built.ok) throw new Error(`buildNativeReadContext failed: ${built.reason}`);
  return built.context;
}

describe('Round 20: Agent write/dual-mode workbench effects, effectApplied receipts, amend_world_state & narrativeRead', () => {
  let rootDir: string;
  let projectDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(tmpdir(), 'closure-r20-effects-'));
    mockState.homeDir = path.join(rootDir, 'home');
    mkdirSync(mockState.homeDir, { recursive: true });
    const craftUserDir = path.join(rootDir, 'craft-kb-user');
    mkdirSync(craftUserDir, { recursive: true });
    _setCraftKbUserDirForTest(craftUserDir);

    projectDir = path.join(rootDir, 'proj');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-1.md'),
      '# 第一章\n\n艾莉娜走进祭坛。',
      'utf-8',
    );

    const doc = createEmptyProjectDocument('Round20Book', 'novel');
    doc.episode_outlines = [{ id: 'ep-1', index: 1, title: '第一章' } as never];
    doc.asset_cards = [
      {
        id: 'char-1',
        type: 'character',
        name: '艾莉娜',
        summary: '主角',
      } as never,
    ];
    doc.novel = {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sort_order: 0,
          sections: [{ id: 's-1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
        },
      ],
    } as never;
    saveProject(projectDir, doc);

    allowPath(rootDir);
    closeDb();
    getDb();
    ensureProject({
      name: 'Round20Book',
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    });

    mockState.kernelOverride = undefined;
    mockState.assertedEffects = [];
    mockState.preparedEffects = [];
    mockState.readContextQueries = [];
    mockState.ports = {
      assertNativeWorkbenchEffect: vi.fn(async (input) => {
        mockState.assertedEffects.push({
          toolId: input.effect.toolId,
          targets: input.effect.targets,
        });
      }),
      prepareNativeWorkbenchEffect: vi.fn(async (input) => {
        mockState.preparedEffects.push({ toolId: input.effect.toolId });
      }),
      readNativeReadContext: vi.fn(async (input) => {
        mockState.readContextQueries.push({
          sessionId: input.sessionId,
          originalRequestId: input.originalRequestId,
        });
        return {
          status: 'qualified' as const,
          context: makeAuthorReadContext(projectDir, doc.meta.id),
        };
      }),
    };

    mockState.sessionOverride = {
      id: 'sess-r20',
      projectPath: projectDir,
      permissionMode: 'execution',
      behaviorMode: 'normal',
    };
  });

  afterEach(() => {
    vi.clearAllMocks();
    mockState.kernelOverride = undefined;
    mockState.sessionOverride = undefined;
    _setCraftKbUserDirForTest(null);
    revokePath(rootDir);
    try {
      closeDb();
    } catch {
      // ignore
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('workbenchEffectTargets 覆盖全部 0.5.0 写/双态工具且无任何已注册写工具落入 workbench-effect-target-unregistered', () => {
    const sampleParams: Record<string, Record<string, unknown>> = {
      world_table_define: { schema: { tableId: 'cultivation_panel' } },
      world_table_mutate: {
        tableId: 'cultivation_panel',
        op: { op: 'add', rowKey: 'default', column: 'gold', amount: 1 },
      },
      card_schema_update: { actions: [] },
      git_create_checkpoint: { label: 'milestone-1' },
      safe_entity_rename: { action: 'execute', entityId: 'char-1' },
      draw_variants: {
        action: 'commit',
        chapterId: 'ch-1.md',
        drawSessionId: 'ds-1',
        winnerVariantId: 'v1',
      },
      save_craft_doc: { craft_type: 'scene', title: '战斗节奏笔记', content: 'body' },
      build_world_snapshot: { projection: 'state' },
      amend_world_state: {
        slice: { id: 'ep1:5', storyTime: 5, title: '城北遭遇战' },
        patches: [],
        subjects: [],
      },
      media_transcribe: { materialId: 'mat-1' },
      video_fetch_evidence: { url: 'https://example.com/v' },
      genre_contract_update: { genre_tags: ['fantasy'] },
      record_arc_audit: {
        auditKind: 'closure',
        result: {
          arcRef: 'arc-1',
          arcKind: 'volume',
          span: { fromEpisodeIndex: 1, toEpisodeIndex: 1 },
        },
      },
      dismiss_stale_fields: { fields: ['outline'] },
      write_file: { filePath: 'notes/a.md' },
      chapter_write: { chapterId: 'ch-1' },
      rewrite_passage: { chapterId: 'ch-1' },
      setting_md_update: { settingId: 'magic', actions: [{ op: 'update_meta', tags: ['magic'] }] },
      run_audit_rescue: { chapterId: 'ch-1', applyToChapter: true },
      story_sync_apply: { patches: [{ field: 'outline' }] },
      deep_inquiry_start: { title: '北境星髓推演', rootQuestion: '如何收束北境暗线？' },
      deep_inquiry_apply: { runId: 'run-1' },
      deep_inquiry_merge: { runId: 'run-1' },
      deep_inquiry_discard_branch: { runId: 'run-1' },
      write_world_events: {
        slice: { id: 'ep-1:1', episodeId: 'ep-1', storyTime: 1, title: 't' },
        patches: [],
        subjects: [],
      },
      materialize_chapter_summary: { episodeId: 'ep-1' },
      record_episode_mentions: { episodeId: 'ep-1' },
      degrade_episode_mentions: { episodeId: 'ep-1' },
      feedback_ledger_write: { episodeId: 'ep-1' },
    };

    expect(workbenchEffectTargets('world_table_define', { tableId: 'flat_tbl' })).toEqual([
      { domain: 'derived', id: 'world-table:flat_tbl' },
    ]);
    expect(workbenchEffectTargets('world_table_mutate', { tableId: 'cultivation_panel' })).toEqual([
      { domain: 'derived', id: 'world-table:cultivation_panel' },
    ]);
    expect(workbenchEffectTargets('card_schema_update', { actions: [] })).toEqual([
      { domain: 'file', id: '.closure/setting/card-schema.yaml' },
    ]);
    expect(workbenchEffectTargets('git_create_checkpoint', { label: 'cp' })).toEqual([
      { domain: 'git', id: 'project' },
    ]);
    expect(
      workbenchEffectTargets('safe_entity_rename', { action: 'execute', entityId: 'char-1' }),
    ).toEqual([{ domain: 'derived', id: 'entity-rename:char-1' }]);
    expect(
      workbenchEffectTargets('safe_entity_rename', { action: 'undo', patchId: 'patch-9' }),
    ).toEqual([{ domain: 'derived', id: 'entity-rename-undo:patch-9' }]);
    expect(workbenchEffectTargets('draw_variants', { action: 'draw' })).toEqual([
      { domain: 'derived', id: 'draw-variants:session' },
    ]);
    expect(
      workbenchEffectTargets('draw_variants', {
        action: 'commit',
        chapterId: 'ch-1.md',
        drawSessionId: 'ds-1',
      }),
    ).toEqual([{ domain: 'chapter', id: 'ch-1' }]);
    expect(workbenchEffectTargets('save_craft_doc', { title: '节奏技巧' })).toEqual([
      { domain: 'profile', id: 'craft-kb:节奏技巧' },
    ]);
    expect(workbenchEffectTargets('build_world_snapshot', { projection: 'cognition' })).toEqual([
      { domain: 'derived', id: 'world-snapshot:cognition' },
    ]);
    expect(
      workbenchEffectTargets('amend_world_state', {
        slice: { id: 'ep1:5', storyTime: 5, title: '城北遭遇战' },
        patches: [],
        subjects: [],
      }),
    ).toEqual([{ domain: 'derived', id: 'amendment:ep1:5' }]);

    const nonMutatingTools = new Set([
      'propose_git_restore',
      'propose_safe_delete',
      'propose_chapter_rollback',
      'delete_impact_preview',
      'card_schema_read',
      'query_world_tables',
      'chapter_archive_read',
      'world_sim_read',
      'project_structured_read',
      'craft_catalog_read',
      'craft_doc_read',
      'review_existing_chapter',
    ]);
    const derivedWrites = new Set([
      'materialize_chapter_summary',
      'build_world_snapshot',
      'record_arc_audit',
      'feedback_ledger_write',
    ]);

    for (const toolId of listRegisteredTools()) {
      if (nonMutatingTools.has(toolId)) continue;
      if (classifyTool(toolId) === 'read' && !derivedWrites.has(toolId)) continue;
      const targets = workbenchEffectTargets(toolId, sampleParams[toolId] ?? {}, projectDir);
      expect(targets.length, `tool ${toolId} must produce at least one target`).toBeGreaterThan(0);
      for (const target of targets) {
        expect(
          () => workbenchTargetSchema.parse(target),
          `invalid target for ${toolId}`,
        ).not.toThrow();
      }
    }
  });

  it('双态工具只读动作（preview / inspect / dryRun / readOnly）豁免 mutating 写门禁', async () => {
    const abort = new AbortController().signal;

    // 1. world_table_mutate dryRun: true (no nativeTurnReference -> would throw if mutating)
    const dryRes = await handleToolExecute({
      toolId: 'world_table_mutate',
      params: {
        tableId: 'missing-table',
        op: { op: 'add', rowKey: 'default', column: 'gold', amount: 1 },
        dryRun: true,
      },
      projectDir,
      sessionId: 'sess-r20',
      abort,
    });
    expect(dryRes.effectEvidence).toBeUndefined();
    expect(mockState.assertedEffects).toHaveLength(0);

    // 2. safe_entity_rename action: 'preview'
    const previewRes = await handleToolExecute({
      toolId: 'safe_entity_rename',
      params: { action: 'preview', kind: 'character', entityId: 'char-1', newName: '艾莉娅' },
      projectDir,
      sessionId: 'sess-r20',
      abort,
    });
    expect(previewRes.metadata?.ok, previewRes.output).toBe(true);
    expect(previewRes.effectEvidence).toBeUndefined();
    expect(mockState.assertedEffects).toHaveLength(0);

    // 3. draw_variants action: 'inspect'
    const inspectRes = await handleToolExecute({
      toolId: 'draw_variants',
      params: { action: 'inspect', drawSessionId: 'non-existent' },
      projectDir,
      sessionId: 'sess-r20',
      abort,
    });
    expect(inspectRes.metadata?.reason).toBe('draw-session-not-found');
    expect(inspectRes.effectEvidence).toBeUndefined();
    expect(mockState.assertedEffects).toHaveLength(0);

    // 4. build_world_snapshot readOnly: true
    const snapRes = await handleToolExecute({
      toolId: 'build_world_snapshot',
      params: { projection: 'state', readOnly: true },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(snapRes.effectEvidence).toBeUndefined();
    expect(mockState.assertedEffects).toHaveLength(0);
  });

  it('handleToolExecute 端到端穿过 workbenchEffects 并返回顶层 effectApplied 证据（world_table / amend_world_state / git_create_checkpoint / save_craft_doc / cocreation / sync_chapter_state）', async () => {
    const abort = new AbortController().signal;

    // 1. world_table_define
    const defineRes = await handleToolExecute({
      toolId: 'world_table_define',
      params: {
        schema: {
          tableId: 'r20_panel',
          schemaVersion: 1,
          name: '测试面板',
          category: 'system_panel',
          mode: 'singleton_kv',
          columns: [{ key: 'gold', label: '金币', type: 'currency', min: 0 }],
        },
        rows: [{ rowKey: 'default', values: { gold: 100 } }],
      },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(defineRes.metadata?.ok, defineRes.output).toBe(true);
    expect(defineRes.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'worldCustomTablesRepository:upsertCustomWorldTable',
    });
    expect(defineRes.metadata).not.toHaveProperty('effectEvidence');

    // 2. world_table_mutate (commit)
    const mutateRes = await handleToolExecute({
      toolId: 'world_table_mutate',
      params: {
        tableId: 'r20_panel',
        op: { op: 'add', rowKey: 'default', column: 'gold', amount: 25 },
        storyTime: 1,
      },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(mutateRes.metadata?.ok, mutateRes.output).toBe(true);
    expect(mutateRes.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'worldCustomTablesRepository:mutateCustomWorldTable',
    });
    expect(mutateRes.metadata).not.toHaveProperty('effectEvidence');

    // 3. amend_world_state WITH nativeTurnReference -> passes & returns top-level effectEvidence
    const amendRes = await handleToolExecute({
      toolId: 'amend_world_state',
      params: {
        slice: { id: 'ep1:5', storyTime: 5, title: '城北遭遇战' },
        patches: [{ subjectId: 'erina', path: '/hp', op: 'replace', value: 50, axis: 'physical' }],
        subjects: [],
      },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(amendRes.metadata?.ok, amendRes.output).toBe(true);
    expect(amendRes.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'amend_world_state:world-transaction',
    });

    // 3b. amend_world_state WITHOUT nativeTurnReference.toolOccurrence -> STILL fails closed
    await expect(
      handleToolExecute({
        toolId: 'amend_world_state',
        params: {
          slice: { id: 'ep1:5', storyTime: 5, title: '城北遭遇战' },
          patches: [],
          subjects: [],
        },
        projectDir,
        sessionId: 'sess-r20',
        abort,
      }),
    ).rejects.toThrow('workbench-effect-native-operation-required');

    // 4. git_create_checkpoint
    const gitRes = await handleToolExecute({
      toolId: 'git_create_checkpoint',
      params: { label: 'R20 检查点' },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(gitRes.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'git_create_checkpoint',
    });

    // 5. save_craft_doc
    const craftRes = await handleToolExecute({
      toolId: 'save_craft_doc',
      params: { craft_type: 'scene', title: 'R20 技法笔记', content: '细节描写要克制。' },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(craftRes.metadata?.ok, craftRes.output).toBe(true);
    expect(craftRes.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'save_craft_doc',
    });

    // 6. safe_entity_rename (execute & undo) + draw_variants (draw & commit)
    mockState.kernelOverride = {
      executeEntityRename: vi.fn(async () => ({
        changedFiles: 1,
        totalReplacements: 2,
        patchId: 'patch-r20-1',
        baselineHash: 'h1',
        afterHash: 'h2',
      })),
      undoEntityRename: vi.fn(async () => ({ ok: true, restoredFiles: 1 })),
      runDrawVariants: vi.fn(async () => ({
        drawSessionId: 'ds-r20',
        projectPath: projectDir,
        targetChapterId: 'ch-1',
        variants: [{ variantId: 'v1', label: 'A', content: '正文A' }],
      })),
      selectDrawVariant: vi.fn(async () => ({
        ok: true,
        drawSessionId: 'ds-r20',
        winnerVariantId: 'v1',
        targetRelativePath: 'chapters/ch-1.md',
      })),
    };

    const renameExec = await handleToolExecute({
      toolId: 'safe_entity_rename',
      params: {
        action: 'execute',
        kind: 'character',
        entityId: 'char-1',
        newName: '新名',
        expectedBaselineHash: 'a'.repeat(64),
      },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(renameExec.metadata?.ok, renameExec.output).toBe(true);
    expect(renameExec.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'safe_entity_rename:execute',
    });

    const renameUndo = await handleToolExecute({
      toolId: 'safe_entity_rename',
      params: { action: 'undo', patchId: 'patch-r20-1' },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(renameUndo.metadata?.ok, renameUndo.output).toBe(true);
    expect(renameUndo.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'safe_entity_rename:undo',
    });

    const drawRes = await handleToolExecute({
      toolId: 'draw_variants',
      params: {
        action: 'draw',
        chapterId: 'ch-1',
        basePrompt: '写一段雨夜相遇',
        directions: [
          { label: 'A', stylePrompt: '克制' },
          { label: 'B', stylePrompt: '浓烈' },
        ],
      },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(drawRes.metadata?.ok, drawRes.output).toBe(true);
    expect(drawRes.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'draw_variants:draw',
    });

    const commitRes = await handleToolExecute({
      toolId: 'draw_variants',
      params: {
        action: 'commit',
        chapterId: 'ch-1',
        drawSessionId: 'ds-r20',
        winnerVariantId: 'v1',
      },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(commitRes.metadata?.ok, commitRes.output).toBe(true);
    expect(commitRes.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'draw_variants:commit',
    });

    // 7. sync_chapter_state
    const syncRes = await handleToolExecute({
      toolId: 'sync_chapter_state',
      params: { chapterId: 'ch-1' },
      projectDir,
      sessionId: 'sess-r20',
      nativeTurnReference: SAMPLE_TURN_REF,
      abort,
    });
    expect(syncRes.metadata?.ok, syncRes.output).toBe(true);
    expect(syncRes.effectEvidence).toEqual({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'sync_chapter_state',
    });

    expect(mockState.assertedEffects.map((e) => e.toolId)).toEqual(
      expect.arrayContaining([
        'world_table_define',
        'world_table_mutate',
        'amend_world_state',
        'git_create_checkpoint',
        'save_craft_doc',
        'safe_entity_rename',
        'draw_variants',
        'sync_chapter_state',
      ]),
    );
  });

  it('narrativeRead 白名单同步：outline_read / emotion_curve_read / info_release_map_read / feedback_ledger_read / memory_query / growth_curve_read / pacing_curve_read 稳定校验并收到 readContext', async () => {
    const abort = new AbortController().signal;
    const syncedReadTools: Array<{ toolId: string; params: Record<string, unknown> }> = [
      { toolId: 'outline_read', params: {} },
      { toolId: 'emotion_curve_read', params: {} },
      { toolId: 'info_release_map_read', params: {} },
      { toolId: 'feedback_ledger_read', params: { episodeId: 'ep-1' } },
      { toolId: 'memory_query', params: {} },
      { toolId: 'growth_curve_read', params: {} },
      { toolId: 'pacing_curve_read', params: {} },
    ];

    for (const item of syncedReadTools) {
      mockState.readContextQueries = [];
      const res = await handleToolExecute({
        toolId: item.toolId,
        params: item.params,
        projectDir,
        sessionId: 'sess-r20',
        nativeTurnReference: SAMPLE_TURN_REF,
        abort,
      });
      expect(
        mockState.readContextQueries.length,
        `${item.toolId} must acquire and revalidate readContext via narrativeRead`,
      ).toBeGreaterThanOrEqual(2);
      expect(res.metadata?.readContextStatus).not.toBe('unavailable');

      const denied = await handleToolExecute({
        toolId: item.toolId,
        params: item.params,
        projectDir,
        sessionId: 'sess-r20',
        abort,
      });
      expect(
        denied.metadata?.readContextStatus,
        `${item.toolId} without readContext must refuse`,
      ).toBe('unavailable');
    }
  });
});
