import { assetCardsSchema, sameReadOrdinalDomain } from '@closure/shared-contracts';
import {
  sourceRefSchema,
  SOURCE_DOMAIN_KINDS,
  type SourceRef,
} from '@closure/shared-contracts/contracts/source-lifecycle';
import {
  cloneJson,
  isRecord,
  stableStringify,
  type AuthorityRef,
  type Entity,
  type HistoryEntry,
  type AtlasWorkspace,
  type Qualification,
  type QualificationPort,
  type ReadScope,
} from '@closure/shared-contracts/atlas';
import {
  qualifySource,
  qualifyDerived,
  assertQualifiedSourceReadsCurrent,
} from '../fs/sourceObserver';
import type { NarrativeReadScope } from '../db/narrativeReadQualification';
import type { ActualTimeRead, AcceptedPatchTimeWork } from '../narrativeTime/acceptedPatchTimes';
import { readNativeChapterProjectDocumentWithSha } from '../runtime/nativeChapterSourceReceipt';
import { projectAtlasStory, type StoryEventQualification } from './storyProjection';
import {
  parseAtlasBindingTarget,
  readAtlasBindingCatalog,
  type AtlasBindingRead,
} from './bindingTargets';

export const atlasSourceRef = (ref: SourceRef): AuthorityRef => ({
  authority: 'closure:source-lifecycle',
  id: ref.domain + ':' + ref.sourceId,
  ...(ref.revision === undefined ? {} : { revision: ref.revision }),
  payload: cloneJson(ref),
});
const result = (status: Qualification['status'], code?: string): Qualification => ({
  status,
  sourceVersions: [],
  diagnostics: code
    ? [
        {
          code,
          message: 'The actual source, native scope or character knowledge is not qualified.',
        },
      ]
    : [],
});

function sourceQualifier(input: {
  projectId: string;
  workId: string;
  projectPath: string;
  signal?: AbortSignal;
  charge(): void;
  assertCurrent(): Promise<void>;
  native?: NarrativeReadScope;
  bindingRead?: AtlasBindingRead;
}) {
  const sources: Awaited<ReturnType<typeof qualifySource>>[] = [];
  const refs = new Map<string, SourceRef>();
  const bindings = new Map<string, AuthorityRef>();
  const catalog = () =>
    readAtlasBindingCatalog(
      input.bindingRead!,
      input.signal ?? new AbortController().signal,
      input.charge,
    );
  const qualify = async (ref: AuthorityRef): Promise<Qualification> => {
    if (ref.authority === 'closure:atlas-target') {
      const target = parseAtlasBindingTarget(ref);
      if (!target || !input.bindingRead) return result('unknown', 'atlas-binding-unqualified');
      const current = await catalog();
      if (
        !current.items.some((item) => {
          input.charge();
          return (
            item.kind === target.kind &&
            item.id === target.id &&
            stableStringify(item.ref) === stableStringify(ref)
          );
        })
      )
        return result('stale', 'atlas-binding-member-changed');
      const qualified = await qualify(atlasSourceRef(target.source));
      if (qualified.status === 'allowed') bindings.set(stableStringify(ref), ref);
      return qualified;
    }
    if (ref.authority !== 'closure:source-lifecycle')
      return result('unknown', 'atlas-source-unqualified');
    const parsed = sourceRefSchema.safeParse(ref.payload);
    if (!parsed.success || stableStringify(atlasSourceRef(parsed.data)) !== stableStringify(ref))
      return result('unknown', 'atlas-source-invalid');
    const source = parsed.data;
    if (
      source.work.namespace !== 'project' ||
      source.work.registryId !== input.projectId ||
      source.work.workId !== input.workId
    )
      return result('unknown', 'atlas-source-work');
    input.charge();
    const qualified = await qualifySource({
      projectPath: input.projectPath,
      ref: source,
      signal: input.signal,
    });
    if (qualified.status !== 'current')
      return result(
        qualified.status === 'stale' ? 'stale' : 'unknown',
        'atlas-source-' + qualified.status,
      );
    sources.push(qualified);
    if (SOURCE_DOMAIN_KINDS[source.domain] === 'derived') {
      input.charge();
      const derived = await qualifyDerived({
        projectPath: input.projectPath,
        product: source,
        signal: input.signal,
      });
      if (derived.status !== 'current')
        return result(
          derived.status === 'stale' ? 'stale' : 'unknown',
          'atlas-derived-' + derived.status,
        );
    }
    if (input.native && !(await input.native.qualifyRefs([source])))
      return result('unknown', 'atlas-source-horizon');
    refs.set(stableStringify(source), source);
    return { status: 'allowed', sourceVersions: [ref], diagnostics: [] };
  };
  const assertCurrent = async () => {
    if (bindings.size) {
      const current = await catalog();
      for (const ref of bindings.values())
        if (
          !current.items.some((item) => {
            input.charge();
            return stableStringify(item.ref) === stableStringify(ref);
          })
        )
          throw new Error('atlas-binding-member-changed');
    }
    for (const ref of refs.values()) {
      input.charge();
      const q = await qualifySource({ projectPath: input.projectPath, ref, signal: input.signal });
      if (q.status !== 'current') throw new Error('atlas-source-changed');
      if (SOURCE_DOMAIN_KINDS[ref.domain] === 'derived') {
        input.charge();
        if (
          (
            await qualifyDerived({
              projectPath: input.projectPath,
              product: ref,
              signal: input.signal,
            })
          ).status !== 'current'
        )
          throw new Error('atlas-derived-changed');
      }
    }
    await input.assertCurrent();
    for (const source of sources) {
      input.charge();
      assertQualifiedSourceReadsCurrent([source]);
    }
  };
  return { qualify, assertCurrent };
}

function entityRefs(entity: Entity): AuthorityRef[] {
  return [
    ...('sourceRefs' in entity ? entity.sourceRefs : []),
    ...('ruleRefs' in entity ? entity.ruleRefs : []),
    ...('target' in entity ? [entity.target] : []),
    ...('validityRef' in entity && entity.validityRef ? [entity.validityRef] : []),
    ...('timeRef' in entity && entity.timeRef ? [entity.timeRef] : []),
    ...('trajectoryRef' in entity && entity.trajectoryRef ? [entity.trajectoryRef] : []),
    ...('placement' in entity && entity.placement?.timeRef ? [entity.placement.timeRef] : []),
  ];
}
async function qualifyEntity(
  entity: Entity,
  qualifyRef: (ref: AuthorityRef) => Promise<Qualification>,
  scope: ReadScope,
) {
  const sourceVersions: AuthorityRef[] = [];
  for (const ref of [...entityRefs(entity), ...(scope.sourceScope ?? [])]) {
    const q = await qualifyRef(ref);
    if (q.status !== 'allowed') return q;
    sourceVersions.push(...q.sourceVersions);
  }
  return { status: 'allowed' as const, sourceVersions, diagnostics: [] };
}

/** Consume the genuine no-outline I1 read original. No episode or NativeReadContext is invented. */
export function createAtlasAuthoredQualification(read: {
  workspace: AtlasWorkspace;
  projectPath: string;
  workId: string;
  assertCurrent(): Promise<void>;
}): QualificationPort {
  let remaining = 30_000;
  const deadline = Date.now() + 30_000;
  const charge = () => {
    if (remaining-- <= 0 || Date.now() >= deadline) throw new Error('atlas-read-budget');
  };
  const source = sourceQualifier({
    projectId: read.workspace.projectId,
    workId: read.workId,
    projectPath: read.projectPath,
    charge,
    assertCurrent: read.assertCurrent,
    bindingRead: read,
  });
  return {
    async qualify(entity, scope) {
      if (
        scope.projectId !== read.workspace.projectId ||
        scope.storyCut ||
        scope.chapterCut ||
        scope.viewpoint
      )
        return result('unknown', 'atlas-authored-scope');
      if ('adoption' in entity && entity.adoption === 'story_change') return result('denied');
      charge();
      return qualifyEntity(entity, source.qualify, scope);
    },
    async locationTitle(id, scope) {
      if (scope.projectId !== read.workspace.projectId) return undefined;
      await read.assertCurrent();
      const cards = assetCardsSchema.parse(
        readNativeChapterProjectDocumentWithSha(read.projectPath).doc.asset_cards ?? [],
      );
      return cards.find((card) => card.id === id && card.type === 'location')?.name;
    },
    assertCurrent: source.assertCurrent,
  };
}

export function createAtlasHistoricalQualification(input: {
  native: NarrativeReadScope;
  work: AcceptedPatchTimeWork;
  scope: ReadScope;
  actual?: ActualTimeRead;
  assertCurrent(): Promise<void>;
  bindingRead?: AtlasBindingRead;
}): QualificationPort & Required<Pick<QualificationPort, 'projectStory' | 'assertCurrent'>> {
  const { native, work, actual } = input;
  const matches = (scope: ReadScope) =>
    scope.projectId === input.scope.projectId &&
    ['storyCut', 'chapterCut', 'viewpoint'].every(
      (key) =>
        stableStringify({ value: scope[key as keyof ReadScope] }) ===
        stableStringify({ value: input.scope[key as keyof ReadScope] }),
    );
  const source = sourceQualifier({
    projectId: native.projectId,
    workId: native.context.workId,
    projectPath: native.host.projectDir,
    signal: work.signal,
    charge: () => work.charge('sourceReads'),
    native,
    assertCurrent: input.assertCurrent,
    bindingRead: input.bindingRead,
  });
  const assertCurrent = async () => {
    await source.assertCurrent();
    actual?.assertCurrent();
    work.signal.throwIfAborted();
  };
  const qualifyEvent = async (
    entry: HistoryEntry,
    scope: ReadScope,
  ): Promise<StoryEventQualification> => {
    work.charge('sourceReads');
    const unknown = (status: 'unknown' | 'stale' = 'unknown'): StoryEventQualification => ({
      status,
      sourceVersions: [],
      diagnostics: [],
    });
    if (
      !matches(scope) ||
      !actual ||
      native.context.t.kind !== 'actual-ordinal-bound' ||
      !entry.eventRef ||
      !entry.qualificationRef
    )
      return unknown();
    const event = entry.eventRef,
      timeRef = entry.qualificationRef;
    if (
      event.authority !== 'closure:world-patch' ||
      timeRef.authority !== 'closure:actual-ordinal' ||
      !isRecord(event.payload) ||
      !isRecord(timeRef.payload)
    )
      return unknown();
    const time = actual.times.find((value) => value.patchId === event.id);
    if (!time) return unknown();
    if (
      event.revision !== String(time.witness.generation) ||
      stableStringify(event.payload) !==
        stableStringify({
          episodeId: time.witness.episodeId,
          generation: time.witness.generation,
          annotationId: time.witness.annotationId,
        }) ||
      timeRef.id !== time.witness.annotationId ||
      timeRef.revision !== time.ordinalDomainRef.revision ||
      stableStringify(timeRef.payload) !==
        stableStringify({ domain: time.ordinalDomainRef, point: time.point })
    )
      return unknown('stale');
    if (!sameReadOrdinalDomain(time.ordinalDomainRef, native.context.t.ordinalDomainRef))
      return unknown();
    const sourceVersions: AuthorityRef[] = [];
    for (const ref of [...(entry.sourceScope ?? []), ...(scope.sourceScope ?? [])]) {
      const qualified = await source.qualify(ref);
      if (qualified.status !== 'allowed')
        return unknown(qualified.status === 'stale' ? 'stale' : 'unknown');
      sourceVersions.push(...qualified.sourceVersions);
    }
    // Private objective folding is independent of disclosure. Non-author entity
    // reads remain unknown; the separate accepted cognition reader proves each
    // individual belief field before any value can be returned.
    const generation = actual.generations.get(time.witness.episodeId);
    if (!generation) return unknown();
    actual.assertCurrent();
    return {
      status: BigInt(time.point) <= BigInt(native.context.t.point) ? 'apply' : 'before',
      point: time.point,
      sourceVersions: [
        ...sourceVersions,
        atlasSourceRef(generation.sourceRef),
        atlasSourceRef(time.ordinalDomainRef.registrationSource),
      ],
      diagnostics: [],
    };
  };
  return {
    async qualify(entity, scope) {
      work.charge('visitedNodes');
      if (!matches(scope)) return result('unknown', 'atlas-native-scope-mismatch');
      if ('adoption' in entity && entity.adoption === 'story_change') return result('denied');
      if (native.context.pov.kind !== 'author')
        return result('unknown', 'atlas-character-knowledge-unqualified');
      return qualifyEntity(entity, source.qualify, scope);
    },
    async projectStory(workspace, scope, execution) {
      if (!matches(scope)) throw new Error('atlas-native-scope-mismatch');
      return projectAtlasStory(workspace, scope, {
        qualifyEvent,
        charge() {
          if (execution?.cancelled()) throw new Error('atlas-read-cancelled');
          work.charge('visitedNodes');
        },
        assertCurrent,
      });
    },
    async locationTitle(id, scope) {
      if (!matches(scope) || native.context.pov.kind !== 'author') return undefined;
      await assertCurrent();
      const cards = work.read(() =>
        assetCardsSchema.parse(
          readNativeChapterProjectDocumentWithSha(native.host.projectDir).doc.asset_cards ?? [],
        ),
      );
      return cards.find((card) => card.type === 'location' && card.id === id)?.name;
    },
    assertCurrent,
  };
}
