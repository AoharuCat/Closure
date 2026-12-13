import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { buildNativeReadContext } from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  cloneJson,
  makeAtlasCommand,
  type AtlasCommand,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import { publishedOriginal, mapInput } from './atlasContextHost.fixture';
import {
  listAtlasStoryEvents,
  qualifyAtlasStoryCommand,
  type AtlasStoryEventMember,
  type AtlasStoryTargetLocator,
} from '../main/atlas/storyAuthoring';
import { readAtlasBindingCatalog } from '../main/atlas/bindingTargets';
import { atlasSourceRef } from '../main/atlas/qualification';
import { AtlasReadWork, openAtlasNativeRead } from '../main/atlas/nativeRead';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';

// Finite phase allocation only, using ordinary Vitest. Without this test-local
// filter all four cases register normally. Selected runs register no skipped case.
const unit = process.env.ATLAS_STORY_AUTHORING_CASE;
if (unit !== undefined && !['t2', 't3', 'selection', 'preconditions'].includes(unit))
  throw new Error('atlas-story-test-unit-invalid');
function measurement(caseUnit: string) {
  const start = performance.now();
  return async function step<T>(boundary: string, action: () => Promise<T>): Promise<T> {
    const before = performance.now();
    console.info(
      'atlas-story-authoring-measure01',
      JSON.stringify({ caseUnit, boundary, state: 'before', elapsedMs: before - start }),
    );
    try {
      const value = await action();
      console.info(
        'atlas-story-authoring-measure01',
        JSON.stringify({
          caseUnit,
          boundary,
          state: 'after',
          elapsedMs: performance.now() - start,
          durationMs: performance.now() - before,
        }),
      );
      return value;
    } catch (error) {
      console.info(
        'atlas-story-authoring-measure01',
        JSON.stringify({
          caseUnit,
          boundary,
          state: 'caught',
          elapsedMs: performance.now() - start,
          durationMs: performance.now() - before,
          originalError: error instanceof Error ? error.message : typeof error,
          originalStack: error instanceof Error ? error.stack : undefined,
        }),
      );
      throw error;
    }
  };
}
async function setup(step: ReturnType<typeof measurement>) {
  const f = await step('publishedOriginal', () => publishedOriginal(true));
  const installation = await step('installAtlas', () => f.installAtlas());
  const signal = new AbortController().signal;
  const original = await step('openEmptyAuthoredRead', () => installation.openAuthoredRead());
  const input = mapInput(f.projectId);
  const baseCommand = makeAtlasCommand(
    original.workspace,
    {
      projectId: f.projectId,
      operationId: 'story-base',
      actor: { id: installation.actorId, kind: 'author' },
    },
    [
      { collection: 'domains', id: 'd', op: 'put', value: input.domains.d },
      { collection: 'objects', id: 'castle', op: 'put', value: input.objects.castle },
    ],
  );
  // Only the already-supported I1 design base is really written here. A story
  // command below is a core preview, never a native story-write/undo proof.
  const base = await step('nativeDesignBase', () =>
    installation.execute({ kind: 'edit', command: baseCommand }, { signal }),
  );
  expect(base.status).toBe('settled');
  if (base.status !== 'settled') throw new Error('actual-native-design-base-required');
  expect(base.delivery.receipt.status).toBe('applied');
  expect(base.native.occurrenceKey).toBeTypeOf('string');
  const current = await step('openAuthoredBase', () => installation.openAuthoredRead());
  const catalog = await step('locationCatalog', () => readAtlasBindingCatalog(current, signal));
  const location = catalog.items.find(
    (item) => item.kind === 'location' && item.id === 'canonical-castle',
  );
  if (!location) throw new Error('actual-location-member-required');
  const target: AtlasStoryTargetLocator = {
    collection: 'objects',
    id: 'castle',
    version: current.workspace.objects.castle.version,
    locationObjectId: 'castle',
    locationId: location.id,
    locationRef: location.ref,
  };
  const source = {
    installation,
    readAcceptedPublication: f.host.readAtlasSourceUpdatePublication.bind(f.host),
    signal,
  };
  const page = await step('listEvents', () =>
    listAtlasStoryEvents({
      ...source,
      targets: [target],
      horizon: { kind: 'whole-book-author-plan' },
      limit: 32,
    }),
  );
  const member = page.items.find(
    (item) => item.selection.point === '3' && item.patch.subjectId === 'existing-location-castle',
  );
  if (!member) throw new Error('actual-accepted-physical-event-required');
  expect(member.selection.event.episodeId).toBe('episode-a');
  expect(member.chapterSource.domain).toBe('chapter-file');
  expect(current.workspace.objects.castle.properties!.destroyed).toBe(false);
  return { f, installation, signal, current, source, target, member };
}
function storyCommand(
  workspace: AtlasWorkspace,
  actorId: string,
  member: AtlasStoryEventMember,
): AtlasCommand {
  const s = member.selection;
  return {
    ...makeAtlasCommand(
      workspace,
      {
        projectId: workspace.projectId,
        operationId: 'story-preview',
        actor: { id: actorId, kind: 'author' },
      },
      [],
      'story_change',
    ),
    eventRef: {
      authority: 'closure:world-patch',
      id: s.event.patchId,
      revision: String(s.event.generation),
      payload: {
        episodeId: s.event.episodeId,
        generation: s.event.generation,
        annotationId: s.event.annotationId,
      },
    },
    qualificationRef: {
      authority: 'closure:actual-ordinal',
      id: s.event.annotationId,
      revision: s.ordinalDomainRef.revision,
      payload: { domain: s.ordinalDomainRef, point: s.point },
    },
    sourceScope: [atlasSourceRef(member.chapterSource)],
    storyPatches: [
      {
        collection: 'objects',
        id: 'castle',
        version: s.targets[0].version,
        fields: {},
        properties: { destroyed: { before: false, after: true } },
      },
    ],
  };
}
async function temporalPreview(point: '2' | '3') {
  const step = measurement('t' + point),
    f = await setup(step);
  const command = storyCommand(f.current.workspace, f.installation.actorId, f.member);
  const proof = await step('qualifyCommand', () =>
    qualifyAtlasStoryCommand({ ...f.source, selection: f.member.selection, command }),
  );
  expect(proof.commandSha256).toBe(nativeSourceHash(command));
  expect(proof.evaluated.optionsRevision).toBe(f.member.selection.optionsRevision);
  const preview = applyAtlasCommand(f.current.workspace, command, proof);
  expect(preview.receipt.status).toBe('applied');
  expect(preview.workspace.objects.castle.properties!.destroyed).toBe(false);
  expect(preview.workspace.history.at(-1)!.storyPatches).toEqual(command.storyPatches);
  const original = await step('previewOriginal', () => f.installation.openAuthoredRead());
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: 'target-chapter',
      pov: 'author',
      ordinalDomainRef: f.member.selection.ordinalDomainRef,
      ordinalPoint: point,
    },
    projectPath: f.f.projectPath,
    sessionId: 'atlas:' + original.original.conversationId,
    workId: original.workId,
    originalRequestId: original.original.operationId,
    targetEpisodeId: 'episode-b',
    episodeOutlines: original.facts.episodeOutlines,
    novelChapters: original.facts.novelChapters,
    characterCardIds: original.facts.characterCardIds,
    ordinalDomainRegistrations: [f.member.selection.ordinalDomainRef],
    storyTimeEndByEpisode: [],
    provenance: {
      source: 'atlas',
      conversationId: original.original.conversationId,
      actionEntryId: original.original.actionEntryId,
    },
    hash: nativeSourceHash,
  });
  if (!built.ok) throw new Error('actual-preview-context:' + built.reason);
  const read = await step('openNativePreview', () =>
    openAtlasNativeRead({
      projectId: f.f.projectId,
      host: {
        params: {},
        projectDir: f.f.projectPath,
        sessionId: built.context.sessionId,
        abort: f.signal,
        readContext: built.context,
        validateReadContext: original.assertCurrent,
      },
      work: new AtlasReadWork(f.signal),
      bindingRead: original,
      selection: {},
      readAcceptedPublication: f.source.readAcceptedPublication,
    }),
  );
  const projection = await step('temporalCorePreview', () =>
    read.qualification.projectStory(preview.workspace, read.scope),
  );
  expect(projection.workspace.objects.castle.objectId).toBe('castle');
  expect(projection.workspace.objects.castle.properties!.destroyed).toBe(point === '3');
  expect(projection.diagnostics).toEqual([]);
  expect(read.scope.storyCut!.payload).toEqual({
    kind: 'actual-ordinal-bound',
    ordinalDomainRef: f.member.selection.ordinalDomainRef,
    point,
  });
  const unchanged = await step('verifyNoStoryWrite', () => f.installation.openAuthoredRead());
  expect(unchanged.workspace.revision).toBe(f.current.workspace.revision);
  expect(unchanged.workspace.history.some((entry) => entry.intent === 'story_change')).toBe(false);
  expect(f.f.providerCalls()).toBe(10);
  console.info('atlas-story-authoring-completed', 't' + point);
}
if (unit === undefined || unit === 't2')
  it(
    'atlas story authoring qualification and T2 temporal preview use genuine accepted publisher and native authored base',
    () => temporalPreview('2'),
    90_000,
  );
if (unit === undefined || unit === 't3')
  it(
    'atlas story authoring qualification and T3 temporal preview change only the original target without a native story write',
    () => temporalPreview('3'),
    90_000,
  );

if (unit === undefined || unit === 'selection')
  it('atlas story authoring qualification refuses malformed stale catalog domain and source locators', async () => {
    const step = measurement('selection'),
      f = await setup(step);
    const command = storyCommand(f.current.workspace, f.installation.actorId, f.member);
    const malformed = cloneJson(f.member.selection);
    malformed.optionsRevision = 'not-a-sha';
    await expect(
      step('malformed', () =>
        qualifyAtlasStoryCommand({ ...f.source, selection: malformed, command }),
      ),
    ).rejects.toThrow('atlas-story:invalid-selection');
    const stale = cloneJson(f.member.selection);
    stale.optionsRevision = '0'.repeat(64);
    await expect(
      step('staleSelection', () =>
        qualifyAtlasStoryCommand({ ...f.source, selection: stale, command }),
      ),
    ).rejects.toThrow('atlas-story:event-selection-stale');
    const catalog = cloneJson(f.member.selection);
    catalog.targets[0].locationRef.id = 'location:absent';
    await expect(
      step('staleCatalog', () =>
        qualifyAtlasStoryCommand({ ...f.source, selection: catalog, command }),
      ),
    ).rejects.toThrow('atlas-story:catalog-member-stale');
    const domain = cloneJson(f.member.selection);
    domain.ordinalDomainRef.revision = 'unregistered';
    await expect(
      step('staleDomain', () =>
        qualifyAtlasStoryCommand({ ...f.source, selection: domain, command }),
      ),
    ).rejects.toThrow('atlas-story:event-domain-stale');
    const source = cloneJson(f.member.selection);
    if (source.expectedSource.work.namespace !== 'project')
      throw new Error('actual-project-source-required');
    source.expectedSource.work.workId = 'other-actual-work';
    await expect(
      step('otherWork', () =>
        qualifyAtlasStoryCommand({ ...f.source, selection: source, command }),
      ),
    ).rejects.toThrow('atlas-story:event-source-stale');
    expect(f.f.providerCalls()).toBe(10);
    console.info('atlas-story-authoring-completed', 'selection');
  }, 90_000);

if (unit === undefined || unit === 'preconditions')
  it('atlas story authoring qualification enforces versions field preimages locks and actual source revocation', async () => {
    const step = measurement('preconditions'),
      f = await setup(step);
    const command = storyCommand(f.current.workspace, f.installation.actorId, f.member);
    const version = cloneJson(f.member.selection);
    version.targets[0].version++;
    const versionCommand = cloneJson(command);
    versionCommand.storyPatches![0].version++;
    await expect(
      step('targetVersion', () =>
        qualifyAtlasStoryCommand({ ...f.source, selection: version, command: versionCommand }),
      ),
    ).rejects.toThrow('atlas-story:target-version');
    const wrongField = cloneJson(command);
    wrongField.storyPatches![0].properties!.destroyed = { before: true, after: false };
    await expect(
      step('fieldPreimage', () =>
        qualifyAtlasStoryCommand({
          ...f.source,
          selection: f.member.selection,
          command: wrongField,
        }),
      ),
    ).rejects.toThrow('atlas-story:story-field-conflict');
    const setLock = async (workspace: AtlasWorkspace, locked: boolean, operationId: string) => {
      const edit = makeAtlasCommand(
        workspace,
        {
          projectId: f.f.projectId,
          operationId,
          actor: { id: f.installation.actorId, kind: 'author' },
        },
        [
          {
            collection: 'objects',
            id: 'castle',
            op: 'put',
            value: {
              ...workspace.objects.castle,
              locks: locked
                ? [{ ownerId: f.installation.actorId, reason: 'actual author lock' }]
                : [],
            },
          },
        ],
      );
      const result = await f.installation.execute(
        { kind: 'edit', command: edit },
        { signal: f.signal },
      );
      if (result.status !== 'settled' || result.delivery.receipt.status !== 'applied')
        throw new Error('actual-design-lock-command-required');
      return f.installation.openAuthoredRead();
    };
    const locked = await step('nativeSetLock', () =>
      setLock(f.current.workspace, true, 'lock-target'),
    );
    const lockedMember = cloneJson(f.member);
    lockedMember.selection.targets[0].version = locked.workspace.objects.castle.version;
    await expect(
      step('targetLock', () =>
        qualifyAtlasStoryCommand({
          ...f.source,
          selection: lockedMember.selection,
          command: storyCommand(locked.workspace, f.installation.actorId, lockedMember),
        }),
      ),
    ).rejects.toThrow('atlas-story:target-lock');
    const unlocked = await step('nativeUnlock', () =>
      setLock(locked.workspace, false, 'unlock-target'),
    );
    const target = { ...f.target, version: unlocked.workspace.objects.castle.version };
    const page = await step('freshEventCut', () =>
      listAtlasStoryEvents({
        ...f.source,
        targets: [target],
        horizon: { kind: 'whole-book-author-plan' },
        limit: 32,
      }),
    );
    const member = page.items.find((value) => value.selection.point === '3');
    if (!member) throw new Error('actual-fresh-accepted-event-required');
    const exact = storyCommand(unlocked.workspace, f.installation.actorId, member);
    const proof = await step('freshQualification', () =>
      qualifyAtlasStoryCommand({ ...f.source, selection: member.selection, command: exact }),
    );
    expect(
      proof.check(unlocked.workspace, { ...exact, operationId: 'substituted-command' })[0].code,
    ).toBe('atlas-story:command-changed');
    writeFileSync(
      path.join(f.f.projectPath, 'chapters/chapter-a.md'),
      'The accepted story source changed after qualification.',
    );
    await expect(
      step('sourceRevokedSync', async () => proof.assertSourcesCurrent()),
    ).rejects.toThrow('recall-qualified-source-changed');
    await expect(step('sourceRevokedAsync', () => proof.assertCurrent())).rejects.toThrow(
      'read-source-changed:chapter-file:chapter-a',
    );
    expect(f.f.providerCalls()).toBe(10);
    console.info('atlas-story-authoring-completed', 'preconditions');
  }, 90_000);
