import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { z } from 'zod';
import {
  assetCardsSchema,
  buildNativeReadContext,
  resolveChapterIdForEpisode,
  atlasSyncProposalSchema,
  atlasSyncRawReviewSchema,
  atlasSyncSourceSelectionSchema,
  atlasSyncStoryChangeEditParamsSchema,
  buildStoryPatchesFromDescriptor,
  type AtlasStoryChangeDescriptor,
  type AtlasSyncProposal,
  type AtlasSyncCoverage,
  type AtlasSyncRawReview,
  type AtlasSyncSourceSelection,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  applyStoryPatch,
  cloneJson,
  isStoryPatches,
  makeAtlasCommand,
  ownValue,
  stableStringify,
  type AtlasCommand,
  type AtlasWorkspace,
  type AuthorityRef,
  type Diagnostic,
} from '@closure/shared-contracts/atlas';
import { sourceRefSchema } from '@closure/shared-contracts/contracts/source-lifecycle';
import { NarrativeReadScope } from '../db/narrativeReadQualification';
import { getWorldSubject } from '../db/worldStateRepository';
import { getDb } from '@closure/storage-engine/db';
import { assertQualifiedSourceReadsCurrent, qualifySource } from '../fs/sourceObserver';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  readAcceptedPatchTimes,
  type AcceptedPublicationReader,
} from '../narrativeTime/acceptedPatchTimes';
import { readPackageBOrdinalDomainRegistrations } from '../narrativeTime/packageBOrdinalDomains';
import { readNativeChapterProjectDocumentWithSha } from '../runtime/nativeChapterSourceReceipt';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  withNativeReadonlyConnection,
  withNativeReadonlySnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { AtlasReadWork } from './nativeRead';
import { parseAtlasBindingTarget, readAtlasBindingCatalog } from './bindingTargets';
import { manualGenerationDiagnostics } from './generation';
import type { installAtlasNativeHost } from './nativeActions';
import {
  AtlasSyncUnavailable,
  registerPiDurableHostPorts,
} from '@closure/shell-core/core/piDurableHostPorts';
export { AtlasSyncUnavailable };
export const refuseAtlasSync = (reason: string): never => {
  throw new AtlasSyncUnavailable(reason);
};
export const atlasSyncBytesHash = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
type Installation = Pick<
  ReturnType<typeof installAtlasNativeHost>,
  'projectId' | 'projectPath' | 'actorId' | 'openAuthoredRead'
>;
type Original = Awaited<ReturnType<Installation['openAuthoredRead']>>;
const same = (a: unknown, b: unknown) => nativeSourceHash(a) === nativeSourceHash(b);
/**
 * The automatic lane supports bounded local adopted additions (`design_revision`) as well as
 * qualified `story_change` mutations (`update_object_state`, `update_connection_condition`,
 * `destroy_or_seal`) targeting adopted local records with verified preimages. Author locks,
 * core geometry invariants, and foreign-domain restrictions still apply.
 */
export function atlasSyncAdditionDiagnostics(
  workspace: AtlasWorkspace,
  command: AtlasCommand,
  locationObjectId: string,
): Diagnostic[] {
  const reject = (
    code: string,
    message = 'The proposed local addition is withheld.',
  ): Diagnostic[] => [{ code: `atlas-sync:${code}`, message }];
  if (
    command.actor.kind !== 'ai' ||
    command.generationAdoption ||
    command.undoOf ||
    command.redoOf
  ) {
    return reject('unsupported-command');
  }
  const location = ownValue(workspace.objects, locationObjectId);
  if (!location || location.adoption !== 'adopted') return reject('location-unavailable');
  if (location.locks?.length) return reject('author-lock');
  const within = (id: string): boolean => {
    const visited = new Set<string>();
    while (id !== locationObjectId) {
      if (visited.has(id) || visited.size >= 32) return false;
      visited.add(id);
      const value =
        ownValue(workspace.objects, id) ??
        command.deltas.find(
          (d): d is Extract<AtlasCommand['deltas'][number], { op: 'put'; collection: 'objects' }> =>
            d.op === 'put' && d.collection === 'objects' && d.id === id,
        )?.value;
      if (
        !value ||
        !('parentObjectId' in value) ||
        typeof value.parentObjectId !== 'string' ||
        ('locks' in value && value.locks?.length)
      )
        return false;
      id = value.parentObjectId;
    }
    return true;
  };
  if (command.intent === 'story_change') {
    if (!command.eventRef || !command.qualificationRef)
      return reject(
        'unsupported-command',
        'Story change sync requires event and qualification authority.',
      );
    if (
      !Array.isArray(command.storyPatches) ||
      !command.storyPatches.length ||
      command.storyPatches.length > 32 ||
      !isStoryPatches(command.storyPatches)
    ) {
      return reject(
        'invalid-story-patches',
        'Qualified story_change requires non-empty valid storyPatches.',
      );
    }
    if (
      !Array.isArray(command.deltas) ||
      !Array.isArray(command.preconditions) ||
      command.preconditions.length !== command.deltas.length
    ) {
      return reject('unsupported-command');
    }
    for (const patch of command.storyPatches) {
      const entity =
        patch.collection === 'objects'
          ? ownValue(workspace.objects, patch.id)
          : ownValue(workspace.connections, patch.id);
      if (!entity || entity.adoption !== 'adopted' || entity.version !== patch.version) {
        return reject(
          'story-target-unavailable',
          'Story change target is missing, unadopted, or version-mismatched.',
        );
      }
      if (entity.locks?.length)
        return reject(
          'author-lock',
          'Locked Atlas targets cannot be mutated by story_change sync.',
        );
      if (patch.collection === 'objects') {
        const obj = ownValue(workspace.objects, patch.id);
        if (!obj || obj.domainId !== location.domainId || !within(obj.objectId)) {
          return reject('local-target-required');
        }
      } else {
        const conn = ownValue(workspace.connections, patch.id);
        const fromObj = conn ? ownValue(workspace.objects, conn.from.objectId) : undefined;
        if (
          !conn ||
          !fromObj ||
          fromObj.domainId !== location.domainId ||
          !within(conn.from.objectId) ||
          conn.destination.kind !== 'object' ||
          !within(conn.destination.objectId)
        ) {
          return reject('local-target-required');
        }
      }
      if (!applyStoryPatch(entity, patch)) {
        return reject(
          'story-preimage-mismatch',
          'Story patch preimage does not match current workspace state.',
        );
      }
    }
    return manualGenerationDiagnostics(workspace, command);
  }
  if (
    command.intent !== 'design_revision' ||
    command.eventRef ||
    command.qualificationRef ||
    command.storyPatches ||
    !Array.isArray(command.deltas) ||
    !command.deltas.length ||
    command.deltas.length > 32 ||
    !Array.isArray(command.preconditions) ||
    command.preconditions.length !== command.deltas.length
  )
    return reject('unsupported-command');
  const seen = new Set<string>();
  for (const delta of command.deltas) {
    if (delta.op !== 'put' || !['objects', 'connections', 'features'].includes(delta.collection))
      return reject('addition-only');
    const key = delta.collection + ':' + delta.id;
    if (seen.has(key) || Object.hasOwn(workspace[delta.collection], delta.id))
      return reject('target-exists');
    seen.add(key);
    if (
      !command.preconditions.some(
        (p) => p.collection === delta.collection && p.id === delta.id && p.version === null,
      )
    )
      return reject('preimage-required');
    if ('adoption' in delta.value && delta.value.adoption !== 'adopted')
      return reject('not-adopted');
    if ('domainId' in delta.value && delta.value.domainId !== location.domainId)
      return reject('local-domain-required');
    if ('locks' in delta.value && delta.value.locks?.length) return reject('incoming-lock');
  }
  for (const delta of command.deltas) {
    if (delta.op !== 'put') return reject('addition-only');
    if (delta.collection === 'objects' && !within(delta.id)) return reject('local-target-required');
    if (
      delta.collection === 'connections' &&
      (!delta.value.from ||
        !delta.value.destination ||
        !within(delta.value.from.objectId) ||
        delta.value.destination.kind !== 'object' ||
        !within(delta.value.destination.objectId))
    )
      return reject('local-target-required');
    if (delta.collection === 'features') {
      const map = ownValue(workspace.maps, delta.value.mapId),
        layer = ownValue(workspace.layers, delta.value.layerId);
      if (
        !map ||
        map.domainId !== location.domainId ||
        !layer ||
        layer.mapId !== map.mapId ||
        layer.locked ||
        !delta.value.objectId ||
        !within(delta.value.objectId)
      )
        return reject('local-presentation-required');
    }
  }
  return manualGenerationDiagnostics(workspace, command);
}

/**
 * Compiles validated `story_change` descriptors (`update_object_state`, `update_connection_condition`,
 * `destroy_or_seal`) into a schema-valid `AtlasCommand` using shared `buildStoryPatchesFromDescriptor`.
 */
export function buildAtlasSyncStoryChangeCommand(
  workspace: AtlasWorkspace,
  input: {
    projectId: string;
    actorId: string;
    operationId: string;
    baseRevision: number;
    descriptors: AtlasStoryChangeDescriptor[];
    eventRef: AuthorityRef;
    qualificationRef: AuthorityRef;
    sourceScope?: AuthorityRef[];
  },
): AtlasCommand {
  const edit = atlasSyncStoryChangeEditParamsSchema.parse({
    intent: 'story_change',
    baseRevision: input.baseRevision,
    descriptors: input.descriptors,
  });
  const storyPatches = edit.descriptors.flatMap((descriptor) =>
    buildStoryPatchesFromDescriptor(workspace, descriptor),
  );
  if (!storyPatches.length || !isStoryPatches(storyPatches)) {
    throw new Error('atlas-sync:invalid-story-patches');
  }
  return {
    ...makeAtlasCommand(
      workspace,
      {
        operationId: input.operationId,
        projectId: input.projectId,
        actor: { id: input.actorId, kind: 'ai' },
      },
      [],
      'story_change',
    ),
    baseRevision: edit.baseRevision,
    storyPatches,
    eventRef: input.eventRef,
    qualificationRef: input.qualificationRef,
    ...(input.sourceScope ? { sourceScope: input.sourceScope } : {}),
  };
}

/** One real request-local source cut. No work/deadline is renewed across reads. */
export async function qualifyAtlasSyncSource(input: {
  installation: Installation;
  command: AtlasCommand;
  selection: AtlasSyncSourceSelection;
  readAcceptedPublication: AcceptedPublicationReader;
  work: AtlasReadWork;
  original?: Original;
}) {
  const { installation, command, work } = input,
    signal = work.signal;
  if (Buffer.byteLength(stableStringify(command)) > 64 * 1024)
    return refuseAtlasSync('command-window');
  const selection = atlasSyncSourceSelectionSchema.parse(input.selection);
  work.charge('sourceReads');
  const original = input.original ?? (await installation.openAuthoredRead());
  work.read(original.assertSourcesCurrent);
  // The actual publisher owns async original/source guards; work only meters these reads.
  const workspace = original.workspace;
  if (
    command.actor.kind !== 'ai' ||
    command.actor.id !== installation.actorId ||
    command.projectId !== installation.projectId ||
    workspace.projectId !== command.projectId ||
    command.baseRevision !== workspace.revision
  )
    return refuseAtlasSync('command-identity');
  const diagnostics = atlasSyncAdditionDiagnostics(workspace, command, selection.locationObjectId);
  if (diagnostics.length) return refuseAtlasSync(diagnostics[0].code);
  const raw = work.read(() =>
    readNativeConsumedFile(
      path.join(installation.projectPath, 'maps/atlas.json'),
      installation.projectPath,
    ),
  );
  if (!raw.bytes || !raw.source.sha256) return refuseAtlasSync('map-unavailable');
  const registration = work.read(() =>
    readPackageBOrdinalDomainRegistrations(original.projectPath, signal),
  );
  if (
    !same(registration.source, selection.expectedSource) ||
    !registration.registrations.some((ref) => {
      work.charge('visitedNodes');
      return same(ref, selection.ordinalDomainRef);
    })
  )
    return refuseAtlasSync('actual-domain-stale');
  const assertOriginal = async () => {
    work.charge('sourceReads');
    await original.assertCurrent();
    work.read(registration.assertSourcesCurrent);
  };
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    projectPath: original.projectPath,
    sessionId: 'atlas:' + original.original.conversationId,
    workId: original.workId,
    originalRequestId: original.original.operationId,
    episodeOutlines: original.facts.episodeOutlines ?? [],
    novelChapters: original.facts.novelChapters,
    characterCardIds: original.facts.characterCardIds,
    ordinalDomainRegistrations: registration.registrations,
    storyTimeEndByEpisode: [],
    provenance: {
      source: 'atlas',
      conversationId: original.original.conversationId,
      actionEntryId: original.original.actionEntryId,
    },
    hash: nativeSourceHash,
  });
  if (!built.ok) return refuseAtlasSync('source-context-' + built.reason);
  const scope = await NarrativeReadScope.open(
    installation.projectId,
    {
      params: {},
      projectDir: original.projectPath,
      sessionId: built.context.sessionId,
      abort: signal,
      // open reads this again after validateReadContext's await, before facts IO.
      get readContext() {
        work.read(original.assertSourcesCurrent);
        return built.context;
      },
      validateReadContext: assertOriginal,
    },
    work,
  );
  work.read(original.assertSourcesCurrent);
  const catalogRead = {
    workspace: original.workspace,
    workId: original.workId,
    // The catalog uses projectPath at its actual project/field reads, after its
    // initial await. Its per-card bookkeeping callback stays counter-only.
    get projectPath() {
      work.read(original.assertSourcesCurrent);
      return original.projectPath;
    },
    assertCurrent: original.assertCurrent,
  };
  const catalog = await readAtlasBindingCatalog(catalogRead, signal, () =>
    work.charge('sourceReads'),
  );
  work.read(original.assertSourcesCurrent);
  const member = catalog.items.find((item) => {
    work.charge('visitedNodes');
    return item.kind === 'location' && item.id === selection.locationId;
  });
  const locator = member && parseAtlasBindingTarget(member.ref);
  const location = ownValue(workspace.objects, selection.locationObjectId);
  if (
    !locator ||
    locator.kind !== 'location' ||
    !location ||
    location.locationId !== selection.locationId
  )
    return refuseAtlasSync('location-binding');
  work.charge('sourceReads');
  const qualified = await qualifySource({
    projectPath: original.projectPath,
    ref: locator.source,
    signal,
  });
  work.read(original.assertSourcesCurrent);
  if (qualified.status !== 'current') return refuseAtlasSync('location-source-' + qualified.status);
  const actual = await readAcceptedPatchTimes({
    scope,
    work,
    readAcceptedPublication: input.readAcceptedPublication,
    assertOriginal,
    publicationEpisodeId: selection.event.episodeId,
  });
  work.read(original.assertSourcesCurrent);
  const time = actual.times.find((time) => {
    work.charge('visitedNodes');
    return same(time.witness, selection.event);
  });
  const publication = time && actual.publications.get(time.witness.episodeId);
  const annotation = publication?.sourceAnnotations?.find((a) => {
    work.charge('visitedNodes');
    return a.id === selection.event.annotationId;
  });
  if (
    !time ||
    !publication ||
    !annotation?.worldPatchTime ||
    time.point !== selection.point ||
    !same(time.ordinalDomainRef, selection.ordinalDomainRef)
  )
    return refuseAtlasSync('accepted-event-unavailable');
  const result = work.read(() =>
    withNativeReadonlySnapshot(original.projectPath, (tx) =>
      tx.getSync<{ result_json: string }>(
        'SELECT result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
        publication.publication.occurrenceKey,
      ),
    ),
  );
  const bindings = z
    .object({
      metadata: z
        .object({
          nativeWorldPatchBindings: z
            .array(
              z
                .object({
                  sliceId: z.string(),
                  patchIndex: z.number().int(),
                  patchId: z.string(),
                  inputSha256: z.string(),
                  publishedSha256: z.string(),
                })
                .strict(),
            )
            .max(512),
        })
        .passthrough(),
    })
    .passthrough()
    .parse(JSON.parse(result?.result_json ?? 'null')).metadata.nativeWorldPatchBindings;
  const binding = bindings.find((b) => {
    work.charge('visitedNodes');
    return (
      b.patchId === time.patchId &&
      b.sliceId === annotation.worldPatchTime!.target.sliceId &&
      b.patchIndex === annotation.worldPatchTime!.target.patchIndex &&
      b.inputSha256 === annotation.worldPatchTime!.target.inputSha256
    );
  });
  if (!binding) return refuseAtlasSync('accepted-patch-binding');
  const row = work.read(() =>
    getDb()
      .prepare(
        `SELECT subject_id FROM closure_world_patch WHERE project_id=? AND id=? AND source='derived'`,
      )
      .get(installation.projectId, binding.patchId),
  ) as { subject_id: string } | undefined;
  const subject = row && work.read(() => getWorldSubject(installation.projectId, row.subject_id));
  if (!subject || subject.type !== 'location' || subject.sourceCardId !== selection.locationId)
    return refuseAtlasSync('canonical-location-subject');
  const doc = work.read(() => readNativeChapterProjectDocumentWithSha(original.projectPath));
  const card = assetCardsSchema.parse(doc.doc.asset_cards).find((card) => {
    work.charge('visitedNodes');
    return card.id === selection.locationId && card.type === 'location';
  });
  if (!card) return refuseAtlasSync('location-card');
  const chapterSource = sourceRefSchema.parse(annotation.source.sourceRef);
  if (chapterSource.domain !== 'chapter-file') return refuseAtlasSync('accepted-chapter-source');
  const chapterQualified = await scope.qualifyRefs([chapterSource]);
  work.read(original.assertSourcesCurrent);
  if (!chapterQualified) return refuseAtlasSync('accepted-chapter-source');
  const accepted = {
    event: cloneJson(time.witness),
    ordinalDomainRef: cloneJson(time.ordinalDomainRef),
    point: time.point,
    publication: cloneJson(publication.publication),
    chapterSource,
    registrationSource: registration.source,
    worldPatch: {
      sliceId: binding.sliceId,
      patchIndex: binding.patchIndex,
      inputSha256: binding.inputSha256,
      publishedSha256: binding.publishedSha256,
      subjectId: subject.id,
    },
    location: locator,
    worldSubjectSha256: nativeSourceHash(subject),
    locationCardSha256: nativeSourceHash(card),
  };
  const targets = [
    ...command.deltas.map((delta) => ({
      collection: z.enum(['objects', 'connections', 'features']).parse(delta.collection),
      id: delta.id,
      version: null,
      entitySha256: null,
      fields: [] as Array<{
        field: { kind: 'field' | 'property'; key: string };
        before: { present: false } | { present: true; value: unknown };
      }>,
    })),
    ...(command.storyPatches ?? []).map((patch) => {
      const entity =
        patch.collection === 'objects'
          ? ownValue(workspace.objects, patch.id)
          : ownValue(workspace.connections, patch.id);
      return {
        collection: patch.collection,
        id: patch.id,
        version: entity?.version ?? patch.version,
        entitySha256: entity ? nativeSourceHash(entity) : null,
        fields: [
          ...Object.entries(patch.fields).map(([key, change]) => ({
            field: { kind: 'field' as const, key },
            before: Object.hasOwn(change, 'before')
              ? { present: true as const, value: change.before }
              : { present: false as const },
          })),
          ...Object.entries(patch.properties ?? {}).map(([key, change]) => ({
            field: { kind: 'property' as const, key },
            before: Object.hasOwn(change, 'before')
              ? { present: true as const, value: change.before }
              : { present: false as const },
          })),
        ],
      };
    }),
  ];
  const basis = {
    kind: 'atlas-sync-proposal' as const,
    version: 1 as const,
    projectId: installation.projectId,
    workId: original.workId,
    command: cloneJson(command),
    commandSha256: nativeSourceHash(command),
    selection,
    map: { revision: workspace.revision, rawSha256: raw.source.sha256 },
    accepted,
    targets,
    sourceTransition: {
      before: null,
      after: publication.product,
      sourceOccurrenceKey: publication.publication.occurrenceKey,
    },
  };
  const proposal = atlasSyncProposalSchema.parse({
    ...basis,
    basisSha256: nativeSourceHash(basis),
  });
  const preview = applyAtlasCommand(workspace, command, {
    check: (w, c) => atlasSyncAdditionDiagnostics(w, c, selection.locationObjectId),
  });
  if (preview.receipt.status !== 'applied')
    return refuseAtlasSync('core-' + preview.receipt.status);
  const assertSourcesCurrent = () =>
    withNativeReadonlyConnection(original.projectPath, () => {
      work.read(original.assertSourcesCurrent);
      work.read(actual.assertCurrent);
      work.read(actual.assertSourcesCurrent);
      work.read(scope.assertSourcesCurrent.bind(scope));
      work.read(() => assertQualifiedSourceReadsCurrent([qualified]));
      const current = work.read(() =>
        readNativeConsumedFile(
          path.join(original.projectPath, 'maps/atlas.json'),
          original.projectPath,
        ),
      );
      if (
        !same(current.source, raw.source) ||
        !same(
          work.read(() => getWorldSubject(installation.projectId, subject.id)),
          subject,
        ) ||
        !same(
          work.read(() => readNativeChapterProjectDocumentWithSha(original.projectPath)).source,
          doc.source,
        )
      )
        return refuseAtlasSync('source-map-changed');
    });
  // revalidate calls this scope's assertOriginal before and after its awaited dependency reads.
  const assertCurrent = async () => {
    await scope.revalidate();
    assertSourcesCurrent();
  };
  await assertCurrent();
  return { proposal, workspace, original, work, assertCurrent, assertSourcesCurrent };
}
export type AtlasSyncSourceQualification = Awaited<ReturnType<typeof qualifyAtlasSyncSource>>;

/** Complete physical file inventory, including prose without reverse references.
 * An unmapped .md file is an incomplete horizon, never silently sampled away. */
export function captureAtlasSyncCoverage(source: AtlasSyncSourceQualification): AtlasSyncCoverage {
  return withNativeReadonlyConnection(source.original.projectPath, () => {
    const { original, work, proposal } = source,
      { projectPath } = original;
    source.assertSourcesCurrent();
    const episodes = original.facts.episodeOutlines,
      novel = original.facts.novelChapters;
    if (!episodes || !novel || episodes.length > 128 || novel.length > 128)
      return refuseAtlasSync('whole-author-mapping');
    const ids = new Map<string, string>();
    for (const episode of episodes) {
      work.charge('visitedNodes');
      const id = resolveChapterIdForEpisode(episodes, novel, episode.id);
      if (!id || ids.has(id)) return refuseAtlasSync('whole-author-mapping');
      ids.set(id, episode.id);
    }
    const directory = path.join(projectPath, 'chapters');
    assertWithinProject(projectPath, directory);
    const stat = work.read(() => lstatSync(directory));
    if (!stat.isDirectory() || stat.isSymbolicLink())
      return refuseAtlasSync('whole-author-directory');
    const names = work.read(() => readdirSync(directory));
    if (names.length > 256) return refuseAtlasSync('whole-author-window');
    const members: AtlasSyncCoverage['members'] = [];
    let bytes = 0;
    for (const name of names.sort()) {
      work.charge('visitedNodes');
      const file = path.join(directory, name);
      assertWithinProject(projectPath, file);
      const item = work.read(() => lstatSync(file));
      if (item.isSymbolicLink() || item.isDirectory())
        return refuseAtlasSync('whole-author-unmapped-member');
      if (!name.endsWith('.md')) continue;
      const chapterId = name.slice(0, -3),
        episodeId = ids.get(chapterId);
      if (!episodeId || !novel.some((c) => c.id === chapterId) || members.length >= 128)
        return refuseAtlasSync('whole-author-unmapped-member');
      const read = work.read(() => readNativeConsumedFile(file, projectPath));
      if (!read.bytes || !read.source.sha256) return refuseAtlasSync('whole-author-missing-member');
      bytes += read.bytes.length;
      if (bytes > 8 * 1024 * 1024) return refuseAtlasSync('whole-author-byte-window');
      members.push({
        episodeId,
        chapterId,
        relativePath: `chapters/${name}`,
        fileSha256: read.source.sha256,
        byteLength: read.bytes.length,
        source: sourceRefSchema.parse({
          work: proposal.accepted.chapterSource.work,
          domain: 'chapter-file',
          sourceId: chapterId,
          clock: 'chapter-file-sha',
          revision: read.source.sha256,
          contentHash: read.source.sha256,
        }),
      });
    }
    // Every mapped authored member must have a physical body. Future empty files
    // are still bodies and require a whole native read just like non-empty prose.
    if (members.length !== novel.length || members.length !== ids.size)
      return refuseAtlasSync('whole-author-missing-member');
    const basis = {
      kind: 'atlas-sync-whole-author' as const,
      projectSource: proposal.accepted.registrationSource,
      acceptedSource: proposal.accepted.chapterSource,
      members,
    };
    source.assertSourcesCurrent();
    return { ...basis, coverageSha256: nativeSourceHash(basis) };
  });
}

export function parseAtlasSyncRawOutput(
  text: string,
  proposal: Pick<AtlasSyncProposal, 'commandSha256' | 'basisSha256' | 'targets'>,
  coverage: {
    coverageSha256: string;
    members: Pick<
      AtlasSyncCoverage['members'][number],
      'chapterId' | 'fileSha256' | 'relativePath' | 'byteLength'
    >[];
  },
  readBytes: (relativePath: string) => Buffer,
): AtlasSyncRawReview {
  if (Buffer.byteLength(text) > 256 * 1024) return refuseAtlasSync('raw-result-window');
  const raw = atlasSyncRawReviewSchema.parse(JSON.parse(text));
  if (
    raw.commandSha256 !== proposal.commandSha256 ||
    raw.basisSha256 !== proposal.basisSha256 ||
    raw.coverageSha256 !== coverage.coverageSha256 ||
    raw.reviewed.length !== coverage.members.length ||
    new Set(raw.reviewed.map((r) => r.chapterId)).size !== raw.reviewed.length ||
    coverage.members.some(
      (member) =>
        !raw.reviewed.some(
          (r) => r.chapterId === member.chapterId && r.sourceSha256 === member.fileSha256,
        ),
    )
  )
    return refuseAtlasSync('raw-result-binding');
  for (const finding of raw.findings) {
    if (
      !proposal.targets.some(
        (t) => t.collection === finding.target.collection && t.id === finding.target.id,
      )
    )
      return refuseAtlasSync('raw-result-target');
    for (const anchor of finding.anchors) {
      const member = coverage.members.find(
        (m) => m.chapterId === anchor.chapterId && m.fileSha256 === anchor.sourceSha256,
      );
      if (!member || anchor.endByte > member.byteLength)
        return refuseAtlasSync('raw-result-anchor');
      const bytes = readBytes(member.relativePath);
      if (
        atlasSyncBytesHash(bytes) !== member.fileSha256 ||
        atlasSyncBytesHash(bytes.subarray(anchor.startByte, anchor.endByte)) !== anchor.quoteSha256
      )
        return refuseAtlasSync('raw-result-quote');
    }
  }
  if (
    (raw.verdict === 'no-impact' &&
      (raw.degraded ||
        raw.findings.length ||
        raw.reviewed.some((r) => r.verdict !== 'no-impact'))) ||
    (raw.verdict === 'impact' &&
      !raw.findings.some((f) => f.code === 'old-plot-conflict' || f.code === 'spatial-conflict'))
  )
    return refuseAtlasSync('raw-result-inconsistent');
  return raw;
}
registerPiDurableHostPorts({
  atlas: {
    atlasSyncBytesHash: atlasSyncBytesHash as never,
    captureAtlasSyncCoverage: captureAtlasSyncCoverage as never,
    parseAtlasSyncRawOutput: parseAtlasSyncRawOutput as never,
    refuseAtlasSync: refuseAtlasSync as never,
    qualifyAtlasSyncSource: qualifyAtlasSyncSource as never,
  },
});
