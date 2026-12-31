import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createEmptyProjectDocument,
  loadProject,
  saveProject,
  subscribeProjectSaved,
} from '../../main/sync';
import {
  nativeReadContextSchema,
  type AuthorCalendarMigration,
  type AuthorCalendarMigrationReceipt,
  type NativeReadContext,
  type SourceRef,
} from '@closure/shared-contracts';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  sceneGraphReadHandler,
  sceneGraphUpdateHandler,
} from '../../main/ipc/toolHandlers/sceneGraphHandlers';
import { readScenePlans } from '../../main/narrativeTime/scenePlanService';
import {
  authorCarrier,
  authorGraph,
} from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';

// Same real-filesystem harness as scenePlanPersistence.test.ts: only the atomic rename and the
// native receipt sink stay injectable; every refusal below is asserted against retained bytes.
const controls = vi.hoisted(() => ({
  failReceipt: false,
  effectsStarted: 0,
  receipts: 0,
  mutations: [] as unknown[],
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.HOME, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    // Keep failed atomic-write temp images on disk; no fixture cleanup.
    rmSync: () => {
      throw new Error('Fixture deletion is disabled');
    },
  };
});
vi.mock('../../main/runtime/nativeChapterSourceReceipt', { spy: true });
import {
  assertNativeChapterSourceCurrent,
  nativeChapterSourceMutationSchema,
} from '../../main/runtime/nativeChapterSourceReceipt';
vi.mocked(assertNativeChapterSourceCurrent).mockImplementation(
  async () =>
    ({
      markEffectStarted: () => {
        controls.effectsStarted++;
      },
      recordSourceMutation: async (mutation: unknown) => {
        controls.receipts++;
        controls.mutations.push(nativeChapterSourceMutationSchema.parse(mutation));
        if (controls.failReceipt) throw new Error('receipt unavailable');
      },
    }) as never,
);

const roots: string[] = [];
afterEach(() => {
  controls.failReceipt = false;
});
afterAll(() => {
  closeDb();
  expect(roots.length).toBeGreaterThan(0);
});

function fixture(withPlans = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'author-plan-tools-'));
  roots.push(root);
  allowPath(root);
  const document = createEmptyProjectDocument('时间计划工具', 'novel');
  document.scene_graph = authorGraph(document.meta.id);
  if (!withPlans) {
    delete document.scene_graph.narrativeTime;
    for (const node of document.scene_graph.nodes) delete node.timePlanRef;
  }
  saveProject(root, document);
  ensureProject({ name: document.meta.name, type: 'novel', localFingerprint: root, path: root });
  return { root, file: path.join(root, 'project.yaml'), workId: document.meta.id };
}
async function basis(root: string): Promise<SourceRef> {
  const result = await readScenePlans(root);
  if (!result.ok) throw new Error(result.message);
  return result.source;
}
async function replacement(root: string, workId: string) {
  return {
    expectedSource: await basis(root),
    operation: {
      kind: 'replace' as const,
      next: authorCarrier(workId),
      bindings: [{ sceneId: 'scene', planId: 'point' }],
    },
  };
}
async function migration(root: string): Promise<{
  expectedSource: SourceRef;
  operation: { kind: 'migrate-calendar'; migration: AuthorCalendarMigration };
}> {
  const current = loadProject(root)!.scene_graph!.narrativeTime!;
  const target = structuredClone(current.calendars[0]);
  target.revision = '2';
  return {
    expectedSource: await basis(root),
    operation: {
      kind: 'migrate-calendar' as const,
      migration: {
        migrationId: 'calendar-edit',
        baseRevision: current.revision,
        nextRevision: 'plans-2',
        from: { calendarId: target.calendarId, revision: '1' },
        to: target,
        choices: current.anchors.map((anchor) => ({
          anchorId: anchor.anchorId,
          nextRevision: '2',
          mode: 'preserve-coordinate' as const,
        })),
      },
    },
  };
}

/** Host-qualified whole-book author scope, or a forged/narrow variant the handler must refuse. */
function scope(
  root: string,
  workId: string,
  h: unknown = { kind: 'whole-book-author-plan' },
  pov: unknown = { kind: 'author' },
  workOverride?: string,
): NativeReadContext {
  return nativeReadContextSchema.parse({
    version: 1,
    projectPath: root,
    sessionId: 'session',
    workId: workOverride ?? workId,
    originalRequestId: 'req-1',
    target: { episodeId: 'ep-1', targetOrdinal: 0 },
    presentationOrder: { orderedEpisodeIds: ['ep-1'], witnessSha256: 'a'.repeat(64) },
    h,
    t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
    pov,
    provenance: { source: 'manual-chapter', manualActionId: 'action-1' },
    contextSha256: 'a'.repeat(64),
  });
}
const noopValidate = async () => {};
function readTool(
  root: string,
  params: Record<string, unknown>,
  context?: NativeReadContext,
  validate?: () => Promise<void>,
) {
  return sceneGraphReadHandler({
    params,
    projectDir: root,
    sessionId: 'session',
    abort: new AbortController().signal,
    ...(context ? { readContext: context } : {}),
    ...(validate ? { validateReadContext: validate } : {}),
  });
}
function updateTool(
  root: string,
  params: Record<string, unknown>,
  context?: NativeReadContext,
  validate?: () => Promise<void>,
  signal?: AbortSignal,
) {
  return sceneGraphUpdateHandler({
    params,
    projectDir: root,
    sessionId: 'session',
    abort: signal ?? new AbortController().signal,
    ...(context ? { readContext: context } : {}),
    ...(validate ? { validateReadContext: validate } : {}),
  });
}

describe('author plan branches on the scene graph tools', () => {
  it('reads the plan layer under a valid whole-book author scope', async () => {
    const { root, workId } = fixture(true);
    const response = await readTool(root, { authorPlans: true }, scope(root, workId), noopValidate);
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_read',
      ok: true,
      sceneCount: 2,
      hasNarrativeTime: true,
    });
    const payload = JSON.parse(response.output);
    expect(payload.sourceBasis).toMatchObject({ sourceId: 'project.yaml' });
    expect(typeof payload.sourceBasis.contentHash).toBe('string');
    expect(payload.narrativeTime.anchors.length).toBeGreaterThan(0);
    expect(payload.scenes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sceneId: 'scene', authorTimePlan: expect.any(Object) }),
        expect.objectContaining({ sceneId: 'fork', timeStatus: 'unknown' }),
      ]),
    );
  });
  it('refuses plan reads before any plan data when the host read-context seam is absent', async () => {
    const { root } = fixture(true);
    const response = await readTool(root, { authorPlans: true });
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'read-context-required',
    });
    expect(response.output).not.toContain('sourceBasis');
  });
  it('refuses forged or narrow scopes even when the context object itself parses', async () => {
    const { root, workId } = fixture(true);
    const forged = [
      // 2026-10-23 schema 收紧（17:11 批）后 whole-book×非作者在 parse 层即拒——本分支正是
      // 对 transport 伪造形态的纵深防御：按合法形状 parse 后覆写 pov（forged-variant 纪律）。
      {
        ...scope(root, workId, { kind: 'whole-book-author-plan' }, { kind: 'author' }),
        pov: { kind: 'reader' },
      } as NativeReadContext, // caller cannot widen POV
      scope(
        root,
        workId,
        { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
        { kind: 'author' },
      ),
      scope(root, workId, { kind: 'unavailable', reason: 'discussion' }, { kind: 'author' }),
    ];
    for (const context of forged) {
      const response = await readTool(root, { authorPlans: true }, context, noopValidate);
      expect(response.metadata).toMatchObject({
        type: 'author_time_plan_refusal',
        ok: false,
        code: 'author-plan-scope-required',
      });
      expect(response.output).not.toContain('sourceBasis');
    }
  });
  it('refuses a read context that names a different work', async () => {
    const { root, workId } = fixture(true);
    const response = await readTool(
      root,
      { authorPlans: true },
      scope(root, workId, undefined, undefined, 'another-work'),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({ code: 'read-context-work-mismatch' });
  });
  it('refuses when host revalidation fails (revoked/drifted scope)', async () => {
    const { root, workId } = fixture(true);
    const revoked = async () => {
      throw new Error('revoked');
    };
    const response = await readTool(root, { authorPlans: true }, scope(root, workId), revoked);
    expect(response.metadata).toMatchObject({ code: 'read-context-unavailable' });
  });
  it('re-refuses a scope revoked between the gate and the plan read', async () => {
    const { root, workId } = fixture(true);
    let calls = 0;
    const validateOnce = async () => {
      if (++calls > 1) throw new Error('revoked mid-read');
    };
    const response = await readTool(root, { authorPlans: true }, scope(root, workId), validateOnce);
    expect(response.metadata).toMatchObject({ code: 'read-context-unavailable' });
    expect(response.output).not.toContain('sourceBasis');
  });
  it('omits the narrativeTime payload field entirely when the work has no plan layer', async () => {
    const { root, workId } = fixture();
    const response = await readTool(root, { authorPlans: true }, scope(root, workId), noopValidate);
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_read',
      ok: true,
      hasNarrativeTime: false,
    });
    const payload = JSON.parse(response.output);
    expect(payload).not.toHaveProperty('narrativeTime');
  });
  it('refuses a truthy non-boolean authorPlans value instead of falling back to the structural read', async () => {
    const { root, workId } = fixture(true);
    const response = await readTool(
      root,
      { authorPlans: 'true' },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'invalid-input',
    });
    expect(response.output).not.toContain('sourceBasis');
  });
  it('reports identity-resolution failure as unavailable, not a work mismatch', async () => {
    const { root, workId } = fixture(true);
    const response = await readTool(
      path.join(root, 'missing'),
      { authorPlans: true },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({ code: 'read-context-unavailable' });
  });
  it('commits a plan through the tool handler with effect evidence and native mutation metadata', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const starts = controls.effectsStarted;
    let saved = 0;
    const unsubscribe = subscribeProjectSaved((p) => {
      if (p === root) saved++;
    });
    try {
      const response = await updateTool(
        root,
        { planChange: request },
        scope(root, workId),
        noopValidate,
      );
      expect(response.metadata).toMatchObject({
        type: 'author_time_plan_commit',
        ok: true,
        status: 'committed',
        source: { sourceId: 'project.yaml' },
      });
      expect(response.metadata).toHaveProperty('nativeChapterSourceMutation');
      expect(response.effectEvidence).toMatchObject({
        applied: true,
        verifiedBy: 'scene_graph_update:plan-commit',
      });
      expect(saved).toBe(1);
      expect(controls.effectsStarted).toBe(starts + 1);
      expect(readFileSync(file)).not.toEqual(before);
      expect(loadProject(root)!.scene_graph!.narrativeTime).toEqual(request.operation.next);
    } finally {
      unsubscribe();
    }
  });
  it('previews on the read tool without touching bytes, effects, or versions', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const starts = controls.effectsStarted;
    const response = await readTool(
      root,
      { planPreview: request },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_preview',
      ok: true,
      status: 'preview',
    });
    expect(response.effectEvidence).toBeUndefined();
    expect(readFileSync(file)).toEqual(before);
    expect(controls.effectsStarted).toBe(starts);
  });
  it('reports an unchanged commit without a fake applied receipt', async () => {
    const { root, file, workId } = fixture(true);
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const response = await updateTool(
      root,
      { planChange: request },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_commit',
      ok: true,
      status: 'unchanged',
    });
    expect(response.effectEvidence).toBeUndefined();
    expect(readFileSync(file)).toEqual(before);
  });
  it('exposes a migration receipt in the tool result and rolls back from it through the same tool', async () => {
    const { root, workId } = fixture(true);
    const before = loadProject(root)!.scene_graph!.narrativeTime!;
    const committed = await updateTool(
      root,
      { planChange: await migration(root) },
      scope(root, workId),
      noopValidate,
    );
    expect(committed.metadata).toMatchObject({
      type: 'author_time_plan_commit',
      ok: true,
      status: 'committed',
    });
    // Model/bridge callers may receive output alone: the actual rollback input must be
    // reachable there, independently of transcript metadata retention.
    const visible = JSON.parse(committed.output);
    expect(visible).toMatchObject({
      status: 'committed',
      committed: true,
      sourceBasis: committed.metadata!.source,
      receiptAvailability: { output: 'complete', contextFit: 'not-guaranteed' },
    });
    const receipt = visible.receipt as AuthorCalendarMigrationReceipt | undefined;
    expect(receipt).toBeDefined();
    expect(receipt).toEqual(committed.metadata!.receipt);
    expect(loadProject(root)!.scene_graph!.narrativeTime!.calendars).toHaveLength(2);
    const rolled = await updateTool(
      root,
      {
        planChange: {
          expectedSource: await basis(root),
          operation: { kind: 'rollback-calendar', receipt },
        },
      },
      scope(root, workId),
      noopValidate,
    );
    expect(rolled.metadata).toMatchObject({
      type: 'author_time_plan_commit',
      ok: true,
      status: 'committed',
    });
    expect(loadProject(root)!.scene_graph!.narrativeTime).toEqual(before);
  });
  it('returns a machine-readable migration preview receipt without claiming it was committed', async () => {
    const { root, file, workId } = fixture(true);
    const graphBefore = structuredClone(loadProject(root)!.scene_graph!);
    const request = await migration(root);
    const before = readFileSync(file);
    const starts = controls.effectsStarted;
    const preview = await readTool(
      root,
      { planPreview: request },
      scope(root, workId),
      noopValidate,
    );
    const visible = JSON.parse(preview.output);
    expect(visible).toMatchObject({
      status: 'preview',
      committed: false,
      sourceBasis: request.expectedSource,
    });
    expect(visible.receiptAvailability).toMatchObject({
      output: 'complete',
      retention: 'caller-retained-only',
    });
    expect(visible.receipt).toEqual(preview.metadata!.receipt);
    expect(visible.receipt).toBeDefined();
    expect(preview.metadata).toMatchObject({ type: 'author_time_plan_preview', status: 'preview' });
    expect(preview.effectEvidence).toBeUndefined();
    expect(controls.effectsStarted).toBe(starts);
    expect(readFileSync(file)).toEqual(before);
    const tooEarly = await updateTool(
      root,
      {
        planChange: {
          expectedSource: await basis(root),
          operation: { kind: 'rollback-calendar', receipt: visible.receipt },
        },
      },
      scope(root, workId),
      noopValidate,
    );
    expect(tooEarly.metadata).toMatchObject({ ok: false, code: 'conflict', effect: 'none' });
    expect(readFileSync(file)).toEqual(before);
    expect(controls.effectsStarted).toBe(starts);
    const committed = await updateTool(
      root,
      { planChange: request },
      scope(root, workId),
      noopValidate,
    );
    expect(JSON.parse(committed.output)).toMatchObject({ status: 'committed', committed: true });
    expect(committed.effectEvidence).toMatchObject({ applied: true });
    expect(loadProject(root)!.scene_graph).not.toEqual(graphBefore);
    const fresh = await basis(root);
    expect(fresh).not.toEqual(request.expectedSource);
    // Use the ORIGINAL preview output alone, never the committed response's metadata/receipt.
    const rolled = await updateTool(
      root,
      {
        planChange: {
          expectedSource: fresh,
          operation: { kind: 'rollback-calendar', receipt: visible.receipt },
        },
      },
      scope(root, workId),
      noopValidate,
    );
    expect(rolled.metadata).toMatchObject({
      type: 'author_time_plan_commit',
      ok: true,
      status: 'committed',
    });
    expect(rolled.effectEvidence).toMatchObject({ applied: true });
    expect(loadProject(root)!.scene_graph).toEqual(graphBefore);
    expect(controls.effectsStarted).toBe(starts + 2);
  });
  it('refuses stale and foreign source bases for output-only migration rollback receipts', async () => {
    const { root, file, workId } = fixture(true);
    const request = await migration(root);
    const committed = await updateTool(
      root,
      { planChange: request },
      scope(root, workId),
      noopValidate,
    );
    const receipt = JSON.parse(committed.output).receipt;
    expect(receipt).toBeDefined();
    const before = readFileSync(file);
    const stale = await updateTool(
      root,
      {
        planChange: {
          expectedSource: request.expectedSource,
          operation: { kind: 'rollback-calendar', receipt },
        },
      },
      scope(root, workId),
      noopValidate,
    );
    expect(stale.metadata).toMatchObject({ ok: false, code: 'conflict', effect: 'none' });
    const foreign = fixture(true);
    const wrongWork = await updateTool(
      root,
      {
        planChange: {
          expectedSource: await basis(foreign.root),
          operation: { kind: 'rollback-calendar', receipt },
        },
      },
      scope(root, workId),
      noopValidate,
    );
    expect(wrongWork.metadata).toMatchObject({ ok: false, code: 'conflict', effect: 'none' });
    expect(readFileSync(file)).toEqual(before);
  });
  it('omits oversized receipt JSON honestly while preserving preview and committed effect truth', async () => {
    const { root, file, workId } = fixture(true);
    const document = loadProject(root)!;
    // A valid maximum-length expression already makes the complete receipt exceed the
    // existing single-text bound; persistence/migration limits are deliberately unchanged.
    document.scene_graph!.narrativeTime!.anchors[0].original.text = '时'.repeat(16000);
    saveProject(root, document);
    const request = await migration(root);
    const before = readFileSync(file);
    const starts = controls.effectsStarted;
    const preview = await readTool(
      root,
      { planPreview: request },
      scope(root, workId),
      noopValidate,
    );
    const visiblePreview = JSON.parse(preview.output);
    expect(visiblePreview).toMatchObject({
      status: 'preview',
      committed: false,
      receiptAvailability: {
        output: 'omitted',
        metadata: 'complete',
        reason: 'existing-text-limit',
        outputOnlyRollback: 'unavailable',
      },
    });
    expect(visiblePreview).not.toHaveProperty('receipt');
    expect(preview.metadata!.receipt).toBeDefined();
    expect(preview.effectEvidence).toBeUndefined();
    expect(readFileSync(file)).toEqual(before);
    expect(controls.effectsStarted).toBe(starts);
    const committed = await updateTool(
      root,
      { planChange: request },
      scope(root, workId),
      noopValidate,
    );
    const visibleCommit = JSON.parse(committed.output);
    expect(visibleCommit).toMatchObject({
      status: 'committed',
      committed: true,
      receiptAvailability: {
        output: 'omitted',
        metadata: 'complete',
        contextFit: 'not-guaranteed',
        retention: 'caller-retained-only',
      },
    });
    expect(visibleCommit).not.toHaveProperty('receipt');
    expect(committed.metadata!.receipt).toBeDefined();
    expect(committed.effectEvidence).toMatchObject({ applied: true });
    expect(readFileSync(file)).not.toEqual(before);
    expect(controls.effectsStarted).toBe(starts + 1);
  });
  it('refuses a stale expected source with bytes preserved', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const document = loadProject(root)!;
    document.meta.name = '外改';
    saveProject(root, document);
    const changed = readFileSync(file);
    const response = await updateTool(
      root,
      { planChange: request },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'conflict',
      effect: 'none',
    });
    expect(readFileSync(file)).toEqual(changed);
  });
  it('observes cancellation before the write', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const controller = new AbortController();
    controller.abort();
    const response = await updateTool(
      root,
      { planChange: request },
      scope(root, workId),
      noopValidate,
      controller.signal,
    );
    expect(response.metadata).toMatchObject({ code: 'cancelled', effect: 'none' });
    expect(readFileSync(file)).toEqual(before);
  });
  it('classifies an abort landing during host revalidation as cancelled, not scope drift', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    let calls = 0;
    const abortMidRevalidation = async () => {
      if (++calls > 1)
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    };
    const response = await updateTool(
      root,
      { planChange: request },
      scope(root, workId),
      abortMidRevalidation,
    );
    expect(response.metadata).toMatchObject({ code: 'cancelled', effect: 'none' });
    expect(readFileSync(file)).toEqual(before);
  });
  it('refuses mixed structural actions and plan operations instead of ordering them', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const response = await updateTool(
      root,
      { actions: [{ op: 'add_scene', scene: { id: 'sneaky' } }], planChange: request },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'mixed-operations',
    });
    expect(readFileSync(file)).toEqual(before);
  });
  it('refuses the retired planCommit param instead of silently ignoring it', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const response = await updateTool(
      root,
      { planCommit: request },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'invalid-input',
      effect: 'none',
    });
    expect(readFileSync(file)).toEqual(before);
  });
  it('refuses a non-array actions value mixed with a plan operation', async () => {
    const { root, file, workId } = fixture(true);
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const response = await updateTool(
      root,
      { actions: { op: 'add_scene' }, planChange: request },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'invalid-input',
      effect: 'none',
    });
    expect(readFileSync(file)).toEqual(before);
  });
  it('reports an unchanged preview as author_time_plan_preview with status unchanged', async () => {
    const { root, file, workId } = fixture(true);
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    const response = await readTool(
      root,
      { planPreview: request },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_preview',
      ok: true,
      status: 'unchanged',
    });
    expect(response.effectEvidence).toBeUndefined();
    expect(readFileSync(file)).toEqual(before);
  });
  it('refuses plan updates when the read-context seam is absent or the scope is narrow', async () => {
    const { root, workId } = fixture();
    const request = await replacement(root, workId);
    const noSeam = await updateTool(root, { planChange: request });
    expect(noSeam.metadata).toMatchObject({ code: 'read-context-required' });
    const narrow = await updateTool(
      root,
      { planChange: request },
      scope(root, workId, {
        kind: 'chapter-bounded',
        targetOrdinal: 0,
        includeTargetPreEdit: false,
      }),
      noopValidate,
    );
    expect(narrow.metadata).toMatchObject({ code: 'author-plan-scope-required' });
    // The read-side preview rides the same gate: no seam or a narrow scope never reaches plan data.
    const previewNoSeam = await readTool(root, { planPreview: request });
    expect(previewNoSeam.metadata).toMatchObject({ code: 'read-context-required' });
    const previewNarrow = await readTool(
      root,
      { planPreview: request },
      scope(root, workId, {
        kind: 'chapter-bounded',
        targetOrdinal: 0,
        includeTargetPreEdit: false,
      }),
      noopValidate,
    );
    expect(previewNarrow.metadata).toMatchObject({ code: 'author-plan-scope-required' });
  });
  it('refuses a malformed plan payload at the typed shell boundary', async () => {
    const { root, workId } = fixture();
    const response = await updateTool(
      root,
      { planChange: 'nonsense' },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'invalid-input',
      effect: 'none',
    });
    const preview = await readTool(
      root,
      { planPreview: 'nonsense' },
      scope(root, workId),
      noopValidate,
    );
    expect(preview.metadata).toMatchObject({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'invalid-input',
    });
  });
  it('reports a post-save receipt failure as effect unknown without fabricating evidence', async () => {
    const { root, file, workId } = fixture();
    const request = await replacement(root, workId);
    const before = readFileSync(file);
    controls.failReceipt = true;
    const response = await updateTool(
      root,
      { planChange: request },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_refusal',
      ok: false,
      code: 'save-failed',
      effect: 'unknown',
    });
    expect(response.output).toContain('落盘结果无法确认');
    expect(response.effectEvidence).toBeUndefined();
    expect(readFileSync(file)).not.toEqual(before); // The write itself happened; the failure is honestly uncertain.
  });
  it('keeps the plain structural paths behavior: read is structure-only, update stays a patch envelope', async () => {
    const { root, workId } = fixture(true);
    const plainRead = await readTool(root, {}, scope(root, workId), noopValidate);
    // r6 P8：默认投影（整书作者范围）携带诚实的文本引用时间标注——reference = textual、
    // 事件时间资格未证实、t 未定时 boundT = unknown。不是 as-of-T 事实（那走 query_world_state）。
    expect(plainRead.metadata).toMatchObject({
      temporalReference: {
        reference: 'textual',
        eventQualification: 'temporal-event-qualification-unverified',
        boundT: 'unknown',
      },
    });
    expect(() => JSON.parse(plainRead.output)).not.toThrow();
    // Root-confirmed leak repair (2026-10-23): the default read carries no plan scope, so its
    // response is a detached structure-only projection — carrier keys never serialize.
    const payload = JSON.parse(plainRead.output);
    expect(payload).not.toHaveProperty('narrativeTime');
    expect(payload.nodes).toHaveLength(2);
    for (const node of payload.nodes) expect(node).not.toHaveProperty('timePlanRef');
    // The persisted graph keeps the carrier: the strip is a projection, not a mutation.
    const persisted = loadProject(root)!.scene_graph!;
    expect(persisted.narrativeTime).toBeDefined();
    expect(persisted.nodes.some((n) => n.timePlanRef !== undefined)).toBe(true);
    const before = readFileSync(path.join(root, 'project.yaml'));
    const structural = await updateTool(root, { actions: [] }, scope(root, workId), noopValidate);
    expect(structural.metadata).toMatchObject({
      type: 'field_patch',
      field: 'scene_graph',
      action: 'set',
    });
    expect(structural.effectEvidence).toBeUndefined();
    expect(readFileSync(path.join(root, 'project.yaml'))).toEqual(before); // PatchReview envelope only; nothing lands.
  });
  it('default read never exposes plans — missing/reader fail closed, bounded derives a structure-only projection', async () => {
    const { root, workId } = fixture(true);
    // Raw-read scope (2026-10-23, behaviors 1/4): the default read is narrative raw access. A
    // missing scope fails closed with question guidance; a whole-book h with a reader POV cannot
    // widen to the qualified whole-book author reference and derives no bounded projection —
    // explicit unavailable, never a fabricated full structural projection.
    const missing = await readTool(root, {});
    expect(missing.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-missing',
      readContextStatus: 'unavailable',
    });
    expect(missing.output).not.toContain('scene');
    // 同上（17:11 schema 收紧）：whole-book×读者按合法形状 parse 后覆写 pov——handler 的
    // 纵深防御分支必须对 transport 伪造形态仍拒绝且不派生投影。
    const readerWide = await readTool(
      root,
      {},
      {
        ...scope(root, workId, { kind: 'whole-book-author-plan' }, { kind: 'author' }),
        pov: { kind: 'reader' },
      } as NativeReadContext,
      noopValidate,
    );
    expect(readerWide.metadata).toMatchObject({
      ok: false,
      reason: 'read-context-unavailable',
      readContextStatus: 'unavailable',
    });
    expect(readerWide.output).not.toContain('scene');
    // A genuinely bounded scope derives the projection: only nodes whose EVERY episode anchor is
    // H-eligible survive. In this fixture neither node qualifies ('scene' anchors 'episode'/
    // 'later', 'fork' carries no episode anchor = unknown chronology), so the projection is
    // honestly empty — and still never carries plan values.
    const bounded = await readTool(
      root,
      {},
      scope(
        root,
        workId,
        { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
        { kind: 'author' },
      ),
      noopValidate,
    );
    const payload = JSON.parse(bounded.output);
    expect(payload).not.toHaveProperty('narrativeTime');
    expect(payload.nodes).toEqual([]);
    expect(bounded.output).not.toContain('authorTimePlan');
    expect(bounded.output).not.toContain('sourceBasis');
    // r6 P8：有界投影同样携带文本引用标注；t 为 ordinal-bound 时如实带出限定 ceiling
    // （schema-合法形状覆写 t，mirror 同文件 forged-variant 纪律——这里不是伪造拒绝对象，
    // 只是把合法的 ordinal-bound t 送进真实分支）。
    const boundedAtT = await readTool(
      root,
      {},
      {
        ...scope(
          root,
          workId,
          { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
          { kind: 'author' },
        ),
        t: { kind: 'ordinal-bound', ceiling: 7 },
      } as NativeReadContext,
      noopValidate,
    );
    expect(boundedAtT.metadata).toMatchObject({
      temporalReference: {
        reference: 'textual',
        eventQualification: 'temporal-event-qualification-unverified',
        boundT: 7,
      },
    });
    // The explicit gated surface stays the only plan-visible read (qualified positive).
    const qualified = await readTool(
      root,
      { authorPlans: true },
      scope(root, workId),
      noopValidate,
    );
    expect(qualified.metadata).toMatchObject({
      type: 'author_time_plan_read',
      ok: true,
      hasNarrativeTime: true,
    });
    expect(JSON.parse(qualified.output).narrativeTime.anchors.length).toBeGreaterThan(0);
  });
});

// Structural plan boundary (root 2026-10-23, CR-27/CR-50 PATCH): planChange is the sole model
// route for author-plan carriers and scene bindings. Every case below runs against a populated
// carrier fixture (node 'scene' bound to planId 'point', node 'fork' unbound) and asserts the
// refusal/成功 shape against retained on-disk bytes — no version bump, no effect, no plan values.
describe('structural plan boundary on scene_graph_update actions', () => {
  it('refuses a direct add_scene carrying timePlanRef without touching bytes or effects', async () => {
    const { root, file } = fixture(true);
    const before = readFileSync(file);
    const starts = controls.effectsStarted;
    const response = await updateTool(root, {
      autoApply: true,
      actions: [
        { op: 'add_scene', scene: { id: 'binding-sneak', timePlanRef: { planId: 'point' } } },
      ],
    });
    expect(response.output).toContain('作者时间计划绑定');
    expect(response.output).toContain('binding-sneak');
    expect(response.output).toContain('planChange');
    // Binding fact + scene id only — never plan values or the carrier (CR-58：planId 值也不得出场).
    expect(response.output).not.toContain('第三天夜晚');
    expect(response.output).not.toContain('narrativeTime');
    expect(response.output).not.toContain('point');
    expect(response.metadata).toEqual({
      ok: false,
      applied: false,
      reason: 'projection-validation-failed',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(response.effectEvidence).toBeUndefined();
    expect(readFileSync(file)).toEqual(before);
    expect(controls.effectsStarted).toBe(starts);
  });
  it('refuses a direct update_scene that adds or replaces a binding, in both write modes', async () => {
    const { root, file } = fixture(true);
    const before = readFileSync(file);
    for (const params of [
      {
        autoApply: true,
        actions: [
          { op: 'update_scene', scene: { id: 'scene', timePlanRef: { planId: 'interval' } } },
        ],
      },
      {
        actions: [{ op: 'update_scene', scene: { id: 'fork', timePlanRef: { planId: 'point' } } }],
      },
    ]) {
      const response = await updateTool(root, params);
      expect(response.output).toContain('作者时间计划绑定');
      // CR-57（round-4）：边界拒发生在 computeProjectedGraph——早于任何 autoApply metadata 或
      // field_patch envelope 构造。弱断言（type ?? applied）挡不住 {type:'field_patch'} 信封泄漏，
      // 这里对两种档位都断 metadata 整体缺席。
      if ('autoApply' in params && params.autoApply) {
        expect(response.metadata).toEqual({
          ok: false,
          applied: false,
          reason: 'projection-validation-failed',
          nativeLeafDisposition: { status: 'failed-no-effect' },
        });
      } else {
        expect(response.metadata).toBeUndefined();
      }
      expect(readFileSync(file)).toEqual(before);
    }
    // 默认档（无 autoApply 键）同样不得产出 PatchReview 信封——边界先于信封构造拒绝。
    const envelopeless = await updateTool(root, {
      actions: [{ op: 'update_scene', scene: { id: 'fork', timePlanRef: { planId: 'point' } } }],
    });
    expect(envelopeless.metadata).toBeUndefined();
  });
  it("refuses an indirect fork expansion that would copy a bound scene's binding to a new node", async () => {
    const { root, file } = fixture(true);
    const before = readFileSync(file);
    // fork point 'fork' has the bound 'scene' downstream — expandForkBranch copies it WITH
    // timePlanRef, which surfaces as a new binding on the copied node and refuses here.
    const response = await updateTool(root, {
      autoApply: true,
      actions: [{ op: 'fork_branch', fork_from_scene_id: 'fork', branch_line_id: 'alternative' }],
    });
    expect(response.output).toContain('作者时间计划绑定');
    expect(response.output).toContain('新增绑定');
    expect(response.output).toContain('planChange');
    expect(response.metadata).toEqual({
      ok: false,
      applied: false,
      reason: 'projection-validation-failed',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(readFileSync(file)).toEqual(before);
  });
  it('refuses removing a bound scene and points at explicit unbind-via-planChange first', async () => {
    const { root, file } = fixture(true);
    const before = readFileSync(file);
    const response = await updateTool(root, {
      autoApply: true,
      actions: [{ op: 'remove_scene', id: 'scene' }],
    });
    expect(response.output).toContain('scene scene：绑定被移除');
    expect(response.output).toContain('planChange');
    expect(response.output).toContain('解绑');
    expect(readFileSync(file)).toEqual(before);
    // An unbound scene stays ordinary structural territory: removing 'fork' (and its edge) lands.
    const applied = await updateTool(root, {
      autoApply: true,
      actions: [
        { op: 'remove_edge', id: 'edge' },
        { op: 'remove_scene', id: 'fork' },
      ],
    });
    expect(applied.metadata).toMatchObject({ ok: true, applied: true });
    const persisted = loadProject(root)!.scene_graph!;
    expect(persisted.nodes.map((n) => n.id)).toEqual(['scene']);
    expect(persisted.narrativeTime).toBeDefined();
    expect(persisted.nodes[0].timePlanRef).toEqual({ planId: 'point' });
  });
  it('applies an ordinary structural edit on a bound scene while retaining the on-disk carrier', async () => {
    const { root, file } = fixture(true);
    const before = readFileSync(file);
    const starts = controls.effectsStarted;
    // CR-58（round-4）：载体保留按内容断言（非仅 presence）——结构写后 carrier 深相等。
    const carrierBefore = structuredClone(loadProject(root)!.scene_graph!.narrativeTime!);
    const response = await updateTool(root, {
      autoApply: true,
      actions: [
        { op: 'update_scene', scene: { id: 'scene', presentationOrder: { chapter: 6, pos: 0 } } },
      ],
    });
    expect(response.metadata).toMatchObject({ ok: true, applied: true, sceneCount: 2 });
    expect(response.effectEvidence).toMatchObject({ applied: true });
    expect(controls.effectsStarted).toBe(starts + 1);
    // CR-50: the model-visible success response carries only the detached structural projection.
    // CR-58：黑名单之外加严格结构等式——data 必须 deep-equal 落盘图剥除载体后的完整投影，
    // 任何新增载体字段（明日加的 anchors 变体等）泄漏都会在此失败；planId 值同样不得出现。
    const serialized = JSON.stringify(response.metadata);
    expect(serialized).not.toContain('timePlanRef');
    expect(serialized).not.toContain('narrativeTime');
    expect(serialized).not.toContain('anchors');
    expect(serialized).not.toContain('calendars');
    expect(serialized).not.toContain('"point"');
    // The persisted graph keeps both the carrier and the binding — the strip is a projection.
    const persisted = loadProject(root)!.scene_graph!;
    expect(persisted.narrativeTime).toEqual(carrierBefore);
    expect(persisted.nodes.find((n) => n.id === 'scene')!.timePlanRef).toEqual({ planId: 'point' });
    const expectedStrip = JSON.parse(JSON.stringify(persisted));
    delete expectedStrip.narrativeTime;
    for (const node of expectedStrip.nodes) delete node.timePlanRef;
    expect((response.metadata as { data?: unknown }).data).toEqual(expectedStrip);
    expect(readFileSync(file)).not.toEqual(before);
  });
  it('treats an empty structural autoApply call as an honest no-op with no write (CR-39)', async () => {
    const { root, file } = fixture(true);
    const before = readFileSync(file);
    const starts = controls.effectsStarted;
    const response = await updateTool(root, { autoApply: true, actions: [] });
    expect(response.metadata).toMatchObject({ ok: true, applied: false, reason: 'no_change' });
    expect(response.output).toContain('未落盘');
    expect(response.effectEvidence).toBeUndefined();
    expect(readFileSync(file)).toEqual(before);
    expect(controls.effectsStarted).toBe(starts);
  });
  it('unbinds via planChange (planId null) and only then removes the bound scene structurally (CR-56)', async () => {
    const { root, workId } = fixture(true);
    // 边界拒绝语指出的出路必须真实存在：planChange replace 以 bindings planId:null 显式解绑
    // （scenePlanService projectChange 对 null → delete timePlanRef），载体保留；解绑后该场景
    // 的结构删除回到普通结构编辑领地。
    const request = {
      expectedSource: await basis(root),
      operation: {
        kind: 'replace' as const,
        next: authorCarrier(workId),
        bindings: [{ sceneId: 'scene', planId: null }],
      },
    };
    const unbound = await updateTool(
      root,
      { planChange: request },
      scope(root, workId),
      noopValidate,
    );
    expect(unbound.metadata).toMatchObject({
      type: 'author_time_plan_commit',
      ok: true,
      status: 'committed',
    });
    const afterUnbind = loadProject(root)!.scene_graph!;
    expect(afterUnbind.nodes.find((n) => n.id === 'scene')!.timePlanRef).toBeUndefined();
    expect(afterUnbind.narrativeTime).toBeDefined();
    const removed = await updateTool(root, {
      autoApply: true,
      actions: [
        { op: 'remove_edge', id: 'edge' },
        { op: 'remove_scene', id: 'scene' },
      ],
    });
    expect(removed.metadata).toMatchObject({ ok: true, applied: true });
    expect(loadProject(root)!.scene_graph!.nodes.map((n) => n.id)).toEqual(['fork']);
  });
  it('fails closed on duplicate node ids near bindings — corrupt-graph defense (CR-59)', async () => {
    const { root, file } = fixture(true);
    // schema 不强制 node.id 唯一（损坏图，scene-graph-analytics.ts 既有注释）；绑定比对的
    // id→Map 折叠在重复 id 上不可靠。手工注入重复 id 后，任何结构操作必须 fail-closed。
    const document = loadProject(root)!;
    const twin = structuredClone(document.scene_graph!.nodes.find((n) => n.id === 'scene')!);
    twin.title = '重复孪生';
    document.scene_graph!.nodes.push(twin);
    saveProject(root, document);
    const before = readFileSync(file);
    const response = await updateTool(root, {
      autoApply: true,
      actions: [{ op: 'update_scene', scene: { id: 'scene', summary: '普通编辑也不放行' } }],
    });
    expect(response.output).toContain('重复节点 id');
    expect(response.output).toContain('scene');
    expect(response.output).not.toContain('point');
    expect(response.metadata).toEqual({
      ok: false,
      applied: false,
      reason: 'projection-validation-failed',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(readFileSync(file)).toEqual(before);
  });
  it('caps the refusal disclosure list for large binding-change sets (CR-60)', async () => {
    const { root, file } = fixture(true);
    const before = readFileSync(file);
    // 10 个携带 timePlanRef 的 add_scene 一次报 10 处新增绑定——披露必须有界：前 8 处 + 剩余计数。
    const actions = Array.from({ length: 10 }, (_, i) => ({
      op: 'add_scene' as const,
      scene: { id: `sneak-${i}`, timePlanRef: { planId: 'point' } },
    }));
    const response = await updateTool(root, { autoApply: true, actions });
    expect(response.output).toContain('另 2 处');
    expect(response.output.match(/sneak-\d/g)?.length).toBe(8);
    expect(response.output).not.toContain('sneak-8');
    expect(response.metadata).toEqual({
      ok: false,
      applied: false,
      reason: 'projection-validation-failed',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });
    expect(readFileSync(file)).toEqual(before);
  });
  it('keeps the planChange positives working alongside the boundary', async () => {
    const { root, workId } = fixture(true);
    // On a fully populated carrier graph (the world the boundary guards) a real plan mutation
    // still commits through the planChange lane — the boundary only governs raw actions.
    const response = await updateTool(
      root,
      { planChange: await migration(root) },
      scope(root, workId),
      noopValidate,
    );
    expect(response.metadata).toMatchObject({
      type: 'author_time_plan_commit',
      ok: true,
      status: 'committed',
    });
  });
});
