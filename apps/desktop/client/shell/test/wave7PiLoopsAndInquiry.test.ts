import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  NativeReadContext,
  PiNativeToolCall,
  PiNativeToolExecutionResult,
  PiNativeToolSpec,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { UNIFIED_RETRIEVAL_TOOL_IDS } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const testConfig: ModelConfig = {
  keys: [
    {
      id: 'k1',
      name: 'Wave7 Synthetic Key',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1/never',
      apiKey: 'synthetic-key-only',
      models: [{ id: 'm1', alias: 'Wave7 Model', capability: 'text', enabled: true }],
    },
  ],
};

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => testConfig,
  readTaskModelSlots: () => undefined,
  readTaskModelPools: () => undefined,
  readUserPreferencesFromDisk: () => ({}),
  _setModelConfigDirForTest: vi.fn(),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: () => ({
    keyId: 'k1',
    modelId: 'm1',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:1/never',
    apiKey: 'synthetic-key-only',
    capability: 'text',
  }),
  handleGenerateText: async (): Promise<never> => {
    throw new Error('wave7 test: unexpected raw handleGenerateText call');
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error('wave7 test: unexpected raw handleGenerateTextStream call');
  },
}));

import {
  MAX_OPERATION_ROLES,
  M2_ADMITTED_READONLY_LOOP_ROLES,
  M2_STRICT_ONESHOT_ROLE_IDS,
  M2_ZERO_TOOL_ISOLATED_ROLE_IDS,
  captureNativeAuthorOperation,
  captureNativeOperation,
  filterBoundedReadonlyTools,
  isAdmittedM2ReadonlyLoopRole,
  isBoundedReadonlyToolId,
  isStrictOneShotRole,
  isZeroToolIsolatedRole,
  readNativeOperationCapture,
  resolveConfiguredRoleSelection,
} from '../main/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
  type GatewayDispatchFn,
} from '../main/runtime/piDurable/modelsGateway';
import { BetterSqliteAdapter } from '../main/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '../main/runtime/piDurable/hostSchema';
import {
  WorkbenchDraftStore,
  deleteWorkbenchDraft,
  summarizeWorkbenchDraftsForRadar,
} from '../main/runtime/piDurable/workbenchDrafts';
import {
  DEEP_INQUIRY_UNIFIED_RETRIEVAL_TOOL_IDS,
  assertDeepInquiryReadonlyToolAllowed,
  assertDeepInquiryReadonlyToolPolicy,
  executeDeepInquiryReadonlyRetrievalTool,
  queryDeepInquiryUnifiedRetrievalBundle,
  queryNovelTemporalContext,
  summarizeDeepInquiryForRadar,
} from '../main/runtime/deepInquiry/novelContextTools';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
} from '../main/runtime/deepInquiry/sqliteStore';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelDriver,
} from '../main/runtime/deepInquiry/modelDriver';
import {
  consultCompletedSisterCard,
  runSisterCardsBatch,
} from '../main/runtime/deepInquiry/sisterNetwork';
import { waitForInquiryRunIdle } from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  promoteReadingNoteToInquiry,
  runDeepReadingAction,
  startDeepReadingSession,
} from '../main/runtime/deepInquiry/readingEngine';
import { sealCardDeliveryOnDisk } from '../main/runtime/deepInquiry/markdownProjector';
import { DynamicRequestLeaseTracker } from '../main/runtime/deepInquiry/modelDriver';
import { allowPath, revokePath } from '../main/core/pathGuard';

const tempDirs: string[] = [];
const openedHosts: ClosureDialogueHost[] = [];
const openedAdapters: BetterSqliteAdapter[] = [];

function makeTempProject(prefix = 'w7-pi-inq-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

function makeToolSpec(id: string): PiNativeToolSpec {
  return {
    id,
    description: `synthetic tool ${id}`,
    parametersJson: {
      type: 'object',
      properties: { query: { type: 'string' } },
    },
  };
}

function makeReadContext(overrides?: Partial<NativeReadContext>): NativeReadContext {
  return {
    version: 1,
    projectPath: '/tmp/w7-rc',
    sessionId: 'sess-w7',
    workId: 'work-w7',
    originalRequestId: 'orig-w7',
    target: {
      episodeId: 'ep02',
      chapterId: 'ep02',
      targetOrdinal: 1,
    },
    presentationOrder: {
      orderedEpisodeIds: ['ep01', 'ep02', 'ep03'],
      witnessSha256: 'a'.repeat(64),
    },
    h: {
      kind: 'chapter-bounded',
      targetOrdinal: 1,
      includeTargetPreEdit: false,
    },
    t: {
      kind: 'ordinal-bound',
      ceiling: 20,
    },
    pov: {
      kind: 'character',
      subjectId: 'char_lin',
      cardId: '林澈',
    },
    provenance: {
      source: 'sdk-nwm-index',
      conversationId: 'conv-1',
      actionEntryId: 'act-1',
    },
    contextSha256: 'b'.repeat(64),
    ...overrides,
  };
}

afterEach(async () => {
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
  await Promise.all(openedHosts.splice(0).map((h) => h.close().catch(() => undefined)));
  await Promise.all(openedAdapters.splice(0).map((a) => a.close().catch(() => undefined)));
});

afterAll(() => {
  for (const dir of tempDirs) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best-effort cleanup on Windows temp files.
    }
  }
});

describe('Wave 7 Batch 2D: M2 piDurable read-only loops & strict isolation', () => {
  it('enforces M2 role admission, strict oneShot exclusion, zero-tool isolation, and 64-role cap', () => {
    for (const role of [
      'multi-review-agent',
      'revision-optimizer-node',
      'brief-reviewer-node',
      'completeness-verify-node',
      'arc-audit',
      'director',
      'ripple-diagnosis',
      'world-amender',
      'atlas-sync-review',
      'atlas-authoring',
      'council-member-agent',
      'chain-council-member',
    ]) {
      expect(M2_ADMITTED_READONLY_LOOP_ROLES).toContain(role);
      expect(isAdmittedM2ReadonlyLoopRole(role)).toBe(true);
    }

    for (const oneShotRole of [
      'world-extract',
      'extraction',
      'story-sync',
      'route-agent',
      'revision-guard',
      'adjudicator',
      'adjudicator-agent',
    ]) {
      expect(M2_STRICT_ONESHOT_ROLE_IDS).toContain(oneShotRole);
      expect(isStrictOneShotRole(oneShotRole)).toBe(true);
      expect(isAdmittedM2ReadonlyLoopRole(oneShotRole)).toBe(false);
    }

    for (const zeroToolRole of ['style-analyzer', 'decon', 'p4Style', 'decon/p4Style']) {
      expect(isZeroToolIsolatedRole(zeroToolRole)).toBe(true);
      expect(isAdmittedM2ReadonlyLoopRole(zeroToolRole)).toBe(false);
    }
    expect(M2_ZERO_TOOL_ISOLATED_ROLE_IDS).toContain('style-analyzer');

    expect(MAX_OPERATION_ROLES).toBe(64);
    expect(() =>
      captureNativeOperation(
        {
          projectPath: 'C:/tmp/w7',
          runPlan: { planId: 'p1' },
          roles: {
            'style-analyzer': {
              slot: 'configured-default',
              permissionMode: 'readonly',
              toolCandidates: [makeToolSpec('recall_story')],
            },
          },
        },
        () => ({ planId: 'p1', ceilingTokens: 100_000 }),
      ),
    ).toThrow('native-operation-zero-tool-role-violation');

    expect(() =>
      captureNativeOperation(
        {
          projectPath: 'C:/tmp/w7',
          runPlan: { planId: 'p1' },
          roles: {
            'decon/p4Style': {
              slot: 'configured-default',
              permissionMode: 'readonly',
              toolCandidates: [makeToolSpec('chapter_read')],
            },
          },
        },
        () => ({ planId: 'p1', ceilingTokens: 100_000 }),
      ),
    ).toThrow('native-operation-zero-tool-role-violation');

    // 64 roles with zero-tool style-analyzer passes cleanly
    const manyRoles: Record<
      string,
      {
        slot: 'configured-default';
        permissionMode: 'readonly';
        toolCandidates?: PiNativeToolSpec[];
      }
    > = {
      'style-analyzer': {
        slot: 'configured-default',
        permissionMode: 'readonly',
        toolCandidates: [],
      },
      'decon/p4Style': {
        slot: 'configured-default',
        permissionMode: 'readonly',
        toolCandidates: [],
      },
      'plan-review': {
        slot: 'configured-default',
        permissionMode: 'readonly',
        toolCandidates: [makeToolSpec('recall_story'), makeToolSpec('chapter_write')],
      },
    };
    for (let i = 0; i < 61; i += 1) {
      manyRoles[`role-${i}`] = { slot: 'configured-default', permissionMode: 'readonly' };
    }
    const token = captureNativeOperation(
      { projectPath: 'C:/tmp/w7', runPlan: { planId: 'p1' }, roles: manyRoles },
      () => ({ planId: 'p1', ceilingTokens: 100_000 }),
    );
    const snap = readNativeOperationCapture(token, 'C:/tmp/w7');
    expect(Object.keys(snap.roles).length).toBeGreaterThanOrEqual(64);

    // Fallback role resolution strips write tools down to bounded read-only subset
    const briefResolved = resolveConfiguredRoleSelection(snap.roles, 'brief-reviewer-node');
    expect(briefResolved?.permissionMode).toBe('readonly');
    expect(briefResolved?.toolCandidates?.map((t) => t.id)).toEqual(['recall_story']);
    expect(resolveConfiguredRoleSelection(snap.roles, 'uncaptured-role')).toBeUndefined();
    expect(
      filterBoundedReadonlyTools([
        makeToolSpec('inspect_world'),
        makeToolSpec('chapter_write'),
      ]).map((t) => t.id),
    ).toEqual(['inspect_world']);
    expect(isBoundedReadonlyToolId('chapter_read')).toBe(true);
    expect(isBoundedReadonlyToolId('chapter_write')).toBe(false);
  });

  it('captureNativeAuthorOperation widens M2 specialists & atlas-sync-review with bounded tools only', () => {
    const token = captureNativeAuthorOperation(
      {
        projectPath: 'C:/tmp/w7-author',
        permissionMode: 'readonly',
        tools: [
          makeToolSpec('diagnose_impacts'),
          makeToolSpec('request_world_amendment'),
          makeToolSpec('dispatch_council_member'),
          makeToolSpec('atlas_sync_review'),
          makeToolSpec('inspect_atlas'),
        ],
        roleToolCandidates: {
          'ripple-diagnosis': [makeToolSpec('inspect_world'), makeToolSpec('chapter_write')],
          'world-amender': [makeToolSpec('inspect_world'), makeToolSpec('amend_world_state')],
          'council-member-agent': [makeToolSpec('recall_story'), makeToolSpec('write_chapter')],
          'atlas-sync-review-agent': [
            makeToolSpec('chapter_read'),
            makeToolSpec('recall_story'),
            makeToolSpec('inspect_atlas'),
          ],
          'atlas-authoring-readonly': [
            makeToolSpec('inspect_atlas'),
            makeToolSpec('atlas_operation'),
          ],
        },
      },
      { planId: 'p-author' },
      () => ({ planId: 'p-author', ceilingTokens: 100_000 }),
    );
    expect(token).toBeDefined();
    const snap = readNativeOperationCapture(token!, 'C:/tmp/w7-author');
    expect(snap.roles['ripple-diagnosis']?.toolCandidates?.map((t) => t.id)).toEqual([
      'inspect_world',
    ]);
    expect(snap.roles['world-amender']?.toolCandidates?.map((t) => t.id)).toEqual([
      'inspect_world',
    ]);
    expect(snap.roles['council-member-agent']?.toolCandidates?.map((t) => t.id)).toEqual([
      'recall_story',
    ]);
    expect(snap.roles['atlas-sync-review-agent']?.toolCandidates?.map((t) => t.id)).toEqual([
      'chapter_read',
      'recall_story',
      'inspect_atlas',
    ]);
    expect(snap.roles['atlas-authoring-readonly']?.toolCandidates?.map((t) => t.id)).toEqual([
      'inspect_atlas',
    ]);
  });

  it('captureNativeAuthorOperation accepts Wave 6 read_chapters for atlas-sync-review-agent while keeping strict readonly monotonicity', () => {
    const token = captureNativeAuthorOperation(
      {
        projectPath: 'C:/tmp/w7-author-wave6',
        permissionMode: 'execution',
        tools: [
          makeToolSpec('recall_story'),
          makeToolSpec('read_chapters'),
          makeToolSpec('inspect_world'),
          makeToolSpec('inspect_plot'),
          makeToolSpec('inspect_atlas'),
          makeToolSpec('search_craft'),
          makeToolSpec('atlas_sync_review'),
        ],
        roleToolCandidates: {
          'atlas-sync-review-agent': [
            makeToolSpec('recall_story'),
            makeToolSpec('read_chapters'),
            makeToolSpec('inspect_world'),
            makeToolSpec('inspect_plot'),
            makeToolSpec('inspect_atlas'),
            makeToolSpec('search_craft'),
            makeToolSpec('query_world_tables'),
            makeToolSpec('card_schema_read'),
          ],
        },
      },
      { planId: 'p-author-w6' },
      () => ({ planId: 'p-author-w6', ceilingTokens: 100_000 }),
    );
    expect(token).toBeDefined();
    const snap = readNativeOperationCapture(token!, 'C:/tmp/w7-author-wave6');
    expect(snap.roles['atlas-sync-review-agent']?.permissionMode).toBe('readonly');
    expect(snap.roles['atlas-sync-review-agent']?.toolCandidates?.map((t) => t.id)).toContain(
      'read_chapters',
    );
    expect(snap.roles['sdk-retrieval:query_relations']?.enabledByTool).toBe('recall_story');

    // Non-readonly tool inside atlas-sync-review-agent candidates must still be hard-rejected.
    expect(() =>
      captureNativeAuthorOperation(
        {
          projectPath: 'C:/tmp/w7-author-wave6-bad-write',
          permissionMode: 'execution',
          tools: [makeToolSpec('read_chapters'), makeToolSpec('atlas_sync_review')],
          roleToolCandidates: {
            'atlas-sync-review-agent': [
              makeToolSpec('read_chapters'),
              makeToolSpec('chapter_write'),
            ],
          },
        },
        { planId: 'p-author-w6-bad' },
        () => ({ planId: 'p-author-w6-bad', ceilingTokens: 100_000 }),
      ),
    ).toThrow('native-atlas-sync-readonly-candidates-required');

    // Missing both read_chapters and chapter_read must still be hard-rejected.
    expect(() =>
      captureNativeAuthorOperation(
        {
          projectPath: 'C:/tmp/w7-author-wave6-no-read',
          permissionMode: 'execution',
          tools: [makeToolSpec('inspect_atlas'), makeToolSpec('atlas_sync_review')],
          roleToolCandidates: {
            'atlas-sync-review-agent': [makeToolSpec('inspect_atlas')],
          },
        },
        { planId: 'p-author-w6-no-read' },
        () => ({ planId: 'p-author-w6-no-read', ceilingTokens: 100_000 }),
      ),
    ).toThrow('native-atlas-sync-readonly-candidates-required');
  });

  it('runNativeChild admits M2 read-only tool loops and rejects oneShot, zero-tool, and write-tool violations', async () => {
    const dir = makeTempProject('w7-child-');
    const executedCalls: PiNativeToolCall[] = [];
    const gatewayDispatch: GatewayDispatchFn = async (
      call: GatewayDispatchCall,
    ): Promise<TextGenerationResponse> => {
      const messages = call.payload.request.messages;
      const hasToolResult = messages.some((m) => m.role === 'tool');
      if (!hasToolResult) {
        return {
          model: call.payload.request.model,
          text: '',
          toolCalls: [
            {
              id: 'call-1',
              name: 'recall_story',
              arguments: JSON.stringify({ query: '雾港' }),
            },
          ],
        };
      }
      return {
        model: call.payload.request.model,
        text: 'M2_LOOP_DONE',
        finishReason: 'stop',
      };
    };

    const host = await openClosureDialogueHost({
      projectPath: dir,
      gateway: createGatewayModels({ gatewayDispatch }),
      resolveExternalModel: () => ({
        keyId: 'k1',
        modelId: 'm1',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1/never',
        apiKey: 'synthetic-key-only',
        capability: 'text',
      }),
    });
    openedHosts.push(host);

    const execTool = async (call: PiNativeToolCall): Promise<PiNativeToolExecutionResult> => {
      executedCalls.push(call);
      return { output: `tool-ok:${call.toolName}` };
    };

    // Strict oneShot role must never enter runNativeChild
    const oneShotRefusal = await host.ports.runNativeChild(
      {
        parentSessionId: 'p1',
        childSessionId: 'child-oneshot',
        projectPath: dir,
        role: 'world-extract',
        systemPrompt: 'sys',
        taskPrompt: 'extract',
        requestId: 'req-oneshot',
        tools: [],
        modelRef: { keyId: 'k1', modelId: 'm1' },
        permissionMode: 'readonly',
        abort: new AbortController().signal,
      },
      execTool,
    );
    expect(oneShotRefusal).toEqual({
      status: 'error',
      error: 'native-child-oneshot-role-required',
    });

    const syncRefusal = await host.ports.runNativeChild(
      {
        parentSessionId: 'p1',
        childSessionId: 'child-sync',
        projectPath: dir,
        role: 'story-sync',
        systemPrompt: 'sys',
        taskPrompt: 'sync',
        requestId: 'req-sync',
        tools: [],
        modelRef: { keyId: 'k1', modelId: 'm1' },
        permissionMode: 'readonly',
        abort: new AbortController().signal,
      },
      execTool,
    );
    expect(syncRefusal).toEqual({ status: 'error', error: 'native-child-oneshot-role-required' });

    // Zero-tool isolated roles must refuse tools
    const styleRefusal = await host.ports.runNativeChild(
      {
        parentSessionId: 'p1',
        childSessionId: 'child-style',
        projectPath: dir,
        role: 'style-analyzer',
        systemPrompt: 'sys',
        taskPrompt: 'analyze',
        requestId: 'req-style',
        tools: [makeToolSpec('recall_story')],
        modelRef: { keyId: 'k1', modelId: 'm1' },
        permissionMode: 'readonly',
        abort: new AbortController().signal,
      },
      execTool,
    );
    expect(styleRefusal).toEqual({
      status: 'error',
      error: 'native-child-zero-tool-role-required',
    });

    // M2 read-only loop role rejects write tools
    const writeRefusal = await host.ports.runNativeChild(
      {
        parentSessionId: 'p1',
        childSessionId: 'child-write-deny',
        projectPath: dir,
        role: 'multi-review-agent',
        systemPrompt: 'sys',
        taskPrompt: 'review',
        requestId: 'req-write-deny',
        tools: [makeToolSpec('chapter_write')],
        modelRef: { keyId: 'k1', modelId: 'm1' },
        permissionMode: 'readonly',
        abort: new AbortController().signal,
      },
      execTool,
    );
    expect(writeRefusal).toEqual({
      status: 'error',
      error: 'native-child-readonly-tool-policy-violation',
    });

    // M2 read-only loop role rejects execution permission mode
    const execModeRefusal = await host.ports.runNativeChild(
      {
        parentSessionId: 'p1',
        childSessionId: 'child-exec-deny',
        projectPath: dir,
        role: 'arc-audit',
        systemPrompt: 'sys',
        taskPrompt: 'audit',
        requestId: 'req-exec-deny',
        tools: [makeToolSpec('chapter_read')],
        modelRef: { keyId: 'k1', modelId: 'm1' },
        permissionMode: 'execution',
        abort: new AbortController().signal,
      },
      execTool,
    );
    expect(execModeRefusal).toEqual({
      status: 'error',
      error: 'native-child-role-permission-exceeded',
    });

    // M2 read-only loop roles (in-chain, specialist, council) complete bounded multi-turn tool loop cleanly
    const m2Success = await host.ports.runNativeChild(
      {
        parentSessionId: 'p1',
        childSessionId: 'child-m2-review',
        projectPath: dir,
        role: 'multi-review-agent',
        systemPrompt: 'review readonly',
        taskPrompt: 'run bounded review loop',
        requestId: 'req-m2-review',
        tools: [makeToolSpec('recall_story'), makeToolSpec('inspect_world')],
        modelRef: { keyId: 'k1', modelId: 'm1' },
        permissionMode: 'readonly',
        abort: new AbortController().signal,
      },
      execTool,
    );
    expect(m2Success.status).toBe('completed');
    if (m2Success.status === 'completed') {
      expect(m2Success.content).toBe('M2_LOOP_DONE');
    }
    expect(executedCalls.map((c) => c.toolName)).toEqual(['recall_story']);
  });
});

describe('Wave 7 Batch 2D: workbenchDrafts delete & radar summary', () => {
  it('deleteWorkbenchDraft removes all versions and summarizeWorkbenchDraftsForRadar returns compact bounded items', async () => {
    const emptyDir = makeTempProject('w7-draft-empty-');
    expect(summarizeWorkbenchDraftsForRadar(emptyDir)).toEqual([]);
    const missingRes = await deleteWorkbenchDraft(emptyDir, 'd-missing');
    expect(missingRes.ok).toBe(true);
    expect(missingRes.deleted).toBe(false);
    expect(missingRes.reason).toBe('missing-store');

    const projectDir = makeTempProject('w7-drafts-');
    const doc = createEmptyProjectDocument('Drafts Radar Project');
    saveProject(projectDir, doc);
    mkdirSync(path.join(projectDir, '.orison', 'runtime'), { recursive: true });
    const dbPath = path.join(projectDir, '.orison', 'runtime', 'pi-durable.sqlite');

    let tick = 1_000;
    const adapter = BetterSqliteAdapter.open(dbPath);
    openedAdapters.push(adapter);
    adapter.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      const store = new WorkbenchDraftStore(doc.meta.id, () => (tick += 100));
      store.write(tx, 'sess-1', {
        expectedVersion: 0,
        draft: {
          id: 'draft-scene-1',
          draftType: 'chapter_prose',
          title: '雾港夜审候选',
          body: '正文草稿一',
          status: 'candidate',
          discussionRefs: [],
          excluded: false,
          deleted: false,
        },
      });
      store.write(tx, 'sess-1', {
        expectedVersion: 1,
        draft: {
          id: 'draft-scene-1',
          draftType: 'chapter_prose',
          title: '雾港夜审候选 v2',
          body: '正文草稿二',
          status: 'confirmed',
          discussionRefs: [],
          excluded: false,
          deleted: false,
        },
      });
      store.write(tx, 'sess-2', {
        expectedVersion: 0,
        draft: {
          id: 'draft-excluded',
          draftType: 'setting_card',
          title: '排除草案',
          body: '排除内容',
          status: 'unverified',
          discussionRefs: [],
          excluded: true,
          deleted: false,
        },
      });
      store.write(tx, 'sess-2', {
        expectedVersion: 0,
        draft: {
          id: 'draft-chapter-2',
          draftType: 'episode_outline',
          title: '第二章修订案',
          body: '修订正文',
          status: 'candidate',
          discussionRefs: [],
          excluded: false,
          deleted: false,
        },
      });
    });
    await adapter.close();

    const defaultRadar = summarizeWorkbenchDraftsForRadar(projectDir, { limit: 10 });
    expect(defaultRadar.map((r) => r.draftId)).toEqual(['draft-chapter-2', 'draft-scene-1']);
    expect(defaultRadar[0]).toMatchObject({
      draftId: 'draft-chapter-2',
      title: '第二章修订案',
      targetKind: 'episode_outline',
      status: 'candidate',
    });
    expect(new Date(defaultRadar[0]!.updatedAt).toISOString()).toBe(defaultRadar[0]!.updatedAt);

    const withExcluded = summarizeWorkbenchDraftsForRadar(projectDir, { includeExcluded: true });
    expect(withExcluded.map((r) => r.draftId)).toContain('draft-excluded');

    const deleted = await deleteWorkbenchDraft(projectDir, 'draft-scene-1');
    expect(deleted).toMatchObject({
      ok: true,
      deleted: true,
      draftId: 'draft-scene-1',
      removedVersions: 2,
      removedTitle: '雾港夜审候选 v2',
      targetKind: 'chapter_prose',
      status: 'confirmed',
    });
    expect(deleted.sessionIds).toEqual(['sess-1']);

    const repeatDelete = await deleteWorkbenchDraft(projectDir, 'draft-scene-1');
    expect(repeatDelete.deleted).toBe(false);
    expect(repeatDelete.reason).toBe('not-found');

    const afterDeleteRadar = summarizeWorkbenchDraftsForRadar(projectDir);
    expect(afterDeleteRadar.map((r) => r.draftId)).toEqual(['draft-chapter-2']);
  });
});

describe('Wave 7 Batch 2D: DeepInquiry UNIFIED_RETRIEVAL, NativeReadContext, adult/dual-track & radar', () => {
  function seedIsolationProject(): string {
    const dir = makeTempProject('w7-inq-iso-');
    const doc = createEmptyProjectDocument('Isolation Novel');
    doc.outline_v2 = {
      main_goal: '主角林澈在雾港追查星髓真相',
      central_conflict: '禁术档案被暗中替换',
    } as typeof doc.outline_v2;
    (doc as unknown as Record<string, unknown>).episode_outlines = [
      { id: 'ep01', index: 1, title: '第一集：初到雾港', summary: '林澈在码头核对货单' },
      { id: 'ep02_side', index: 2, title: '番外二：旧炉锻造', summary: '支线补充' },
      { id: 'ep03', index: 3, title: '第三集：档案疑云', summary: '发现账簿被焚痕迹' },
      {
        id: 'ep04_future',
        index: 4,
        title: '第四集：终局反转',
        summary: '未来剧透：钟楼密道真正开启',
      },
    ];
    saveProject(dir, doc);

    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    mkdirSync(path.join(dir, 'materials'), { recursive: true });

    writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ep01.md'),
      '---\nchapter_kind: mainline\ndistribution_mode: public_platform\ncanon_memory_policy: full_canon_merge\n---\n\n林澈清晨抵达雾港码头，发现旧仓库货单有缺口。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ep02_side.md'),
      '---\nchapter_kind: side_story\ndistribution_mode: internal_unlocked\ncanon_memory_policy: facts_only_sanitized\nsanitized_fact_summary: 番外脱敏事实：两枚徽章实为同一锻造批次。\n---\n\nRESTRICTED_DUAL_TRACK_RAW_BODY 内部解限私密正文不可泄露。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ep03.md'),
      '---\nchapter_kind: mainline\ndistribution_mode: public_platform\ncanon_memory_policy: full_canon_merge\n---\n\n[作者底牌] 兄长其实潜伏在钟楼地下室。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ep04_future.md'),
      '---\nchapter_kind: mainline\ndistribution_mode: public_platform\ncanon_memory_policy: full_canon_merge\n---\n\nFUTURE_SPOILER_EP04 终局密道将在第四集开启。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'chapters', 'ep05_adult.md'),
      '---\nchapter_kind: interlude_bonus\ndistribution_mode: restricted_adult\nrating: r18\n---\n\nADULT_ONLY_SCENE_SECRET 成人受限段落。\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'materials', 'sample.md'),
      '<!-- page: 1 | printed: p.1 -->\n雾港码头历史文献记载旧港钟楼建于前朝。\n',
      'utf8',
    );
    return dir;
  }

  it('rejects write/chapter-chain mutation tools and enforces H-gate, POV, dual-track, and adult isolation across UNIFIED_RETRIEVAL_TOOL_IDS', async () => {
    expect(DEEP_INQUIRY_UNIFIED_RETRIEVAL_TOOL_IDS).toEqual(UNIFIED_RETRIEVAL_TOOL_IDS);

    for (const forbidden of [
      'write_chapter',
      'chapter_write',
      'write_world_events',
      'amend_world_state',
      'story_sync_apply',
      'atlas_operation',
      'run_chapter_chain',
      'dispatch_subagent',
      'deep_inquiry_apply',
    ]) {
      expect(() => assertDeepInquiryReadonlyToolAllowed(forbidden)).toThrow(
        `deep-inquiry-mutation-tool-forbidden:${forbidden}`,
      );
      await expect(
        executeDeepInquiryReadonlyRetrievalTool({
          projectPath: process.cwd(),
          toolId: forbidden,
        }),
      ).rejects.toThrow('deep-inquiry-mutation-tool-forbidden');
    }
    expect(() => assertDeepInquiryReadonlyToolPolicy(['recall_story', 'chapter_write'])).toThrow(
      'deep-inquiry-mutation-tool-forbidden:chapter_write',
    );

    const projectDir = seedIsolationProject();
    // ReadContext locks H strictly BEFORE ep04_future (only ep01..ep03 allowed) and sets character POV
    const rc = makeReadContext({
      projectPath: projectDir,
      target: { episodeId: 'ep04_future', chapterId: 'ep04_future', targetOrdinal: 3 },
      presentationOrder: {
        orderedEpisodeIds: ['ep01', 'ep02_side', 'ep03', 'ep04_future'],
        witnessSha256: 'a'.repeat(64),
      },
      h: { kind: 'chapter-bounded', targetOrdinal: 3, includeTargetPreEdit: false },
      pov: { kind: 'character', subjectId: 'char_lin', cardId: '林澈' },
    });

    const recallRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'recall_story',
      params: { mode: 'search', query: '雾港 密道' },
      readContext: rc,
    });
    expect(recallRes.ok).toBe(true);
    expect(recallRes.output).toContain('ep01');
    expect(recallRes.output).not.toContain('FUTURE_SPOILER_EP04');
    expect(recallRes.output).not.toContain('RESTRICTED_DUAL_TRACK_RAW_BODY');
    expect(recallRes.output).not.toContain('ADULT_ONLY_SCENE_SECRET');
    expect(recallRes.output).not.toContain('潜伏在钟楼地下室');
    expect(recallRes.output).toContain('两枚徽章实为同一锻造批次');
    expect(recallRes.filteredFutureSpoilerCount).toBeGreaterThanOrEqual(1);
    expect(recallRes.readContextApplied.allowAdult).toBe(false);
    expect(recallRes.readContextApplied.dualTrackIsolated).toBe(true);

    // read_chapters blocks future ep04_future, dual-track ep02_side, and adult ep05_adult
    const chaptersRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'read_chapters',
      params: { mode: 'full_text', chapterIds: ['ep01', 'ep02_side', 'ep04_future', 'ep05_adult'] },
      asOfEpisodeId: 'ep03',
      povCharacterId: '林澈',
      allowAdult: false,
    });
    expect(chaptersRes.output).toContain('林澈清晨抵达雾港码头');
    expect(chaptersRes.output).not.toContain('FUTURE_SPOILER_EP04');
    expect(chaptersRes.output).not.toContain('RESTRICTED_DUAL_TRACK_RAW_BODY');
    expect(chaptersRes.output).not.toContain('ADULT_ONLY_SCENE_SECRET');
    expect(chaptersRes.filteredFutureSpoilerCount).toBeGreaterThanOrEqual(1);
    expect(chaptersRes.isolatedDualTrackCount).toBeGreaterThanOrEqual(1);
    expect(chaptersRes.filteredAdultCount).toBeGreaterThanOrEqual(1);

    // inspect_plot enforces H-gate on episode_outlines even when params.authorPlans is requested
    const plotRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_plot',
      params: { mode: 'bundle', authorPlans: true },
      asOfEpisodeId: 'ep03',
    });
    expect(plotRes.output).toContain('ep01');
    expect(plotRes.output).toContain('ep03');
    expect(plotRes.output).not.toContain('钟楼密道真正开启');
    expect(plotRes.filteredFutureSpoilerCount).toBeGreaterThanOrEqual(1);

    // validateReadContext fails closed
    await expect(
      queryNovelTemporalContext({
        projectPath: projectDir,
        query: '雾港',
        readContext: rc,
        validateReadContext: async () => {
          throw new Error('read-context-witness-stale');
        },
      }),
    ).rejects.toThrow('read-context-witness-stale');

    // Bundle spans all 6 UNIFIED_RETRIEVAL_TOOL_IDS cleanly
    const bundle = await queryDeepInquiryUnifiedRetrievalBundle({
      projectPath: projectDir,
      query: '雾港',
      asOfEpisodeId: 'ep03',
      povCharacterId: '林澈',
      readContext: rc,
    });
    expect(bundle.toolIds).toEqual(UNIFIED_RETRIEVAL_TOOL_IDS);
    expect(bundle.formattedMarkdown).not.toContain('FUTURE_SPOILER_EP04');
    expect(bundle.formattedMarkdown).not.toContain('ADULT_ONLY_SCENE_SECRET');

    // Reader POV + t:'unknown' restricts strictly to public_canon and skips unbounded world snapshots
    const readerCtx = makeReadContext({
      projectPath: projectDir,
      target: { episodeId: 'ep04_future', chapterId: 'ep04_future', targetOrdinal: 3 },
      presentationOrder: {
        orderedEpisodeIds: ['ep01', 'ep02_side', 'ep03', 'ep04_future'],
        witnessSha256: 'a'.repeat(64),
      },
      h: {
        kind: 'chapter-bounded',
        targetOrdinal: 3,
        includeTargetPreEdit: false,
        includeTargetPublished: true,
      },
      t: { kind: 'unknown', reason: 'unscheduled' },
      pov: { kind: 'reader' },
      provenance: { source: 'sdk-nwm-index', conversationId: 'conv-1', actionEntryId: 'act-1' },
    });
    const worldUnknownT = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectDir,
      toolId: 'inspect_world',
      params: { mode: 'bundle' },
      readContext: readerCtx,
    });
    expect(worldUnknownT.readContextApplied.restrictToPublicCanonOnly).toBe(true);
    expect(worldUnknownT.metadata.skipUnboundedWorldSnapshot).toBe(true);
  });

  it('wires bounded UNIFIED_RETRIEVAL tools & NativeReadContext into sisterNetwork and readingEngine, and summarizes radar safely', async () => {
    const emptyDir = makeTempProject('w7-radar-empty-');
    expect(summarizeDeepInquiryForRadar(emptyDir)).toEqual({
      hasStore: false,
      totalRuns: 0,
      activeRuns: [],
      completedRuns: [],
      pendingDecisions: [],
      keyAppliedInsights: [],
      activeReadingSessions: [],
    });
    expect(hasInquiryDbOnDisk(emptyDir)).toBe(false);

    const projectDir = seedIsolationProject();
    const capturedPrompts: string[] = [];
    const driver: InquiryModelDriver = {
      supportsVisionForRole: () => false,
      async complete(req) {
        capturedPrompts.push(req.userPrompt);
        return {
          text: '已依据只读检索与双页标锚点完成推演。\n```json\n{"summary":"核实货单缺口","citations":[{"docId":"sample","quote":"旧港钟楼建于前朝","claimedPage":1}]}\n```',
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          modelLabel: 'k1:m1',
          supportsVision: false,
        };
      },
    };
    setDeepInquiryModelDriverForTests(driver);

    const store = getDeepInquiryStore(projectDir);
    const now = Date.now();
    store.insertRun({
      summary: {
        runId: 'inq-active-1',
        projectPath: projectDir,
        slug: '20261119-active',
        mode: 'research',
        title: '雾港钟楼密道推演',
        rootQuestion: '林澈在第二集前能推知多少？',
        genrePreset: 'mystery-asymmetry',
        scalePreset: 'standard',
        status: 'awaiting-author',
        currentPhase: 'decision',
        dualLoopRound: 1,
        activeSistersCount: 1,
        unreadResults: 1,
        pendingAuthorDecisionCount: 1,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/20261119-active',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 2,
        sisterParallel: 1,
        materialDocIds: ['sample'],
        asOfEpisodeId: 'ep02',
        povCharacterId: '林澈',
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.upsertContradiction({
      contradictionId: 'con-1',
      runId: 'inq-active-1',
      nodeId: 'node-1',
      category: 'subjective_cognition',
      severity: 'high',
      title: '兄长生死认知差',
      claimA: { text: '林澈认为兄长已死' },
      claimB: { text: '钟楼地下室留有兄长徽章' },
      recommendedDisposition: 'partition_cognition',
    });

    const sealed = sealCardDeliveryOnDisk({
      projectPath: projectDir,
      artifactDirRelPath: 'research/20261119-active',
      cardId: 'card-sealed-1',
      markdown: '货单缺口指向前朝旧仓库。',
    });
    const card = store.upsertCard({
      cardId: 'card-sealed-1',
      runId: 'inq-active-1',
      nodeId: 'node-1',
      sisterId: 'sister-1',
      sisterPersona: '结构考据官',
      question: '核对雾港码头货单',
      status: 'completed',
      deliveryRelPath: sealed.deliveryRelPath,
      deliverySha256: sealed.deliverySha256,
      deliveryBytes: sealed.deliveryBytes,
      summaryExcerpt: '货单缺口指向前朝旧仓库',
      updatedAtMs: now,
    });
    const pendingCard = store.upsertCard({
      cardId: 'card-live-1',
      runId: 'inq-active-1',
      nodeId: 'node-1',
      sisterId: 'sister-2',
      sisterPersona: '档案考据官',
      question: '核对雾港钟楼与货单记录',
      status: 'pending',
      updatedAtMs: now,
    });

    // Rejects mutation tools passed into sister batch / consultation / reading engine
    await expect(
      runSisterCardsBatch({
        projectPath: projectDir,
        runId: 'inq-active-1',
        artifactDirRelPath: 'research/20261119-active',
        rootQuestion: 'root',
        genrePreset: 'auto',
        cards: [card],
        sisterParallel: 1,
        leaseTracker: new DynamicRequestLeaseTracker({ unlimitedCeiling: true }),
        allowedRetrievalTools: ['recall_story', 'chapter_write'],
      }),
    ).rejects.toThrow('deep-inquiry-mutation-tool-forbidden:chapter_write');

    // Positive sister batch execution under H-gate + POV + NativeReadContext injects UNIFIED_RETRIEVAL context
    const sisterBatchRes = await runSisterCardsBatch({
      projectPath: projectDir,
      runId: 'inq-active-1',
      artifactDirRelPath: 'research/20261119-active',
      rootQuestion: '林澈在第三集前能核实哪些线索？',
      genrePreset: 'mystery-asymmetry',
      cards: [pendingCard],
      sisterParallel: 1,
      asOfEpisodeId: 'ep03',
      povCharacterId: '林澈',
      leaseTracker: new DynamicRequestLeaseTracker({ unlimitedCeiling: true }),
    });
    const liveCard = sisterBatchRes.cards.find((c) => c.cardId === 'card-live-1');
    expect(liveCard?.status).toBe('completed');
    expect(liveCard?.toolTraceSummary?.some((t) => t.startsWith('read_chapters:'))).toBe(true);
    const sisterPrompt = capturedPrompts[0]!;
    expect(sisterPrompt).toContain('统一只读检索补充视野');
    expect(sisterPrompt).not.toContain('FUTURE_SPOILER_EP04');
    expect(sisterPrompt).not.toContain('ADULT_ONLY_SCENE_SECRET');

    // R40 consultation injects temporal/POV unified context without modifying sealed SHA
    const consultRes = await consultCompletedSisterCard({
      projectPath: projectDir,
      runId: 'inq-active-1',
      cardId: 'card-sealed-1',
      question: '货单异常是否早于第四集发生？',
      asOfEpisodeId: 'ep03',
      povCharacterId: '林澈',
    });
    expect(consultRes.ok).toBe(true);
    expect(store.getCard('card-sealed-1')?.deliverySha256).toBe(sealed.deliverySha256);
    expect(capturedPrompts[1]).toContain('ep01');
    expect(capturedPrompts[1]).not.toContain('钟楼密道真正开启');
    expect(capturedPrompts[1]).not.toContain('ADULT_ONLY_SCENE_SECRET');

    // `/read` rejects forbidden chain mutation tools and injects temporal/POV unified context
    await expect(
      startDeepReadingSession({
        projectPath: projectDir,
        docIds: ['sample'],
        focusPrompt: '雾港钟楼',
        allowedRetrievalTools: ['run_chapter_chain'],
      }),
    ).rejects.toThrow('deep-inquiry-mutation-tool-forbidden:run_chapter_chain');

    const startedRead = await startDeepReadingSession({
      projectPath: projectDir,
      docIds: ['sample'],
      focusPrompt: '雾港',
      asOfEpisodeId: 'ep03',
      povCharacterId: '林澈',
    });
    expect(startedRead.ok).toBe(true);
    const readPrompt = capturedPrompts[capturedPrompts.length - 1]!;
    expect(readPrompt).toContain('小说只读检索与认知门禁视野');
    expect(readPrompt).not.toContain('FUTURE_SPOILER_EP04');
    expect(readPrompt).not.toContain('ADULT_ONLY_SCENE_SECRET');

    const promoted = await promoteReadingNoteToInquiry({
      projectPath: projectDir,
      sessionId: startedRead.session!.sessionId,
      asOfEpisodeId: 'ep03',
      povCharacterId: '林澈',
    });
    expect(promoted.ok).toBe(true);
    expect(store.getRunConfig(promoted.run!.runId)?.asOfEpisodeId).toBe('ep03');
    expect(store.getRunConfig(promoted.run!.runId)?.povCharacterId).toBe('林澈');
    await waitForInquiryRunIdle(projectDir, promoted.run!.runId);

    // Add a completed run with applied landing report and verify summarizeDeepInquiryForRadar
    store.insertRun({
      summary: {
        runId: 'inq-done-1',
        projectPath: projectDir,
        slug: '20261119-done',
        mode: 'research',
        title: '双轨设定校验',
        rootQuestion: '番外徽章设定如何回收？',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 200,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/20261119-done',
        createdAtMs: now - 5000,
        updatedAtMs: now - 1000,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        asOfEpisodeId: 'ep02',
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.updateRun('inq-done-1', {
      landingExecutionReport: {
        runId: 'inq-done-1',
        appliedAtMs: now - 500,
        snapshotId: 'snap-1',
        lockPolicy: 'skip_locked',
        appliedDomains: [
          {
            domain: 'asset-cards',
            summary: '写入徽章同源线索至设定卡',
            affectedIds: ['badge-1'],
            itemCount: 1,
          },
        ],
        diffSummaryMarkdown: '已落地徽章线索',
        skippedLockedItems: [],
        reportFilePath: 'research/20261119-done/LANDING.md',
        errors: [],
      },
    });

    const radar = summarizeDeepInquiryForRadar(projectDir);
    expect(radar.hasStore).toBe(true);
    expect(radar.totalRuns).toBeGreaterThanOrEqual(2);
    expect(radar.activeRuns.some((r) => r.runId === 'inq-active-1')).toBe(true);
    expect(radar.completedRuns.some((r) => r.runId === 'inq-done-1')).toBe(true);
    expect(radar.pendingDecisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runId: 'inq-active-1',
          kind: 'contradiction',
          itemId: 'con-1',
        }),
      ]),
    );
    expect(radar.keyAppliedInsights).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runId: 'inq-done-1',
          kind: 'applied',
          targetKind: 'asset-cards',
        }),
      ]),
    );
    expect(
      radar.activeReadingSessions.some((s) => s.sessionId === startedRead.session!.sessionId),
    ).toBe(true);
  });
});
