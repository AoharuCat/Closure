import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type {
  PiInvocationCarrier,
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';

export type PreparationSourceValidator = (
  conversationId: string,
  context?: { readonly phase?: PiInvocationCarrier['phase'] },
) => void | Promise<void>;

export const DERIVED_SUMMARY_PARENT_TOOL_IDS = ['setting_md_update', 'save_craft_doc'] as const;
export type DerivedSummaryParentToolId = (typeof DERIVED_SUMMARY_PARENT_TOOL_IDS)[number];

export function isDerivedSummaryParentToolId(toolId: string): toolId is DerivedSummaryParentToolId {
  return toolId === 'setting_md_update' || toolId === 'save_craft_doc';
}

export interface ActiveDerivedSummaryEntry {
  readonly occurrenceKey: string;
  readonly toolId: DerivedSummaryParentToolId;
  readonly paramsHash: string;
  readonly manifestRevision: string;
  readonly operationHash: string;
  readonly toolOccurrenceHash: string;
  readonly authorityProjectPath: string;
  readonly isActiveAndCertain: () => boolean;
  readonly qualify: (tx: BetterSqliteTransactionContext) => void;
}

const activeDerivedSummaries = new Map<string, Map<symbol, ActiveDerivedSummaryEntry>>();

const derivedSummaryKey = (
  projectPath: string,
  operationHash: string,
  toolOccurrenceHash: string,
) => `${path.resolve(projectPath)}\0${operationHash}\0${toolOccurrenceHash}`;

export function registerActiveDerivedSummary(
  projectPath: string,
  entry: ActiveDerivedSummaryEntry,
): () => void {
  const key = derivedSummaryKey(projectPath, entry.operationHash, entry.toolOccurrenceHash);
  const token = Symbol(entry.occurrenceKey);
  const bucket = activeDerivedSummaries.get(key) ?? new Map<symbol, ActiveDerivedSummaryEntry>();
  bucket.set(token, entry);
  activeDerivedSummaries.set(key, bucket);
  return () => {
    bucket.delete(token);
    if (!bucket.size) activeDerivedSummaries.delete(key);
  };
}

export function registerActiveDerivedSummaryForProducer(input: {
  readonly occurrenceKey: string;
  readonly producer: {
    readonly toolId: string;
    readonly paramsHash: string;
    readonly manifestRevision: string;
    readonly operation: PiNativeOperationRef;
    readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  };
  readonly authorityProjectPath: string;
  readonly hash: (value: unknown) => string;
  readonly isActiveAndCertain: () => boolean;
  readonly qualify: (tx: BetterSqliteTransactionContext) => void;
}): (() => void) | undefined {
  const { producer } = input;
  if (!isDerivedSummaryParentToolId(producer.toolId) || producer.toolOccurrence === undefined) {
    return undefined;
  }
  return registerActiveDerivedSummary(producer.operation.projectPath, {
    occurrenceKey: input.occurrenceKey,
    toolId: producer.toolId,
    paramsHash: producer.paramsHash,
    manifestRevision: producer.manifestRevision,
    operationHash: input.hash(producer.operation),
    toolOccurrenceHash: input.hash(producer.toolOccurrence),
    authorityProjectPath: path.resolve(input.authorityProjectPath),
    isActiveAndCertain: input.isActiveAndCertain,
    qualify: input.qualify,
  });
}

export function findActiveDerivedSummaryOccurrenceKey(input: {
  readonly projectPath: string;
  readonly operation: PiNativeOperationRef;
  readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  readonly hash: (value: unknown) => string;
  readonly liveOccurrence?: {
    readonly occurrenceKey: string;
    readonly operation: PiNativeOperationRef;
    readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  };
}): string | undefined {
  if (input.toolOccurrence === undefined) return undefined;
  const resolvedProjectPath = path.resolve(input.projectPath);
  if (path.resolve(input.operation.projectPath) !== resolvedProjectPath) return undefined;
  const opHash = input.hash(input.operation);
  const occHash = input.hash(input.toolOccurrence);
  const live = input.liveOccurrence;
  if (
    live &&
    live.toolOccurrence !== undefined &&
    input.hash(live.operation) === opHash &&
    input.hash(live.toolOccurrence) === occHash
  ) {
    return live.occurrenceKey;
  }
  const bucket = activeDerivedSummaries.get(
    derivedSummaryKey(input.operation.projectPath, opHash, occHash),
  );
  if (!bucket) return undefined;
  const keys = new Set<string>();
  for (const entry of bucket.values()) {
    if (entry.authorityProjectPath === resolvedProjectPath && entry.isActiveAndCertain()) {
      keys.add(entry.occurrenceKey);
    }
  }
  return keys.size === 1 ? [...keys][0] : undefined;
}

export function qualifyActiveDerivedSummaryInTx(input: {
  readonly tx: BetterSqliteTransactionContext;
  readonly row: {
    readonly occurrence_key: string;
    readonly tool_id: string;
    readonly params_hash: string;
    readonly manifest_revision: string;
  };
  readonly producer: {
    readonly toolId: string;
    readonly paramsHash: string;
    readonly manifestRevision: string;
    readonly operation: PiNativeOperationRef;
    readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  };
  readonly authorityProjectPath: unknown;
  readonly live?: {
    readonly occurrenceKey: string;
    readonly toolId: string;
    readonly paramsHash: string;
    readonly manifestRevision: string;
    readonly operation: PiNativeOperationRef;
  };
  readonly liveQualify?: (tx: BetterSqliteTransactionContext) => void;
  readonly hash: (value: unknown) => string;
}): boolean {
  const { row, producer } = input;
  if (
    !isDerivedSummaryParentToolId(producer.toolId) ||
    row.tool_id !== producer.toolId ||
    row.params_hash !== producer.paramsHash ||
    row.manifest_revision !== producer.manifestRevision ||
    typeof input.authorityProjectPath !== 'string' ||
    input.authorityProjectPath.length === 0
  ) {
    return false;
  }
  const opHash = input.hash(producer.operation);
  const live = input.live;
  if (
    live &&
    input.liveQualify &&
    live.occurrenceKey === row.occurrence_key &&
    live.toolId === producer.toolId &&
    live.paramsHash === producer.paramsHash &&
    live.manifestRevision === producer.manifestRevision &&
    input.hash(live.operation) === opHash
  ) {
    input.liveQualify(input.tx);
    return true;
  }
  if (producer.toolOccurrence === undefined) return false;
  const occHash = input.hash(producer.toolOccurrence);
  const resolvedAuthorityProjectPath = path.resolve(input.authorityProjectPath);
  const bucket = activeDerivedSummaries.get(
    derivedSummaryKey(producer.operation.projectPath, opHash, occHash),
  );
  if (!bucket) return false;
  const matches: ActiveDerivedSummaryEntry[] = [];
  for (const entry of bucket.values()) {
    if (
      entry.occurrenceKey === row.occurrence_key &&
      entry.toolId === producer.toolId &&
      entry.paramsHash === producer.paramsHash &&
      entry.manifestRevision === producer.manifestRevision &&
      entry.operationHash === opHash &&
      entry.toolOccurrenceHash === occHash &&
      entry.authorityProjectPath === resolvedAuthorityProjectPath &&
      entry.isActiveAndCertain()
    ) {
      matches.push(entry);
    }
  }
  if (matches.length !== 1) return false;
  matches[0].qualify(input.tx);
  return true;
}

const activeDispatchingOccurrences = new Map<string, Map<symbol, string>>();
const activeDispatchKey = (projectPath: string, key: string) =>
  `${path.resolve(projectPath)}\0${key}`;

export interface DispatchingProducerIdentity {
  readonly conversationId: string;
  readonly operation: PiNativeOperationRef;
  readonly toolId: string;
  readonly paramsHash: string;
  readonly manifestRevision: string;
}

const activeDispatchSignature = (
  p: DispatchingProducerIdentity,
  authorityProjectPath: string,
  hash: (value: unknown) => string,
) =>
  JSON.stringify([
    p.conversationId,
    hash(p.operation),
    p.toolId,
    p.paramsHash,
    p.manifestRevision,
    path.resolve(authorityProjectPath),
  ]);

export function trackActiveDispatchingOccurrence<T>(
  producer: DispatchingProducerIdentity,
  authorityProjectPath: string,
  occurrenceKey: string,
  hash: (value: unknown) => string,
  run: () => Promise<T>,
): Promise<T> {
  const dispatchKey = activeDispatchKey(producer.operation.projectPath, occurrenceKey);
  const token = Symbol(occurrenceKey);
  const bucket = activeDispatchingOccurrences.get(dispatchKey) ?? new Map<symbol, string>();
  bucket.set(token, activeDispatchSignature(producer, authorityProjectPath, hash));
  activeDispatchingOccurrences.set(dispatchKey, bucket);
  return run().finally(() => {
    bucket.delete(token);
    if (!bucket.size) activeDispatchingOccurrences.delete(dispatchKey);
  });
}

export function isActiveDispatchingOccurrence(
  producer: DispatchingProducerIdentity,
  authorityProjectPath: string,
  occurrenceKey: string,
  hash: (value: unknown) => string,
): boolean {
  const bucket = activeDispatchingOccurrences.get(
    activeDispatchKey(producer.operation.projectPath, occurrenceKey),
  );
  if (!bucket) return false;
  const sig = activeDispatchSignature(producer, authorityProjectPath, hash);
  for (const candidate of bucket.values()) {
    if (candidate === sig) return true;
  }
  return false;
}

const backgroundCompactionValidationScope = new AsyncLocalStorage<string>();

export function runWithBackgroundCompactionValidationScope<T>(
  conversationId: string,
  fn: () => T,
): T {
  return backgroundCompactionValidationScope.run(conversationId, fn);
}

export function currentBackgroundCompactionValidationConversationId(): string | undefined {
  return backgroundCompactionValidationScope.getStore();
}

export function isActiveBackgroundCompactionOccurrenceRow(
  row: {
    readonly origin: string;
    readonly status: string;
    readonly occurrence_key: string;
    readonly tool_id: string;
    readonly params_hash: string;
    readonly manifest_revision: string;
  },
  authority: { readonly projectPath?: unknown; readonly revisions?: Record<string, unknown> },
  hash: (value: unknown) => string,
): boolean {
  const conversationId = backgroundCompactionValidationScope.getStore();
  if (
    conversationId === undefined ||
    row.origin !== 'native-operation-tool' ||
    (row.status !== 'prepared' && row.status !== 'dispatching') ||
    typeof authority.projectPath !== 'string' ||
    authority.projectPath.length === 0
  )
    return false;
  const rawProducer = authority.revisions?.['closure.native-tool-producer'];
  if (typeof rawProducer !== 'string') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawProducer);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const p = parsed as Record<string, unknown>;
  if (
    p.conversationId !== conversationId ||
    p.toolId !== row.tool_id ||
    p.paramsHash !== row.params_hash ||
    p.manifestRevision !== row.manifest_revision ||
    !p.operation ||
    typeof p.operation !== 'object' ||
    Array.isArray(p.operation)
  )
    return false;
  const op = p.operation as Record<string, unknown>;
  if (
    typeof op.projectPath !== 'string' ||
    typeof op.sessionId !== 'string' ||
    typeof op.originalRequestId !== 'string'
  )
    return false;
  return isActiveDispatchingOccurrence(
    {
      conversationId: p.conversationId,
      operation: {
        projectPath: op.projectPath,
        sessionId: op.sessionId,
        originalRequestId: op.originalRequestId,
      },
      toolId: p.toolId,
      paramsHash: p.paramsHash,
      manifestRevision: p.manifestRevision,
    },
    authority.projectPath,
    row.occurrence_key,
    hash,
  );
}

const projectSourceToolQueues = new Map<string, Promise<void>>();
const projectSourceToolLastTickMs = new Map<string, number>();

export async function runInProjectSourceToolQueue<T>(
  projectPath: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(projectPath);
  const previous = projectSourceToolQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => void (release = resolve));
  const next = () => gate;
  const tail = previous.then(next, next);
  projectSourceToolQueues.set(key, tail);
  await previous.catch(() => undefined);
  try {
    // Keep prepared_at_ms strictly increasing so source receipts replay in exact execution order.
    const lastMs = projectSourceToolLastTickMs.get(key) ?? 0;
    while (Date.now() <= lastMs) await new Promise((resolve) => setTimeout(resolve, 1));
    return await task();
  } finally {
    projectSourceToolLastTickMs.set(key, Date.now());
    release();
    if (projectSourceToolQueues.get(key) === tail) projectSourceToolQueues.delete(key);
  }
}
