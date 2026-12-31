import { z } from 'zod';
import {
  buildNativeReadContext,
  readOrdinalDomainRefSchema,
  sourceLifecycleRefSchema,
  worldPatchInputSchema,
  type ReadOrdinalDomainRef,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  cloneJson,
  isAuthorityRef,
  isRecord,
  isStoryPatches,
  jsonDiagnostics,
  ownValue,
  stableStringify,
  type AtlasCommand,
  type AtlasWorkspace,
  type AuthorityRef,
  type Diagnostic,
  type StoryPatch,
} from '@closure/shared-contracts/atlas';
import type { SourceRef as LifecycleSourceRef } from '@closure/shared-contracts/contracts/source-lifecycle';
import { getDb } from '@closure/storage-engine/db';
import { NarrativeReadScope } from '../db/narrativeReadQualification';
import { getWorldSubject } from '../db/worldStateRepository';
import { assertQualifiedSourceReadsCurrent, qualifySource } from '../fs/sourceObserver';
import {
  readAcceptedPatchTimes,
  type AcceptedPublicationReader,
  type ActualTimeWitness,
} from '../narrativeTime/acceptedPatchTimes';
import { readPackageBOrdinalDomainRegistrations } from '../narrativeTime/packageBOrdinalDomains';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { AtlasReadWork } from './nativeRead';
import { atlasSourceRef } from './qualification';
import { parseAtlasBindingTarget, readAtlasBindingCatalog } from './bindingTargets';
import type { installAtlasNativeHost } from './nativeActions';

export type AtlasStoryAuthoringInstallation = Pick<
  ReturnType<typeof installAtlasNativeHost>,
  'projectId' | 'projectPath' | 'actorId' | 'openAuthoredRead'
>;
type PublisherSelectorSource = Parameters<AcceptedPublicationReader>[0]['expectedSource'];
export interface AtlasStoryTargetLocator {
  collection: StoryPatch['collection'];
  id: string;
  version: number;
  locationObjectId: string;
  locationId: string;
  locationRef: AuthorityRef;
}
export interface AtlasStoryEventSelection {
  optionsRevision: string;
  event: ActualTimeWitness;
  ordinalDomainRef: ReadOrdinalDomainRef;
  point: string;
  expectedSource: PublisherSelectorSource;
  targets: AtlasStoryTargetLocator[];
}
export interface AtlasStoryEventMember {
  selection: AtlasStoryEventSelection;
  chapterSource: LifecycleSourceRef;
  commandMetadata: {
    eventRef: AuthorityRef;
    qualificationRef: AuthorityRef;
    sourceScope: AuthorityRef[];
  };
  patch: { subjectId: string; path: string; op: string; publishedSha256: string };
}
export interface AtlasStoryEventPage {
  projectId: string;
  mapRevision: number;
  optionsRevision: string;
  items: AtlasStoryEventMember[];
  nextCursor?: string;
  completeness: 'complete' | 'incomplete';
  diagnostics: Diagnostic[];
}
export interface AtlasStoryQualification {
  readonly command: AtlasCommand;
  readonly commandSha256: string;
  readonly mapRevision: number;
  readonly evaluated: AtlasStoryEventSelection;
  assertCurrent(): Promise<void>;
  assertSourcesCurrent(): void;
  check(workspace: AtlasWorkspace, command: AtlasCommand): Diagnostic[];
}
export interface AtlasStorySourceInput {
  installation: AtlasStoryAuthoringInstallation;
  readAcceptedPublication: AcceptedPublicationReader;
  signal: AbortSignal;
}
const key = z.string().min(1).max(256),
  sha = z.string().regex(/^[a-f0-9]{64}$/);
const targetSchema = z
  .object({
    collection: z.enum(['objects', 'connections']),
    id: key,
    version: z.number().int().nonnegative(),
    locationObjectId: key,
    locationId: key,
    locationRef: z.custom<AuthorityRef>(isAuthorityRef),
  })
  .strict();
const targetsSchema = z
  .array(targetSchema)
  .min(1)
  .max(128)
  .refine(
    (values) =>
      new Set(values.map((value) => value.collection + ':' + value.id)).size === values.length,
  );
const selectionSchema = z
  .object({
    optionsRevision: sha,
    event: z
      .object({
        episodeId: key,
        generation: z.number().int().positive(),
        annotationId: key,
        patchId: key,
      })
      .strict(),
    ordinalDomainRef: readOrdinalDomainRefSchema,
    point: z
      .string()
      .regex(/^-?\d+$/)
      .max(256),
    expectedSource: sourceLifecycleRefSchema,
    targets: targetsSchema,
  })
  .strict();
const rowSchema = z.object({
  id: z.string(),
  sliceId: z.string(),
  episodeId: z.string(),
  subjectId: z.string(),
  path: z.string(),
  op: z.string(),
  value: z.string().nullable(),
  axis: z.string().nullable(),
  summary: z.string().nullable(),
  evidenceSceneId: z.string().nullable(),
});
function fail(reason: string): never {
  throw new Error('atlas-story:' + reason);
}
const diagnostic = (code: string): Diagnostic[] => [
  {
    code: 'atlas-story:' + code,
    message: 'The exact current author event command is not qualified.',
  },
];
function bounded(value: unknown) {
  if (jsonDiagnostics(value).length || Buffer.byteLength(stableStringify(value)) > 1024 * 1024)
    fail('invalid-input');
}
function parseTargets(value: unknown): AtlasStoryTargetLocator[] {
  bounded(value);
  const parsed = targetsSchema.safeParse(value);
  if (!parsed.success) fail('invalid-targets');
  return cloneJson(parsed.data).sort((a, b) => {
    const x = a.collection + ':' + a.id,
      y = b.collection + ':' + b.id;
    return x < y ? -1 : x > y ? 1 : 0;
  });
}
function parseSelection(value: unknown): AtlasStoryEventSelection {
  bounded(value);
  const parsed = selectionSchema.safeParse(value);
  if (!parsed.success) fail('invalid-selection');
  return { ...cloneJson(parsed.data), targets: parseTargets(parsed.data.targets) };
}

/** A small author-metadata producer. Accepted event proof stays in the common
 * reader; this producer does not qualify a story body or create writer authority. */
async function capture(
  input: AtlasStorySourceInput,
  targets: AtlasStoryTargetLocator[],
  command?: AtlasCommand,
  selection?: AtlasStoryEventSelection,
) {
  const { installation, signal } = input,
    work = new AtlasReadWork(signal);
  work.charge('sourceReads');
  const original = await installation.openAuthoredRead();
  const workspace = original.workspace;
  if (
    workspace.projectId !== installation.projectId ||
    original.projectPath !== installation.projectPath ||
    original.facts.workId !== original.workId
  )
    fail('work-mismatch');
  const workspaceSha256 = nativeSourceHash(workspace);
  for (const target of targets) {
    work.charge('visitedNodes');
    const entity = ownValue<
      AtlasWorkspace['objects'][string] | AtlasWorkspace['connections'][string]
    >(workspace[target.collection], target.id);
    if (!entity || entity.version !== target.version) fail('target-version');
    if (entity.adoption !== 'adopted') fail('target-not-adopted');
    if (command && entity.locks?.length) fail('target-lock');
  }
  const registration = work.read(() =>
    readPackageBOrdinalDomainRegistrations(original.projectPath, signal),
  );
  if (
    selection &&
    !registration.registrations.some((ref) => {
      work.charge('visitedNodes');
      return stableStringify(ref) === stableStringify(selection.ordinalDomainRef);
    })
  )
    fail('event-domain-stale');
  if (
    selection &&
    nativeSourceHash(selection.expectedSource) !== nativeSourceHash(registration.source)
  )
    fail('event-source-stale');
  const assertOriginal = async () => {
    work.charge('sourceReads');
    await original.assertCurrent();
    work.read(registration.assertSourcesCurrent);
    signal.throwIfAborted();
  };
  const build = () =>
    buildNativeReadContext({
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
  const built = build();
  if (!built.ok) fail('context-' + built.reason);
  const host = {
    params: {},
    projectDir: original.projectPath,
    sessionId: built.context.sessionId,
    abort: signal,
    readContext: built.context,
    validateReadContext: async () => {
      await assertOriginal();
      const current = build();
      if (!current.ok || current.context.contextSha256 !== built.context.contextSha256)
        fail('context-changed');
    },
  };
  const native = await NarrativeReadScope.open(installation.projectId, host, work);
  const catalog = await readAtlasBindingCatalog(original, signal, () => work.charge('sourceReads'));
  const qualifiedSources: Awaited<ReturnType<typeof qualifySource>>[] = [];
  const qualified = new Set<string>();
  const contains = (objectId: string, locationObjectId: string) => {
    const seen = new Set<string>();
    let next: string | undefined = objectId;
    while (next) {
      work.charge('visitedNodes');
      if (seen.has(next)) fail('containment-cycle');
      seen.add(next);
      if (next === locationObjectId) return true;
      next = ownValue(workspace.objects, next)?.parentObjectId;
    }
    return false;
  };
  for (const target of targets) {
    const locator = parseAtlasBindingTarget(target.locationRef);
    if (
      !locator ||
      locator.kind !== 'location' ||
      locator.id !== target.locationId ||
      locator.source.work.namespace !== 'project' ||
      locator.source.work.registryId !== installation.projectId ||
      locator.source.work.workId !== original.workId
    )
      fail('catalog-member-stale');
    if (
      !catalog.items.some((item) => {
        work.charge('visitedNodes');
        return (
          item.kind === 'location' &&
          item.id === target.locationId &&
          stableStringify(item.ref) === stableStringify(target.locationRef)
        );
      })
    )
      fail('catalog-member-stale');
    const location = ownValue(workspace.objects, target.locationObjectId);
    if (!location || location.adoption !== 'adopted' || location.locationId !== target.locationId)
      fail('location-binding');
    if (target.collection === 'objects') {
      if (!contains(target.id, target.locationObjectId)) fail('location-binding');
    } else {
      const connection = ownValue(workspace.connections, target.id);
      if (
        !connection ||
        connection.destination.kind !== 'object' ||
        !contains(connection.from.objectId, target.locationObjectId) ||
        !contains(connection.destination.objectId, target.locationObjectId)
      )
        fail('location-binding');
    }
    const sourceKey = stableStringify(locator.source);
    if (!qualified.has(sourceKey)) {
      work.charge('sourceReads');
      const source = await qualifySource({
        projectPath: original.projectPath,
        ref: locator.source,
        signal,
      });
      if (source.status !== 'current') fail('location-source-' + source.status);
      qualifiedSources.push(source);
      qualified.add(sourceKey);
    }
  }
  const actual = await readAcceptedPatchTimes({
    scope: native,
    work,
    readAcceptedPublication: input.readAcceptedPublication,
    assertOriginal,
  });
  const subjects = new Map<string, string>();
  const subjectBinding = (id: string) => {
    const subject = work.read(() => getWorldSubject(installation.projectId, id));
    return subject
      ? { id: subject.id, type: subject.type, sourceCardId: subject.sourceCardId }
      : undefined;
  };
  const rows: Omit<AtlasStoryEventMember, 'selection' | 'commandMetadata'>[] = [];
  const selections: Omit<AtlasStoryEventSelection, 'optionsRevision'>[] = [];
  for (const time of actual.times) {
    work.charge('visitedNodes');
    const publication = actual.publications.get(time.witness.episodeId);
    const annotation = publication?.sourceAnnotations?.find((value) => {
      work.charge('visitedNodes');
      return value.id === time.witness.annotationId;
    });
    if (
      !publication ||
      publication.generation !== time.witness.generation ||
      !annotation?.worldPatchTime
    )
      fail('event-membership');
    // The common reader already proves receipt membership/hash and pins this
    // exact row. This second bounded read supplies its location semantics only.
    const found = z.array(rowSchema).parse(
      work.read(() =>
        getDb()
          .prepare(`SELECT p.id,p.slice_id AS sliceId,s.episode_id AS episodeId,
      p.subject_id AS subjectId,p.path,p.op,p.value,p.axis,p.summary,p.evidence_scene_id AS evidenceSceneId
      FROM closure_world_patch p JOIN closure_world_slice s ON s.project_id=p.project_id AND s.id=p.slice_id
      WHERE p.project_id=? AND p.id=? AND p.source='derived'`)
          .all(installation.projectId, time.patchId),
      ),
    );
    if (
      found.length !== 1 ||
      found[0].episodeId !== publication.episodeId ||
      found[0].sliceId !== annotation.worldPatchTime.target.sliceId
    )
      fail('event-membership');
    const row = found[0],
      subject = subjectBinding(row.subjectId);
    if (
      !subject ||
      subject.type !== 'location' ||
      targets.some((target) => {
        work.charge('visitedNodes');
        return target.locationId !== subject.sourceCardId;
      })
    )
      continue;
    const patch = worldPatchInputSchema.parse({
      subjectId: row.subjectId,
      path: row.path,
      op: row.op,
      ...(row.value === null ? {} : { value: JSON.parse(row.value) }),
      ...(row.axis === null ? {} : { axis: row.axis }),
      ...(row.summary === null ? {} : { summary: row.summary }),
      ...(row.evidenceSceneId === null ? {} : { evidenceSceneId: row.evidenceSceneId }),
    });
    const chapterSource = sourceLifecycleRefSchema.parse(annotation.source.sourceRef);
    if (
      chapterSource.domain !== 'chapter-file' ||
      chapterSource.work.namespace !== 'project' ||
      chapterSource.work.registryId !== installation.projectId ||
      chapterSource.work.workId !== original.workId
    )
      fail('event-source-work');
    if (!(await native.qualifyRefs([chapterSource]))) fail('event-source-horizon');
    subjects.set(row.subjectId, nativeSourceHash(subject));
    selections.push({
      event: cloneJson(time.witness),
      ordinalDomainRef: cloneJson(time.ordinalDomainRef),
      point: time.point,
      expectedSource: cloneJson(registration.source),
      targets: cloneJson(targets),
    });
    rows.push({
      chapterSource,
      patch: {
        subjectId: row.subjectId,
        path: row.path,
        op: row.op,
        publishedSha256: nativeSourceHash(patch),
      },
    });
  }
  const optionsRevision = nativeSourceHash({
    projectId: installation.projectId,
    workId: original.workId,
    source: original.source,
    workspaceSha256,
    registration: registration.source,
    targets,
    selections,
    rows,
    gap: actual.gap,
  });
  const members: AtlasStoryEventMember[] = selections.map((selection, index) => {
    const row = rows[index]!;
    const member = {
      selection: { optionsRevision, ...selection },
      chapterSource: row.chapterSource,
      patch: row.patch,
    };
    return { ...member, commandMetadata: storyCommandMetadata(member) };
  });
  members.sort((a, b) => {
    const x = stableStringify(a.selection.event),
      y = stableStringify(b.selection.event);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const assertSourcesCurrent = () => {
    work.charge('sourceReads');
    actual.assertCurrent();
    actual.assertSourcesCurrent();
    for (const source of qualifiedSources) {
      work.charge('sourceReads');
      assertQualifiedSourceReadsCurrent([source]);
    }
    for (const [id, expected] of subjects) {
      const current = subjectBinding(id);
      if (!current || nativeSourceHash(current) !== expected) fail('subject-binding-changed');
    }
    signal.throwIfAborted();
  };
  const assertCurrent = async () => {
    await native.revalidate();
    assertSourcesCurrent();
  };
  return {
    workspace,
    workspaceSha256,
    work,
    actual,
    optionsRevision,
    members,
    assertSourcesCurrent,
    assertCurrent,
  };
}

function storyCommandMetadata(
  member: Pick<AtlasStoryEventMember, 'selection' | 'chapterSource'>,
): AtlasStoryEventMember['commandMetadata'] {
  const eventRef: AuthorityRef = {
    authority: 'closure:world-patch',
    id: member.selection.event.patchId,
    revision: String(member.selection.event.generation),
    payload: {
      episodeId: member.selection.event.episodeId,
      generation: member.selection.event.generation,
      annotationId: member.selection.event.annotationId,
    },
  };
  const qualificationRef: AuthorityRef = {
    authority: 'closure:actual-ordinal',
    id: member.selection.event.annotationId,
    revision: member.selection.ordinalDomainRef.revision,
    payload: { domain: member.selection.ordinalDomainRef, point: member.selection.point },
  };
  return { eventRef, qualificationRef, sourceScope: [atlasSourceRef(member.chapterSource)] };
}

/** Metadata locators only. Every call opens a new genuine original and work. */
export async function listAtlasStoryEvents(
  input: AtlasStorySourceInput & {
    targets: AtlasStoryTargetLocator[];
    horizon: { kind: 'whole-book-author-plan' };
    limit: number;
    cursor?: string;
  },
): Promise<AtlasStoryEventPage> {
  if (
    !Number.isInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 32 ||
    !input.horizon ||
    stableStringify(input.horizon) !== stableStringify({ kind: 'whole-book-author-plan' })
  )
    fail('explicit-author-metadata-request');
  let cursor: { optionsRevision: string; after: string } | undefined;
  if (input.cursor !== undefined) {
    if (Buffer.byteLength(input.cursor) > 4096) fail('invalid-cursor');
    cursor = z
      .object({ optionsRevision: sha, after: z.string().max(2048) })
      .strict()
      .parse(JSON.parse(input.cursor));
  }
  const targets = parseTargets(input.targets),
    captured = await capture(input, targets);
  if (cursor && cursor.optionsRevision !== captured.optionsRevision) fail('event-page-stale');
  const after = cursor?.after ?? '';
  const available = captured.members.filter((member) => {
    captured.work.charge('visitedNodes');
    return stableStringify(member.selection.event) > after;
  });
  const items = available.slice(0, input.limit),
    more = available.length > items.length;
  await captured.assertCurrent();
  return {
    projectId: input.installation.projectId,
    mapRevision: captured.workspace.revision,
    optionsRevision: captured.optionsRevision,
    items: cloneJson(items),
    completeness: more || captured.actual.gap ? 'incomplete' : 'complete',
    diagnostics: captured.actual.gap
      ? [
          {
            code: 'atlas-story:event-coverage-incomplete',
            message: 'Some publications have no qualified actual event time.',
          },
        ]
      : [],
    ...(more
      ? {
          nextCursor: JSON.stringify({
            optionsRevision: captured.optionsRevision,
            after: stableStringify(items[items.length - 1].selection.event),
          }),
        }
      : {}),
  };
}

/** Qualifies only the exact direct author command. Native action, approved
 * decision, dispatch, replacement and receipt must still come from S's writer. */
export async function qualifyAtlasStoryCommand(
  input: AtlasStorySourceInput & {
    selection: AtlasStoryEventSelection;
    command: AtlasCommand;
  },
): Promise<AtlasStoryQualification> {
  bounded(input.command);
  if (!isRecord(input.command) || !isRecord(input.command.actor)) fail('invalid-command');
  const selection = parseSelection(input.selection),
    command = cloneJson(input.command);
  if (
    command.projectId !== input.installation.projectId ||
    command.actor?.id !== input.installation.actorId ||
    command.actor.kind !== 'author'
  )
    fail('manual-author-required');
  if (
    command.intent !== 'story_change' ||
    command.generationAdoption ||
    command.undoOf ||
    command.redoOf ||
    !Array.isArray(command.deltas) ||
    command.deltas.length ||
    !isStoryPatches(command.storyPatches)
  )
    fail('direct-local-story-required');
  if (
    command.storyPatches.length !== selection.targets.length ||
    command.storyPatches.some(
      (patch) =>
        !selection.targets.some(
          (target) =>
            target.collection === patch.collection &&
            target.id === patch.id &&
            target.version === patch.version,
        ),
    )
  )
    fail('exact-story-targets-required');
  const captured = await capture(input, selection.targets, command, selection);
  if (command.baseRevision !== captured.workspace.revision) fail('base-revision');
  if (selection.optionsRevision !== captured.optionsRevision) fail('event-selection-stale');
  const member = captured.members.find((value) => {
    captured.work.charge('visitedNodes');
    return stableStringify(value.selection) === stableStringify(selection);
  });
  if (!member) fail('event-selection-stale');
  const { eventRef, qualificationRef, sourceScope } = member.commandMetadata;
  if (
    stableStringify({ value: command.eventRef }) !== stableStringify({ value: eventRef }) ||
    stableStringify({ value: command.qualificationRef }) !==
      stableStringify({ value: qualificationRef }) ||
    stableStringify(command.sourceScope) !== stableStringify(sourceScope)
  )
    fail('canonical-event-source-required');
  const commandSha256 = nativeSourceHash(command);
  await captured.assertCurrent();
  const proof: AtlasStoryQualification = {
    command: cloneJson(command),
    commandSha256,
    mapRevision: captured.workspace.revision,
    evaluated: cloneJson(selection),
    assertCurrent: captured.assertCurrent,
    assertSourcesCurrent: captured.assertSourcesCurrent,
    check(workspace, candidate) {
      captured.work.charge('sourceReads');
      if (nativeSourceHash(candidate) !== commandSha256) return diagnostic('command-changed');
      if (nativeSourceHash(workspace) !== captured.workspaceSha256)
        return diagnostic('base-changed');
      captured.assertSourcesCurrent();
      return [];
    },
  };
  const preview = applyAtlasCommand(captured.workspace, command, proof);
  if (preview.receipt.status !== 'applied')
    fail(preview.receipt.diagnostics[0]?.code ?? 'command-preview-refused');
  // No await after the real core policy's synchronous final guards. Returned
  // command bytes are checked by digest again; this is never writer approval.
  return Object.freeze(proof);
}
