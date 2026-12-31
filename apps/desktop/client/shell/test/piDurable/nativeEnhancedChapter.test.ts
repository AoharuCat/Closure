import { beforeEach, afterAll, describe, it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  episodeOutlinesSchema,
  planAutoCreateChapter,
  storyDecisionSchema,
  type Json,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject, loadProject } from '../../main/sync';

const state = vi.hoisted(() => ({
  ports: {} as Record<string, any>,
  occurrence: undefined as any,
  original: undefined as any,
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: state.ports,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeOperation', () => ({
  parseNativeOperationSnapshot: () => ({
    roles: { 'chain-mutation': { permissionMode: 'execution' } },
    parentOperation: state.original,
  }),
}));
vi.mock('../../main/runtime/piDurable/nativeOperationTool', async () => {
  const { canonicalJsonHash } = await import('@closure/shell-core/core/storeRuntimeCore');
  return {
    currentNativeToolOccurrence: () => state.occurrence,
    nativeSourceHash: (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value))),
  };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: () => {
      throw new Error('paid model forbidden');
    },
  })),
);

import { registerNativeDialoguePorts } from '@closure/shell-core/core/nativeDialoguePorts';
registerNativeDialoguePorts({
  readNativeChapterCheckpoint: (...args: unknown[]) =>
    state.ports.readNativeChapterCheckpoint?.(...args),
  readNativeOperationSourceRevisions: (...args: unknown[]) =>
    state.ports.readNativeOperationSourceRevisions?.(...args),
});
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import { acceptNativeChapterCandidateHandler } from '../../main/ipc/nativeChapterCandidateApply';
import {
  prepareNativeEnhancedChapter,
  readNativeEnhancedChapterMaterial,
  readNativeEnhancedChapterPublication,
} from '../../main/runtime/piDurable/nativeEnhancedChapter';
import { rmBestEffort } from '../rmBestEffort';

const dirs: string[] = [];
let projectPath: string,
  operation: PiNativeOperationRef,
  ref: { operation: PiNativeOperationRef; goalKey: string },
  snapshot: any;
let data: { title: string; content: string },
  candidateSha256: string,
  params: any,
  abort: AbortSignal;
let previousPublication: { candidateSha256: string; receipt: Json } | undefined;
const invoke = () =>
  acceptNativeChapterCandidateHandler({
    params,
    projectDir: projectPath,
    sessionId: 'owner',
    abort,
    nativeTurnReference: {
      ...state.original.operation,
      toolOccurrence: state.original.toolOccurrence,
    },
  });

beforeEach(() => {
  const root = process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT ?? tmpdir();
  projectPath = realpathSync.native(mkdtempSync(path.join(root, 'enhanced-chapter-')));
  dirs.push(projectPath);
  allowPath(projectPath);
  const project = createEmptyProjectDocument('Chapter CAS');
  project.novel = {
    chapters: [
      {
        id: 'ch1',
        title: 'Old',
        sort_order: 0,
        status: 'draft',
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch1.md' }],
      },
    ],
    story_decisions: [],
  };
  saveProject(projectPath, project);
  mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
  writeFileSync(path.join(projectPath, 'chapters/ch1.md'), 'old formal body');
  ensureProject({
    name: 'Chapter CAS',
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  operation = { projectPath, sessionId: 'native-chapter', originalRequestId: 'original' };
  ref = { operation, goalKey: `chapter:${JSON.stringify({ sessionId: 'owner', runId: 'run1' })}` };
  data = { title: 'Accepted', content: 'new complete chapter body' };
  candidateSha256 = nativeSourceHash(data);
  abort = new AbortController().signal;
  previousPublication = undefined;
  const candidate = {
    chapterId: 'ch1',
    runId: 'run1',
    candidate: { title: 'Rejected', content: 'rejected normal body' },
  };
  snapshot = {
    runId: 'run1',
    status: 'running',
    currentNodeId: 'route-agent',
    artifacts: {
      chapter_accept: candidate,
      route_decision: { decision: 'accept_as_truth' },
      'draft.initial': { text: 'rejected normal body' },
      native_chain_execution: { nodes: { 'route-agent': { completed: true } } },
    },
  };
  state.original = {
    operation: { projectPath, sessionId: 'owner', originalRequestId: 'author' },
    toolOccurrence: {
      kind: 'live-tool',
      sourceMessageId: 'msg',
      callId: 'call',
      callIndex: 0,
      toolName: 'write_chapter',
    },
  };
  params = {
    chapterId: 'ch1',
    runId: 'run1',
    candidate: data,
    nativeEnhanced: { ref, candidateSha256 },
  };
  state.occurrence = {
    operation,
    toolId: 'accept_chapter_candidate',
    paramsHash: nativeSourceHash(params),
    occurrenceKey: 'real-test-occurrence',
    manifestRevision: 'chapter-v3',
    assertCurrent: vi.fn(async () => {}),
    markEffectStarted: vi.fn(),
    recordSourceMutation: vi.fn(async () => {}),
  };
  Object.assign(state.ports, {
    readNativeOperationSourceRevisions: vi.fn(async () => ({
      native_chapter_source_basis: JSON.stringify({
        priorChapters: [{ chapterId: 'ch1', relativePath: 'chapters/ch1.md' }],
        world: { state: 'absent' },
      }),
      native_chapter_source_basis_sha256: 'qualified',
      'closure.operation': 'qualified-original',
    })),
    readNativeChapterCheckpoint: vi.fn(async () => ({ operation, snapshot })),
    qualifyNativeEnhancedChapterCandidate: vi.fn(async (input) => {
      if (
        nativeSourceHash(input.ref) !== nativeSourceHash(ref) ||
        input.candidateSha256 !== candidateSha256
      )
        throw new Error('not exact dispatching candidate');
      return { data, ...(previousPublication ? { previousPublication } : {}) };
    }),
    readNativeEnhancedChapterPublication: vi.fn(async (input) =>
      readNativeEnhancedChapterPublication(input, {
        confirmedReceipt: previousPublication?.receipt,
      }),
    ),
    assertNativeWorkbenchEffect: vi.fn(async () => {}),
    prepareNativeWorkbenchEffect: vi.fn(async () => {}),
  });
});
afterAll(() => {
  closeDb();
  for (const dir of dirs) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('native enhanced chapter original CAS and readback', () => {
  it('publishes edited Data through the real chapter writer, then verifies receipt and actual file/metadata', async () => {
    const receipt = await invoke();
    expect(readFileSync(path.join(projectPath, 'chapters/ch1.md'), 'utf8')).toBe(data.content);
    expect(loadProject(projectPath)?.novel?.chapters[0]).toMatchObject({
      title: data.title,
      last_run_id: 'run1',
    });
    expect(state.occurrence.recordSourceMutation).toHaveBeenCalled();
    expect(
      state.ports.qualifyNativeEnhancedChapterCandidate.mock.calls.length,
    ).toBeGreaterThanOrEqual(3);
    expect(
      await readNativeEnhancedChapterPublication(
        { ref, candidateSha256, receipt: receipt as unknown as Json },
        { confirmedReceipt: receipt as unknown as Json },
      ),
    ).toMatchObject({ status: 'confirmed' });
    writeFileSync(path.join(projectPath, 'chapters/ch1.md'), 'external edit');
    expect(
      await readNativeEnhancedChapterPublication(
        { ref, candidateSha256 },
        { confirmedReceipt: receipt as unknown as Json },
      ),
    ).toEqual({ status: 'unknown' });
  });
  it('cannot infer publication from matching bytes without a confirmed native occurrence', async () => {
    await invoke();
    expect(await readNativeEnhancedChapterPublication({ ref, candidateSha256 }, {})).toEqual({
      status: 'unknown',
    });
  });
  it('revises only the same confirmed chapter/run and keeps the prior real receipt', async () => {
    const decision = storyDecisionSchema.parse({
      id: 'fixed-decision',
      summary: 'Keep the same clock plan',
      reason: 'Original authorized choice',
      risk: 'Offline fixture only',
      status: 'decided',
      createdAt: '2026-11-13T00:00:00Z',
    });
    params.storyDecisions = [decision];
    snapshot.artifacts.chapter_accept.storyDecisions = [decision];
    state.occurrence.paramsHash = nativeSourceHash(params);
    const first = await invoke();
    const firstHash = candidateSha256;
    previousPublication = {
      candidateSha256: firstHash,
      receipt: JSON.parse(JSON.stringify(first)),
    };
    data = { title: 'Revised', content: 'revised complete chapter body' };
    candidateSha256 = nativeSourceHash(data);
    params = { ...params, candidate: data, nativeEnhanced: { ref, candidateSha256 } };
    state.occurrence.paramsHash = nativeSourceHash(params);
    const revised = await invoke();
    expect(revised.metadata).toMatchObject({
      applied: true,
      chapterId: 'ch1',
      runId: 'run1',
      relativePath: 'chapters/ch1.md',
      nativeEnhancedChapter: { candidateSha256, data },
    });
    expect(readFileSync(path.join(projectPath, 'chapters/ch1.md'), 'utf8')).toBe(data.content);
    expect(loadProject(projectPath)?.novel?.chapters).toHaveLength(1);
    expect(loadProject(projectPath)?.novel?.story_decisions).toEqual([decision]);
    expect(
      await readNativeEnhancedChapterPublication(
        { ref, candidateSha256, receipt: JSON.parse(JSON.stringify(revised)) },
        { confirmedReceipt: JSON.parse(JSON.stringify(revised)) },
      ),
    ).toMatchObject({ status: 'confirmed' });
    expect(
      await readNativeEnhancedChapterPublication(
        { ref, candidateSha256: firstHash },
        { confirmedReceipt: previousPublication.receipt },
      ),
    ).toEqual({ status: 'unknown' });
    expect(previousPublication.receipt).toEqual(first);
  });
  it('refuses a revision after an external edit or a changed host previous-publication binding', async () => {
    const first = await invoke();
    previousPublication = { candidateSha256, receipt: JSON.parse(JSON.stringify(first)) };
    data = { title: 'Revised', content: 'another complete body' };
    candidateSha256 = nativeSourceHash(data);
    params = { ...params, candidate: data, nativeEnhanced: { ref, candidateSha256 } };
    state.occurrence.paramsHash = nativeSourceHash(params);
    writeFileSync(path.join(projectPath, 'chapters/ch1.md'), 'external author edit');
    await expect(invoke()).rejects.toThrow('previous-publication-unconfirmed');
    expect(readFileSync(path.join(projectPath, 'chapters/ch1.md'), 'utf8')).toBe(
      'external author edit',
    );
    writeFileSync(path.join(projectPath, 'chapters/ch1.md'), 'new complete chapter body');
    let checks = 0;
    state.ports.qualifyNativeEnhancedChapterCandidate.mockImplementation(async () => ({
      data,
      previousPublication:
        ++checks >= 3
          ? { ...previousPublication!, candidateSha256: 'different-history' }
          : previousPublication,
    }));
    await expect(invoke()).rejects.toThrow('previous-publication-changed');
    expect(readFileSync(path.join(projectPath, 'chapters/ch1.md'), 'utf8')).toBe(
      'new complete chapter body',
    );
  });
  it('does not overwrite an external metadata edit between the real revision write segments', async () => {
    const first = await invoke();
    previousPublication = { candidateSha256, receipt: JSON.parse(JSON.stringify(first)) };
    data = { title: 'Revised', content: 'revised body before external metadata edit' };
    candidateSha256 = nativeSourceHash(data);
    params = { ...params, candidate: data, nativeEnhanced: { ref, candidateSha256 } };
    state.occurrence.paramsHash = nativeSourceHash(params);
    state.occurrence.recordSourceMutation.mockImplementationOnce(async () => {
      const current = loadProject(projectPath)!;
      current.meta.name = 'External author title';
      saveProject(projectPath, current);
    });
    await expect(invoke()).rejects.toThrow('revision-baseline-changed');
    expect(loadProject(projectPath)?.meta.name).toBe('External author title');
    expect(loadProject(projectPath)?.novel?.chapters[0].title).toBe('Accepted');
  });
  it('revises the chapter created by the frozen plan without creating a fresh chapter', async () => {
    const project = loadProject(projectPath)!;
    project.episode_outlines = episodeOutlinesSchema.parse([
      { id: 'ep1', index: 0, title: 'Existing' },
      { id: 'ep2', index: 1, title: 'New clock chapter' },
    ]);
    saveProject(projectPath, project);
    const plan = planAutoCreateChapter({
      episodeId: 'ep2',
      episodeOutlines: project.episode_outlines,
      novelChapters: project.novel?.chapters,
    })!;
    expect(plan).toBeDefined();
    snapshot.artifacts.chapter_creation_plan = plan;
    snapshot.artifacts.chapter_accept = {
      ...snapshot.artifacts.chapter_accept,
      chapterId: plan.stem,
    };
    params = { ...params, chapterId: plan.stem, createPlan: plan, episodeId: 'ep2' };
    state.occurrence.paramsHash = nativeSourceHash(params);
    const first = await invoke();
    previousPublication = { candidateSha256, receipt: JSON.parse(JSON.stringify(first)) };
    expect(
      planAutoCreateChapter({
        episodeId: 'ep2',
        episodeOutlines: project.episode_outlines,
        novelChapters: loadProject(projectPath)?.novel?.chapters,
      }),
    ).toBeUndefined();
    data = { title: 'Revised created chapter', content: 'revised complete created chapter' };
    candidateSha256 = nativeSourceHash(data);
    params = { ...params, candidate: data, nativeEnhanced: { ref, candidateSha256 } };
    state.occurrence.paramsHash = nativeSourceHash(params);
    const revised = await invoke();
    expect(revised.metadata).toMatchObject({
      applied: true,
      chapterId: plan.stem,
      runId: 'run1',
      relativePath: `chapters/${plan.stem}.md`,
    });
    expect(loadProject(projectPath)?.novel?.chapters).toHaveLength(2);
    expect(readFileSync(path.join(projectPath, `chapters/${plan.stem}.md`), 'utf8')).toContain(
      data.content,
    );
  });
  it('rejects another candidate, root, or changed fixed chapter envelope before writes', async () => {
    for (const change of [
      () => {
        params.candidate = { ...data, content: 'unqualified' };
      },
      () => {
        params.nativeEnhanced.ref = {
          ...ref,
          operation: { ...operation, originalRequestId: 'other' },
        };
      },
      () => {
        params.storyDecisions = [{ id: 'invented' }];
      },
    ]) {
      params = {
        chapterId: 'ch1',
        runId: 'run1',
        candidate: data,
        nativeEnhanced: { ref, candidateSha256 },
      };
      change();
      state.occurrence.paramsHash = nativeSourceHash(params);
      await expect(invoke()).rejects.toThrow();
      expect(readFileSync(path.join(projectPath, 'chapters/ch1.md'), 'utf8')).toBe(
        'old formal body',
      );
    }
  });
  it('rechecks host dispatching qualification inside the existing write lock', async () => {
    let checks = 0;
    state.ports.qualifyNativeEnhancedChapterCandidate.mockImplementation(async () => {
      if (++checks >= 3) throw new Error('dispatching changed');
      return { data };
    });
    await expect(invoke()).rejects.toThrow('dispatching changed');
    expect(readFileSync(path.join(projectPath, 'chapters/ch1.md'), 'utf8')).toBe('old formal body');
  });
  it('keeps ordinary exact-checkpoint CAS semantics when enhancement binding is absent', async () => {
    delete params.nativeEnhanced;
    state.occurrence.paramsHash = nativeSourceHash(params);
    await expect(invoke()).rejects.toThrow('durable-candidate-mismatch');
    snapshot.artifacts.chapter_accept = { chapterId: 'ch1', runId: 'run1', candidate: data };
    await expect(invoke()).resolves.toMatchObject({ metadata: { applied: true } });
    expect(state.ports.qualifyNativeEnhancedChapterCandidate).not.toHaveBeenCalled();
  });
  it('reads complete actual SourceRefs and rejects changed source bytes', async () => {
    const prepared = await prepareNativeEnhancedChapter({
      ...ref,
      family: 'revise',
      chapterId: 'ch1',
      runId: 'run1',
    });
    expect(prepared.materials.map((item) => item.source.domain)).toEqual([
      'project-document',
      'chapter-file',
    ]);
    const material = prepared.materials[1];
    expect(material.text).toBe('old formal body');
    expect(await readNativeEnhancedChapterMaterial({ ref, source: material.source })).toMatchObject(
      { text: material.text, complete: true },
    );
    writeFileSync(path.join(projectPath, 'chapters/ch1.md'), 'new external bytes');
    await expect(
      readNativeEnhancedChapterMaterial({ ref, source: material.source }),
    ).rejects.toThrow('material-stale');
  });
});
