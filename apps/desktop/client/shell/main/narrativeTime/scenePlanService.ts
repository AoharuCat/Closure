import { BYTE_LIMIT } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  commitSceneGraphStructureInputSchema,
  retainScenePlanState,
  hasScenePlanState,
  canonical,
  type SceneGraphStructure,
} from '@closure/shared-contracts';
import path from 'node:path';
import {
  requireProjectDocumentLenient,
  sceneGraphSchema,
  sameSourceIdentity,
  sameSourceRevision,
  scenePlanChangeRequestSchema,
  previewAuthorCalendarMigration,
  previewAuthorCalendarRollback,
  validateAuthorTimeReplacement,
  resolveSceneTimePlan,
  parseScenePlanTimeQuery,
  queryScenePlanTime,
  type SceneGraph,
  type SourceRef,
  type ScenePlanChangeRequest,
  type AuthorCalendarMigrationReceipt,
} from '@closure/shared-contracts';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { observeSourceLive, resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  readNativeChapterProjectDocumentWithSha,
} from '../runtime/nativeChapterSourceReceipt';

export interface ScenePlanHostContext {
  readonly source: 'user' | 'agent';
  readonly signal?: AbortSignal;
  /** Host-owned scope/epoch/authorization check. Never reconstructed from request data. */
  readonly assertCurrent: () => Promise<void>;
}
type Failure = { ok: false; code: string; message: string; effect: 'none' | 'unknown' };
const refuse = (code: string, message: string): Failure => ({
  ok: false,
  code,
  message,
  effect: 'none',
});
class PlanAdmissionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
function assertActive(context: ScenePlanHostContext): void {
  if (context.signal?.aborted)
    throw new PlanAdmissionError('cancelled', 'Scene plan operation was cancelled');
}
/** Host scope/authorization failures keep their own typed code instead of degrading to save-failed. */
async function assertScopeCurrent(context: ScenePlanHostContext): Promise<void> {
  try {
    await context.assertCurrent();
  } catch (error) {
    if (error instanceof PlanAdmissionError) throw error;
    // An abort landing exactly during host revalidation is a cancellation, not scope drift.
    if (context.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw new PlanAdmissionError(
        'cancelled',
        'Scene plan operation was cancelled during host revalidation',
      );
    }
    throw new PlanAdmissionError(
      'host-scope-changed',
      `Host scope/authorization no longer current: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
function readCurrent(projectDir: string, expected?: SourceRef) {
  assertSafePath(projectDir);
  assertWithinProject(projectDir, path.join(projectDir, 'project.yaml'));
  const identity = resolveProjectWorkIdentity(projectDir);
  if (!identity.ok)
    throw new PlanAdmissionError(identity.errorKind, 'Project identity could not be verified');
  const observation = observeSourceLive(projectDir, {
    work: identity.identity,
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!observation.ok) throw new PlanAdmissionError(observation.errorKind, observation.message);
  const source = observation.observation.ref;
  if (expected && (!sameSourceIdentity(expected, source) || !sameSourceRevision(expected, source)))
    throw new PlanAdmissionError('conflict', 'Project source revision or content changed');
  const raw = readNativeChapterProjectDocumentWithSha(projectDir);
  if (source.contentHash !== raw.sha256)
    throw new PlanAdmissionError('conflict', 'Project changed during source capture');
  // Parse without invoking the legacy quarantine/bootstrap loader on a failed read.
  const document = requireProjectDocumentLenient(raw.doc, 'scenePlanService.readCurrent');
  if (document.meta.id !== identity.identity.workId)
    throw new PlanAdmissionError('conflict', 'Project identity changed during source capture');
  if (
    document.scene_graph?.narrativeTime &&
    document.scene_graph.narrativeTime.workId !== identity.identity.workId
  ) {
    throw new PlanAdmissionError('wrong-work', 'Author plans belong to another work');
  }
  return { source, raw, document, workId: identity.identity.workId };
}

/** Companion fields come from the very same admitted document as the returned source. */
function authorSceneCompanions(document: ReturnType<typeof requireProjectDocumentLenient>) {
  return {
    ...(document.episode_outlines !== undefined
      ? { episodeOutlines: structuredClone(document.episode_outlines) }
      : {}),
    ...(document.promise_registry !== undefined
      ? { promiseRegistry: structuredClone(document.promise_registry) }
      : {}),
  };
}

function projectChange(
  graph: SceneGraph,
  request: ScenePlanChangeRequest,
  workId: string,
): { ok: true; graph: SceneGraph; receipt?: AuthorCalendarMigrationReceipt } | Failure {
  const operation = request.operation;
  const next = structuredClone(graph);
  let receipt: AuthorCalendarMigrationReceipt | undefined;
  if (operation.kind === 'replace') {
    if (operation.next.workId !== workId)
      return refuse('wrong-work', 'Author plans belong to another work');
    const valid = validateAuthorTimeReplacement(graph.narrativeTime, operation.next);
    if (!valid.ok) return refuse(valid.code, valid.message);
    next.narrativeTime = structuredClone(valid.value);
    const seen = new Set<string>();
    for (const binding of operation.bindings) {
      const nodes = next.nodes.filter((node) => node.id === binding.sceneId);
      if (seen.has(binding.sceneId) || nodes.length !== 1)
        return refuse(
          'invalid-input',
          'Scene binding must identify one existing scene exactly once',
        );
      seen.add(binding.sceneId);
      if (binding.planId === null) delete nodes[0].timePlanRef;
      else nodes[0].timePlanRef = { planId: binding.planId };
    }
  } else {
    if (!graph.narrativeTime)
      return refuse('absent', 'No author calendar exists to migrate or restore');
    if (operation.kind === 'migrate-calendar') {
      const migrated = previewAuthorCalendarMigration(graph.narrativeTime, operation.migration);
      if (!migrated.ok) return refuse(migrated.code, migrated.message);
      receipt = migrated.value;
      // Decouple the returned receipt from the intermediate graph object.
      next.narrativeTime = structuredClone(migrated.value.after);
    } else {
      const rolled = previewAuthorCalendarRollback(operation.receipt, graph.narrativeTime);
      if (!rolled.ok) return refuse(rolled.code, rolled.message);
      next.narrativeTime = rolled.value;
    }
  }
  const parsed = sceneGraphSchema.safeParse(next);
  if (!parsed.success) return refuse('invalid-input', parsed.error.message);
  return { ok: true, graph: parsed.data, ...(receipt ? { receipt } : {}) };
}

/** Author plans stay in graph order. Missing dates and legacy ordinals are never inferred. */
export async function readScenePlans(projectDir: string) {
  try {
    return await withProjectLock(projectDir, () => {
      const current = readCurrent(projectDir);
      const graph = current.document.scene_graph;
      return {
        ok: true as const,
        source: current.source,
        ...(graph?.narrativeTime ? { narrativeTime: structuredClone(graph.narrativeTime) } : {}),
        scenes: (graph?.nodes ?? []).map((node) => ({
          sceneId: node.id,
          storyTime: node.storyTime,
          ...(node.storyTimeLabel !== undefined ? { storyTimeLabel: node.storyTimeLabel } : {}),
          presentationOrder: { ...node.presentationOrder },
          ...(node.timePlanRef
            ? {
                timePlanRef: { ...node.timePlanRef },
                authorTimePlan: resolveSceneTimePlan(graph!, node.timePlanRef),
              }
            : { timeStatus: 'unknown' as const }),
        })),
      };
    });
  } catch (error) {
    return refuse(
      error instanceof PlanAdmissionError ? error.code : 'read-failed',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Typed author queries use one locked source capture. Scope and
 * cancellation are checked again before the captured result can leave the lock. */
export async function queryScenePlans(
  projectDir: string,
  input: unknown,
  context: ScenePlanHostContext,
) {
  try {
    assertActive(context);
    const request = parseScenePlanTimeQuery(input);
    if (!request.ok) return refuse(request.code, request.message);
    return await withProjectLock(projectDir, async () => {
      await assertScopeCurrent(context);
      assertActive(context);
      const current = readCurrent(projectDir, request.value.expectedSource);
      if (request.value.workId !== current.workId)
        return refuse('wrong-work', 'Time query belongs to another work');
      const result = queryScenePlanTime(
        current.document.scene_graph ?? { nodes: [] },
        request.value,
        { signal: context.signal },
      );
      if (!result.ok) return refuse(result.code, result.message);
      await assertScopeCurrent(context);
      assertActive(context);
      return {
        ok: true as const,
        source: current.source,
        interpretation: 'author-intent' as const,
        answer: result.value,
      };
    });
  } catch (error) {
    return refuse(
      error instanceof PlanAdmissionError ? error.code : 'read-failed',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Full graph for the author UI from the same locked capture; the agent summary wire stays unchanged. */
export async function readScenePlanDocument(projectDir: string, context: ScenePlanHostContext) {
  try {
    assertActive(context);
    return await withProjectLock(projectDir, async () => {
      await assertScopeCurrent(context);
      assertActive(context);
      const current = readCurrent(projectDir);
      const graph = current.document.scene_graph;
      return {
        ok: true as const,
        status: 'read' as const,
        source: current.source,
        ...(graph ? { graph: structuredClone(graph) } : {}),
        ...authorSceneCompanions(current.document),
      };
    });
  } catch (error) {
    return refuse(
      error instanceof PlanAdmissionError ? error.code : 'read-failed',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Shared preview/commit path. Preview never writes or advances any revision. */
export async function changeScenePlans(
  projectDir: string,
  input: unknown,
  mode: 'preview' | 'commit',
  context: ScenePlanHostContext,
) {
  const request = scenePlanChangeRequestSchema.safeParse(input);
  if (!request.success) return refuse('invalid-input', request.error.message);
  let writing = false;
  let beforeHash: string | undefined;
  try {
    assertActive(context);
    return await withProjectLock(projectDir, async () => {
      await assertScopeCurrent(context);
      assertActive(context);
      // Resolve every async dependency/host check before the final synchronous source capture.
      const { prepareScenePlanEdit } = await import('../sync');
      const native =
        mode === 'commit' ? await assertNativeChapterSourceCurrent(projectDir) : undefined;
      await assertScopeCurrent(context);
      assertActive(context);
      const current = readCurrent(projectDir, request.data.expectedSource);
      const graph = current.document.scene_graph ?? sceneGraphSchema.parse({});
      const projected = projectChange(graph, request.data, current.workId);
      if (!projected.ok) return projected;
      assertActive(context);
      // Canonical (key-order-insensitive) equality: retainScenePlanState re-appends timePlanRef
      // last, so raw JSON.stringify would misreport a semantically identical graph as changed.
      const unchanged = canonical(projected.graph) === canonical(graph);
      if (mode === 'preview' || unchanged)
        return {
          ok: true as const,
          status: unchanged ? ('unchanged' as const) : ('preview' as const),
          source: current.source,
          graph: projected.graph,
          ...authorSceneCompanions(current.document),
          ...(projected.receipt ? { receipt: projected.receipt } : {}),
        };
      if (current.document.field_metadata?.scene_graph?.locked)
        return refuse('locked', 'Scene graph is locked');
      const prepared = prepareScenePlanEdit(projectDir, projected.graph, current.source, {
        source: context.source,
        reason: 'Author calendar/time plan change',
      });
      if (prepared.byteLength > BYTE_LIMIT)
        return refuse(
          'range',
          'The complete project document would exceed its readable UTF-8 source limit',
        );
      // No await between this last actual-content check and the existing synchronous atomic writer.
      const before = readCurrent(projectDir, current.source);
      assertActive(context);
      beforeHash = before.raw.sha256;
      native?.markEffectStarted();
      writing = true;
      const commitRes = prepared.commit();
      if (!commitRes.applied) return refuse('source-conflict', 'scene-plan-source-conflict');
      const after = readCurrent(projectDir);
      const mutation = nativeChapterCreativeMutations(
        'scene_graph',
        before.raw.doc,
        after.raw.doc,
        { before: before.raw, after: after.raw },
      );
      await native?.recordSourceMutation(mutation);
      return {
        ok: true as const,
        status: 'committed' as const,
        source: after.source,
        graph: after.document.scene_graph!,
        ...authorSceneCompanions(after.document),
        nativeChapterSourceMutation: mutation,
        ...(projected.receipt ? { receipt: projected.receipt } : {}),
      };
    });
  } catch (error) {
    let effect: 'none' | 'unknown' = writing ? 'unknown' : 'none';
    if (writing && beforeHash) {
      try {
        if (readNativeChapterProjectDocumentWithSha(projectDir).sha256 === beforeHash)
          effect = 'none';
      } catch {
        /* Unreadable is unknown. */
      }
    }
    return {
      ok: false as const,
      code: error instanceof PlanAdmissionError ? error.code : 'save-failed',
      message: error instanceof Error ? error.message : String(error),
      effect,
    };
  }
}

/** Structural author operation uses the same source capture, FIFO and effect evidence as plans. */
export async function commitSceneGraphStructure(
  projectDir: string,
  input: unknown,
  context: ScenePlanHostContext,
) {
  const request = commitSceneGraphStructureInputSchema.safeParse(input);
  if (!request.success)
    return refuse(
      request.error.issues.some((issue) => issue.message.startsWith('range:'))
        ? 'range'
        : 'invalid-input',
      request.error.message,
    );
  let writing = false;
  let beforeHash: string | undefined;
  try {
    assertActive(context);
    return await withProjectLock(projectDir, async () => {
      await assertScopeCurrent(context);
      assertActive(context);
      // Resolve every async dependency/host check before the final synchronous source capture.
      const { prepareSceneGraphStructureEdit } = await import('../sync');
      const native = await assertNativeChapterSourceCurrent(projectDir);
      await assertScopeCurrent(context);
      assertActive(context);
      const current = readCurrent(projectDir, request.data.expectedSource);
      const graph = current.document.scene_graph ?? sceneGraphSchema.parse({});
      const projected = {
        ok: true as const,
        graph: retainScenePlanState(graph, request.data.next),
      };
      assertActive(context);
      if (current.document.field_metadata?.scene_graph?.locked)
        return refuse('locked', 'Scene graph is locked');
      // Same canonical equality as the plan path above — see the comment there.
      const unchanged =
        current.document.scene_graph !== undefined &&
        canonical(projected.graph) === canonical(graph);
      if (unchanged)
        return {
          ok: true as const,
          status: 'unchanged' as const,
          source: current.source,
          graph: projected.graph,
          ...authorSceneCompanions(current.document),
        };
      // Measure the complete, validated, exact persistence serialization, including all other
      // fields, final metadata and YAML escaping. Transport character admission is independent.
      const prepared = prepareSceneGraphStructureEdit(projectDir, projected.graph, current.source, {
        source: context.source,
        reason: 'Scene structure change',
      });
      if (prepared.byteLength > BYTE_LIMIT)
        return refuse(
          'range',
          'The complete project document would exceed its readable UTF-8 source limit',
        );
      // No await between this last actual-content check and the existing synchronous atomic writer.
      const before = readCurrent(projectDir, current.source);
      assertActive(context);
      beforeHash = before.raw.sha256;
      native?.markEffectStarted();
      writing = true;
      const commitRes = prepared.commit();
      if (!commitRes.applied) return refuse('source-conflict', 'scene-plan-source-conflict');
      const after = readCurrent(projectDir);
      const mutation = nativeChapterCreativeMutations(
        'scene_graph',
        before.raw.doc,
        after.raw.doc,
        { before: before.raw, after: after.raw },
      );
      await native?.recordSourceMutation(mutation);
      return {
        ok: true as const,
        status: 'committed' as const,
        source: after.source,
        graph: after.document.scene_graph!,
        ...authorSceneCompanions(after.document),
        nativeChapterSourceMutation: mutation,
      };
    });
  } catch (error) {
    let effect: 'none' | 'unknown' = writing ? 'unknown' : 'none';
    if (writing && beforeHash) {
      try {
        if (readNativeChapterProjectDocumentWithSha(projectDir).sha256 === beforeHash)
          effect = 'none';
      } catch {
        /* Unreadable is unknown. */
      }
    }
    return {
      ok: false as const,
      code: error instanceof PlanAdmissionError ? error.code : 'save-failed',
      message: error instanceof Error ? error.message : String(error),
      effect,
    };
  }
}

/** Unversioned compatibility is deliberately restricted to genuinely planless graphs. */
export async function syncLegacySceneGraph(
  projectDir: string,
  input: unknown,
  context: ScenePlanHostContext,
): Promise<void> {
  const incoming = sceneGraphSchema.parse(input);
  await withProjectLock(projectDir, async () => {
    await assertScopeCurrent(context);
    assertActive(context);
    const { prepareSceneGraphStructureEdit } = await import('../sync');
    const native = await assertNativeChapterSourceCurrent(projectDir);
    await assertScopeCurrent(context);
    assertActive(context);
    const current = readCurrent(projectDir);
    if (hasScenePlanState(current.document.scene_graph) || hasScenePlanState(incoming))
      throw new Error('scene-graph-cas-required');
    // Same protected-state invariant also rejects duplicate IDs before any effect.
    retainScenePlanState(
      current.document.scene_graph ?? sceneGraphSchema.parse({}),
      incoming as SceneGraphStructure,
    );
    if (current.document.field_metadata?.scene_graph?.locked)
      throw new Error('Scene graph is locked');
    const prepared = prepareSceneGraphStructureEdit(projectDir, incoming, current.source, {
      source: context.source,
      reason: '用户编辑了 scene_graph',
    });
    if (prepared.byteLength > BYTE_LIMIT)
      throw new PlanAdmissionError(
        'range',
        'The complete project document would exceed its readable UTF-8 source limit',
      );
    const before = readCurrent(projectDir, current.source);
    assertActive(context);
    native?.markEffectStarted();
    const commitRes = prepared.commit();
    if (!commitRes.applied) throw new Error('scene-plan-source-conflict');
    const after = readCurrent(projectDir);
    await native?.recordSourceMutation(
      nativeChapterCreativeMutations('scene_graph', before.raw.doc, after.raw.doc, {
        before: before.raw,
        after: after.raw,
      }),
    );
    try {
      await assertScopeCurrent(context);
      assertActive(context);
    } catch {
      // The write already landed inside commit(); refusing it here would retract a performed
      // write into a false save failure. Pre-commit asserts above carry the CAS guarantee.
    }
  });
}
