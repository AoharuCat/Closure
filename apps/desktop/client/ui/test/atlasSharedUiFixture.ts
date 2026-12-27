import { expect } from 'vitest';
import {
  AtlasService,
  FiniteAtlasQueryAdapter,
  cloneJson,
  createEmptyAtlas,
  readAtlasDocument,
  serializeAtlasDocument,
  stableStringify,
  validateAtlasWorkspace,
  type AtlasRepositoryPort,
  type AtlasWorkspace,
  type AuthorityRef,
  type CommandResult,
  type Diagnostic,
  type Entity,
  type JsonValue,
  type Qualification,
  type QualificationPort,
  type ReadScope,
  type RepositoryDelivery,
} from '@closure/shared-contracts/atlas';
import type { AtlasEditorPort } from '../src/features/atlas/ports';

interface AtlasAtomicStoragePort {
  readonly historyMode?: 'domain-snapshot-only';
  assertSafeAtlasPath(projectId: string): Promise<void>;
  withProjectLock<T>(projectId: string, action: () => Promise<T>): Promise<T>;
  readRaw(projectId: string): Promise<string | null>;
  compareAndSwapAtomic(
    projectId: string,
    expectedRaw: string | null,
    nextRaw: string,
    beforeReplace: () => Promise<void>,
  ): Promise<boolean>;
  registerSelfWrite(projectId: string): Promise<void>;
  snapshotLocalHistory(projectId: string, previousRaw: string): Promise<void>;
  invalidateAfterCommit(projectId: string, revision: number): Promise<void>;
}

class FixtureAtlasRepositoryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly preservedRaw?: string,
  ) {
    super(message);
    this.name = 'AtlasRepositoryError';
  }
}

class PortAtlasRepository implements AtlasRepositoryPort {
  constructor(private readonly storage: AtlasAtomicStoragePort) {}
  private decode(raw: string | null, projectId: string): AtlasWorkspace {
    if (raw === null) return createEmptyAtlas(projectId);
    const result = readAtlasDocument(raw, projectId);
    if (result.status !== 'ok')
      throw new FixtureAtlasRepositoryError(result.status, 'Atlas cannot be modified.', result.raw);
    return result.workspace;
  }
  async read(projectId: string): Promise<AtlasWorkspace> {
    await this.storage.assertSafeAtlasPath(projectId);
    return this.storage.withProjectLock(projectId, async () =>
      this.decode(await this.storage.readRaw(projectId), projectId),
    );
  }
  async transact(
    projectId: string,
    project: (workspace: AtlasWorkspace) => CommandResult,
    signal?: AbortSignal,
  ): Promise<RepositoryDelivery> {
    await this.storage.assertSafeAtlasPath(projectId);
    return this.storage.withProjectLock(projectId, async () => {
      const previousRaw = await this.storage.readRaw(projectId);
      const previous = this.decode(previousRaw, projectId);
      const result = project(cloneJson(previous));
      const warnings: Diagnostic[] = [];
      if (result.workspace.projectId !== projectId)
        throw new FixtureAtlasRepositoryError('project-mismatch', 'Cross-project write denied.');
      if (stableStringify(previous) === stableStringify(result.workspace))
        return { receipt: result.receipt, warnings };
      if (signal?.aborted) {
        return {
          receipt: {
            ...result.receipt,
            status: 'cancelled',
            revision: previous.revision,
            changes: [],
            historyId: undefined,
            diagnostics: [{ code: 'cancelled-before-commit', message: 'Cancelled before commit.' }],
          },
          warnings,
        };
      }
      const nextRaw = serializeAtlasDocument(result.workspace);
      try {
        const committed = await this.storage.compareAndSwapAtomic(
          projectId,
          previousRaw,
          nextRaw,
          async () => {
            if (signal?.aborted)
              throw new FixtureAtlasRepositoryError('cancelled-before-commit', 'Cancelled.');
            if (
              this.storage.historyMode !== 'domain-snapshot-only' &&
              previousRaw !== null &&
              result.workspace.revision !== previous.revision
            ) {
              try {
                await this.storage.snapshotLocalHistory(projectId, previousRaw);
              } catch {
                warnings.push({ code: 'history-backup-failed', message: 'Snapshot failed.' });
              }
            }
            await this.storage.registerSelfWrite(projectId);
            if (signal?.aborted)
              throw new FixtureAtlasRepositoryError('cancelled-before-commit', 'Cancelled.');
          },
        );
        if (!committed) {
          return {
            receipt: {
              ...result.receipt,
              status: 'conflict',
              revision: previous.revision,
              changes: [],
              historyId: undefined,
              diagnostics: [{ code: 'storage-cas-conflict', message: 'Atlas changed on disk.' }],
            },
            warnings,
          };
        }
      } catch (error) {
        const cancelled =
          error instanceof FixtureAtlasRepositoryError && error.code === 'cancelled-before-commit';
        return {
          receipt: {
            ...result.receipt,
            status: cancelled ? 'cancelled' : 'failed',
            revision: previous.revision,
            changes: [],
            historyId: undefined,
            diagnostics: [
              {
                code:
                  error instanceof FixtureAtlasRepositoryError ? error.code : 'atomic-save-failed',
                message: error instanceof Error ? error.message : String(error),
              },
            ],
          },
          warnings,
        };
      }
      if (result.workspace.revision !== previous.revision) {
        try {
          await this.storage.invalidateAfterCommit(projectId, result.workspace.revision);
        } catch {
          warnings.push({ code: 'invalidation-failed', message: 'Derived refresh needed.' });
        }
      }
      return { receipt: result.receipt, warnings };
    });
  }
}

export const sourceProof: AuthorityRef = { authority: 'sources', id: 'inn-current', revision: '7' };
export const conditionProof: AuthorityRef = {
  authority: 'rules',
  id: 'shortcut-current',
  revision: '2',
};

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function gate() {
  return { entered: deferred(), release: deferred(), finished: deferred() };
}

/** Small authored document, not a query reply. Every route/check is computed by
 * the real service and finite adapter after a real UI event. */
export function sharedUiWorkspace(projectId = 'novel-a'): AtlasWorkspace {
  const w = createEmptyAtlas(projectId);
  w.domains.plane = {
    domainId: 'plane',
    version: 0,
    title: 'Ordinary inn',
    geometryKind: 'plane',
    dimension: 2,
    capabilities: {
      read: true,
      write: true,
      compute: ['finite-route', 'geometry'],
      generate: [],
      render: ['plane'],
    },
    ruleRefs: [],
  };
  w.frames.local = {
    frameId: 'local',
    version: 0,
    domainId: 'plane',
    spaceKind: 'metric',
    unit: 'm',
    precision: 'authored',
  };
  w.floors.one = {
    floorId: 'one',
    version: 0,
    title: 'First floor',
    domainId: 'plane',
    frameId: 'local',
    order: 0,
  };
  w.maps.inn = {
    mapId: 'inn',
    version: 0,
    title: 'Inn map',
    domainId: 'plane',
    frameId: 'local',
    floorId: 'one',
    viewKind: 'floor',
    submapLinks: [],
  };
  w.layers.rooms = {
    layerId: 'rooms',
    version: 0,
    mapId: 'inn',
    title: 'Rooms layer',
    order: 0,
    visible: true,
    locked: false,
  };
  for (const [index, [id, title]] of [
    ['hall', 'Hall'],
    ['kitchen', 'Kitchen'],
    ['backdoor', 'Back door'],
  ].entries()) {
    w.objects[id!] = {
      objectId: id!,
      version: 0,
      kind: 'room',
      title: title!,
      domainId: 'plane',
      frameId: 'local',
      floorId: 'one',
      geometry: { type: 'point', point: { x: index * 20, y: 10 } },
      sourceRefs: id === 'hall' ? [sourceProof] : [],
      adoption: 'adopted',
      authored: true,
    };
    w.features['view-' + id] = {
      featureId: 'view-' + id,
      version: 0,
      mapId: 'inn',
      layerId: 'rooms',
      objectId: id!,
      presentation: {},
    };
  }
  for (const [id, from, to, seconds] of [
    ['hall-kitchen', 'hall', 'kitchen', 10],
    ['kitchen-backdoor', 'kitchen', 'backdoor', 20],
  ] as const) {
    w.connections[id] = {
      connectionId: id,
      version: 0,
      from: { objectId: from },
      destination: { kind: 'object', objectId: to },
      passageKind: 'door',
      direction: 'forward',
      duration: { value: seconds, unit: 's' },
      sourceRefs: [],
      adoption: 'adopted',
    };
  }
  expect(validateAtlasWorkspace(w)).toEqual([]);
  return w;
}

/** Explicit authored links across a building's floors and a separate map. */
export function sharedUiConnectedScopesWorkspace(): AtlasWorkspace {
  const w = sharedUiWorkspace();
  delete w.maps.inn!.floorId;
  w.maps.inn!.viewKind = 'region';
  w.frames.upstairs = { ...w.frames.local!, frameId: 'upstairs' };
  w.floors.two = {
    ...w.floors.one!,
    floorId: 'two',
    title: 'Second floor',
    frameId: 'upstairs',
    order: 1,
  };
  w.objects.upperLanding = {
    ...w.objects.kitchen!,
    objectId: 'upperLanding',
    title: 'Upper landing',
    kind: 'stairs',
    floorId: 'two',
    frameId: 'upstairs',
  };
  w.features['view-upperLanding'] = {
    ...w.features['view-kitchen']!,
    featureId: 'view-upperLanding',
    objectId: 'upperLanding',
  };
  w.maps.annex = {
    ...w.maps.inn!,
    mapId: 'annex',
    title: 'Annex map',
    floorId: 'one',
    viewKind: 'floor',
  };
  w.layers.annex = { ...w.layers.rooms!, layerId: 'annex', mapId: 'annex', title: 'Annex rooms' };
  w.objects.annexRoom = { ...w.objects.kitchen!, objectId: 'annexRoom', title: 'Annex room' };
  w.features['view-annexRoom'] = {
    ...w.features['view-kitchen']!,
    featureId: 'view-annexRoom',
    mapId: 'annex',
    layerId: 'annex',
    objectId: 'annexRoom',
  };
  w.connections.stairs = {
    ...w.connections['hall-kitchen']!,
    connectionId: 'stairs',
    from: { objectId: 'kitchen' },
    destination: { kind: 'object', objectId: 'upperLanding' },
    passageKind: 'stairs',
    direction: 'bidirectional',
    duration: { value: 7, unit: 's' },
  };
  w.connections.annexDoor = {
    ...w.connections['hall-kitchen']!,
    connectionId: 'annexDoor',
    from: { objectId: 'backdoor' },
    destination: { kind: 'object', objectId: 'annexRoom' },
    duration: { value: 8, unit: 's' },
  };
  expect(validateAtlasWorkspace(w)).toEqual([]);
  return w;
}

/** Explicit TEST host authority. This supplies exact current source proofs,
 * visibility, and condition truth; it does not model H/T/POV or derive time.
 * Gates suspend genuine qualification so cancellation/freshness can be exercised. */
export class ExplicitTestAuthority implements QualificationPort {
  proofs: AuthorityRef[] = [sourceProof];
  unavailable = new Set<string>();
  conditionValue: 'true' | 'false' | 'unknown' = 'unknown';
  nextGate?: ReturnType<typeof gate>;
  calls: Array<{ scope: ReadScope; revision: number }> = [];

  async qualify(entity: Entity, scope: ReadScope, revision: number): Promise<Qualification> {
    this.calls.push({ scope: structuredClone(scope), revision });
    const objectId = 'sourceRefs' in entity && 'objectId' in entity ? entity.objectId : undefined;
    const qualification: Qualification =
      objectId && this.unavailable.has(objectId)
        ? { status: 'unknown', sourceVersions: [], diagnostics: [] }
        : {
            status: 'allowed',
            sourceVersions: structuredClone(this.proofs),
            diagnostics: [],
            conditionValues: [{ ref: conditionProof, value: this.conditionValue }],
          };
    const hold = this.nextGate;
    this.nextGate = undefined;
    if (hold) {
      hold.entered.resolve();
      try {
        await hold.release.promise;
      } finally {
        hold.finished.resolve();
      }
    }
    return qualification;
  }
}

/** The ONLY persistence substitute: in-memory AtlasAtomicStoragePort. Guard,
 * lock, decode, capture, real adapter, and repository readback remain real.
 * Faults/gates affect I/O delivery only; no successful result is fabricated. */
export class InMemoryAtlasAtomicStorage implements AtlasAtomicStoragePort {
  raw: string;
  readonly events: string[] = [];
  failReads = 0;
  nextReadGate?: ReturnType<typeof gate>;
  private locked = false;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    readonly projectId: string,
    workspace: AtlasWorkspace,
  ) {
    this.raw = serializeAtlasDocument(workspace);
  }

  async assertSafeAtlasPath(projectId: string) {
    expect(projectId).toBe(this.projectId);
    this.events.push('guard');
  }

  async withProjectLock<T>(_projectId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    const release = deferred();
    this.tail = previous.then(() => release.promise);
    await previous;
    this.locked = true;
    this.events.push('lock');
    try {
      return await action();
    } finally {
      this.locked = false;
      this.events.push('unlock');
      release.resolve();
    }
  }

  async readRaw(_projectId: string) {
    expect(this.locked).toBe(true);
    this.events.push('read');
    if (this.failReads > 0) {
      this.failReads--;
      throw new Error('Test storage read interruption');
    }
    const held = this.nextReadGate;
    this.nextReadGate = undefined;
    if (held) {
      held.entered.resolve();
      try {
        await held.release.promise;
      } finally {
        held.finished.resolve();
      }
    }
    return this.raw;
  }

  async compareAndSwapAtomic(
    _projectId: string,
    expected: string | null,
    next: string,
    beforeReplace: () => Promise<void>,
  ) {
    this.events.push('cas');
    expect(this.locked).toBe(true);
    if (this.raw !== expected) return false;
    await beforeReplace();
    this.raw = next;
    return true;
  }

  async registerSelfWrite(_projectId: string) {
    this.events.push('self-write');
  }
  async snapshotLocalHistory(_projectId: string, _previousRaw: string) {
    this.events.push('snapshot');
  }
  async invalidateAfterCommit(_projectId: string, _revision: number) {
    this.events.push('invalidate');
  }
}

type QueryCall = {
  kind: 'route' | 'check';
  scope: ReadScope;
  input: JsonValue;
  signal?: AbortSignal;
  result?: JsonValue;
  delivered?: JsonValue;
};

export function sharedUiChain(workspace = sharedUiWorkspace()) {
  const storage = new InMemoryAtlasAtomicStorage(workspace.projectId, workspace);
  const authority = new ExplicitTestAuthority();
  const repository = new PortAtlasRepository(storage);
  const adapter = new FiniteAtlasQueryAdapter();
  const service = new AtlasService(repository, authority, undefined, adapter);
  const queryCalls: QueryCall[] = [];
  const mutationCalls: string[] = [];
  const listeners = new Set<(change: { projectId: string; revision?: number }) => void>();
  let nextDeliveryGate: ReturnType<typeof gate> | undefined;
  let nextResultCorruption: ((actualResult: JsonValue) => JsonValue) | undefined;
  let externalChanges = 0;
  const port: AtlasEditorPort = {
    read: (projectId) => repository.read(projectId),
    subscribe: (_projectId, listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    edit: async (command, signal) => {
      mutationCalls.push('edit');
      return { status: 'settled', delivery: await service.edit(command, signal) };
    },
    undo: async (target, identity, signal) => {
      mutationCalls.push('undo');
      return { status: 'settled', delivery: await service.undo(target, identity, signal) };
    },
    redo: async (target, identity, signal) => {
      mutationCalls.push('redo');
      return { status: 'settled', delivery: await service.redo(target, identity, signal) };
    },
    reconcile: async (operationId) => {
      // Domain-service fixture only; this is not a native-original proof.
      const latest = await repository.read(workspace.projectId);
      const stored = latest.receipts[operationId];
      return stored
        ? { status: 'settled', delivery: { receipt: stored.receipt, warnings: [] } }
        : { status: 'not-found' };
    },
    query: async (kind, scope, input, signal) => {
      const call: QueryCall = {
        kind,
        scope: structuredClone(scope),
        input: structuredClone(input),
        signal,
      };
      queryCalls.push(call);
      const hold = nextDeliveryGate;
      nextDeliveryGate = undefined;
      const corrupt = nextResultCorruption;
      nextResultCorruption = undefined;
      const raw = storage.raw;
      const externalBefore = externalChanges;
      const result = await service.query(kind, scope, input, signal);
      call.result = structuredClone(result);
      // No write side effects may be hidden behind a successful query.
      if (externalBefore === externalChanges) expect(storage.raw).toBe(raw);
      expect(mutationCalls).toEqual([]);
      expect(
        storage.events.filter((event) =>
          ['cas', 'self-write', 'snapshot', 'invalidate'].includes(event),
        ),
      ).toEqual([]);
      if (hold) {
        hold.entered.resolve();
        try {
          await hold.release.promise;
        } finally {
          hold.finished.resolve();
        }
      }
      // Negative transport-boundary testing only: corrupt a clone of the actual
      // computed service reply. This seam never creates a successful result.
      const delivery = corrupt ? corrupt(structuredClone(result)) : result;
      call.delivered = structuredClone(delivery);
      return delivery;
    },
  };
  return {
    storage,
    authority,
    repository,
    adapter,
    service,
    port,
    queryCalls,
    mutationCalls,
    replaceDocument(next: AtlasWorkspace) {
      externalChanges++;
      storage.raw = serializeAtlasDocument(next);
    },
    holdNextDelivery(hold: ReturnType<typeof gate>) {
      nextDeliveryGate = hold;
    },
    corruptNextResult(corrupt: (actualResult: JsonValue) => JsonValue) {
      nextResultCorruption = corrupt;
    },
    notify(revision?: number) {
      for (const listener of listeners)
        listener({
          projectId: workspace.projectId,
          ...(revision === undefined ? {} : { revision }),
        });
    },
    assertNoQueryWrites() {
      expect(mutationCalls).toEqual([]);
      expect(
        storage.events.filter((event) =>
          ['cas', 'self-write', 'snapshot', 'invalidate'].includes(event),
        ),
      ).toEqual([]);
    },
    async assertDocumentUnchanged(expected = workspace) {
      const current = await repository.read(workspace.projectId);
      expect(stableStringify(current)).toBe(stableStringify(expected));
      expect(current.history).toEqual(expected.history);
      expect(current.receipts).toEqual(expected.receipts);
      this.assertNoQueryWrites();
    },
  };
}
