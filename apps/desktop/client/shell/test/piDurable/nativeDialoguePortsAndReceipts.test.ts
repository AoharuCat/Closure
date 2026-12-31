import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS,
  sceneGraphSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { createEmptyAtlas, serializeAtlasDocument } from '@closure/shared-contracts/atlas';
import {
  getL3RuntimePorts,
  NATIVE_CHAPTER_SOURCE_TOOL_IDS as L3_NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  resetL3RuntimePortsForTest,
} from '@closure/shell-core/core/l3RuntimePorts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  __setNativeRoutingPortsForTest,
  readRoutedNativeOperation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { captureNativeSettingSources } from '@closure/storage-engine/db/settingMdConsumedSources';
import { captureNativeProjectDocumentWrite } from '../../main/ipc/toolHandlers/nativeProjectDocumentReceipt';

const hoisted = vi.hoisted(() => ({
  currentOccurrence: undefined as unknown,
  readContextResult: { status: 'unavailable', reason: 'ancestor-unavailable' } as
    | { status: 'qualified'; context: NativeReadContext }
    | { status: 'unavailable'; reason: string },
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false, getAppPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn() },
  clipboard: { writeImage: vi.fn() },
  nativeImage: { createFromBuffer: vi.fn() },
}));

vi.mock('../../main/runtime/piDurable/nativeOperationTool', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/runtime/piDurable/nativeOperationTool')>()),
  currentNativeToolOccurrence: () => hoisted.currentOccurrence,
}));

vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    nativeDialoguePorts: {
      ...actual.nativeDialoguePorts,
      readNativeReadContext: vi.fn(async () => hoisted.readContextResult),
    },
  };
});

import { registerElectronDomainPorts } from '../../main/bootstrap/registerDomainPorts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  assertNativeChapterSourceReceiptsCurrent,
  createNativeChapterSourceValidator,
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  nativeChapterSourceMutationSchema,
  readNativeChapterProjectDocumentWithSha,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { screenwritingBlueprintCommitHandler } from '../../main/ipc/toolHandlers/screenwritingBlueprintHandlers';
import { dismissStaleFieldsHandler } from '../../main/ipc/toolHandlers/projectHandlers';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import {
  COLD_START_STATIC_PREP_READ_TOOLS,
  isColdStartZeroChapterProject,
  readAtlasDocumentForProject,
} from '../../main/ipc/toolHandlers/coldStartStaticRead';

const tempDirs: string[] = [];

function makeTempProject(name = 'test-book'): string {
  const dir = mkdtempSync(path.join(tmpdir(), `closure-native-ports-${name}-`));
  tempDirs.push(dir);
  allowPath(dir);
  const doc = createEmptyProjectDocument('Cold Start Book');
  saveProject(dir, doc);
  return dir;
}

afterEach(() => {
  hoisted.currentOccurrence = undefined;
  hoisted.readContextResult = { status: 'unavailable', reason: 'ancestor-unavailable' };
  __setNativeRoutingPortsForTest(undefined);
  resetL3RuntimePortsForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore windows temp cleanup race */
    }
  }
});

describe('L3 nativeDialoguePorts registration (Electron composition root)', () => {
  it('registers nativeDialoguePorts with all nativeOneShotRouting methods and removes core-port-unregistered failure', async () => {
    resetL3RuntimePortsForTest();
    expect(getL3RuntimePorts().nativeDialoguePorts).toBeUndefined();

    registerElectronDomainPorts();

    const l3 = getL3RuntimePorts();
    expect(l3.nativeDialoguePorts).toBeDefined();
    const requiredMethods = [
      'runNativeOperationTool',
      'readNativeOperationSourceReceipts',
      'readNativeOperationSourceRevisions',
      'runNativeSessionCompaction',
      'runNativeOperationRoot',
      'readNativeOperationUsage',
      'readNativeOperationFamilyUsage',
      'runNativeOperationOneShot',
      'readNativeOperation',
      'cancelNativeOperation',
      'runNativePreparationOneShot',
      'runNativeVisionOneShot',
    ] as const;
    for (const method of requiredMethods) {
      expect(typeof l3.nativeDialoguePorts?.[method], `missing ${method}`).toBe('function');
    }
    expect(typeof l3.captureNativeOperationForAuthor).toBe('function');
    expect(typeof l3.handleGenerateText).toBe('function');

    // Calling a routed L3 helper must resolve the registered port rather than throwing core-port-unregistered.
    const spy = vi
      .spyOn(l3.nativeDialoguePorts!, 'readNativeOperation')
      .mockResolvedValueOnce(undefined as never);
    await readRoutedNativeOperation({
      projectPath: '/tmp/book',
      source: 'test',
      invocationKey: 'inv-1',
      attempt: 1,
    });
    expect(spy).toHaveBeenCalledOnce();
  });
});

describe('Native source receipt single-source parity and multi-domain project.yaml writers', () => {
  it('keeps shared-contracts, shell-core, and shell receipt whitelists identical and includes blueprint/stale/inquiry writers', () => {
    expect(NATIVE_CHAPTER_SOURCE_TOOL_IDS).toEqual([...PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS]);
    expect(L3_NATIVE_CHAPTER_SOURCE_TOOL_IDS).toEqual([...PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS]);
    for (const required of [
      'screenwriting_blueprint_commit',
      'dismiss_stale_fields',
      'deep_inquiry_apply',
    ]) {
      expect(NATIVE_CHAPTER_SOURCE_TOOL_IDS).toContain(required);
    }
  });

  it('guards against unreceipted saveProject/saveProjectWithLockGuard toolHandlers', () => {
    const handlersDir = path.resolve(__dirname, '../../main/ipc/toolHandlers');
    const files = readdirSync(handlersDir).filter((f) => f.endsWith('.ts'));
    const receiptAwarePattern =
      /captureNativeProjectDocumentWrite|runWithNativeProjectDocumentReceipt|recordSourceMutation|applyNativeCreativeField|applyNativeFormalSource/;
    // writingRulesAndBatchHandlers.ts only calls saveProject() from UI-confirmed mode switch (source !== 'agent_tool').
    const nonAgentProjectYamlWriters = new Set(['writingRulesAndBatchHandlers.ts']);
    for (const file of files) {
      const src = readFileSync(path.join(handlersDir, file), 'utf8');
      if (!/\bsaveProject(?:WithLockGuard)?\s*\(/.test(src)) continue;
      if (nonAgentProjectYamlWriters.has(file)) continue;
      expect(
        receiptAwarePattern.test(src),
        `${file} calls saveProject/saveProjectWithLockGuard without native source receipt wiring`,
      ).toBe(true);
    }
  });

  it('records valid chained native receipts across screenwriting_blueprint_commit and dismiss_stale_fields with zero document drift', async () => {
    const dir = makeTempProject('receipt-chain');
    const initialDoc = readNativeChapterProjectDocumentWithSha(dir);
    const operation = { projectPath: dir, sessionId: 'sess-1', originalRequestId: 'req-1' };
    const validator = await createNativeChapterSourceValidator({
      projectPath: dir,
      basis: {
        version: 1,
        project: initialDoc.doc,
        style: { state: 'absent' },
        world: { state: 'absent' },
        priorChapters: [],
        document: initialDoc.source,
      },
      readReceipts: async () => [],
    });

    const recordedReceipts: Array<{
      kind: 'native-chapter-source-mutation';
      version: 1;
      operation: typeof operation;
      occurrenceKey: string;
      toolId: string;
      paramsHash: string;
      manifestRevision: string;
      mutation: ReturnType<typeof nativeChapterSourceMutationSchema.parse>;
    }> = [];

    // 1. screenwriting_blueprint_commit inside native occurrence
    const markStart1 = vi.fn();
    const record1 = vi.fn(async (m: unknown) => {
      recordedReceipts.push({
        kind: 'native-chapter-source-mutation',
        version: 1,
        operation,
        occurrenceKey: 'occ-1',
        toolId: 'screenwriting_blueprint_commit',
        paramsHash: 'a'.repeat(64),
        manifestRevision: 'v1',
        mutation: nativeChapterSourceMutationSchema.parse(m),
      });
    });
    hoisted.currentOccurrence = {
      operation,
      toolId: 'screenwriting_blueprint_commit',
      assertCurrent: async () => undefined,
      markEffectStarted: markStart1,
      recordSourceMutation: record1,
    };
    const bpRes = await screenwritingBlueprintCommitHandler({
      params: {
        conception: { coreSellingPoint: '战地魔导少女在焦土中寻找生机' },
        decision: {
          summary: '第一章采用冷战地实录节奏',
          reason: '契合二战黑魔少残酷基调',
          risk: '前两段铺垫偏慢需保证首屏钩子',
        },
      },
      projectDir: dir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
    });
    expect(bpRes.metadata?.ok).toBe(true);
    expect(bpRes.metadata?.applied).toBe(true);
    expect(bpRes.effectEvidence?.applied).toBe(true);
    expect(markStart1).toHaveBeenCalledOnce();
    expect(record1).toHaveBeenCalledOnce();
    expect(bpRes.metadata?.nativeChapterSourceMutation).toBeDefined();

    // Verify receipt advances expectedDocument + creative_brief + story_decisions cleanly
    expect(() =>
      assertNativeChapterSourceReceiptsCurrent(dir, validator.sourceRevisions, recordedReceipts),
    ).not.toThrow();

    // Mark creative_brief stale manually to exercise dismiss_stale_fields receipt chain
    const docAfterBp = readNativeChapterProjectDocumentWithSha(dir).doc as Record<string, unknown>;
    const fm = {
      ...((docAfterBp.field_metadata ?? {}) as Record<string, Record<string, unknown>>),
    };
    fm.creative_brief = {
      ...(fm.creative_brief ?? { version: 1, source: 'agent', locked: false, dependsOn: [] }),
      stale: true,
    };
    docAfterBp.field_metadata = fm;
    saveProject(dir, docAfterBp as never);

    // Re-snapshot basis after external test fixture mark, then run dismiss_stale_fields
    const preDismissDoc = readNativeChapterProjectDocumentWithSha(dir);
    const dismissValidator = await createNativeChapterSourceValidator({
      projectPath: dir,
      basis: {
        version: 1,
        project: preDismissDoc.doc,
        style: { state: 'absent' },
        world: { state: 'absent' },
        priorChapters: [],
        document: preDismissDoc.source,
      },
      readReceipts: async () => [],
    });
    const dismissReceipts: typeof recordedReceipts = [];
    const markStart2 = vi.fn();
    hoisted.currentOccurrence = {
      operation,
      toolId: 'dismiss_stale_fields',
      assertCurrent: async () => undefined,
      markEffectStarted: markStart2,
      recordSourceMutation: async (m: unknown) => {
        dismissReceipts.push({
          kind: 'native-chapter-source-mutation',
          version: 1,
          operation,
          occurrenceKey: 'occ-2',
          toolId: 'dismiss_stale_fields',
          paramsHash: 'b'.repeat(64),
          manifestRevision: 'v1',
          mutation: nativeChapterSourceMutationSchema.parse(m),
        });
      },
    };
    const disRes = await dismissStaleFieldsHandler({
      params: { fields: ['creative_brief'] },
      projectDir: dir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
    });
    expect(disRes.metadata?.ok).toBe(true);
    expect(disRes.metadata?.applied).toBe(true);
    expect(disRes.effectEvidence?.applied).toBe(true);
    expect(markStart2).toHaveBeenCalledOnce();
    expect(disRes.metadata?.nativeChapterSourceMutation).toBeDefined();
    expect(() =>
      assertNativeChapterSourceReceiptsCurrent(
        dir,
        dismissValidator.sourceRevisions,
        dismissReceipts,
      ),
    ).not.toThrow();
  });

  it('settles pre-write refusals and no-ops as failed-no-effect without calling markEffectStarted', async () => {
    const dir = makeTempProject('prewrite-refusal');
    const markStart = vi.fn();
    hoisted.currentOccurrence = {
      operation: { projectPath: dir, sessionId: 'sess-1', originalRequestId: 'req-1' },
      toolId: 'screenwriting_blueprint_commit',
      assertCurrent: async () => undefined,
      markEffectStarted: markStart,
      recordSourceMutation: vi.fn(),
    };
    const badBp = await screenwritingBlueprintCommitHandler({
      params: { scenes: 'not-an-array' },
      projectDir: dir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
    });
    expect(markStart).not.toHaveBeenCalled();
    expect(badBp.metadata?.nativeLeafDisposition).toEqual({ status: 'failed-no-effect' });

    const noopDismiss = await dismissStaleFieldsHandler({
      params: { fields: ['creative_brief'] },
      projectDir: dir,
      sessionId: 'sess-1',
      abort: new AbortController().signal,
    });
    expect(markStart).not.toHaveBeenCalled();
    expect(noopDismiss.metadata?.nativeLeafDisposition).toEqual({ status: 'failed-no-effect' });
  });

  it('records nested settings/inquiry-reports/*.md mutations matching captureNativeSettingSources without setting drift and rejects traversal paths', async () => {
    const dir = makeTempProject('nested-setting-receipt');
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    writeFileSync(path.join(dir, 'settings', 'world.md'), '# 世界观\n初始设定\n', 'utf8');

    const initialDoc = readNativeChapterProjectDocumentWithSha(dir);
    const initialSettings = captureNativeSettingSources(dir);
    const operation = { projectPath: dir, sessionId: 'sess-inq', originalRequestId: 'req-inq' };
    const validator = await createNativeChapterSourceValidator({
      projectPath: dir,
      basis: {
        version: 1,
        project: initialDoc.doc,
        style: { state: 'absent' },
        world: { state: 'absent' },
        priorChapters: [],
        document: initialDoc.source,
        settings: initialSettings,
      },
      readReceipts: async () => [],
    });

    const recorded: Array<{
      kind: 'native-chapter-source-mutation';
      version: 1;
      operation: typeof operation;
      occurrenceKey: string;
      toolId: string;
      paramsHash: string;
      manifestRevision: string;
      mutation: ReturnType<typeof nativeChapterSourceMutationSchema.parse>;
    }> = [];
    const markStart = vi.fn();
    hoisted.currentOccurrence = {
      operation,
      toolId: 'deep_inquiry_apply',
      assertCurrent: async () => undefined,
      markEffectStarted: markStart,
      recordSourceMutation: async (m: unknown) => {
        recorded.push({
          kind: 'native-chapter-source-mutation',
          version: 1,
          operation,
          occurrenceKey: 'occ-inq-1',
          toolId: 'deep_inquiry_apply',
          paramsHash: 'c'.repeat(64),
          manifestRevision: 'v1',
          mutation: nativeChapterSourceMutationSchema.parse(m),
        });
      },
    };

    const nestedRel = 'settings/inquiry-reports/run-01.md';
    const session = await captureNativeProjectDocumentWrite(dir, [
      nestedRel,
      'settings/../escape.md',
    ]);
    expect(session).toBeDefined();
    session!.markEffectStarted();
    mkdirSync(path.join(dir, 'settings', 'inquiry-reports'), { recursive: true });
    writeFileSync(path.join(dir, nestedRel), '# 深度推演留档\n落地结论\n', 'utf8');
    const updatedDoc = readNativeChapterProjectDocumentWithSha(dir).doc as Record<string, unknown>;
    const meta = { ...((updatedDoc.meta ?? {}) as Record<string, unknown>) };
    meta.version = (typeof meta.version === 'number' ? meta.version : 0) + 1;
    updatedDoc.meta = meta;
    saveProject(dir, updatedDoc as never);

    const mutation = await session!.recordMutation();
    expect(markStart).toHaveBeenCalledOnce();
    expect(mutation.targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'setting-file',
          settingId: 'run-01',
          relativePath: nestedRel,
        }),
        expect.objectContaining({ kind: 'project-document' }),
      ]),
    );
    expect(() =>
      assertNativeChapterSourceReceiptsCurrent(dir, validator.sourceRevisions, recorded),
    ).not.toThrow();

    // Tampered traversal relativePath must still be rejected Fail-Closed
    const badReceipt = structuredClone(recorded[0]!);
    const settingTarget = badReceipt.mutation.targets.find((t) => t.kind === 'setting-file')!;
    if (settingTarget.kind === 'setting-file') {
      (settingTarget as { relativePath: string }).relativePath = 'settings/../escape.md';
    }
    expect(() =>
      assertNativeChapterSourceReceiptsCurrent(dir, validator.sourceRevisions, [badReceipt]),
    ).toThrow('native-setting-source-target-conflict');
  });
});

describe('0-chapter cold-start static preparation read gating and Atlas projectId resolution', () => {
  it('permits static prep reads on 0-chapter projects while preserving source-changed and >=1 chapter gating', async () => {
    const dir = makeTempProject('cold-start-reads');
    const doc = createEmptyProjectDocument('Zero Chapter Prep');
    doc.scene_graph = sceneGraphSchema.parse({
      lines: [{ id: 'line-main', name: '主线', topology_role: 'converging' }],
      nodes: [
        {
          id: 'sc-1',
          title: '序幕：黑夜哨站',
          summary: '静态筹备场景',
          lineTags: ['line-main'],
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
        },
      ],
      edges: [],
    });
    saveProject(dir, doc);

    // Prepare maps/atlas.json with a public domain and an adult-only domain
    const atlas = createEmptyAtlas(doc.meta.id);
    atlas.domains['dom-public'] = {
      domainId: 'dom-public',
      title: '前线战区',
      version: 1,
      geometryKind: 'plane',
      dimension: 2,
      capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
      ruleRefs: [],
    };
    atlas.domains['dom-adult'] = {
      domainId: 'dom-adult',
      title: '<!-- ADULT_ONLY -->私密禁区',
      version: 1,
      geometryKind: 'plane',
      dimension: 2,
      capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
      ruleRefs: [],
    };
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    writeFileSync(path.join(dir, 'maps', 'atlas.json'), serializeAtlasDocument(atlas), 'utf8');

    expect(isColdStartZeroChapterProject(dir)).toBe(true);
    const baseReq = {
      projectDir: dir,
      sessionId: 'sess-cold',
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-cold', originalRequestId: 'req-cold' },
    };

    const prepTools: Array<[string, Record<string, unknown>]> = [
      ['outline_read', {}],
      ['scene_graph_read', {}],
      ['query_promise', {}],
      ['query_arc', {}],
      ['emotion_curve_read', {}],
      ['growth_curve_read', {}],
      ['pacing_curve_read', {}],
      ['info_release_map_read', {}],
      ['catalog_entries', {}],
      ['atlas_read', { collection: 'domains' }],
    ];
    for (const [toolId, params] of prepTools) {
      expect(COLD_START_STATIC_PREP_READ_TOOLS.has(toolId)).toBe(true);
      const res = await handleToolExecute({ ...baseReq, toolId, params });
      expect(res.metadata?.readContextStatus, `${toolId} must not be blocked`).not.toBe(
        'unavailable',
      );
      if (toolId === 'atlas_read') {
        expect(res.metadata?.ok).toBe(true);
        const parsed = JSON.parse(res.output) as { items: Array<{ domainId: string }> };
        expect(parsed.items.map((i) => i.domainId)).toContain('dom-public');
        expect(parsed.items.map((i) => i.domainId)).not.toContain('dom-adult');
      }
      if (toolId === 'scene_graph_read') {
        expect(res.output).toContain('sc-1');
      }
    }

    // Invariant 1: source-changed must STILL fail closed even on 0-chapter projects
    hoisted.readContextResult = { status: 'unavailable', reason: 'source-changed' };
    const sourceChangedRes = await handleToolExecute({
      ...baseReq,
      toolId: 'outline_read',
      params: {},
    });
    expect(sourceChangedRes.metadata?.readContextStatus).toBe('unavailable');
    expect(sourceChangedRes.metadata?.reason).toBe('read-context-unavailable:source-changed');

    // Invariant 2: as soon as >=1 chapter exists, static prep reads MUST require qualified readContext again
    hoisted.readContextResult = { status: 'unavailable', reason: 'ancestor-unavailable' };
    doc.novel = {
      chapters: [{ id: 'ch-0001', title: '第一章', sort_order: 0, sections: [] } as never],
      story_decisions: [],
    };
    saveProject(dir, doc);
    expect(isColdStartZeroChapterProject(dir)).toBe(false);
    for (const toolId of ['outline_read', 'scene_graph_read', 'query_promise', 'atlas_read']) {
      const gated = await handleToolExecute({
        ...baseReq,
        toolId,
        params: toolId === 'atlas_read' ? { collection: 'domains' } : {},
      });
      expect(gated.metadata?.readContextStatus, `${toolId} must be gated once chapters exist`).toBe(
        'unavailable',
      );
    }
  });

  it('validates Atlas projectId with registry primary ID first, falls back to legacy meta.id UUID, and rejects foreign IDs', () => {
    const registryAtlas = serializeAtlasDocument(createEmptyAtlas('00001'));
    expect(readAtlasDocumentForProject(registryAtlas, '00001', 'uuid-legacy-book').status).toBe(
      'ok',
    );

    const legacyUuidAtlas = serializeAtlasDocument(createEmptyAtlas('uuid-legacy-book'));
    expect(readAtlasDocumentForProject(legacyUuidAtlas, '00001', 'uuid-legacy-book').status).toBe(
      'ok',
    );

    const foreignAtlas = serializeAtlasDocument(createEmptyAtlas('00002'));
    expect(readAtlasDocumentForProject(foreignAtlas, '00001', 'uuid-legacy-book').status).toBe(
      'project-mismatch',
    );
  });
});
