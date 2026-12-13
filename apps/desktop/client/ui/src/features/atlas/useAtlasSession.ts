import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AtlasCommand,
  AtlasDelta,
  AtlasWorkspace,
  CommandReceipt,
  Diagnostic,
} from '@closure/shared-contracts/atlas';
import {
  ownValue,
  isRecord,
  isId,
  isAuthorityRef,
  isAuthorityRefs,
  isStoryPatches,
  jsonDiagnostics,
} from '@closure/shared-contracts/atlas';
import { commandForDeltas } from './editorModel';
import type {
  AtlasEditorPort,
  EditorArchiveRequest,
  EditorCandidate,
  EditorDelivery,
  EditorGenerationRequest,
  EditorStoryProposal,
  EditorStoryRequest,
} from './ports';
import type {
  AtlasArchiveAdoptionDelivery,
  AtlasArchiveAdoptionRequest,
  AtlasManagedImageAdoptionRequest,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { readOrdinalDomainRefSchema, sourceLifecycleRefSchema } from '@closure/shared-contracts';
import {
  readTypedStorage,
  removeTypedStorage,
  STORAGE_KEYS,
  writeTypedStorage,
} from '../../shared/store/storage';

type RetainedAction = {
  fingerprint: string;
  operationId: string;
  execute(signal: AbortSignal): Promise<EditorDelivery | AtlasArchiveAdoptionDelivery>;
  confirmed?: CommandReceipt;
  managedImage?: AtlasManagedImageAdoptionRequest;
  story?: { request: EditorStoryRequest; raw: string };
  archive?: { request: EditorArchiveRequest; raw: string };
  complete?: (workspace: AtlasWorkspace, receipt: CommandReceipt) => void;
};
type Recovery = { operationId: string; kind: 'unknown' | 'not-found'; reason?: string };
type RetainedGeneration = {
  request: EditorGenerationRequest;
  baseRevision: number;
  sourceGeneration: number;
};
const committed = (receipt: CommandReceipt) =>
  receipt.status === 'applied' || receipt.status === 'no-op';
// This boundary accepts only our direct one-target request, never receipts or proofs.
function isStoryRequest(value: unknown, projectId: string): value is EditorStoryRequest {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.projectId !== projectId ||
    jsonDiagnostics(value).length ||
    Object.keys(value).some(
      (key) => !['version', 'projectId', 'command', 'selection'].includes(key),
    )
  )
    return false;
  const c = value.command,
    s = value.selection;
  if (
    !isRecord(c) ||
    c.projectId !== projectId ||
    !isId(c.operationId) ||
    !Number.isSafeInteger(c.baseRevision) ||
    Number(c.baseRevision) < 0 ||
    !isRecord(c.actor) ||
    !isId(c.actor.id) ||
    c.actor.kind !== 'author' ||
    c.intent !== 'story_change' ||
    !Array.isArray(c.preconditions) ||
    c.preconditions.length !== 0 ||
    !Array.isArray(c.deltas) ||
    c.deltas.length !== 0 ||
    !isStoryPatches(c.storyPatches) ||
    c.storyPatches.length !== 1 ||
    !isAuthorityRef(c.eventRef) ||
    !isAuthorityRef(c.qualificationRef) ||
    !isAuthorityRefs(c.sourceScope) ||
    Object.keys(c).some(
      (key) =>
        ![
          'operationId',
          'projectId',
          'baseRevision',
          'actor',
          'intent',
          'preconditions',
          'deltas',
          'storyPatches',
          'eventRef',
          'qualificationRef',
          'sourceScope',
        ].includes(key),
    )
  )
    return false;
  if (
    !isRecord(s) ||
    typeof s.optionsRevision !== 'string' ||
    !s.optionsRevision ||
    !isRecord(s.event) ||
    !isId(s.event.episodeId) ||
    !isId(s.event.annotationId) ||
    !isId(s.event.patchId) ||
    !Number.isSafeInteger(s.event.generation) ||
    Number(s.event.generation) < 0 ||
    typeof s.point !== 'string' ||
    !s.point ||
    !readOrdinalDomainRefSchema.safeParse(s.ordinalDomainRef).success ||
    !sourceLifecycleRefSchema.safeParse(s.expectedSource).success ||
    !Array.isArray(s.targets) ||
    s.targets.length !== 1
  )
    return false;
  const t: unknown = s.targets[0],
    patch = c.storyPatches[0]!;
  return (
    isRecord(t) &&
    t.collection === patch.collection &&
    t.id === patch.id &&
    t.version === patch.version &&
    isId(t.locationObjectId) &&
    isId(t.locationId) &&
    isAuthorityRef(t.locationRef)
  );
}
// A persisted renderer locator is never a receipt or asset authority. Cold
// recovery always asks Main about this original before any possible replay.
function isManagedRequest(value: unknown): value is AtlasManagedImageAdoptionRequest {
  const record = (item: unknown): item is Record<string, unknown> =>
    typeof item === 'object' && item !== null && !Array.isArray(item);
  const id = (item: unknown) => typeof item === 'string' && item.length > 0 && item.length <= 256;
  const version = (item: unknown) =>
    typeof item === 'number' && Number.isSafeInteger(item) && item >= 0;
  const point = (item: unknown) =>
    record(item) &&
    record(item.pixel) &&
    record(item.plane) &&
    [item.pixel.x, item.pixel.y, item.plane.x, item.plane.y].every(
      (n) => typeof n === 'number' && Number.isFinite(n),
    );
  return (
    record(value) &&
    id(value.operationId) &&
    id(value.previewId) &&
    id(value.mapId) &&
    version(value.baseRevision) &&
    version(value.mapVersion) &&
    record(value.mapping) &&
    (value.mapping.kind === 'retain-normalized' ||
      (value.mapping.kind === 'control-points' &&
        Array.isArray(value.mapping.points) &&
        value.mapping.points.length === 3 &&
        value.mapping.points.every((item: unknown) => point(item))))
  );
}
/** Validate the same closed client DTO before storage and after cold JSON load. */
function isArchiveRequest(value: unknown, projectId: string): value is EditorArchiveRequest {
  const keys = (item: Record<string, unknown>, allowed: string[]) =>
    Object.keys(item).every((key) => allowed.includes(key));
  const revision = (item: unknown) =>
    typeof item === 'number' && Number.isSafeInteger(item) && item >= 0;
  if (
    !isRecord(value) ||
    !keys(value, ['version', 'projectId', 'adoption']) ||
    value.version !== 1 ||
    value.projectId !== projectId ||
    jsonDiagnostics(value).length
  )
    return false;
  const a = value.adoption;
  if (
    !isRecord(a) ||
    !keys(a, ['operationId', 'previewId', 'baseRevision', 'namespaces', 'mapping']) ||
    !isId(a.operationId) ||
    !isId(a.previewId) ||
    !revision(a.baseRevision)
  )
    return false;
  if (
    a.namespaces !== undefined &&
    (!Array.isArray(a.namespaces) ||
      a.namespaces.length > 256 ||
      !a.namespaces.every(
        (item: unknown) =>
          isRecord(item) &&
          keys(item, ['namespace', 'schemaVersion', 'choice']) &&
          typeof item.namespace === 'string' &&
          item.namespace.length <= 128 &&
          revision(item.schemaVersion) &&
          Number(item.schemaVersion) > 0 &&
          (item.choice === 'source' || item.choice === 'target'),
      ))
  )
    return false;
  const m = a.mapping;
  if (!isRecord(m) || !revision(m.sourceRevision)) return false;
  if (m.kind === 'same-project') return keys(m, ['kind', 'sourceRevision']);
  return (
    m.kind === 'copy-spatial' &&
    keys(m, ['kind', 'sourceRevision', 'locations', 'bindings', 'authorities']) &&
    Array.isArray(m.locations) &&
    m.locations.length <= 16_384 &&
    m.locations.every(
      (item: unknown) =>
        isRecord(item) &&
        keys(item, ['sourceId', 'targetId']) &&
        isId(item.sourceId) &&
        (item.targetId === null || isId(item.targetId)),
    ) &&
    Array.isArray(m.bindings) &&
    m.bindings.length <= 16_384 &&
    m.bindings.every(
      (item: unknown) =>
        isRecord(item) &&
        isId(item.sourceId) &&
        ((item.unbound === true && keys(item, ['sourceId', 'unbound'])) ||
          ((item.targetKind === 'location' || item.targetKind === 'scene') &&
            isId(item.targetId) &&
            keys(item, ['sourceId', 'targetKind', 'targetId']))),
    ) &&
    (m.authorities === undefined ||
      (Array.isArray(m.authorities) &&
        m.authorities.length <= 16_384 &&
        m.authorities.every(
          (item: unknown) =>
            isRecord(item) &&
            keys(item, ['slotId', 'choiceId']) &&
            isId(item.slotId) &&
            item.choiceId === 'unbound',
        )))
  );
}
/** Mounted per project epoch. The retained action owns its request identity and input cleanup. */
export function useAtlasSession(
  projectId: string,
  port: AtlasEditorPort,
  actorId: string,
  refreshToken?: number,
) {
  const managedKey = STORAGE_KEYS.atlasManagedImage(projectId);
  const storyKey = STORAGE_KEYS.atlasStoryAuthoring(projectId);
  const archiveKey = STORAGE_KEYS.atlasArchiveAdoption(projectId);
  const [coldArchive] = useState<{ request?: EditorArchiveRequest; raw?: string; error?: string }>(
    () => {
      try {
        const raw = readTypedStorage(archiveKey, { throwOnError: true });
        if (raw === null) return {};
        const request: unknown = JSON.parse(raw);
        if (!isArchiveRequest(request, projectId))
          throw new Error('atlas:invalid-archive-recovery');
        return { request, raw };
      } catch (failure) {
        return { error: failure instanceof Error ? failure.message : String(failure) };
      }
    },
  );
  const [coldStory] = useState<{ request?: EditorStoryRequest; raw?: string; error?: string }>(
    () => {
      try {
        const raw = readTypedStorage(storyKey, { throwOnError: true });
        if (raw === null) return {};
        const request: unknown = JSON.parse(raw);
        if (!isStoryRequest(request, projectId)) throw new Error('atlas:invalid-story-recovery');
        return { request, raw };
      } catch (failure) {
        return { error: failure instanceof Error ? failure.message : String(failure) };
      }
    },
  );
  const [coldManaged] = useState<{ request?: AtlasManagedImageAdoptionRequest; error?: string }>(
    () => {
      try {
        const raw = readTypedStorage(managedKey, { throwOnError: true });
        if (!raw) return {};
        const request: unknown = JSON.parse(raw);
        if (!isManagedRequest(request)) throw new Error('atlas:invalid-managed-image-recovery');
        return { request };
      } catch (failure) {
        return { error: failure instanceof Error ? failure.message : String(failure) };
      }
    },
  );
  const [managedImagePending, setManagedImagePending] = useState(Boolean(coldManaged.request));
  const [managedImageStorageError, setManagedImageStorageError] = useState(coldManaged.error);
  const [storyPending, setStoryPending] = useState(Boolean(coldStory.request));
  const [storyStorageError, setStoryStorageError] = useState(
    coldStory.error ??
      (coldStory.request && coldManaged.request ? 'atlas:multiple-pending-purposes' : undefined),
  );
  const archiveConflict = Boolean(
    coldArchive.request && (coldStory.request || coldManaged.request),
  );
  const [archivePending, setArchivePending] = useState(Boolean(coldArchive.request));
  const [archiveStorageError, setArchiveStorageError] = useState(
    coldArchive.error ?? (archiveConflict ? 'atlas:multiple-pending-purposes' : undefined),
  );
  const [archivePreparation, setArchivePreparation] = useState<{
    previewId: string;
    status: 'needs-mapping' | 'rejected';
    diagnostics: Diagnostic[];
  }>();
  const archiveAction = (
    request: EditorArchiveRequest,
    raw: string,
    complete?: RetainedAction['complete'],
  ): RetainedAction => ({
    fingerprint: raw,
    operationId: request.adoption.operationId,
    archive: { request, raw },
    execute: (signal) => {
      if (!port.adoptArchive) throw new Error('atlas:archive-adoption-unavailable');
      return port.adoptArchive(request.adoption, signal);
    },
    complete,
  });
  const storyAction = (
    request: EditorStoryRequest,
    raw: string,
    complete?: RetainedAction['complete'],
  ): RetainedAction => ({
    fingerprint: raw,
    operationId: request.command.operationId,
    story: { request, raw },
    execute: (signal) => {
      if (!port.executeStory) throw new Error('atlas:story-authoring-unavailable');
      return port.executeStory({ command: request.command, selection: request.selection }, signal);
    },
    complete,
  });
  const managedAction = (
    request: AtlasManagedImageAdoptionRequest,
    complete?: RetainedAction['complete'],
  ): RetainedAction => ({
    fingerprint: JSON.stringify({ managedImage: request }),
    operationId: request.operationId,
    managedImage: request,
    execute: (signal) => {
      if (!port.adoptManagedImage) throw new Error('atlas:managed-image-adoption-unavailable');
      return port.adoptManagedImage(request, signal);
    },
    complete,
  });
  const [workspace, setWorkspace] = useState<AtlasWorkspace>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<
    'read' | 'save' | 'readback' | 'invalid' | 'generation' | 'navigation'
  >();
  const [receipt, setReceipt] = useState<CommandReceipt>();
  const [warnings, setWarnings] = useState<Diagnostic[]>([]);
  const [recovery, setRecovery] = useState<Recovery | undefined>(
    archiveConflict
      ? undefined
      : coldArchive.request
        ? { operationId: coldArchive.request.adoption.operationId, kind: 'unknown' }
        : coldManaged.request
          ? { operationId: coldManaged.request.operationId, kind: 'unknown' }
          : coldStory.request
            ? { operationId: coldStory.request.command.operationId, kind: 'unknown' }
            : undefined,
  );
  const [candidate, setCandidate] = useState<EditorCandidate>();
  const [generating, setGenerating] = useState(false);
  const [generationRecovery, setGenerationRecovery] = useState<{
    operationId: string;
    reason: string;
  }>();
  const generationAction = useRef<RetainedGeneration | undefined>(undefined);
  const generationController = useRef<AbortController | undefined>(undefined);
  const sourceGeneration = useRef(0);
  const active = useRef(false);
  const pending = useRef(false);
  const refreshQueued = useRef(false);
  const reads = useRef(0);
  const controllers = useRef(new Set<AbortController>());
  const retained = useRef<RetainedAction | undefined>(
    archiveConflict
      ? undefined
      : coldArchive.request && coldArchive.raw !== undefined
        ? archiveAction(coldArchive.request, coldArchive.raw)
        : coldManaged.request
          ? managedAction(coldManaged.request)
          : coldStory.request && coldStory.raw !== undefined
            ? storyAction(coldStory.request, coldStory.raw)
            : undefined,
  );
  const clearArchive = useCallback(
    (action: RetainedAction | undefined) => {
      if (!action?.archive) return true;
      try {
        if (readTypedStorage(archiveKey, { throwOnError: true }) !== action.archive.raw)
          throw new Error('atlas:archive-recovery-changed');
        removeTypedStorage(archiveKey, { throwOnError: true });
        setArchivePending(false);
        return true;
      } catch (failure) {
        setArchiveStorageError(failure instanceof Error ? failure.message : String(failure));
        return false;
      }
    },
    [archiveKey],
  );
  const clearStory = useCallback(
    (action: RetainedAction | undefined) => {
      if (!action?.story) return;
      try {
        if (readTypedStorage(storyKey, { throwOnError: true }) !== action.story.raw)
          throw new Error('atlas:story-recovery-changed');
        removeTypedStorage(storyKey, { throwOnError: true });
        setStoryPending(false);
      } catch (failure) {
        setStoryStorageError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [storyKey],
  );
  const clearManaged = useCallback(
    (action: RetainedAction | undefined) => {
      if (!action?.managedImage) return;
      try {
        removeTypedStorage(managedKey, { throwOnError: true });
        setManagedImagePending(false);
      } catch (failure) {
        setManagedImageStorageError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [managedKey],
  );
  const current = useRef(workspace);
  current.current = workspace;
  const scopeController = () => {
    const controller = new AbortController();
    controllers.current.add(controller);
    return controller;
  };
  const valid = (controller: AbortController) => active.current && !controller.signal.aborted;
  const reconcile = useCallback(
    (next: AtlasWorkspace, expected?: CommandReceipt) => {
      const action = retained.current;
      const stored = action ? ownValue(next.receipts, action.operationId)?.receipt : undefined;
      // A raw map receipt does not reconcile an unknown native operation.
      const result = expected ?? action?.confirmed;
      if (
        result?.projectId === projectId &&
        committed(result) &&
        next.revision >= result.revision
      ) {
        setReceipt(stored ?? result);
        if (action?.operationId === result.operationId) {
          if (!clearArchive(action)) return;
          clearManaged(action);
          clearStory(action);
          retained.current = undefined;
          setRecovery(undefined);
          action.complete?.(next, result);
        }
      }
    },
    [projectId, clearManaged, clearStory, clearArchive],
  );
  const reload = useCallback(
    async (foreground = true) => {
      const controller = scopeController();
      const generation = ++reads.current;
      if (foreground) setLoading(true);
      try {
        const next = await port.read(projectId, controller.signal);
        if (!valid(controller) || generation !== reads.current) return false;
        if (next.projectId !== projectId) throw new Error('Project mismatch');
        if (next.revision < (current.current?.revision ?? -1)) return false;
        current.current = next;
        setWorkspace(next);
        reconcile(next);
        setError(undefined);
        return true;
      } catch {
        if (valid(controller) && generation === reads.current) setError('read');
        return false;
      } finally {
        controllers.current.delete(controller);
        if (valid(controller) && generation === reads.current) setLoading(false);
      }
    },
    [projectId, port, reconcile],
  );
  useEffect(() => {
    active.current = true;
    const ownedControllers = controllers.current;
    void reload();
    const unsubscribe = port.subscribe?.(projectId, (change) => {
      if (!active.current || change.projectId !== projectId) return;
      sourceGeneration.current++;
      setCandidate((old) => (old ? { ...old, sourceInvalidated: true } : old));
      if (pending.current) refreshQueued.current = true;
      else void reload(false);
    });
    return () => {
      active.current = false;
      unsubscribe?.();
      ownedControllers.forEach((controller) => controller.abort());
      ownedControllers.clear();
    };
  }, [projectId, port, reload, refreshToken]);
  const commit = async (action: RetainedAction, reconcileOnly = false): Promise<boolean> => {
    if (pending.current || !active.current) return false;
    if (!reconcileOnly && action.archive) {
      try {
        if (readTypedStorage(archiveKey, { throwOnError: true }) !== action.archive.raw)
          throw new Error('atlas:archive-recovery-changed');
      } catch (failure) {
        setArchiveStorageError(failure instanceof Error ? failure.message : String(failure));
        return false;
      }
    }
    if (!reconcileOnly && action.story) {
      try {
        if (readTypedStorage(storyKey, { throwOnError: true }) !== action.story.raw)
          throw new Error('atlas:story-recovery-changed');
      } catch (failure) {
        setStoryStorageError(failure instanceof Error ? failure.message : String(failure));
        return false;
      }
    }
    if (!reconcileOnly && action.managedImage) {
      try {
        if (
          readTypedStorage(managedKey, { throwOnError: true }) !==
          JSON.stringify(action.managedImage)
        )
          throw new Error('atlas:managed-image-recovery-changed');
      } catch (failure) {
        setManagedImageStorageError(failure instanceof Error ? failure.message : String(failure));
        return false;
      }
    }
    pending.current = true;
    const controller = scopeController();
    setBusy(true);
    setError(undefined);
    let returned = false;
    try {
      const outcome = reconcileOnly
        ? await port.reconcile(action.operationId, controller.signal)
        : await action.execute(controller.signal);
      if (!valid(controller)) return false;
      if (outcome.status === 'not-found') {
        setRecovery({ operationId: action.operationId, kind: 'not-found' });
        return false;
      }
      if (outcome.status === 'unknown') {
        if (outcome.operationId !== action.operationId)
          throw new Error('Operation identity mismatch');
        setRecovery({ operationId: action.operationId, kind: 'unknown', reason: outcome.reason });
        return false;
      }
      if (outcome.status !== 'settled') {
        if (!action.archive) throw new Error('Unexpected archive preparation result');
        setArchivePreparation({ ...outcome, previewId: action.archive.request.adoption.previewId });
        setRecovery(undefined);
        if (clearArchive(action)) retained.current = undefined;
        return false;
      }
      const { receipt: result, warnings: deliveredWarnings } = outcome.delivery;
      if (result.projectId !== projectId || result.operationId !== action.operationId)
        throw new Error('Receipt identity mismatch');
      setReceipt(result);
      setWarnings(deliveredWarnings);
      setRecovery(undefined);
      returned = true;
      if (!committed(result)) {
        if (clearArchive(action)) retained.current = undefined;
        clearManaged(action);
        clearStory(action);
        return false;
      }
      action.confirmed = result;
      const generation = ++reads.current;
      const latest = await port.read(projectId, controller.signal);
      if (!valid(controller) || generation !== reads.current) return false;
      if (
        latest.projectId !== projectId ||
        latest.revision < result.revision ||
        latest.revision < (current.current?.revision ?? -1)
      )
        throw new Error('Read-back identity mismatch');
      current.current = latest;
      setWorkspace(latest);
      reconcile(latest, result);
      return true;
    } catch (failure) {
      if (valid(controller)) {
        setError(returned ? 'readback' : 'save');
        if (!returned)
          setRecovery({
            operationId: action.operationId,
            kind: 'unknown',
            reason: failure instanceof Error ? failure.message : String(failure),
          });
      }
      return false;
    } finally {
      controllers.current.delete(controller);
      pending.current = false;
      if (valid(controller)) {
        setBusy(false);
        if (refreshQueued.current) {
          refreshQueued.current = false;
          void reload(false);
        }
      }
    }
  };
  const edit = async (
    deltas: AtlasDelta[],
    intent: AtlasCommand['intent'] = 'design_revision',
    complete?: (workspace: AtlasWorkspace, receipt: CommandReceipt) => void,
  ) => {
    const base = current.current;
    if (
      !base ||
      !deltas.length ||
      pending.current ||
      recovery ||
      generationRecovery ||
      managedImagePending ||
      managedImageStorageError ||
      storyPending ||
      storyStorageError ||
      archivePending ||
      archiveStorageError
    )
      return false;
    const fingerprint = JSON.stringify({ deltas, intent, baseRevision: base.revision });
    let action = retained.current;
    if (!action || action.fingerprint !== fingerprint) {
      const command = commandForDeltas(base, deltas, crypto.randomUUID(), actorId, intent);
      action = {
        fingerprint,
        operationId: command.operationId,
        execute: (signal) => port.edit(command, signal),
        complete,
      };
      retained.current = action;
    }
    setReceipt(undefined);
    setWarnings([]);
    return commit(action);
  };
  const retryEdit = async () => {
    const action = retained.current;
    if (!action || storyStorageError || managedImageStorageError || archiveStorageError)
      return false;
    if (action.confirmed) return reload();
    return commit(
      action,
      recovery?.kind !== 'not-found' ||
        Boolean(action.managedImage && !port.canRetryManagedImage?.(action.managedImage)) ||
        Boolean(action.archive && port.canRetryArchive?.(action.archive.request.adoption) !== true),
    );
  };
  const canAbandonStory = () =>
    Boolean(
      active.current &&
        !pending.current &&
        !storyStorageError &&
        retained.current?.story &&
        !archiveStorageError &&
        !retained.current.confirmed &&
        recovery?.kind === 'not-found' &&
        recovery.operationId === retained.current.operationId,
    );
  const abandonStory = () => {
    const action = retained.current;
    if (!action?.story || !canAbandonStory()) return false;
    try {
      if (readTypedStorage(storyKey, { throwOnError: true }) !== action.story.raw)
        throw new Error('atlas:story-recovery-changed');
      removeTypedStorage(storyKey, { throwOnError: true });
    } catch (failure) {
      setStoryStorageError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
    retained.current = undefined;
    setStoryPending(false);
    setRecovery(undefined);
    setError(undefined);
    return true;
  };
  const executeStory = async (
    proposal: EditorStoryProposal,
    complete?: RetainedAction['complete'],
  ) => {
    const base = current.current,
      patch = proposal.patch;
    if (
      !port.executeStory ||
      !base ||
      proposal.baseRevision !== base.revision ||
      pending.current ||
      retained.current ||
      recovery ||
      generationAction.current ||
      generationRecovery ||
      candidate ||
      managedImagePending ||
      managedImageStorageError ||
      storyPending ||
      storyStorageError ||
      archivePending ||
      archiveStorageError ||
      (patch.collection === 'objects'
        ? ownValue(base.objects, patch.id)?.version
        : ownValue(base.connections, patch.id)?.version) !== patch.version
    )
      return false;
    const request: EditorStoryRequest = {
      version: 1,
      projectId,
      selection: structuredClone(proposal.member.selection),
      command: {
        operationId: crypto.randomUUID(),
        projectId,
        baseRevision: base.revision,
        actor: { id: actorId, kind: 'author' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        storyPatches: [structuredClone(patch)],
        ...structuredClone(proposal.member.commandMetadata),
      },
    };
    if (!isStoryRequest(request, projectId)) return false;
    const raw = JSON.stringify(request);
    try {
      if (readTypedStorage(storyKey, { throwOnError: true }) !== null)
        throw new Error('atlas:story-recovery-changed');
      writeTypedStorage(storyKey, raw, { throwOnError: true });
    } catch (failure) {
      setStoryStorageError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
    const action = storyAction(request, raw, complete);
    retained.current = action;
    setStoryPending(true);
    setReceipt(undefined);
    setWarnings([]);
    return commit(action);
  };
  const canAbandonManagedImage = (action = retained.current) =>
    Boolean(
      active.current &&
        !pending.current &&
        !managedImageStorageError &&
        !archiveStorageError &&
        action?.managedImage &&
        !action.confirmed &&
        recovery?.kind === 'not-found' &&
        recovery.operationId === action.operationId &&
        !port.canRetryManagedImage?.(action.managedImage),
    );
  const abandonManagedImage = () => {
    const action = retained.current;
    if (!action?.managedImage || !canAbandonManagedImage(action)) return false;
    try {
      if (
        readTypedStorage(managedKey, { throwOnError: true }) !== JSON.stringify(action.managedImage)
      )
        throw new Error('atlas:managed-image-recovery-changed');
      removeTypedStorage(managedKey, { throwOnError: true });
    } catch (failure) {
      setManagedImageStorageError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
    retained.current = undefined;
    setManagedImagePending(false);
    setRecovery(undefined);
    setError(undefined);
    return true;
  };
  const canAbandonArchive = (action = retained.current) =>
    Boolean(
      active.current &&
        !pending.current &&
        !archiveStorageError &&
        !storyStorageError &&
        !managedImageStorageError &&
        action?.archive &&
        !action.confirmed &&
        recovery?.kind === 'not-found' &&
        recovery.operationId === action.operationId &&
        port.canRetryArchive?.(action.archive.request.adoption) === false,
    );
  const abandonArchive = () => {
    const action = retained.current;
    if (!action?.archive || !canAbandonArchive(action) || !clearArchive(action)) return false;
    retained.current = undefined;
    setRecovery(undefined);
    setError(undefined);
    return true;
  };
  const adoptArchive = async (
    input: Omit<AtlasArchiveAdoptionRequest, 'operationId'>,
    complete?: RetainedAction['complete'],
  ) => {
    const base = current.current;
    if (
      !port.adoptArchive ||
      !base ||
      input.baseRevision !== base.revision ||
      pending.current ||
      retained.current ||
      recovery ||
      generationAction.current ||
      generationRecovery ||
      candidate ||
      managedImagePending ||
      managedImageStorageError ||
      storyPending ||
      storyStorageError ||
      archivePending ||
      archiveStorageError
    )
      return false;
    const request: EditorArchiveRequest = {
      version: 1,
      projectId,
      adoption: { ...structuredClone(input), operationId: crypto.randomUUID() },
    };
    if (!isArchiveRequest(request, projectId)) {
      setError('invalid');
      return false;
    }
    const raw = JSON.stringify(request);
    try {
      if (readTypedStorage(archiveKey, { throwOnError: true }) !== null)
        throw new Error('atlas:archive-recovery-changed');
      writeTypedStorage(archiveKey, raw, { throwOnError: true });
    } catch (failure) {
      setArchiveStorageError(failure instanceof Error ? failure.message : String(failure));
      return false;
    }
    const action = archiveAction(request, raw, complete);
    retained.current = action;
    setArchivePending(true);
    setArchivePreparation(undefined);
    setReceipt(undefined);
    setWarnings([]);
    return commit(action);
  };
  const restore = async (mode: 'undo' | 'redo', targetOperationId: string) => {
    const base = current.current;
    if (
      !base ||
      pending.current ||
      recovery ||
      generationRecovery ||
      managedImagePending ||
      managedImageStorageError ||
      storyPending ||
      storyStorageError ||
      archivePending ||
      archiveStorageError
    )
      return false;
    const fingerprint = JSON.stringify({ mode, targetOperationId, baseRevision: base.revision });
    let action = retained.current;
    if (!action || action.fingerprint !== fingerprint) {
      const identity = {
        operationId: crypto.randomUUID(),
        projectId,
        baseRevision: base.revision,
        actor: { id: actorId, kind: 'author' as const },
        intent: 'design_revision' as const,
        preconditions: [],
      };
      action = {
        fingerprint,
        operationId: identity.operationId,
        execute: (signal) => port[mode](targetOperationId, identity, signal),
      };
      retained.current = action;
    }
    setReceipt(undefined);
    setWarnings([]);
    return commit(action);
  };
  const runGeneration = async (action: RetainedGeneration) => {
    if (
      !port.generate ||
      pending.current ||
      !active.current ||
      recovery ||
      managedImagePending ||
      managedImageStorageError ||
      storyPending ||
      storyStorageError ||
      archivePending ||
      archiveStorageError
    )
      return;
    pending.current = true;
    const controller = scopeController();
    generationController.current = controller;
    setBusy(true);
    setGenerating(true);
    setError(undefined);
    try {
      const result = await port.generate(action.request, controller.signal);
      if (!valid(controller)) return;
      if (result.status === 'unknown') {
        if (result.operationId !== action.request.operationId)
          throw new Error('Generation operation identity mismatch');
        setGenerationRecovery({ operationId: result.operationId, reason: result.reason });
        return;
      }
      if (result.candidate.baseRevision !== action.baseRevision)
        throw new Error('Candidate revision mismatch');
      setCandidate({
        ...result.candidate,
        candidateId: result.candidateId,
        sourceInvalidated: sourceGeneration.current !== action.sourceGeneration,
      });
      generationAction.current = undefined;
      setGenerationRecovery(undefined);
    } catch (failure) {
      if (active.current)
        setGenerationRecovery({
          operationId: action.request.operationId,
          reason: failure instanceof Error ? failure.message : String(failure),
        });
    } finally {
      controllers.current.delete(controller);
      pending.current = false;
      generationController.current = undefined;
      if (active.current) {
        setBusy(false);
        setGenerating(false);
        if (refreshQueued.current) {
          refreshQueued.current = false;
          void reload(false);
        }
      }
    }
  };
  const generate = async (request: EditorGenerationRequest) => {
    if (
      !current.current ||
      pending.current ||
      recovery ||
      generationAction.current ||
      managedImagePending ||
      managedImageStorageError ||
      storyPending ||
      storyStorageError ||
      archivePending ||
      archiveStorageError
    )
      return;
    const action = {
      request: structuredClone(request),
      baseRevision: current.current.revision,
      sourceGeneration: sourceGeneration.current,
    };
    generationAction.current = action;
    await runGeneration(action);
  };
  const retryGeneration = async () => {
    if (generationAction.current) await runGeneration(generationAction.current);
  };
  const adoptGeneration = async () => {
    const selected = candidate,
      base = current.current;
    if (
      !port.adoptGeneration ||
      !selected ||
      !base ||
      selected.status !== 'ready' ||
      selected.sourceInvalidated ||
      selected.baseRevision !== base.revision ||
      pending.current ||
      retained.current ||
      recovery ||
      generationRecovery ||
      managedImageStorageError ||
      storyPending ||
      storyStorageError ||
      archivePending ||
      archiveStorageError
    )
      return;
    const input = {
      operationId: crypto.randomUUID(),
      candidateId: selected.candidateId,
      baseRevision: base.revision,
    };
    const action: RetainedAction = {
      fingerprint: JSON.stringify({ adoption: input }),
      operationId: input.operationId,
      execute: (signal) => port.adoptGeneration!(input, signal),
      complete: () =>
        setCandidate((old) => (old?.candidateId === selected.candidateId ? undefined : old)),
    };
    retained.current = action;
    setReceipt(undefined);
    setWarnings([]);
    await commit(action);
  };
  const adoptManagedImage = async (
    input: Omit<AtlasManagedImageAdoptionRequest, 'operationId'>,
    complete?: RetainedAction['complete'],
  ) => {
    const base = current.current,
      map = base && ownValue(base.maps, input.mapId);
    if (
      !port.adoptManagedImage ||
      !base ||
      !map ||
      input.baseRevision !== base.revision ||
      input.mapVersion !== map.version ||
      pending.current ||
      retained.current ||
      recovery ||
      generationRecovery ||
      candidate ||
      managedImageStorageError ||
      storyPending ||
      storyStorageError ||
      archivePending ||
      archiveStorageError
    )
      return;
    const request: AtlasManagedImageAdoptionRequest = {
      ...structuredClone(input),
      operationId: crypto.randomUUID(),
    };
    try {
      writeTypedStorage(managedKey, JSON.stringify(request), { throwOnError: true });
    } catch (failure) {
      setManagedImageStorageError(failure instanceof Error ? failure.message : String(failure));
      return;
    }
    const action = managedAction(request, complete);
    retained.current = action;
    setManagedImagePending(true);
    setReceipt(undefined);
    setWarnings([]);
    await commit(action);
  };
  const navigate = async (action: ((signal: AbortSignal) => Promise<void>) | undefined) => {
    if (!action) return;
    const controller = scopeController();
    try {
      await action(controller.signal);
    } catch {
      if (valid(controller)) setError('navigation');
    } finally {
      controllers.current.delete(controller);
    }
  };
  return {
    workspace,
    loading,
    busy,
    error,
    receipt,
    warnings,
    recovery,
    candidate,
    reload,
    edit,
    retryEdit,
    canRetry:
      Boolean(retained.current) &&
      !storyStorageError &&
      !managedImageStorageError &&
      !archiveStorageError,
    restore,
    generate,
    generating,
    generationRecovery,
    retryGeneration,
    cancelGeneration: () => generationController.current?.abort(),
    adoptGeneration,
    adoptManagedImage,
    managedImagePending,
    managedImageStorageError,
    executeStory,
    storyPending,
    storyStorageError,
    abandonStory,
    canAbandonStory: canAbandonStory(),
    abandonManagedImage,
    canAbandonManagedImage: canAbandonManagedImage(),
    canReplayManagedImage: Boolean(
      retained.current?.managedImage && port.canRetryManagedImage?.(retained.current.managedImage),
    ),
    adoptArchive,
    archivePending,
    archiveStorageError,
    archivePreparation,
    abandonArchive,
    canAbandonArchive: canAbandonArchive(),
    canReplayArchive: Boolean(
      retained.current?.archive &&
        port.canRetryArchive?.(retained.current.archive.request.adoption),
    ),
    navigate,
    discardCandidate: (candidateId?: string) =>
      setCandidate((old) =>
        candidateId === undefined || old?.candidateId === candidateId ? undefined : old,
      ),
    invalid: () => setError('invalid'),
  };
}
