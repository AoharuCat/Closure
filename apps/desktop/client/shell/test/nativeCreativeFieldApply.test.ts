import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';

const mockState = vi.hoisted(() => ({
  native: null as null | {
    version: 1;
    role: string;
    conversationId: string;
    invocationKey: string;
    manifestRevision: string;
    lineage: readonly { projectPath: string; sessionId: string; originalRequestId: string }[];
    toolId: string;
    operation: { projectPath: string; sessionId: string; originalRequestId: string };
    params: Record<string, unknown>;
    paramsHash: string;
    requestId: string;
    toolOccurrence: {
      kind: 'live-tool';
      sourceMessageId: string;
      callId: string;
      callIndex: number;
      toolName: string;
    };
    assertCurrent: ReturnType<typeof vi.fn>;
    markEffectStarted: ReturnType<typeof vi.fn>;
    recordSourceMutation: ReturnType<typeof vi.fn>;
  },
  commitError: null as Error | null,
}));

vi.mock('../main/runtime/nativeChapterSourceReceipt', async (original) => {
  const mod = await original<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  return {
    ...mod,
    assertNativeChapterSourceCurrent: vi.fn(async () => mockState.native),
  };
});

// Keep parseNativeToolProducer real so the test exercises the actual producer schema validation.

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>()),
  nativeDialoguePorts: {
    readNativeOperationSourceRevisions: vi.fn(async () => ({
      native_chapter_source_basis: '{}',
      native_chapter_source_basis_sha256: 'a'.repeat(64),
      'closure.operation-source-validation': 'required',
    })),
    assertNativeWorkbenchEffect: vi.fn(async () => undefined),
    prepareNativeWorkbenchEffect: vi.fn(async () => undefined),
  },
}));

vi.mock('@closure/shell-core/core/workbenchWriteGuard', async (original) => ({
  ...(await original<typeof import('@closure/shell-core/core/workbenchWriteGuard')>()),
  withWorkbenchWriteGuard: async (_dir: string, _q: unknown, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('../main/fs/sourceObserver', async (original) => {
  const mod = await original<typeof import('../main/fs/sourceObserver')>();
  return {
    ...mod,
    resolveProjectWorkIdentity: vi.fn(() => ({
      ok: true,
      identity: { namespace: 'project', workId: 'w1', registryId: 'r1' },
    })),
    observeSourceLive: vi.fn((_dir: string, identity: unknown) => ({
      ok: true,
      observation: {
        ref: {
          work: (identity as { work: unknown }).work,
          domain: (identity as { domain: string }).domain,
          sourceId: (identity as { sourceId: string }).sourceId,
          revision: '1',
          contentHash: 'b'.repeat(64),
        },
      },
    })),
    reportSourceObservation: vi.fn(),
  };
});

vi.mock('../main/sync', async (original) => {
  const mod = await original<typeof import('../main/sync')>();
  return {
    ...mod,
    prepareOnFieldEdited: (...args: Parameters<typeof mod.prepareOnFieldEdited>) => {
      const prepared = mod.prepareOnFieldEdited(...args);
      return {
        ...prepared,
        commit() {
          if (mockState.commitError) throw mockState.commitError;
          return prepared.commit();
        },
      };
    },
  };
});

import { applyNativeCreativeField } from '../main/ipc/toolHandlers/nativeCreativeFieldApply';
import { assetCardsUpdateHandler } from '../main/ipc/toolHandlers/assetCardsHandlers';

const TEST_DIR = path.join(process.cwd(), 'test-tmp-native-creative-field-apply');

function setupProjectWithLegacyCard() {
  mkdirSync(TEST_DIR, { recursive: true });
  const doc = createEmptyProjectDocument('Legacy Field Apply Test');
  doc.asset_cards = [
    {
      id: 'c1',
      type: 'character',
      name: '旧设定主角',
      summary: '初始摘要',
      legacyFields: [{ path: '/legacyTag', value: 'keep' }],
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
  ];
  saveProject(TEST_DIR, doc);
}

function setupNativeOccurrence(params: Record<string, unknown>) {
  const toolOccurrence = {
    kind: 'live-tool' as const,
    sourceMessageId: 'msg1',
    callId: 'call-1',
    callIndex: 0,
    toolName: 'asset_cards_update',
  };
  const operation = {
    projectPath: TEST_DIR,
    sessionId: 'sess-1',
    originalRequestId: 'req-1',
  };
  mockState.native = {
    version: 1,
    role: 'dialogue-root',
    conversationId: '10',
    invocationKey: 'inv-1',
    manifestRevision: 'rev-1',
    lineage: [operation],
    toolId: 'asset_cards_update',
    operation,
    params,
    paramsHash: nativeSourceHash(params),
    requestId: 'req-1',
    toolOccurrence,
    assertCurrent: vi.fn(async () => undefined),
    markEffectStarted: vi.fn(),
    recordSourceMutation: vi.fn(async () => undefined),
  };
  return {
    params: { ...params, autoApply: true },
    projectDir: TEST_DIR,
    sessionId: 'sess-1',
    abort: new AbortController().signal,
    nativeTurnReference: {
      sessionId: 'sess-1',
      originalRequestId: 'req-1',
      toolOccurrence,
    },
  };
}

describe('applyNativeCreativeField two-phase markEffectStarted guard', () => {
  afterEach(() => {
    mockState.commitError = null;
    mockState.native = null;
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('does NOT call markEffectStarted and settles failed-no-effect when prepareOnFieldEdited rejects (card-legacyFields-readonly)', async () => {
    setupProjectWithLegacyCard();
    const yamlPath = path.join(TEST_DIR, 'project.yaml');
    const beforeBytes = readFileSync(yamlPath, 'utf8');
    const ctx = setupNativeOccurrence({ actions: [] });

    const res = await applyNativeCreativeField(ctx, 'asset_cards_update', async () => ({
      ok: true,
      output: 'ok',
      data: [
        {
          id: 'c1',
          type: 'character',
          name: '旧设定主角',
          summary: '被拒修改',
          legacyFields: [
            { path: '/legacyTag', value: 'keep' },
            { path: '/polluted', value: 'bad' },
          ],
          tags: [],
          relationships: [],
          sourceRefs: [],
          status: 'active',
        },
      ],
    }));

    expect(mockState.native!.markEffectStarted).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({
      ok: false,
      type: 'workbench-effect-refused',
      applied: false,
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(String(res.metadata?.reason)).toContain('project-edit/card-legacyFields-readonly');
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);
  });

  it('keeps fail-closed partial/unknown semantics when commit throws after markEffectStarted', async () => {
    setupProjectWithLegacyCard();
    mockState.commitError = new Error('simulated-disk-write-error');
    const ctx = setupNativeOccurrence({ actions: [] });

    const res = await applyNativeCreativeField(ctx, 'asset_cards_update', async () => ({
      ok: true,
      output: 'ok',
      data: [
        {
          id: 'c1',
          type: 'character',
          name: '旧设定主角',
          summary: '合法修改',
          legacyFields: [{ path: '/legacyTag', value: 'keep' }],
          tags: [],
          relationships: [],
          sourceRefs: [],
          status: 'active',
        },
      ],
    }));

    expect(mockState.native!.markEffectStarted).toHaveBeenCalledTimes(1);
    expect(res.metadata).toMatchObject({
      ok: false,
      type: 'workbench-effect-partial',
      nativeChapterSourceMutationUncertain: true,
      possiblePartialEffect: true,
      reason: 'simulated-disk-write-error',
    });
  });

  it('runAtomicCascade uses Zod-normalized snapshot for preflight so untouched locked cards omitting YAML defaults do not falsely throw card-locked', async () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const rawDoc = {
      meta: {
        id: 'proj-cascade-locked',
        name: 'Cascade Locked Test',
        type: 'novel',
        version: 1,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      storyboard: { shots: [] },
      asset_cards: [
        { id: 'c1', type: 'character', name: '待删配角' },
        // Deliberately omit Zod defaults (tags/relationships/sourceRefs/status) on untouched locked card
        { id: 'c2', type: 'character', name: '已锁主角', locked: true, lockScope: 'full_card' },
      ],
      relationship_graph: {
        nodes: [
          { id: 'n1', assetCardId: 'c1', label: '待删配角', type: 'character', locked: false },
          { id: 'n2', assetCardId: 'c2', label: '已锁主角', type: 'character', locked: false },
        ],
        edges: [],
        version: 1,
        updatedBy: 'user',
      },
    };
    writeFileSync(path.join(TEST_DIR, 'project.yaml'), YAML.stringify(rawDoc), 'utf8');

    const params = {
      actions: [{ op: 'remove_card', cardId: 'c1' }],
      cascadeCleanup: true,
    };
    const ctx = setupNativeOccurrence(params);
    const res = await assetCardsUpdateHandler(ctx);

    expect(res.metadata?.ok).toBe(true);
    expect(res.metadata?.applied).toBe(true);
    expect(mockState.native!.markEffectStarted).toHaveBeenCalledTimes(1);
    const reloaded = loadProject(TEST_DIR)!;
    expect(reloaded.asset_cards?.map((c) => c.id)).toEqual(['c2']);
    expect(reloaded.asset_cards?.[0]?.locked).toBe(true);
    expect(reloaded.relationship_graph?.nodes.map((n) => n.assetCardId)).toEqual(['c2']);
  });

  it('runAtomicCascade preflights episode_outlines before markEffectStarted when deleting an unlocked card referenced by a locked episode', async () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const doc = createEmptyProjectDocument('Cascade Locked Episode Test');
    doc.asset_cards = [
      {
        id: 'c1',
        type: 'character',
        name: '未锁配角',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
      },
    ];
    doc.episode_outlines = [
      {
        id: 'ep-locked',
        index: 0,
        title: '第一集（已锁）',
        status: 'locked',
        character_progressions: [{ characterId: 'c1', from: '初入江湖', to: '立下誓言' }],
        emotional_beats: [],
        pacing_beats: [],
        foreshadowing: [],
        payoffs: [],
        dependsOn: [],
      },
    ];
    saveProject(TEST_DIR, doc);
    const yamlPath = path.join(TEST_DIR, 'project.yaml');
    const beforeBytes = readFileSync(yamlPath, 'utf8');

    const params = {
      actions: [{ op: 'remove_card', cardId: 'c1' }],
      cascadeCleanup: true,
    };
    const ctx = setupNativeOccurrence(params);
    const res = await assetCardsUpdateHandler(ctx);

    expect(mockState.native!.markEffectStarted).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({
      ok: false,
      applied: false,
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(res.metadata?.nativeChapterSourceMutationUncertain).toBeUndefined();
    expect(String(res.metadata?.reason ?? res.output)).toContain('project-edit/episode-locked');
    expect(readFileSync(yamlPath, 'utf8')).toBe(beforeBytes);
  });
});
