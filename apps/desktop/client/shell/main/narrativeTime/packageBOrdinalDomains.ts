import {
  readOrdinalDomainRefSchema,
  sceneGraphSchema,
  sameSourceRevision,
  type ReadOrdinalDomainOptions,
  type ReadOrdinalDomainRef,
} from '@closure/shared-contracts';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../runtime/nativeChapterSourceReceipt';
import {
  invalidateObserverProjectCache,
  observeSourceLive,
  resolveProjectWorkIdentity,
} from '../fs/sourceObserver';
import { invalidateParsedProjectDocumentCache } from '../sync';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';

/** Read-only registration metadata for the native author question owner.
 * Only an explicit ordinal-precision, calendarless carrier registers an ordinal
 * domain. Its author anchor VALUE never supplies an actual time or read point.
 * The host must bind this exact source to its genuine original/question/answer;
 * a client echo of these locators is not native acceptance. */
export function readPackageBOrdinalDomainRegistrations(projectPath: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const identity = resolveProjectWorkIdentity(projectPath);
  if (!identity.ok) throw new Error('read-ordinal-registration-work-unavailable');
  const captureConsistent = () => {
    const snapshot = readNativeChapterProjectDocumentWithShaReadonly(projectPath);
    const observed = observeSourceLive(
      projectPath,
      { work: identity.identity, domain: 'project-document', sourceId: 'project.yaml' },
      signal,
    );
    const expectedVersion = String(
      (isPlainObject(snapshot.doc.meta) ? snapshot.doc.meta.version : undefined) ?? 0,
    );
    const matches =
      observed.ok &&
      observed.observation.ref.contentHash === snapshot.sha256 &&
      observed.observation.ref.revision === expectedVersion;
    return { snapshot, observed, matches };
  };
  let captured = captureConsistent();
  if (!captured.matches) {
    invalidateParsedProjectDocumentCache(projectPath);
    invalidateObserverProjectCache(projectPath);
    captured = captureConsistent();
  }
  if (!captured.matches || !captured.observed.ok)
    throw new Error('read-ordinal-registration-source-changed');
  const { snapshot, observed } = captured;
  const source = observed.observation.ref;
  const graph = sceneGraphSchema.safeParse(snapshot.doc.scene_graph ?? {});
  const registrations: ReadOrdinalDomainRef[] = [];
  const options: Extract<ReadOrdinalDomainOptions, { status: 'available' }>['options'] = [];
  if (graph.success && graph.data.narrativeTime?.workId === identity.identity.workId) {
    for (const anchor of graph.data.narrativeTime.anchors) {
      if (anchor.calendar || anchor.original.precision !== 'ordinal') continue;
      const ref = readOrdinalDomainRefSchema.parse({
        ...anchor.domain,
        registrationSource: source,
      });
      if (
        registrations.some(
          (item) => item.domainId === ref.domainId && item.revision === ref.revision,
        )
      )
        continue;
      registrations.push(ref);
      options.push({ ref, label: ref.domainId, unit: anchor.original.unit });
    }
  }
  const metadata: ReadOrdinalDomainOptions = options.length
    ? { status: 'available', options }
    : {
        status: 'unbound',
        reason: graph.success ? 'no-registered-ordinal-domain' : 'registration-unavailable',
      };
  const assertSourcesCurrent = () => {
    signal?.throwIfAborted();
    const current = observeSourceLive(projectPath, source, signal);
    if (!current.ok || !sameSourceRevision(source, current.observation.ref))
      throw new Error('read-ordinal-registration-source-changed');
  };
  assertSourcesCurrent();
  return { ...structuredClone({ metadata, registrations, source }), assertSourcesCurrent };
}

import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
registerDbRuntimePorts({
  packageBOrdinalDomains: {
    readPackageBOrdinalDomainRegistrations: readPackageBOrdinalDomainRegistrations as never,
  },
});
