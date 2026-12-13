import {
  applyStoryPatch,
  cloneJson,
  ownValue,
  validateAtlasWorkspace,
  type AtlasWorkspace,
  type AuthorityRef,
  type Diagnostic,
  type Entity,
  type HistoryEntry,
  type ReadScope,
} from '@closure/shared-contracts/atlas';

export interface StoryEventQualification {
  status: 'apply' | 'before' | 'unknown' | 'stale';
  /** Canonical actual ordinal within the same registered domain as the native read. */
  point?: string;
  sourceVersions: AuthorityRef[];
  diagnostics: Diagnostic[];
}
export interface StoryProjectionAuthority {
  qualifyEvent(entry: HistoryEntry, scope: ReadScope): Promise<StoryEventQualification>;
  charge(): void;
  assertCurrent(): Promise<void>;
}

/** Fold local event changes into the current author design, never history snapshots. */
export async function projectAtlasStory(
  workspace: AtlasWorkspace,
  scope: ReadScope,
  authority: StoryProjectionAuthority,
) {
  const projected = cloneJson(workspace),
    diagnostics: Diagnostic[] = [],
    sourceVersions: AuthorityRef[] = [];
  const entries = new Map<string, HistoryEntry>();
  const roots = new Map<string, string>();
  const active = new Map<string, HistoryEntry>();
  for (const entry of workspace.history) {
    authority.charge();
    entries.set(entry.operationId, entry);
    const reference = entry.undoOf ?? entry.redoOf;
    const root = reference ? (roots.get(reference) ?? reference) : entry.operationId;
    roots.set(entry.operationId, root);
    if (entry.undoOf) active.delete(root);
    else if (entry.redoOf) {
      const original = entries.get(root);
      if (original?.storyPatches) active.set(original.operationId, original);
    } else if (entry.storyPatches) active.set(entry.operationId, entry);
  }
  const withheld = new Set<string>(),
    events: { entry: HistoryEntry; point: bigint }[] = [];
  const withhold = (entry: HistoryEntry, code: string) => {
    for (const patch of entry.storyPatches ?? []) withheld.add(patch.collection + ':' + patch.id);
    diagnostics.push({
      code,
      message: 'A story change could not be qualified or safely applied to its original target.',
    });
  };
  for (const entry of active.values()) {
    authority.charge();
    const qualified = await authority.qualifyEvent(entry, scope);
    sourceVersions.push(...qualified.sourceVersions);
    diagnostics.push(...qualified.diagnostics);
    if (qualified.status === 'before') continue;
    if (qualified.status !== 'apply' || qualified.point === undefined) {
      withhold(entry, 'story-' + qualified.status);
      continue;
    }
    events.push({ entry, point: BigInt(qualified.point) });
  }
  events.sort((a, b) => (a.point < b.point ? -1 : a.point > b.point ? 1 : 0));
  const touchedAt = new Map<string, bigint>();
  for (const { entry, point } of events) {
    for (const patch of entry.storyPatches ?? []) {
      authority.charge();
      const targetKey = patch.collection + ':' + patch.id;
      const keys = [
        ...Object.keys(patch.fields).map((key) => 'field:' + key),
        ...Object.keys(patch.properties ?? {}).map((key) => 'property:' + key),
      ];
      if (keys.some((key) => touchedAt.get(targetKey + ':' + key) === point)) {
        withhold(entry, 'story-ambiguous');
        continue;
      }
      for (const key of keys) touchedAt.set(targetKey + ':' + key, point);
      const target = ownValue<Entity>(projected[patch.collection], patch.id);
      const after = target ? applyStoryPatch(target, patch) : undefined;
      if (!after) {
        withhold(entry, 'story-field-conflict');
        continue;
      }
      Object.assign(projected[patch.collection], { [patch.id]: after });
    }
  }
  for (const key of withheld) {
    const split = key.indexOf(':'),
      collection = key.slice(0, split) as 'objects' | 'connections';
    delete projected[collection][key.slice(split + 1)];
  }
  // Missing dependencies remain explicit unknowns in the service closure. A local
  // change that otherwise breaks the spatial schema cannot become a valid graph.
  const invalid = validateAtlasWorkspace(projected).filter((d) => d.code !== 'dangling-reference');
  if (invalid.length) {
    for (const { entry } of events)
      for (const patch of entry.storyPatches ?? []) delete projected[patch.collection][patch.id];
    diagnostics.push({
      code: 'story-structure-unknown',
      message: 'The event projection does not establish a complete valid spatial structure.',
    });
  }
  await authority.assertCurrent();
  return {
    workspace: projected,
    diagnostics,
    sourceVersions,
    completeness: diagnostics.length ? ('incomplete' as const) : ('complete' as const),
    assertCurrent: () => authority.assertCurrent(),
  };
}
