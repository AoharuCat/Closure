import { freezeGraphValue, GraphValidationError, validateGraphContext } from './projection';
import { validateGraphLayout } from './selectors';
import type {
  AuthoredEdgePatch,
  GraphAuthority,
  GraphCommandController,
  GraphCommandControllerOptions,
  GraphCommandSnapshot,
  GraphControllerRecovery,
  GraphDelta,
  GraphLayoutCommand,
  GraphLayoutReconcileResult,
  GraphLayoutResult,
  GraphMutationRequest,
  GraphReconcileResult,
  GraphSemanticCommand,
  GraphUndoCommand,
  GraphWritePort,
  GraphWriteResult,
} from './types';

const relationTypes = [
  'family',
  'alliance',
  'romance',
  'rivalry',
  'mentor',
  'secret',
  'debt',
  'organization',
  'custom',
] as const;
const polarityTypes = ['positive', 'negative', 'neutral', 'ambivalent'] as const;
const visibilityTypes = ['public', 'secret', 'one_sided'] as const;
const maximumReceipts = 256;
const maximumCapturedRequest = 65_536;
const maximumRecoveryCharacters = 4_194_304;
const receiptAllowance = 4096;
function invalid(): never {
  throw new GraphValidationError('command', 'Invalid authored graph command.');
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid();
}
function captureIdentity(request: GraphMutationRequest | GraphLayoutCommand): string {
  const result = JSON.stringify(request);
  if (result.length > maximumCapturedRequest) invalid();
  return result;
}

/** Late native completion may still have an effect, but can never settle an expired local attempt. */
function nativeWait<T>(call: () => Promise<T>, milliseconds: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('graph-native-timeout'));
    }, milliseconds);
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      complete();
    };
    try {
      Promise.resolve(call()).then(
        (value) => {
          finish(() => resolve(value));
        },
        (error: unknown) => {
          finish(() => reject(error));
        },
      );
    } catch (error) {
      finish(() => reject(error));
    }
  });
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) return invalid();
  return value;
}
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return invalid();
  return value;
}
function selected<T extends string>(value: unknown, choices: readonly T[]): T {
  if (!choices.includes(value as T)) return invalid();
  return value as T;
}
function sourceRefs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 128) return invalid();
  return value.map(id);
}
function authority(value: unknown): GraphAuthority {
  const a = object(value);
  switch (a.kind) {
    case 'user':
      return { kind: 'user', actionId: id(a.actionId) };
    case 'ai-execution':
      return { kind: 'ai-execution', grantId: id(a.grantId) };
    case 'ai-discussion':
      return { kind: 'ai-discussion' };
    default:
      return invalid();
  }
}
function patch(value: unknown): AuthoredEdgePatch {
  const p = object(value);
  const allowed = [
    'label',
    'strength',
    'polarity',
    'visibility',
    'relationType',
    'sourceRefs',
    'actuality',
  ];
  const keys = Object.keys(p);
  if (!keys.length || keys.some((key) => !allowed.includes(key))) return invalid();
  const result: AuthoredEdgePatch = {};
  if ('label' in p) {
    if (p.label !== null && (typeof p.label !== 'string' || p.label.length > 2048))
      return invalid();
    result.label = p.label as string | null;
  }
  if ('strength' in p) {
    if (
      p.strength !== null &&
      (typeof p.strength !== 'number' ||
        !Number.isFinite(p.strength) ||
        p.strength < 0 ||
        p.strength > 10)
    )
      return invalid();
    result.strength = p.strength as number | null;
  }
  if ('polarity' in p)
    result.polarity = p.polarity === null ? null : selected(p.polarity, polarityTypes);
  if ('visibility' in p)
    result.visibility = p.visibility === null ? null : selected(p.visibility, visibilityTypes);
  if ('relationType' in p) result.relationType = selected(p.relationType, relationTypes);
  if ('sourceRefs' in p) result.sourceRefs = sourceRefs(p.sourceRefs);
  if ('actuality' in p)
    result.actuality = selected(p.actuality, ['established', 'planned'] as const);
  return result;
}
function delta(value: unknown): GraphDelta {
  const d = object(value);
  if (d.op === 'update-edge')
    return { op: 'update-edge', edgeId: id(d.edgeId), patch: patch(d.patch) };
  if (d.op === 'remove-edge') return { op: 'remove-edge', edgeId: id(d.edgeId) };
  if (d.op !== 'add-edge') return invalid();
  const e = object(d.edge);
  const optional = patch({
    actuality: e.actuality,
    ...(e.label === undefined ? {} : { label: e.label }),
    ...(e.strength === undefined ? {} : { strength: e.strength }),
    ...(e.polarity === undefined ? {} : { polarity: e.polarity }),
    ...(e.visibility === undefined ? {} : { visibility: e.visibility }),
  });
  if (Object.values(optional).some((item) => item === null) || typeof e.locked !== 'boolean')
    return invalid();
  return {
    op: 'add-edge',
    edge: {
      id: id(e.id),
      from: id(e.from),
      to: id(e.to),
      relationType: selected(e.relationType, relationTypes),
      sourceRefs: sourceRefs(e.sourceRefs),
      locked: e.locked,
      actuality: selected(e.actuality, ['established', 'planned']),
      ...(typeof optional.label === 'string' ? { label: optional.label } : {}),
      ...(typeof optional.strength === 'number' ? { strength: optional.strength } : {}),
      ...(optional.polarity ? { polarity: optional.polarity } : {}),
      ...(optional.visibility ? { visibility: optional.visibility } : {}),
    },
  };
}
function semantic(value: unknown): GraphSemanticCommand {
  const c = object(value);
  const context = validateGraphContext(c.context);
  const expectedSemanticRevision = revision(c.expectedSemanticRevision);
  if (expectedSemanticRevision !== context.semanticRevision || context.mode !== 'authored')
    return invalid();
  return {
    operationId: id(c.operationId),
    context,
    expectedSemanticRevision,
    authority: authority(c.authority),
    delta: delta(c.delta),
  };
}
function undoCommand(value: unknown): GraphUndoCommand {
  const c = object(value);
  return {
    operationId: id(c.operationId),
    projectId: id(c.projectId),
    originalOperationId: id(c.originalOperationId),
    undoToken: id(c.undoToken),
    expectedSemanticRevision: revision(c.expectedSemanticRevision),
    authority: authority(c.authority),
  };
}

function capturedMutation(value: unknown): GraphMutationRequest {
  const c = object(value);
  if ('context' in c) {
    keys(c, ['operationId', 'context', 'expectedSemanticRevision', 'authority', 'delta']);
    keys(object(c.context), [
      'projectId',
      'mode',
      'horizonRef',
      'storyTimeRef',
      'povRef',
      'sourceRevision',
      'projectionRevision',
      'semanticRevision',
    ]);
    const d = object(c.delta);
    keys(
      d,
      d.op === 'add-edge'
        ? ['op', 'edge']
        : d.op === 'update-edge'
          ? ['op', 'edgeId', 'patch']
          : ['op', 'edgeId'],
    );
    if (d.op === 'add-edge')
      keys(object(d.edge), [
        'id',
        'from',
        'to',
        'relationType',
        'label',
        'strength',
        'polarity',
        'visibility',
        'sourceRefs',
        'locked',
        'actuality',
      ]);
  } else
    keys(c, [
      'operationId',
      'projectId',
      'originalOperationId',
      'expectedSemanticRevision',
      'authority',
      'undoToken',
    ]);
  const a = object(c.authority);
  keys(
    a,
    a.kind === 'user'
      ? ['kind', 'actionId']
      : a.kind === 'ai-execution'
        ? ['kind', 'grantId']
        : ['kind'],
  );
  return 'context' in c ? semantic(c) : undoCommand(c);
}
function projectId(request: GraphMutationRequest): string {
  return 'context' in request ? request.context.projectId : request.projectId;
}
function rejected(request: GraphMutationRequest, message: string): GraphWriteResult {
  return {
    status: 'rejected',
    projectId: projectId(request),
    operationId: request.operationId,
    message,
  };
}
function unknown(request: GraphMutationRequest, message: string): GraphWriteResult {
  return {
    status: 'unknown',
    projectId: projectId(request),
    operationId: request.operationId,
    message,
  };
}
function validateReceipt(
  request: GraphMutationRequest,
  value: GraphReconcileResult,
  allowNotFound = false,
): GraphReconcileResult {
  const r = object(value);
  if (r.projectId !== projectId(request) || r.operationId !== request.operationId) return invalid();
  const base = { projectId: projectId(request), operationId: request.operationId };
  if (r.status === 'not-found' && allowNotFound) return { ...base, status: 'not-found' };
  if (r.status === 'applied') {
    const semanticRevision = revision(r.semanticRevision);
    if (semanticRevision <= request.expectedSemanticRevision) return invalid();
    return {
      ...base,
      status: 'applied',
      semanticRevision,
      ...(r.undoToken === undefined ? {} : { undoToken: id(r.undoToken) }),
    };
  }
  if (r.status === 'conflict')
    return {
      ...base,
      status: 'conflict',
      semanticRevision: revision(r.semanticRevision),
      message: id(r.message),
    };
  if (r.status === 'rejected' || r.status === 'unknown')
    return { ...base, status: r.status, message: id(r.message) };
  return invalid();
}

interface Receipt {
  request: GraphMutationRequest;
  fingerprint: string;
  result?: GraphReconcileResult;
  pending?: Promise<GraphWriteResult>;
  reconciling?: Promise<GraphReconcileResult>;
}

interface LayoutReceipt {
  request: GraphLayoutCommand;
  fingerprint: string;
  result?: GraphLayoutReconcileResult;
  pending?: Promise<GraphLayoutResult>;
  reconciling?: Promise<GraphLayoutReconcileResult>;
}

function layoutCommand(input: unknown): GraphLayoutCommand {
  const raw = object(input);
  keys(raw, ['operationId', 'projectId', 'expectedLayoutRevision', 'delta']);
  const project = id(raw.projectId);
  const d = object(raw.delta);
  if (
    !Object.keys(d).length ||
    Object.keys(d).some(
      (key) => !['positions', 'collapsedNodeIds', 'hiddenNodeIds', 'viewport'].includes(key),
    )
  )
    return invalid();
  const parsed: GraphLayoutCommand['delta'] = {};
  const base = {
    version: 1,
    projectId: project,
    revision: 0,
    positions: {},
    collapsedNodeIds: [],
    hiddenNodeIds: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  if ('positions' in d) {
    parsed.positions = validateGraphLayout({ ...base, positions: d.positions }, project).positions;
    for (const nodeId of Object.keys(parsed.positions)) id(nodeId);
  }
  if ('viewport' in d)
    parsed.viewport = validateGraphLayout({ ...base, viewport: d.viewport }, project).viewport;
  const changes = (value: unknown): { add: readonly string[]; remove: readonly string[] } => {
    const c = object(value);
    if (Object.keys(c).some((key) => key !== 'add' && key !== 'remove')) return invalid();
    const l = validateGraphLayout(
      { ...base, collapsedNodeIds: c.add, hiddenNodeIds: c.remove },
      project,
    );
    const removals = new Set(l.hiddenNodeIds.map(id));
    if (l.collapsedNodeIds.map(id).some((item) => removals.has(item))) return invalid();
    return { add: l.collapsedNodeIds, remove: l.hiddenNodeIds };
  };
  if ('collapsedNodeIds' in d) parsed.collapsedNodeIds = changes(d.collapsedNodeIds);
  if ('hiddenNodeIds' in d) parsed.hiddenNodeIds = changes(d.hiddenNodeIds);
  return freezeGraphValue({
    operationId: id(raw.operationId),
    projectId: project,
    expectedLayoutRevision: revision(raw.expectedLayoutRevision),
    delta: parsed,
  });
}

function layoutIssue(
  request: GraphLayoutCommand,
  status: 'error' | 'unknown',
  message: string,
): GraphLayoutResult {
  return { status, projectId: request.projectId, operationId: request.operationId, message };
}
function layoutReceipt(
  request: GraphLayoutCommand,
  value: GraphLayoutReconcileResult,
  allowNotFound = false,
): GraphLayoutReconcileResult {
  const result = object(value);
  if (result.projectId !== request.projectId || result.operationId !== request.operationId)
    return invalid();
  const base = { projectId: request.projectId, operationId: request.operationId };
  if (result.status === 'not-found' && allowNotFound) return { ...base, status: 'not-found' };
  if (result.status === 'saved') {
    const layoutRevision = revision(result.layoutRevision);
    if (layoutRevision <= request.expectedLayoutRevision) return invalid();
    return { ...base, status: 'saved', layoutRevision };
  }
  if (result.status === 'conflict')
    return {
      ...base,
      status: 'conflict',
      layoutRevision: revision(result.layoutRevision),
      message: id(result.message),
    };
  if (result.status === 'unknown' || result.status === 'error')
    return { ...base, status: result.status, message: id(result.message) };
  return invalid();
}

/** Host-owned controller: retain it when a project/context-keyed view unmounts. */
export function createGraphCommandController(
  port: GraphWritePort,
  options: GraphCommandControllerOptions = {},
): GraphCommandController {
  const timeout = options.nativeTimeoutMs ?? 30_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 120_000) invalid();
  const wait = <T>(call: () => Promise<T>) => nativeWait(call, timeout);
  const receipts = new Map<string, Receipt>();
  const layoutReceipts = new Map<string, LayoutReceipt>();
  const listeners = new Set<() => void>();
  const canCapture = (identity: string) =>
    identity.length +
      receiptAllowance +
      [...receipts.values(), ...layoutReceipts.values()].reduce(
        (sum, entry) => sum + entry.fingerprint.length + receiptAllowance,
        1024,
      ) <=
    maximumRecoveryCharacters;
  const blocksUndo = (operationId: string) =>
    [...receipts.values()].some(
      (entry) =>
        'originalOperationId' in entry.request &&
        entry.request.originalOperationId === operationId &&
        (entry.pending ||
          entry.reconciling ||
          entry.result?.status === 'unknown' ||
          entry.result?.status === 'applied'),
    );
  const target = (
    request: GraphMutationRequest,
  ): { targetKind: 'edge' | 'operation'; targetId: string } => {
    if ('context' in request)
      return {
        targetKind: 'edge',
        targetId: request.delta.op === 'add-edge' ? request.delta.edge.id : request.delta.edgeId,
      };
    const original = receipts.get(request.originalOperationId);
    return original && 'context' in original.request
      ? target(original.request)
      : { targetKind: 'operation', targetId: request.originalOperationId };
  };
  let snapshot: GraphCommandSnapshot = freezeGraphValue({ operations: [], layouts: [] });
  const publish = () => {
    snapshot = freezeGraphValue<GraphCommandSnapshot>({
      operations: [...receipts.values()].map(({ request, result, pending, reconciling }) => ({
        operationId: request.operationId,
        projectId: projectId(request),
        operationKind: 'context' in request ? request.delta.op : ('undo' as const),
        ...target(request),
        canUndo:
          'context' in request &&
          result?.status === 'applied' &&
          !!result.undoToken &&
          !blocksUndo(request.operationId),
        ...('originalOperationId' in request
          ? { originalOperationId: request.originalOperationId }
          : {}),
        status: pending || reconciling ? 'pending' : (result?.status ?? 'pending'),
        ...(result && 'semanticRevision' in result
          ? { semanticRevision: result.semanticRevision }
          : {}),
        ...(result && 'message' in result ? { message: result.message } : {}),
      })),
      layouts: [...layoutReceipts.values()].map((entry) => ({
        ...(entry.pending || entry.reconciling || !entry.result
          ? {
              status: 'pending' as const,
              projectId: entry.request.projectId,
              operationId: entry.request.operationId,
            }
          : entry.result),
        expectedLayoutRevision: entry.request.expectedLayoutRevision,
        delta: entry.request.delta,
      })),
    });
    for (const listener of listeners) listener();
  };
  const run = (entry: Receipt): Promise<GraphWriteResult> => {
    if (entry.pending) return entry.pending;
    const request = entry.request;
    entry.result = undefined;
    // Publish a stable pending snapshot before calling even a synchronous host adapter.
    const promise = Promise.resolve()
      .then(async (): Promise<GraphWriteResult> => {
        if (request.authority.kind === 'ai-discussion')
          return rejected(request, 'Discussion does not grant relationship write authority.');
        let inspection;
        try {
          inspection = await wait(() => port.inspect(request));
          if (
            !inspection ||
            typeof inspection.authorized !== 'boolean' ||
            typeof inspection.fieldLocked !== 'boolean' ||
            typeof inspection.blockedByLock !== 'boolean'
          )
            return rejected(request, 'Invalid write eligibility receipt.');
        } catch {
          return rejected(
            request,
            'Write eligibility could not be checked; no write was submitted.',
          );
        }
        if (
          inspection.projectId !== projectId(request) ||
          !Number.isSafeInteger(inspection.semanticRevision) ||
          inspection.semanticRevision < 0
        )
          return rejected(request, 'Invalid write eligibility receipt.');
        if (inspection.targetDomain !== 'authored')
          return rejected(request, 'Only author relationships and plans can be edited here.');
        if (!inspection.authorized || inspection.fieldLocked || inspection.blockedByLock)
          return rejected(
            request,
            'The relationship is locked or this action is outside the granted scope.',
          );
        if (inspection.semanticRevision !== request.expectedSemanticRevision)
          return {
            status: 'conflict',
            projectId: projectId(request),
            operationId: request.operationId,
            semanticRevision: inspection.semanticRevision,
            message: 'The relationship changed. Reload before editing or undoing.',
          };
        try {
          const value = await wait(() =>
            'context' in request ? port.apply(request) : port.undo(request),
          );
          return validateReceipt(request, value) as GraphWriteResult;
        } catch {
          return unknown(
            request,
            'The write outcome is unknown. Reconcile this operation before retrying.',
          );
        }
      })
      .then((result) => {
        entry.result = freezeGraphValue(result);
        entry.pending = undefined;
        publish();
        return result;
      });
    entry.pending = promise;
    publish();
    return promise;
  };
  const submit = (request: GraphMutationRequest): Promise<GraphWriteResult> => {
    const fingerprint = captureIdentity(request);
    const existing = receipts.get(request.operationId);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        return Promise.resolve(
          rejected(request, 'An operation id cannot be reused for a different command.'),
        );
      if (existing.pending) return existing.pending;
      if (existing.result?.status === 'not-found')
        return Promise.resolve(
          unknown(
            request,
            'Reconciliation found no applied operation. Use explicit retry with the same operation id.',
          ),
        );
      return Promise.resolve(existing.result as GraphWriteResult);
    }
    if (layoutReceipts.has(request.operationId))
      return Promise.resolve(
        rejected(request, 'An operation id cannot be shared with a layout operation.'),
      );
    if (receipts.size >= maximumReceipts)
      return Promise.resolve(
        rejected(request, 'Forget settled operation receipts before submitting more edits.'),
      );
    if (!canCapture(fingerprint))
      return Promise.resolve(
        rejected(
          request,
          'Captured operation payloads exceed the recovery budget. Forget settled receipts first.',
        ),
      );
    for (const entry of receipts.values()) {
      if (
        projectId(entry.request) === projectId(request) &&
        (entry.pending || entry.reconciling || entry.result?.status === 'unknown')
      )
        return Promise.resolve(
          rejected(request, 'Finish or reconcile the pending operation for this project first.'),
        );
    }
    const entry: Receipt = { request: freezeGraphValue(request), fingerprint };
    receipts.set(request.operationId, entry);
    return run(entry);
  };
  const reconcile = async (operationId: string): Promise<GraphReconcileResult> => {
    const entry = receipts.get(operationId);
    if (!entry) throw new GraphValidationError('operation', 'Unknown local operation id.');
    if (entry.pending) await entry.pending;
    if (entry.reconciling) return entry.reconciling;
    if (entry.result?.status !== 'unknown') return entry.result!;
    entry.reconciling = Promise.resolve()
      .then(async () => {
        try {
          return validateReceipt(
            entry.request,
            await wait(() => port.reconcile({ projectId: projectId(entry.request), operationId })),
            true,
          );
        } catch {
          return unknown(entry.request, 'The outcome remains unknown. No write was replayed.');
        }
      })
      .then((result) => {
        entry.result = freezeGraphValue(result);
        entry.reconciling = undefined;
        publish();
        return result;
      });
    publish();
    return entry.reconciling;
  };
  const runLayout = (entry: LayoutReceipt): Promise<GraphLayoutResult> => {
    if (entry.pending) return entry.pending;
    entry.result = undefined;
    const promise = Promise.resolve()
      .then(async (): Promise<GraphLayoutResult> => {
        try {
          return layoutReceipt(
            entry.request,
            await wait(() => port.saveLayout(entry.request)),
          ) as GraphLayoutResult;
        } catch {
          return layoutIssue(
            entry.request,
            'unknown',
            'The layout save outcome is unknown. Reconcile before retrying; relationship writes are unaffected.',
          );
        }
      })
      .then((result) => {
        entry.result = freezeGraphValue(result);
        entry.pending = undefined;
        publish();
        return result;
      });
    entry.pending = promise;
    publish();
    return promise;
  };
  const layoutBusy = (request: GraphLayoutCommand, own?: LayoutReceipt) =>
    [...layoutReceipts.values()].some(
      (entry) =>
        entry !== own &&
        entry.request.projectId === request.projectId &&
        (entry.pending || entry.reconciling || entry.result?.status === 'unknown'),
    );
  function exportRecovery(): GraphControllerRecovery {
    const packet = freezeGraphValue<GraphControllerRecovery>({
      format: 'closure-character-graph-recovery',
      version: 1,
      operations: [...receipts.values()].map((entry) => ({
        request: entry.request,
        outcome:
          entry.pending || entry.reconciling || !entry.result
            ? { status: 'pending' as const }
            : entry.result,
      })),
      layouts: [...layoutReceipts.values()].map((entry) => ({
        request: entry.request,
        outcome:
          entry.pending || entry.reconciling || !entry.result
            ? { status: 'pending' as const }
            : entry.result,
      })),
    });
    if (JSON.stringify(packet).length > maximumRecoveryCharacters) invalid();
    return packet;
  }
  function hydrateRecovery(value: unknown): void {
    if (receipts.size || layoutReceipts.size)
      throw new GraphValidationError(
        'recovery',
        'Only an empty controller can hydrate captured operation handles.',
      );
    const packet = object(value);
    keys(packet, ['format', 'version', 'operations', 'layouts']);
    if (
      packet.format !== 'closure-character-graph-recovery' ||
      packet.version !== 1 ||
      !Array.isArray(packet.operations) ||
      packet.operations.length > maximumReceipts ||
      !Array.isArray(packet.layouts) ||
      packet.layouts.length > maximumReceipts
    )
      invalid();
    const operations = new Map<string, Receipt>();
    const layouts = new Map<string, LayoutReceipt>();
    const identities = new Set<string>();
    const outcomeKeys = (outcome: Record<string, unknown>, layout: boolean) => {
      const allowed =
        outcome.status === 'pending'
          ? ['status']
          : outcome.status === 'not-found'
            ? ['status', 'projectId', 'operationId']
            : outcome.status === 'applied'
              ? ['status', 'projectId', 'operationId', 'semanticRevision', 'undoToken']
              : outcome.status === 'saved'
                ? ['status', 'projectId', 'operationId', 'layoutRevision']
                : outcome.status === 'conflict'
                  ? [
                      'status',
                      'projectId',
                      'operationId',
                      layout ? 'layoutRevision' : 'semanticRevision',
                      'message',
                    ]
                  : ['status', 'projectId', 'operationId', 'message'];
      keys(outcome, allowed);
    };
    let capturedCharacters = 1024;
    const capture = (request: GraphMutationRequest | GraphLayoutCommand) => {
      const identity = captureIdentity(request);
      if (identities.has(request.operationId)) invalid();
      identities.add(request.operationId);
      capturedCharacters += identity.length + receiptAllowance;
      if (capturedCharacters > maximumRecoveryCharacters) invalid();
      return identity;
    };
    for (const raw of packet.operations) {
      const item = object(raw);
      keys(item, ['request', 'outcome']);
      const request = freezeGraphValue(capturedMutation(item.request));
      const fingerprint = capture(request);
      const outcome = object(item.outcome);
      outcomeKeys(outcome, false);
      let result: GraphReconcileResult;
      if (outcome.status === 'pending') {
        keys(outcome, ['status']);
        result = unknown(
          request,
          'Restored operation needs native reconciliation before new writes.',
        );
      } else {
        result = validateReceipt(request, outcome as unknown as GraphReconcileResult, true);
        if (result.status === 'not-found' || result.status === 'unknown')
          result = unknown(
            request,
            'Restored operation needs native reconciliation before retrying.',
          );
      }
      operations.set(request.operationId, {
        request,
        fingerprint,
        result: freezeGraphValue(result),
      });
    }
    for (const raw of packet.layouts) {
      const item = object(raw);
      keys(item, ['request', 'outcome']);
      const request = layoutCommand(item.request);
      const fingerprint = capture(request);
      const outcome = object(item.outcome);
      outcomeKeys(outcome, true);
      let result: GraphLayoutReconcileResult;
      if (outcome.status === 'pending') {
        keys(outcome, ['status']);
        result = layoutIssue(
          request,
          'unknown',
          'Restored layout save needs native reconciliation before new saves.',
        );
      } else {
        result = layoutReceipt(request, outcome as unknown as GraphLayoutReconcileResult, true);
        if (result.status === 'not-found' || result.status === 'unknown')
          result = layoutIssue(
            request,
            'unknown',
            'Restored layout save needs native reconciliation before retrying.',
          );
      }
      layouts.set(request.operationId, { request, fingerprint, result: freezeGraphValue(result) });
    }
    for (const entry of operations.values()) {
      if ('originalOperationId' in entry.request) {
        const original = operations.get(entry.request.originalOperationId);
        if (
          original &&
          (!('context' in original.request) ||
            projectId(original.request) !== entry.request.projectId)
        )
          invalid();
      }
    }
    // Atomic publication: malformed/duplicate/oversized packets leave the controller empty.
    for (const [operationId, entry] of operations) receipts.set(operationId, entry);
    for (const [operationId, entry] of layouts) layoutReceipts.set(operationId, entry);
    publish();
  }
  const controller: GraphCommandController = {
    async execute(command) {
      try {
        return await submit(semantic(command));
      } catch (error) {
        if (!(error instanceof GraphValidationError)) throw error;
        return {
          status: 'rejected',
          projectId:
            typeof command?.context?.projectId === 'string' ? command.context.projectId : '',
          operationId: typeof command?.operationId === 'string' ? command.operationId : '',
          message: error.message,
        };
      }
    },
    reconcile,
    async retry(operationId) {
      const entry = receipts.get(operationId);
      if (!entry) throw new GraphValidationError('operation', 'Unknown local operation id.');
      if (entry.pending) return entry.pending;
      if (entry.result?.status !== 'not-found')
        return rejected(
          entry.request,
          'Reconcile an unknown outcome as not-found before retrying.',
        );
      for (const other of receipts.values()) {
        if (
          other !== entry &&
          projectId(other.request) === projectId(entry.request) &&
          (other.pending || other.reconciling || other.result?.status === 'unknown')
        )
          return rejected(
            entry.request,
            'Another operation for this project needs reconciliation.',
          );
      }
      return run(entry);
    },
    async undo(input) {
      const original = receipts.get(input.originalOperationId);
      if (!original || original.result?.status !== 'applied' || !original.result.undoToken)
        throw new GraphValidationError(
          'undo',
          'A confirmed applied operation with a native undo token is required.',
        );
      if (!('context' in original.request))
        throw new GraphValidationError(
          'undo',
          'Only original authored operations can be undone through this API.',
        );
      const request: GraphUndoCommand = {
        operationId: id(input.operationId),
        projectId: projectId(original.request),
        originalOperationId: id(input.originalOperationId),
        undoToken: original.result.undoToken,
        expectedSemanticRevision: revision(input.expectedSemanticRevision),
        authority: authority(input.authority),
      };
      for (const receipt of receipts.values()) {
        if (
          'originalOperationId' in receipt.request &&
          receipt.request.originalOperationId === input.originalOperationId &&
          receipt.result?.status === 'applied' &&
          receipt.request.operationId !== input.operationId
        )
          return rejected(request, 'This operation has already been undone.');
      }
      return submit(request);
    },
    async saveLayout(input) {
      const command = layoutCommand(input);
      const fingerprint = captureIdentity(command);
      const prior = layoutReceipts.get(command.operationId);
      if (prior) {
        if (prior.fingerprint !== fingerprint)
          return layoutIssue(
            command,
            'error',
            'A layout operation id cannot be reused for a different request.',
          );
        if (prior.pending) return prior.pending;
        if (prior.result?.status === 'not-found')
          return layoutIssue(
            command,
            'unknown',
            'Reconciliation found no saved operation. Use explicit same-id retry.',
          );
        return prior.result as GraphLayoutResult;
      }
      if (receipts.has(command.operationId))
        return layoutIssue(
          command,
          'error',
          'An operation id cannot be shared with a relationship operation.',
        );
      if (layoutReceipts.size >= maximumReceipts)
        return layoutIssue(
          command,
          'error',
          'Forget settled layout receipts before saving more layouts.',
        );
      if (!canCapture(fingerprint))
        return layoutIssue(
          command,
          'error',
          'Captured operation payloads exceed the recovery budget. Forget settled receipts first.',
        );
      if (layoutBusy(command))
        return layoutIssue(
          command,
          'error',
          'Finish or reconcile the pending layout save for this project first.',
        );
      const entry: LayoutReceipt = { request: command, fingerprint };
      layoutReceipts.set(command.operationId, entry);
      return runLayout(entry);
    },
    async reconcileLayout(operationId) {
      const entry = layoutReceipts.get(operationId);
      if (!entry) throw new GraphValidationError('operation', 'Unknown local layout operation id.');
      if (entry.pending) await entry.pending;
      if (entry.reconciling) return entry.reconciling;
      if (entry.result?.status !== 'unknown') return entry.result!;
      entry.reconciling = Promise.resolve()
        .then(async () => {
          try {
            return layoutReceipt(
              entry.request,
              await wait(() =>
                port.reconcileLayout({ projectId: entry.request.projectId, operationId }),
              ),
              true,
            );
          } catch {
            return layoutIssue(
              entry.request,
              'unknown',
              'The layout outcome remains unknown. No operation was replayed.',
            );
          }
        })
        .then((result) => {
          entry.result = freezeGraphValue(result);
          entry.reconciling = undefined;
          publish();
          return result;
        });
      publish();
      return entry.reconciling;
    },
    async retryLayout(operationId) {
      const entry = layoutReceipts.get(operationId);
      if (!entry) throw new GraphValidationError('operation', 'Unknown local layout operation id.');
      if (entry.pending) return entry.pending;
      if (entry.result?.status !== 'not-found')
        return layoutIssue(
          entry.request,
          'error',
          'Reconcile an unknown layout save as not-found before retrying.',
        );
      if (layoutBusy(entry.request, entry))
        return layoutIssue(
          entry.request,
          'error',
          'Another layout operation for this project needs reconciliation.',
        );
      return runLayout(entry);
    },
    forget(operationId) {
      const entry = receipts.get(operationId);
      if (entry && (entry.pending || entry.reconciling || entry.result?.status === 'unknown'))
        return false;
      for (const dependent of receipts.values()) {
        if (
          'originalOperationId' in dependent.request &&
          dependent.request.originalOperationId === operationId &&
          (dependent.pending || dependent.reconciling || dependent.result?.status === 'unknown')
        )
          return false;
      }
      if (
        entry &&
        'originalOperationId' in entry.request &&
        entry.result?.status === 'applied' &&
        receipts.has(entry.request.originalOperationId)
      )
        return false;
      const layoutEntry = layoutReceipts.get(operationId);
      if (
        layoutEntry &&
        (layoutEntry.pending || layoutEntry.reconciling || layoutEntry.result?.status === 'unknown')
      )
        return false;
      const removed = receipts.delete(operationId) || layoutReceipts.has(operationId);
      layoutReceipts.delete(operationId);
      if (removed) publish();
      return removed;
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    exportRecovery,
    hydrateRecovery,
  };
  if (options.recovery !== undefined) hydrateRecovery(options.recovery);
  return controller;
}
