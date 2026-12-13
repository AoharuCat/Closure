import { MAX_ATLAS_BYTES } from './document';
import type {
  AtlasCommand,
  AtlasDelta,
  AtlasWorkspace,
  CollectionName,
  CommandReceipt,
  Diagnostic,
  Entity,
  HistoryDelta,
  HistoryEntry,
  NamespacedExtension,
} from './types';
import {
  applyStoryPatch,
  isStoryPatches,
  cloneJson,
  collectionNames,
  idFields,
  isGenerationAdoption,
  isArchiveAdoption,
  isWorkspaceExtensionChanges,
  isId,
  isRecord,
  jsonDiagnostics,
  ownValue,
  isAuthorityRef,
  isAuthorityRefs,
  stableStringify,
  validateAtlasWorkspace,
} from './validation';

export interface CommandPolicy {
  check(workspace: AtlasWorkspace, command: AtlasCommand): Diagnostic[];
  /** Verify candidate identity/version/seed, exact adoption deltas and current base
   * against the host's existing job authority; do not create a parallel ledger. */
  authorizeGenerationAdoption?(workspace: AtlasWorkspace, command: AtlasCommand): Diagnostic[];
  /** Actual Main original/ZIP proof, or a confirmed original plus exact inverse. */
  authorizeArchiveAdoption?(workspace: AtlasWorkspace, command: AtlasCommand): Diagnostic[];
}
export interface CommandResult {
  workspace: AtlasWorkspace;
  receipt: CommandReceipt;
}
export type CommandIdentity = Pick<
  AtlasCommand,
  'operationId' | 'projectId' | 'baseRevision' | 'actor'
>;
const record = (w: AtlasWorkspace, c: CollectionName): Record<string, Entity> =>
  w[c] as Record<string, Entity>;
const body = (e: Entity | null) => {
  if (!e) return null;
  const { version: _version, ...rest } = e;
  return rest;
};
const equalBody = (a: Entity | null, b: Entity | null) =>
  stableStringify(body(a)) === stableStringify(body(b));
const diag = (code: string, message: string, ids?: string[]): Diagnostic => ({
  code,
  message,
  ...(ids ? { ids } : {}),
});
function receipt(
  w: AtlasWorkspace,
  c: AtlasCommand,
  status: CommandReceipt['status'],
  diagnostics: Diagnostic[],
): CommandReceipt {
  return {
    operationId: c.operationId,
    projectId: c.projectId,
    status,
    baseRevision: c.baseRevision,
    revision: w.revision,
    changes: [],
    diagnostics,
  };
}
function terminal(
  w: AtlasWorkspace,
  c: AtlasCommand,
  status: CommandReceipt['status'],
  diagnostics: Diagnostic[],
  fingerprint?: string,
): CommandResult {
  const result = receipt(w, c, status, diagnostics);
  if (
    !fingerprint ||
    !isId(c.operationId) ||
    c.projectId !== w.projectId ||
    Object.hasOwn(w.receipts, c.operationId)
  )
    return { workspace: w, receipt: result };
  const next = cloneJson(w);
  next.receipts[c.operationId] = { fingerprint, receipt: cloneJson(result) };
  if (!validFinalWorkspace(next))
    return {
      workspace: w,
      receipt: {
        ...result,
        status: 'rejected',
        diagnostics: [
          diag(
            'workspace-budget',
            'The durable receipt would exceed atlas schema or storage limits; no data was changed.',
          ),
        ],
      },
    };
  return { workspace: next, receipt: result };
}
function validFinalWorkspace(w: AtlasWorkspace): boolean {
  try {
    return (
      validateAtlasWorkspace(w).length === 0 &&
      new TextEncoder().encode(stableStringify(w)).length + 1 <= MAX_ATLAS_BYTES
    );
  } catch {
    return false;
  }
}
function commandDiagnostics(c: AtlasCommand): Diagnostic[] {
  const errors = jsonDiagnostics(c);
  if (errors.length || !isRecord(c))
    return [diag('invalid-command', 'Command must contain bounded JSON.')];
  if (
    !isId(c.operationId) ||
    !isId(c.projectId) ||
    !Number.isSafeInteger(c.baseRevision) ||
    c.baseRevision < 0 ||
    !isRecord(c.actor) ||
    !isId(c.actor.id) ||
    !['author', 'ai', 'generator', 'import'].includes(c.actor.kind) ||
    !['design_revision', 'story_change', 'plan', 'candidate'].includes(c.intent) ||
    !Array.isArray(c.preconditions) ||
    !Array.isArray(c.deltas) ||
    c.deltas.length > 16_384
  )
    return [diag('invalid-command', 'Invalid identity, revision, actor, intent or batch size.')];
  if (c.sourceScope !== undefined && !isAuthorityRefs(c.sourceScope))
    errors.push(
      diag('invalid-authority-metadata', 'Source scope requires bounded authority references.'),
    );
  for (const key of ['eventRef', 'qualificationRef'] as const)
    if (c[key] !== undefined && !isAuthorityRef(c[key]))
      errors.push(
        diag(
          'invalid-authority-metadata',
          'Event and qualification metadata require authority references.',
        ),
      );
  if (
    c.storyPatches !== undefined &&
    (c.intent !== 'story_change' || !isStoryPatches(c.storyPatches))
  )
    errors.push(
      diag(
        'invalid-story-patches',
        'Only story changes may carry bounded local patches to original objects or connections.',
      ),
    );
  const touched = new Set<string>();
  const guardsByKey = new Map<string, AtlasCommand['preconditions']>();
  for (const p of c.preconditions)
    if (isRecord(p)) {
      const key = p.collection + ':' + p.id;
      const guards = guardsByKey.get(key) ?? [];
      guards.push(p);
      guardsByKey.set(key, guards);
    }
  for (const d of c.deltas) {
    if (
      !isRecord(d) ||
      !collectionNames.includes(d.collection) ||
      !isId(d.id) ||
      !['put', 'remove'].includes(d.op)
    )
      return [diag('invalid-delta', 'Unknown collection, operation or identity.')];
    const key = d.collection + ':' + d.id;
    if (touched.has(key))
      errors.push(diag('duplicate-delta', 'One batch may touch an entity only once.', [d.id]));
    touched.add(key);
    if (d.op === 'put' && (!isRecord(d.value) || d.value[idFields[d.collection]] !== d.id))
      errors.push(diag('identity-mismatch', 'Put identity must match its collection key.', [d.id]));
    const guards = guardsByKey.get(key) ?? [];
    if (
      guards.length !== 1 ||
      !(
        guards[0].version === null ||
        (Number.isSafeInteger(guards[0].version) && (guards[0].version as number) >= 0)
      )
    )
      errors.push(
        diag(
          'missing-precondition',
          'Every touched entity requires exactly one expected version, including null for creation.',
          [d.id],
        ),
      );
  }
  if (
    c.preconditions.some(
      (p) =>
        !isRecord(p) ||
        !collectionNames.includes(p.collection) ||
        !isId(p.id) ||
        !(p.version === null || (Number.isSafeInteger(p.version) && p.version >= 0)),
    )
  )
    errors.push(diag('invalid-precondition', 'Invalid version precondition.'));
  if (c.undoOf !== undefined && (!isId(c.undoOf) || c.redoOf !== undefined))
    errors.push(diag('invalid-history', 'History operation must select undo or redo.'));
  if (
    c.generationAdoption !== undefined &&
    (!isGenerationAdoption(c.generationAdoption) ||
      c.intent !== 'design_revision' ||
      c.undoOf !== undefined ||
      c.redoOf !== undefined)
  )
    errors.push(
      diag(
        'invalid-generation-adoption',
        'Generation adoption requires bounded candidate metadata and a direct design revision.',
      ),
    );
  if (c.redoOf !== undefined && !isId(c.redoOf))
    errors.push(diag('invalid-history', 'Invalid redo identity.'));
  if (
    c.archiveAdoption !== undefined &&
    (!isArchiveAdoption(c.archiveAdoption) ||
      c.generationAdoption ||
      c.storyPatches ||
      c.intent !== 'design_revision' ||
      (c.undoOf || c.redoOf ? c.actor.kind !== 'author' : c.actor.kind !== 'import'))
  )
    errors.push(
      diag(
        'invalid-archive-adoption',
        'Archive adoption requires its closed dedicated import or author inverse lane.',
      ),
    );
  if (
    c.extensionChanges !== undefined &&
    (!c.archiveAdoption || !isWorkspaceExtensionChanges(c.extensionChanges))
  )
    errors.push(
      diag(
        'invalid-archive-extensions',
        'Namespace changes require archive authorization and closed exact before/after values.',
      ),
    );
  return errors;
}
function entityVersionClocks(w: AtlasWorkspace): Map<string, number> {
  const clocks = new Map<string, number>();
  const set = (collection: CollectionName, id: string, version: number) => {
    const key = collection + ':' + id;
    clocks.set(key, Math.max(clocks.get(key) ?? -1, version));
  };
  for (const collection of collectionNames)
    for (const [id, entity] of Object.entries(record(w, collection)))
      set(collection, id, entity.version);
  for (const h of w.history)
    for (const d of h.deltas)
      set(d.collection, d.id, Math.max(d.before?.version ?? -1, d.after?.version ?? -1));
  return clocks;
}
function preservedExtensions(
  previous?: NamespacedExtension[],
  incoming?: NamespacedExtension[],
): NamespacedExtension[] | undefined {
  const known = (e: NamespacedExtension) =>
    ['closure:star', 'closure:backroom'].includes(e.namespace) && e.schemaVersion === 1;
  const retained = (previous ?? []).filter(
    (e) =>
      !known(e) &&
      !(incoming ?? []).some(
        (n) => n.namespace === e.namespace && n.schemaVersion === e.schemaVersion,
      ),
  );
  const combined = [...retained, ...(incoming ?? [])];
  return combined.length ? cloneJson(combined) : undefined;
}
function buildHistoryRootMap(history: readonly HistoryEntry[]): Map<string, string> {
  const roots = new Map<string, string>();
  for (const h of history) {
    const parent = h.undoOf ?? h.redoOf;
    roots.set(h.operationId, (parent && roots.get(parent)) ?? parent ?? h.operationId);
  }
  return roots;
}

export interface AtlasLinearHistoryStacks {
  readonly undoStack: readonly HistoryEntry[];
  readonly redoStack: readonly HistoryEntry[];
  readonly undoTarget: HistoryEntry | undefined;
  readonly redoTarget: HistoryEntry | undefined;
}

/**
 * Projects `workspace.history` into classic linear Undo / Redo stacks:
 * - Normal edits push onto `undoStack` and clear `redoStack` (invalidating abandoned Redo branches).
 * - Undos remove their matched active entry from `undoStack` and push onto `redoStack` (LIFO).
 * - Redos pop their matched entry from `redoStack` and push back onto `undoStack` (supporting repeated Undo <-> Redo cycles).
 */
export function resolveAtlasLinearHistoryStacks(
  workspace: AtlasWorkspace,
): AtlasLinearHistoryStacks {
  const roots = buildHistoryRootMap(workspace.history);
  const rootOf = (h: HistoryEntry) => roots.get(h.operationId) ?? h.operationId;
  const matchesRef = (entry: HistoryEntry, ref: string): boolean =>
    entry.operationId === ref || entry.undoOf === ref || rootOf(entry) === ref;
  const undoStack: HistoryEntry[] = [];
  const redoStack: HistoryEntry[] = [];
  for (const h of workspace.history) {
    if (h.undoOf) {
      let idx = -1;
      for (let i = undoStack.length - 1; i >= 0; i--) {
        if (matchesRef(undoStack[i]!, h.undoOf)) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) undoStack.splice(idx, 1);
      redoStack.push(h);
    } else if (h.redoOf) {
      let idx = -1;
      for (let i = redoStack.length - 1; i >= 0; i--) {
        if (matchesRef(redoStack[i]!, h.redoOf)) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) redoStack.splice(idx, 1);
      undoStack.push(h);
    } else {
      undoStack.push(h);
      redoStack.length = 0;
    }
  }
  return { undoStack, redoStack, undoTarget: undoStack.at(-1), redoTarget: redoStack.at(-1) };
}

function resolveHistoryTarget(
  w: AtlasWorkspace,
  mode: 'undo' | 'redo',
  ref: string,
): {
  target?: HistoryEntry;
  isLinearTop: boolean;
  undoStackIdx?: number;
  existedInHistory: boolean;
  stacks: AtlasLinearHistoryStacks;
  roots: Map<string, string>;
} {
  const roots = buildHistoryRootMap(w.history);
  const rootOf = (h: HistoryEntry) => roots.get(h.operationId) ?? h.operationId;
  const matchesRef = (entry: HistoryEntry, id: string): boolean =>
    entry.operationId === id || entry.undoOf === id || rootOf(entry) === id;
  const stacks = resolveAtlasLinearHistoryStacks(w);
  if (mode === 'undo') {
    for (let i = stacks.undoStack.length - 1; i >= 0; i--) {
      const candidate = stacks.undoStack[i]!;
      if (matchesRef(candidate, ref)) {
        return {
          target: candidate,
          isLinearTop: i === stacks.undoStack.length - 1,
          undoStackIdx: i,
          existedInHistory: true,
          stacks,
          roots,
        };
      }
    }
    const existedInHistory = w.history.some((h) => h.operationId === ref || rootOf(h) === ref);
    return { target: undefined, isLinearTop: false, existedInHistory, stacks, roots };
  }
  const topRedo = stacks.redoTarget;
  if (topRedo && matchesRef(topRedo, ref)) {
    return { target: topRedo, isLinearTop: true, existedInHistory: true, stacks, roots };
  }
  const existedInHistory = w.history.some((h) => Boolean(h.undoOf) && matchesRef(h, ref));
  return { target: undefined, isLinearTop: false, existedInHistory, stacks, roots };
}

function historyTarget(w: AtlasWorkspace, c: AtlasCommand): HistoryEntry | undefined {
  if (c.undoOf) return resolveHistoryTarget(w, 'undo', c.undoOf).target;
  if (c.redoOf) return resolveHistoryTarget(w, 'redo', c.redoOf).target;
  return undefined;
}

function historyChecks(w: AtlasWorkspace, c: AtlasCommand): Diagnostic[] {
  if (!c.undoOf && !c.redoOf) return [];
  const mode = c.undoOf ? 'undo' : 'redo';
  const ref = (c.undoOf ?? c.redoOf)!;
  const resolved = resolveHistoryTarget(w, mode, ref);
  const { target, isLinearTop, undoStackIdx, existedInHistory, stacks, roots } = resolved;
  if (!target) {
    if (existedInHistory) {
      return [
        diag(
          'history-conflict',
          mode === 'redo'
            ? 'Redo history was cleared by a subsequent edit or requires LIFO order.'
            : 'Target operation was already undone or is no longer active on the undo stack.',
        ),
      ];
    }
    return [diag('history-not-found', 'No applicable committed history entry exists.')];
  }
  if (
    stableStringify(target.archiveAdoption ?? null) !== stableStringify(c.archiveAdoption ?? null)
  )
    return [
      diag(
        'invalid-history-archive',
        'Restore must retain its actual original archive annotation.',
      ),
    ];
  const inverse = (target.extensionChanges ?? []).map((d) => ({
    ...d,
    before: d.after,
    after: d.before,
  }));
  if (stableStringify(inverse) !== stableStringify(c.extensionChanges ?? []))
    return [
      diag(
        'invalid-history-extensions',
        'Restore must contain the exact selective namespace inverse.',
      ),
    ];
  const laterActive =
    mode === 'undo' && undoStackIdx !== undefined ? stacks.undoStack.slice(undoStackIdx + 1) : [];
  for (const d of target.extensionChanges ?? []) {
    const touchedLater = laterActive.some((h) =>
      h.extensionChanges?.some(
        (e) => e.namespace === d.namespace && e.schemaVersion === d.schemaVersion,
      ),
    );
    const actual = (w.extensions ?? []).filter(
      (e) => e.namespace === d.namespace && e.schemaVersion === d.schemaVersion,
    );
    if (
      touchedLater ||
      actual.length > 1 ||
      stableStringify(actual[0] ?? null) !== stableStringify(d.after)
    )
      return [
        diag(
          'history-extension-conflict',
          'A namespace has a later touch or a different current preimage.',
        ),
      ];
  }
  if (stableStringify(target.storyPatches ?? []) !== stableStringify(c.storyPatches ?? []))
    return [
      diag('invalid-history-delta', 'Story restore must retain the original local patch metadata.'),
    ];
  if (target.storyPatches) {
    const root = roots.get(target.operationId) ?? target.operationId;
    const latest = [...w.history]
      .reverse()
      .find((h) => (roots.get(h.operationId) ?? h.operationId) === root);
    if (latest?.operationId !== target.operationId)
      return [diag('history-conflict', 'Story change has a later undo or redo.')];
  }
  if (target.deltas.length !== c.deltas.length)
    return [
      diag('invalid-history-delta', 'History restore must contain the exact selective inverse.'),
    ];
  const errors: Diagnostic[] = [];
  const laterActiveDeltaKeys = new Set<string>();
  for (const h of laterActive)
    for (const d of h.deltas) laterActiveDeltaKeys.add(d.collection + ':' + d.id);
  const requestedByKey = new Map(c.deltas.map((d) => [d.collection + ':' + d.id, d]));
  for (const d of target.deltas) {
    const key = d.collection + ':' + d.id;
    if (!isLinearTop && laterActiveDeltaKeys.has(key)) {
      errors.push(
        diag(
          'history-conflict',
          'A later transaction touched an affected entity; restore requires a new proposal.',
          [d.id],
        ),
      );
    }
    const actual = ownValue(record(w, d.collection), d.id) ?? null;
    if (!equalBody(actual, d.after)) {
      errors.push(
        diag('history-conflict', 'Affected entity no longer matches its guarded history state.', [
          d.id,
        ]),
      );
    }
    const requested = requestedByKey.get(key);
    if (!requested || !equalBody(requested.op === 'put' ? requested.value : null, d.before)) {
      errors.push(
        diag('invalid-history-delta', 'History request differs from the selective inverse.', [
          d.id,
        ]),
      );
    }
  }
  return errors;
}
/** Records whose mutation would change adopted geometry, containment or presentation. */
function adoptedDependencies(w: AtlasWorkspace): Set<string> {
  const protectedKeys = new Set<string>();
  const queue: [CollectionName, string][] = [];
  const add = (collection: CollectionName, id: string | undefined) => {
    if (!id) return;
    const key = collection + ':' + id;
    if (!protectedKeys.has(key)) {
      protectedKeys.add(key);
      queue.push([collection, id]);
    }
  };
  const drain = () => {
    while (queue.length) {
      const [collection, id] = queue.pop()!;
      const entity = ownValue(record(w, collection), id);
      if (!entity) continue;
      if ('domainId' in entity) add('domains', entity.domainId);
      if ('frameId' in entity) add('frames', entity.frameId);
      if ('floorId' in entity) add('floors', entity.floorId);
      if ('parentFrameId' in entity) add('frames', entity.parentFrameId);
      if ('parentObjectId' in entity) add('objects', entity.parentObjectId);
      if ('placement' in entity && entity.placement) add('frames', entity.placement.frameId);
      if ('buildingObjectId' in entity) add('objects', entity.buildingObjectId);
      if ('mapId' in entity && collection !== 'maps') add('maps', entity.mapId);
      if ('baseImageRef' in entity) add('assets', entity.baseImageRef);
    }
  };
  for (const object of Object.values(w.objects))
    if (object.adoption === 'adopted') add('objects', object.objectId);
  for (const connection of Object.values(w.connections))
    if (connection.adoption === 'adopted') {
      add('connections', connection.connectionId);
      add('objects', connection.from.objectId);
      if (connection.destination.kind === 'object') add('objects', connection.destination.objectId);
    }
  drain();
  for (const feature of Object.values(w.features))
    if (!feature.objectId || protectedKeys.has('objects:' + feature.objectId)) {
      add('features', feature.featureId);
      add('layers', feature.layerId);
      add('maps', feature.mapId);
    }
  for (const binding of Object.values(w.bindings))
    if (protectedKeys.has('objects:' + binding.objectId)) add('bindings', binding.bindingId);
  drain();
  return protectedKeys;
}
export function applyAtlasCommand(
  workspace: AtlasWorkspace,
  command: AtlasCommand,
  policy?: CommandPolicy,
): CommandResult {
  const invalid = commandDiagnostics(command);
  if (invalid.length) {
    const rejected: AtlasCommand = isRecord(command)
      ? {
          operationId: typeof command.operationId === 'string' ? command.operationId : '',
          projectId: typeof command.projectId === 'string' ? command.projectId : '',
          baseRevision:
            typeof command.baseRevision === 'number' ? command.baseRevision : workspace.revision,
          actor: { id: 'invalid', kind: 'author' },
          intent: 'design_revision',
          preconditions: [],
          deltas: [],
        }
      : {
          operationId: '',
          projectId: '',
          baseRevision: workspace.revision,
          actor: { id: 'invalid', kind: 'author' },
          intent: 'design_revision',
          preconditions: [],
          deltas: [],
        };
    return terminal(workspace, rejected, 'rejected', invalid);
  }
  const c = cloneJson(command);
  const fingerprint = stableStringify(c);
  if (c.projectId !== workspace.projectId)
    return terminal(workspace, c, 'rejected', [
      diag('project-mismatch', 'Command belongs to another project.'),
    ]);
  const corrupt = validateAtlasWorkspace(workspace);
  if (corrupt.length)
    return terminal(workspace, c, 'rejected', [
      diag('invalid-workspace', 'Workspace is invalid and must be preserved for recovery.'),
      ...corrupt,
    ]);
  // An archive history inverse cannot escape authorization by omitting JSON.
  const restoredArchive = (c.undoOf || c.redoOf) && historyTarget(workspace, c)?.archiveAdoption;
  if (c.archiveAdoption || restoredArchive) {
    if (!c.archiveAdoption || !policy?.authorizeArchiveAdoption)
      return terminal(workspace, c, 'rejected', [
        diag(
          'archive-adoption-authority',
          'The actual native archive original authorizer is required.',
        ),
      ]);
    const denied = policy.authorizeArchiveAdoption(cloneJson(workspace), cloneJson(c));
    if (denied.length) return terminal(workspace, c, 'rejected', denied);
  }
  const stored = ownValue(workspace.receipts, c.operationId);
  if (stored)
    return stored.fingerprint === fingerprint
      ? { workspace, receipt: cloneJson(stored.receipt) }
      : terminal(workspace, c, 'conflict', [
          diag('operation-reuse', 'Operation identity was already used with a different payload.'),
        ]);
  if (c.baseRevision !== workspace.revision)
    return terminal(
      workspace,
      c,
      'conflict',
      [diag('stale-revision', 'Read the current atlas before editing.')],
      fingerprint,
    );
  for (const p of c.preconditions)
    if ((ownValue(record(workspace, p.collection), p.id)?.version ?? null) !== p.version)
      return terminal(
        workspace,
        c,
        'conflict',
        [diag('version-conflict', 'Entity version changed.', [p.id])],
        fingerprint,
      );
  const historyErrors = historyChecks(workspace, c);
  if (historyErrors.length) return terminal(workspace, c, 'conflict', historyErrors, fingerprint);
  const authorityErrors: Diagnostic[] = [];
  if (c.intent === 'story_change' && (!c.eventRef || !c.qualificationRef))
    authorityErrors.push(
      diag(
        'missing-story-authority',
        'Story changes require event and time qualification references from host authorities.',
      ),
    );
  if (
    !policy &&
    ((c.sourceScope?.length ?? 0) > 0 ||
      c.intent === 'story_change' ||
      (c.actor.kind !== 'author' && c.intent === 'design_revision'))
  )
    authorityErrors.push(
      diag(
        'authority-unavailable',
        'Source freshness and semantic adoption require the host authority port.',
      ),
    );
  if (policy) authorityErrors.push(...policy.check(cloneJson(workspace), cloneJson(c)));
  if (c.generationAdoption) {
    if (!policy?.authorizeGenerationAdoption)
      authorityErrors.push(
        diag(
          'generation-adoption-authority',
          'The host must verify the existing generation candidate and its exact adoption deltas.',
        ),
      );
    else
      authorityErrors.push(
        ...policy.authorizeGenerationAdoption(cloneJson(workspace), cloneJson(c)),
      );
  }
  if (authorityErrors.length)
    return terminal(workspace, c, 'rejected', authorityErrors, fingerprint);
  if (c.storyPatches && !c.undoOf && !c.redoOf) {
    const projected = cloneJson(workspace);
    for (const patch of c.storyPatches) {
      const target = ownValue(record(workspace, patch.collection), patch.id);
      if (!target || target.version !== patch.version)
        return terminal(
          workspace,
          c,
          'conflict',
          [
            diag(
              'story-target-version',
              'Read the exact current original target before authoring a story change.',
              [patch.id],
            ),
          ],
          fingerprint,
        );
      if (
        !('adoption' in target) ||
        target.adoption !== 'adopted' ||
        c.deltas.some((d) => d.collection === patch.collection && d.id === patch.id)
      )
        return terminal(
          workspace,
          c,
          'rejected',
          [
            diag(
              'intent-isolation',
              'Story patches require an existing adopted target and cannot also replace it.',
              [patch.id],
            ),
          ],
          fingerprint,
        );
      if (target.locks?.length)
        return terminal(
          workspace,
          c,
          'rejected',
          [
            diag('author-lock', 'Unlock the original target before authoring its story change.', [
              patch.id,
            ]),
          ],
          fingerprint,
        );
      const after = applyStoryPatch(target, patch);
      if (!after)
        return terminal(
          workspace,
          c,
          'conflict',
          [
            diag('story-field-conflict', 'Story patch preimage differs from the original target.', [
              patch.id,
            ]),
          ],
          fingerprint,
        );
      record(projected, patch.collection)[patch.id] = after;
    }
    const invalidProjection = validateAtlasWorkspace(projected);
    if (invalidProjection.length)
      return terminal(workspace, c, 'rejected', invalidProjection, fingerprint);
  }
  const next = cloneJson(workspace);
  const history: HistoryDelta[] = [];
  const versionClocks = entityVersionClocks(workspace);
  const adopted =
    c.intent !== 'design_revision' && !c.undoOf && !c.redoOf
      ? adoptedDependencies(workspace)
      : undefined;
  for (const d of c.deltas) {
    const previous = ownValue(record(workspace, d.collection), d.id) ?? null;
    const previousObject =
      d.collection === 'objects'
        ? ownValue(workspace.objects, d.id)
        : d.collection === 'connections'
          ? ownValue(workspace.connections, d.id)
          : undefined;
    if (
      (c.generationAdoption || c.actor.kind === 'generator') &&
      previousObject &&
      (previousObject.authored || (previousObject.locks?.length ?? 0) > 0) &&
      !equalBody(previousObject, d.op === 'put' ? d.value : null)
    )
      return terminal(
        workspace,
        c,
        'rejected',
        [
          diag(
            d.collection === 'connections'
              ? 'protected-generation-connection'
              : 'protected-generation-object',
            'Generation adoption cannot replace, delete or unprotect authored or locked content.',
            [d.id],
          ),
        ],
        fingerprint,
      );
    if (
      previous &&
      'locks' in previous &&
      previous.locks?.some((l) => c.actor.kind !== 'author' || l.ownerId !== c.actor.id)
    )
      return terminal(
        workspace,
        c,
        'rejected',
        [diag('author-lock', 'An authored lock protects this entity.', [d.id])],
        fingerprint,
      );
    if (d.collection === 'features') {
      const layerIds = [
        previous && 'layerId' in previous ? previous.layerId : undefined,
        d.op === 'put' ? d.value.layerId : undefined,
      ];
      if (layerIds.some((id) => id && ownValue(workspace.layers, id)?.locked))
        return terminal(
          workspace,
          c,
          'rejected',
          [diag('layer-lock', 'Unlock the layer before changing its feature.', [d.id])],
          fingerprint,
        );
    }
    if (
      !c.undoOf &&
      !c.redoOf &&
      c.intent !== 'design_revision' &&
      previous &&
      'adoption' in previous &&
      previous.adoption === 'adopted'
    )
      return terminal(
        workspace,
        c,
        'rejected',
        [
          diag(
            'intent-isolation',
            'Candidate, plan and story-change edits cannot delete or overwrite adopted design.',
            [d.id],
          ),
        ],
        fingerprint,
      );
    const after = d.op === 'put' ? (cloneJson(d.value) as Entity) : null;
    if (adopted && !equalBody(previous, after)) {
      const indirectAdopted =
        d.collection === 'features' || d.collection === 'bindings'
          ? [previous, after].some(
              (entity) =>
                entity &&
                (!('objectId' in entity) ||
                  entity.objectId === undefined ||
                  adopted.has('objects:' + entity.objectId)),
            )
          : false;
      if (adopted.has(d.collection + ':' + d.id) || indirectAdopted)
        return terminal(
          workspace,
          c,
          'rejected',
          [
            diag(
              'intent-isolation',
              'Non-design edits must use isolated identities and cannot mutate adopted design dependencies.',
              [d.id],
            ),
          ],
          fingerprint,
        );
    }
    if (after) {
      const ext =
        c.archiveAdoption || c.undoOf || c.redoOf
          ? after.extensions
          : preservedExtensions(previous?.extensions, after.extensions);
      if (ext) after.extensions = ext;
      if (d.collection === 'objects' || d.collection === 'connections') {
        const expectedAdoption = c.intent === 'design_revision' ? 'adopted' : c.intent;
        if (
          !c.archiveAdoption &&
          !c.undoOf &&
          !c.redoOf &&
          'adoption' in after &&
          after.adoption !== expectedAdoption
        )
          return terminal(
            workspace,
            c,
            'rejected',
            [
              diag('intent-mismatch', 'Adoption state must match the explicit command intent.', [
                d.id,
              ]),
            ],
            fingerprint,
          );
        if (
          !c.undoOf &&
          !c.redoOf &&
          c.intent !== 'design_revision' &&
          previous &&
          'adoption' in previous &&
          previous.adoption === 'adopted'
        )
          return terminal(
            workspace,
            c,
            'rejected',
            [
              diag(
                'intent-isolation',
                'Candidate, plan and story-change edits must use separate identities; they cannot overwrite adopted design.',
                [d.id],
              ),
            ],
            fingerprint,
          );
      }
    }
    if (equalBody(previous, after)) continue;
    if (
      after &&
      (d.collection === 'objects' || d.collection === 'connections') &&
      !c.undoOf &&
      !c.redoOf &&
      !c.generationAdoption &&
      (c.actor.kind === 'author' || c.actor.kind === 'ai')
    )
      (after as import('./types').SpatialObject).authored = true;
    if (equalBody(previous, after)) continue;
    if (after) {
      after.version = (versionClocks.get(d.collection + ':' + d.id) ?? -1) + 1;
      record(next, d.collection)[d.id] = after;
    } else delete record(next, d.collection)[d.id];
    history.push({
      collection: d.collection,
      id: d.id,
      before: previous ? cloneJson(previous) : null,
      after,
    });
  }
  for (const d of c.extensionChanges ?? []) {
    const extensions = next.extensions ?? [];
    const matches = extensions.filter(
      (e) => e.namespace === d.namespace && e.schemaVersion === d.schemaVersion,
    );
    if (matches.length > 1 || stableStringify(matches[0] ?? null) !== stableStringify(d.before))
      return terminal(
        workspace,
        c,
        'conflict',
        [
          diag(
            'archive-extension-preimage',
            'Namespace preimage changed; no archive content was committed.',
          ),
        ],
        fingerprint,
      );
    const index = extensions.findIndex(
      (e) => e.namespace === d.namespace && e.schemaVersion === d.schemaVersion,
    );
    if (index >= 0) {
      if (d.after) extensions[index] = cloneJson(d.after);
      else extensions.splice(index, 1);
    } else if (d.after) extensions.push(cloneJson(d.after));
    if (extensions.length) next.extensions = extensions;
    else delete next.extensions;
  }
  if (!history.length && !c.storyPatches?.length && !c.extensionChanges?.length)
    return terminal(workspace, c, 'no-op', [], fingerprint);
  const errors = validateAtlasWorkspace(next);
  if (errors.length) return terminal(workspace, c, 'rejected', errors, fingerprint);
  next.revision++;
  const entry: HistoryEntry = {
    historyId: c.operationId,
    operationId: c.operationId,
    revision: next.revision,
    actor: cloneJson(c.actor),
    intent: c.intent,
    deltas: history,
    ...(c.undoOf ? { undoOf: c.undoOf } : {}),
    ...(c.redoOf ? { redoOf: c.redoOf } : {}),
    ...(c.sourceScope ? { sourceScope: cloneJson(c.sourceScope) } : {}),
    ...(c.eventRef ? { eventRef: c.eventRef } : {}),
    ...(c.qualificationRef ? { qualificationRef: c.qualificationRef } : {}),
    ...(c.generationAdoption ? { generationAdoption: c.generationAdoption } : {}),
  };
  next.history.push(entry);
  if (c.storyPatches) entry.storyPatches = cloneJson(c.storyPatches);
  if (c.archiveAdoption) entry.archiveAdoption = cloneJson(c.archiveAdoption);
  if (c.extensionChanges) entry.extensionChanges = cloneJson(c.extensionChanges);
  const result: CommandReceipt = {
    ...receipt(next, c, 'applied', []),
    historyId: entry.historyId,
    changes: history.map((d) => ({
      collection: d.collection,
      id: d.id,
      beforeVersion: d.before?.version ?? null,
      afterVersion: d.after?.version ?? null,
    })),
  };
  for (const patch of c.storyPatches ?? []) {
    const version =
      ownValue(record(workspace, patch.collection), patch.id)?.version ?? patch.version;
    result.changes.push({
      collection: patch.collection,
      id: patch.id,
      beforeVersion: version,
      afterVersion: version,
    });
  }
  if (c.extensionChanges)
    result.extensionChanges = c.extensionChanges.map(({ namespace, schemaVersion }) => ({
      namespace,
      schemaVersion,
    }));
  next.receipts[c.operationId] = { fingerprint, receipt: cloneJson(result) };
  if (!validFinalWorkspace(next))
    return terminal(workspace, c, 'rejected', [
      diag(
        'workspace-budget',
        'History and receipt would exceed atlas schema or storage limits; no data was changed.',
      ),
    ]);
  return { workspace: next, receipt: result };
}
export function makeAtlasCommand(
  workspace: AtlasWorkspace,
  identity: Omit<CommandIdentity, 'baseRevision'>,
  deltas: AtlasDelta[],
  intent: AtlasCommand['intent'] = 'design_revision',
): AtlasCommand {
  return {
    ...identity,
    baseRevision: workspace.revision,
    intent,
    deltas: cloneJson(deltas),
    preconditions: deltas.map((d) => ({
      collection: d.collection,
      id: d.id,
      version: ownValue(record(workspace, d.collection), d.id)?.version ?? null,
    })),
  };
}

export interface BootstrapAtlasIds {
  operationId?: string;
  domainId?: string;
  frameId?: string;
  mapId?: string;
  layerId?: string;
}

/** Creates an empty schema-v1 AtlasWorkspace ready for initial bootstrap commands. */
export function buildEmptyAtlasWorkspace(projectId: string): AtlasWorkspace {
  return {
    schemaVersion: 1,
    projectId,
    revision: 0,
    history: [],
    receipts: {},
    domains: {},
    frames: {},
    floors: {},
    objects: {},
    connections: {},
    maps: {},
    layers: {},
    features: {},
    bindings: {},
    assets: {},
  };
}

/** Builds a valid `design_revision` AtlasCommand that seeds default domain, frame, map, and layer. */
export function buildBootstrapAtlasCommand(
  projectId: string,
  actorId: string,
  title = 'World Atlas',
  ids: BootstrapAtlasIds = {},
): AtlasCommand {
  const domainId = ids.domainId ?? 'domain-main';
  const frameId = ids.frameId ?? 'frame-main';
  const mapId = ids.mapId ?? 'map-main';
  const layerId = ids.layerId ?? 'layer-base';
  const operationId = ids.operationId ?? 'op-bootstrap-workspace';
  const empty = buildEmptyAtlasWorkspace(projectId);
  const deltas: AtlasDelta[] = [
    {
      op: 'put',
      collection: 'domains',
      id: domainId,
      value: {
        domainId,
        version: 0,
        title,
        geometryKind: 'plane',
        dimension: 2,
        capabilities: {
          read: true,
          write: true,
          compute: ['finite-route'],
          generate: [],
          render: [],
        },
        ruleRefs: [],
      },
    },
    {
      op: 'put',
      collection: 'frames',
      id: frameId,
      value: {
        frameId,
        version: 0,
        domainId,
        spaceKind: 'schematic',
        unit: null,
        precision: '1',
      },
    },
    {
      op: 'put',
      collection: 'maps',
      id: mapId,
      value: {
        mapId,
        version: 0,
        title,
        domainId,
        viewKind: 'region',
        frameId,
        submapLinks: [],
      },
    },
    {
      op: 'put',
      collection: 'layers',
      id: layerId,
      value: {
        layerId,
        version: 0,
        mapId,
        title: 'Base Layer',
        order: 0,
        visible: true,
        locked: false,
      },
    },
  ];
  return makeAtlasCommand(
    empty,
    { operationId, projectId, actor: { id: actorId, kind: 'author' } },
    deltas,
    'design_revision',
  );
}

/** Bootstraps an initial AtlasWorkspace with command receipt and strict validation. */
export function buildBootstrapAtlasResult(
  projectId: string,
  actorId: string,
  title?: string,
  ids?: BootstrapAtlasIds,
): { workspace: AtlasWorkspace; command: AtlasCommand; receipt: CommandReceipt } {
  const empty = buildEmptyAtlasWorkspace(projectId);
  const command = buildBootstrapAtlasCommand(projectId, actorId, title, ids);
  const res = applyAtlasCommand(empty, command);
  if (res.receipt.status !== 'applied') {
    const first = res.receipt.diagnostics[0];
    throw new Error(
      `Failed to bootstrap atlas workspace: ${first?.code ?? res.receipt.status} ${first?.message ?? ''}`.trim(),
    );
  }
  return { workspace: res.workspace, command, receipt: res.receipt };
}

/** Convenience pure helper returning an initialized schema-valid `AtlasWorkspace`. */
export function buildBootstrapAtlasWorkspace(
  projectId: string,
  actorId: string,
  title?: string,
  ids?: BootstrapAtlasIds,
): AtlasWorkspace {
  return buildBootstrapAtlasResult(projectId, actorId, title, ids).workspace;
}
function restore(
  workspace: AtlasWorkspace,
  targetOperationId: string,
  identity: CommandIdentity,
  mode: 'undo' | 'redo',
  policy?: CommandPolicy,
): CommandResult {
  const corrupt = validateAtlasWorkspace(workspace);
  if (corrupt.length)
    return terminal(
      workspace,
      { ...identity, intent: 'design_revision', preconditions: [], deltas: [] },
      'rejected',
      [
        diag('invalid-workspace', 'Workspace is invalid and must be preserved for recovery.'),
        ...corrupt,
      ],
    );
  const stored = ownValue(workspace.receipts, identity.operationId);
  if (stored) {
    try {
      const original = JSON.parse(stored.fingerprint) as AtlasCommand;
      if (
        original.projectId === identity.projectId &&
        original.baseRevision === identity.baseRevision &&
        stableStringify(original.actor) === stableStringify(identity.actor) &&
        (mode === 'undo' ? original.undoOf : original.redoOf) === targetOperationId
      )
        return applyAtlasCommand(workspace, original, policy);
    } catch {
      /* A corrupt stored command is rejected below, never reconstructed as success. */
    }
  }
  const target = resolveHistoryTarget(workspace, mode, targetOperationId).target;
  const deltas = (target?.deltas ?? []).map((d) =>
    d.before
      ? { op: 'put', collection: d.collection, id: d.id, value: cloneJson(d.before) }
      : { op: 'remove', collection: d.collection, id: d.id },
  ) as AtlasDelta[];
  const command: AtlasCommand = {
    ...makeAtlasCommand(workspace, identity, deltas, target?.intent ?? 'design_revision'),
    baseRevision: identity.baseRevision,
    ...(mode === 'undo' ? { undoOf: targetOperationId } : { redoOf: targetOperationId }),
    ...(target?.sourceScope ? { sourceScope: target.sourceScope } : {}),
    ...(target?.eventRef ? { eventRef: target.eventRef } : {}),
    ...(target?.qualificationRef ? { qualificationRef: target.qualificationRef } : {}),
  };
  if (target?.storyPatches) command.storyPatches = cloneJson(target.storyPatches);
  if (target?.archiveAdoption) command.archiveAdoption = cloneJson(target.archiveAdoption);
  if (target?.extensionChanges)
    command.extensionChanges = target.extensionChanges.map((d) => ({
      ...cloneJson(d),
      before: cloneJson(d.after),
      after: cloneJson(d.before),
    }));
  return applyAtlasCommand(workspace, command, policy);
}
export const undoAtlasCommand = (
  w: AtlasWorkspace,
  targetOperationId: string,
  identity: CommandIdentity,
  policy?: CommandPolicy,
): CommandResult => restore(w, targetOperationId, identity, 'undo', policy);
export const redoAtlasCommand = (
  w: AtlasWorkspace,
  targetOperationId: string,
  identity: CommandIdentity,
  policy?: CommandPolicy,
): CommandResult => restore(w, targetOperationId, identity, 'redo', policy);
