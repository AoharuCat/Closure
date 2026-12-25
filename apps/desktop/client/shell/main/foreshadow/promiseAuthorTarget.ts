import path from 'node:path';
import {
  applyPromiseLifecycleActions,
  requireProjectDocumentLenient,
  promiseRegistrySchema,
  sameSourceIdentity,
  sameSourceRevision,
  sceneGraphSchema,
  type AuthorApplyTarget,
  type SourceRef,
} from '@closure/shared-contracts';
import { promiseAuthorCommitInputSchema } from '@closure/shared-contracts/server';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { observeSourceLive, resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { readNativeChapterProjectDocumentWithSha } from '../runtime/nativeChapterSourceReceipt';

export const PROMISE_AUTHOR_PROPOSAL_KIND = 'promise-author-change';
type FieldTarget = Extract<AuthorApplyTarget, { targetKind: 'creative-field' }>;

/** Strict source capture for the existing author lane. Never repairs/quarantines a failed read. */
export function readPromiseAuthorDocument(projectDir: string, expected?: SourceRef) {
  assertSafePath(projectDir);
  assertWithinProject(projectDir, path.join(projectDir, 'project.yaml'));
  const work = resolveProjectWorkIdentity(projectDir);
  if (!work.ok) throw new Error(`promise-author/${work.errorKind}`);
  const observed = observeSourceLive(projectDir, {
    work: work.identity,
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!observed.ok) throw new Error(`promise-author/${observed.errorKind}`);
  const source = observed.observation.ref;
  if (expected && (!sameSourceIdentity(source, expected) || !sameSourceRevision(source, expected)))
    throw new Error('promise-author/source-conflict');
  const raw = readNativeChapterProjectDocumentWithSha(projectDir);
  if (raw.sha256 !== source.contentHash) throw new Error('promise-author/source-conflict');
  const document = requireProjectDocumentLenient(raw.doc, 'readPromiseAuthorDocument');
  if (document.meta.id !== work.identity.workId) throw new Error('promise-author/work-conflict');
  return { source, document };
}

/** Called synchronously under the ORIGINAL author lane's project lock and native effect admission.
 * This projects intent only; its returned target uses the lane's existing bounded field writer. */
export function preparePromiseAuthorTarget(
  projectDir: string,
  target: FieldTarget,
): { ok: true; target: FieldTarget } | { ok: false; reason: string } {
  try {
    if (
      target.targetId !== 'promise_registry' ||
      target.ops.length !== 1 ||
      target.ops[0].action !== 'merge'
    )
      throw new Error('promise-author/target-invalid');
    const request = promiseAuthorCommitInputSchema.parse(target.ops[0].data);
    if (path.resolve(request.projectDir) !== path.resolve(projectDir))
      throw new Error('promise-author/project-conflict');
    if (
      request.actions.some(
        (action) => action.type === 'add_promise' && action.firstBeat !== undefined,
      )
    )
      throw new Error('promise-author/accepted-facts-forbidden');
    const { document } = readPromiseAuthorDocument(projectDir, request.expectedSource);
    if (target.outputFieldVersion !== (document.field_metadata?.promise_registry?.version ?? 0) + 1)
      throw new Error('promise-author/field-version-conflict');
    const registry = promiseRegistrySchema.parse(document.promise_registry ?? {});
    const actions = request.actions.map((action) =>
      action.type === 'add_promise' &&
      !registry.promises.some((row) => row.id === action.promise.id)
        ? { ...action, promise: { ...action.promise, source_type: 'manual' as const } }
        : action,
    );
    const next = applyPromiseLifecycleActions(registry, actions, {
      graph: document.scene_graph ?? sceneGraphSchema.parse({}),
      episodes: document.episode_outlines ?? [],
    });
    return { ok: true, target: { ...target, ops: [{ action: 'set', data: next }] } };
  } catch (error) {
    // This function has no effects. Preserve the exact pre-effect refusal for native settlement.
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
