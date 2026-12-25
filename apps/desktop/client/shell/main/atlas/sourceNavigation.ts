import { z } from 'zod';
import {
  isId,
  ownValue,
  stableStringify,
  type AuthorityRef,
} from '@closure/shared-contracts/atlas';
import { sourceLifecycleRefSchema as sourceRefSchema } from '@closure/shared-contracts';
import type { GraphNavigationTarget } from '@closure/shared-contracts/contracts/character-graph-bridge';
import { AtlasRepositoryError } from '@closure/creative-domains/atlas/repository';
import { createCharacterGraphNavigationDelivery } from '../characterGraph/navigationDelivery';
import { assertQualifiedSourceReadsCurrent, qualifySource } from '../fs/sourceObserver';
import type { installAtlasNativeHost } from './nativeActions';
import { atlasSourceRef } from './qualification';

export type AtlasAuthorSourceNative = Pick<
  ReturnType<typeof installAtlasNativeHost>,
  'projectId' | 'projectPath' | 'openAuthoredRead'
>;

const index = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const selector = { mapRevision: index, entityId: z.string().refine(isId), entityVersion: index };
const requestSchema = z.discriminatedUnion('collection', [
  z.object({ ...selector, collection: z.literal('objects'), sourceIndex: index }).strict(),
  z.object({ ...selector, collection: z.literal('connections'), sourceIndex: index }).strict(),
  // A binding has one target, not a sourceRefs array. Its only source slot is 0.
  z.object({ ...selector, collection: z.literal('bindings'), sourceIndex: z.literal(0) }).strict(),
]);
export type AtlasSourceNavigationRequest = z.infer<typeof requestSchema>;
export type AtlasSourceNavigationUnavailableReason =
  | 'invalid-request'
  | 'map-revision-changed'
  | 'entity-missing'
  | 'entity-version-changed'
  | 'source-missing'
  | 'unsupported-authority'
  | 'invalid-source-ref'
  | 'work-mismatch'
  | 'unsupported-domain'
  | 'source-stale'
  | 'source-unverified'
  | 'source-unavailable'
  | 'source-changed'
  | 'author-read-unavailable'
  | 'native-authority-unavailable'
  | 'navigation-unavailable';
export type AtlasSourceNavigationResult =
  | { status: 'ready'; target: Extract<GraphNavigationTarget, { kind: 'chapter' }> }
  | { status: 'unavailable'; reason: AtlasSourceNavigationUnavailableReason; detail?: string };

const unavailable = (
  reason: AtlasSourceNavigationUnavailableReason,
  detail?: string,
): AtlasSourceNavigationResult => ({
  status: 'unavailable',
  reason,
  ...(detail === undefined ? {} : { detail }),
});

/** Main author-current endpoint. Input selects a stored locator; it supplies no authority.
 * SourceRef has no accepted span anchor: the existing FD delivery returns a whole chapter.
 */
export async function resolveAtlasAuthorSourceNavigation(
  native: AtlasAuthorSourceNative,
  input: unknown,
  { signal }: { signal: AbortSignal },
): Promise<AtlasSourceNavigationResult> {
  signal.throwIfAborted();
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return unavailable('invalid-request');
  try {
    const read = await native.openAuthoredRead();
    signal.throwIfAborted();
    await read.assertCurrent();
    signal.throwIfAborted();
    const request = parsed.data,
      workspace = read.workspace;
    if (read.projectPath !== native.projectPath || workspace.projectId !== native.projectId)
      return unavailable('work-mismatch');
    if (workspace.revision !== request.mapRevision) return unavailable('map-revision-changed');
    let stored: AuthorityRef | undefined;
    if (request.collection === 'bindings') {
      const binding = ownValue(workspace.bindings, request.entityId);
      if (!binding) return unavailable('entity-missing');
      if (binding.version !== request.entityVersion) return unavailable('entity-version-changed');
      stored = binding.target;
    } else {
      const entity =
        request.collection === 'objects'
          ? ownValue(workspace.objects, request.entityId)
          : ownValue(workspace.connections, request.entityId);
      if (!entity) return unavailable('entity-missing');
      if (entity.version !== request.entityVersion) return unavailable('entity-version-changed');
      stored = entity.sourceRefs[request.sourceIndex];
    }
    if (!stored) return unavailable('source-missing');
    if (stored.authority !== 'closure:source-lifecycle')
      return unavailable('unsupported-authority');
    const source = sourceRefSchema.safeParse(stored.payload);
    if (!source.success || stableStringify(atlasSourceRef(source.data)) !== stableStringify(stored))
      return unavailable('invalid-source-ref');
    const ref = source.data;
    if (
      ref.work.namespace !== 'project' ||
      ref.work.registryId !== native.projectId ||
      ref.work.workId !== read.workId
    )
      return unavailable('work-mismatch');
    if (ref.domain !== 'chapter-file') return unavailable('unsupported-domain');
    const qualified = await qualifySource({ projectPath: read.projectPath, ref, signal });
    signal.throwIfAborted();
    if (qualified.status !== 'current') {
      const reason =
        qualified.status === 'stale'
          ? 'source-stale'
          : qualified.status === 'unverified'
            ? 'source-unverified'
            : 'source-unavailable';
      return unavailable(reason, qualified.reason);
    }
    const deliver = createCharacterGraphNavigationDelivery({
      projectId: native.projectId,
      projectPath: read.projectPath,
      assertCurrent: read.assertCurrent,
    });
    const result = await deliver(
      { kind: 'chapter', projectId: native.projectId, chapterId: ref.sourceId, source: ref },
      { signal },
    );
    signal.throwIfAborted();
    if (result.status !== 'ready')
      return unavailable(result.status === 'stale' ? 'source-changed' : 'navigation-unavailable');
    if (result.target.kind !== 'chapter') return unavailable('navigation-unavailable');
    await read.assertCurrent();
    signal.throwIfAborted();
    // Keep the real qualification witness last, after every asynchronous bookend.
    assertQualifiedSourceReadsCurrent([qualified]);
    return { status: 'ready', target: result.target };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AtlasRepositoryError)
      return unavailable('author-read-unavailable', error.code);
    if (error instanceof Error && error.message === 'recall-qualified-source-changed')
      return unavailable('source-changed');
    if (error instanceof Error && error.message.startsWith('native IPC: '))
      return unavailable('native-authority-unavailable', error.message);
    throw error;
  }
}
