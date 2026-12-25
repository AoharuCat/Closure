import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { CliTurnInput } from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { inspectCompactionTaskSubtask } from './antigravityAcpHangGuards';
import {
  lookupAcpTurnPriorityHint,
  resetAcpPriorityHintsForTest,
  type ExplicitAcpPriorityHint,
} from './acpPriorityContext';

export type AcpTurnPriority = 'P0' | 'P1' | 'P2';

export interface AcpTurnClassification {
  readonly priority: AcpTurnPriority;
  readonly depth: number;
  readonly reason: string;
}

export interface AcpToolExecutionContext {
  readonly parentSessionId: string;
  readonly parentConversationId: string;
  readonly projectPath: string;
  readonly configKey: string;
  readonly depth: number;
}

export const ACP_TOOL_EXECUTION_ALS = new AsyncLocalStorage<AcpToolExecutionContext>();

const SUBTASK_REQUEST_PREFIX = /^(?:oneshot:|card:|research:|run:|child:)/i;
const COMPACTION_SYSTEM_HINT =
  /context\s+summarization\s+assistant|compaction[-_\s]summary|context\s+checkpoint\s+summary|(?:compacted|summariz(?:e|ing|ation)).*<summary>|<summary>.*(?:compacted|summariz(?:e|ing|ation))/is;

type SessionMapKind = 'session' | 'child' | 'card' | 'oneshot';

const MAX_SESSION_KIND_CACHE = 512;
const sessionKindCache = new Map<string, SessionMapKind>();

interface ActiveParentWaitEntry {
  readonly sessionId: string;
  readonly childDepth: number;
}

const inFlightParentsByProject = new Map<string, Set<ActiveParentWaitEntry>>();

export function normalizeAcpPathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getCachedSessionKind(cacheKey: string): SessionMapKind | undefined {
  const hit = sessionKindCache.get(cacheKey);
  if (hit !== undefined) {
    sessionKindCache.delete(cacheKey);
    sessionKindCache.set(cacheKey, hit);
  }
  return hit;
}

function setCachedSessionKind(cacheKey: string, kind: SessionMapKind): void {
  if (sessionKindCache.has(cacheKey)) {
    sessionKindCache.delete(cacheKey);
  } else if (sessionKindCache.size >= MAX_SESSION_KIND_CACHE) {
    const oldest = sessionKindCache.keys().next().value;
    if (oldest !== undefined) sessionKindCache.delete(oldest);
  }
  sessionKindCache.set(cacheKey, kind);
}

/**
 * Registers that a parent ACP turn in `projectPath` is suspended awaiting a
 * host tool execution (`onAssistant`), enabling cross-queue deadlock rescue (`P0`).
 */
export function enterAcpParentToolWait(
  projectPath: string,
  sessionId: string,
  parentDepth = 0,
): () => void {
  const key = normalizeAcpPathKey(projectPath);
  let bucket = inFlightParentsByProject.get(key);
  if (!bucket) {
    bucket = new Set();
    inFlightParentsByProject.set(key, bucket);
  }
  const entry: ActiveParentWaitEntry = { sessionId, childDepth: parentDepth + 1 };
  bucket.add(entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = inFlightParentsByProject.get(key);
    if (!current) return;
    current.delete(entry);
    if (current.size === 0) inFlightParentsByProject.delete(key);
  };
}

function maxActiveParentChildDepth(
  projectPath: string,
  currentSessionId: string,
): number | undefined {
  const bucket = inFlightParentsByProject.get(normalizeAcpPathKey(projectPath));
  if (!bucket || bucket.size === 0) return undefined;
  let maxDepth: number | undefined;
  for (const entry of bucket) {
    if (entry.sessionId === currentSessionId) continue;
    if (maxDepth === undefined || entry.childDepth > maxDepth) {
      maxDepth = entry.childDepth;
    }
  }
  return maxDepth;
}

function isLikelyCompactionShape(
  input: Pick<CliTurnInput, 'mode' | 'tools' | 'generation'>,
): boolean {
  return (
    input.mode === 'text-only' &&
    input.tools.length === 0 &&
    input.generation?.outputSchema === undefined
  );
}

function inspectDurableSessionSubtask(input: ClassifiableAcpTurnInput): string | undefined {
  const checkCompaction = isLikelyCompactionShape(input);
  const hasCompactionHint =
    checkCompaction &&
    typeof input.system === 'string' &&
    COMPACTION_SYSTEM_HINT.test(input.system);
  const hasTaskRef = Boolean(input.nativeReference?.taskId || input.nativeReference?.attemptId);
  if (!input.projectPath) return undefined;

  const cacheKey = `${normalizeAcpPathKey(input.projectPath)}\0${input.sessionId}`;
  const cachedKind = getCachedSessionKind(cacheKey);
  if (cachedKind === 'child' || cachedKind === 'card' || cachedKind === 'oneshot')
    return `sqlite-map:${cachedKind}`;
  if (cachedKind === 'session' && !checkCompaction) return undefined;

  const dbPath = path.join(
    input.projectPath,
    WORKSPACE_DIRECTORY_NAME,
    'runtime',
    'pi-durable.sqlite',
  );
  if (!existsSync(dbPath))
    return hasCompactionHint && hasTaskRef ? 'sqlite-compaction:unverified' : undefined;

  let db: Database.Database | undefined;
  let sawCompactionAttempt = false;
  try {
    db = openManagedSqliteDatabase(dbPath, { readonly: true });
    let resolvedKind: SessionMapKind | undefined = cachedKind;
    if (resolvedKind === undefined) {
      const row = db
        .prepare('SELECT map_kind FROM closure_pi_session_map WHERE conversation_id = ? LIMIT 1')
        .get(input.sessionId) as { map_kind?: unknown } | undefined;
      if (
        row?.map_kind === 'session' ||
        row?.map_kind === 'child' ||
        row?.map_kind === 'card' ||
        row?.map_kind === 'oneshot'
      ) {
        resolvedKind = row.map_kind;
        setCachedSessionKind(cacheKey, resolvedKind);
      }
    }
    if (resolvedKind === 'child' || resolvedKind === 'card' || resolvedKind === 'oneshot')
      return `sqlite-map:${resolvedKind}`;
    if (checkCompaction) {
      const res = inspectCompactionTaskSubtask(
        db,
        input.sessionId,
        input.nativeReference,
        hasCompactionHint,
      );
      sawCompactionAttempt = res.sawCompactionAttempt;
      if (res.reason !== undefined) return res.reason;
    }
  } catch {
    if ((sawCompactionAttempt || hasCompactionHint) && hasTaskRef)
      return 'sqlite-compaction:unverified';
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

export type ClassifiableAcpTurnInput = Pick<
  CliTurnInput,
  | 'sessionId'
  | 'requestId'
  | 'projectPath'
  | 'mode'
  | 'tools'
  | 'maxRounds'
  | 'generation'
  | 'system'
  | 'jsonCompletionAllowance'
  | 'markdownOutputAllocation'
  | 'nativeReference'
> & {
  readonly priorityHint?: ExplicitAcpPriorityHint;
};

/**
 * Deterministic 3-tier priority classifier (`P0` deadlock escape > `P1` main interactive > `P2` subagent/background).
 * Explicit `P1` hints (e.g. foreground dialogue oneshots) take precedence over `oneshot:` prefix / SQLite `map_kind`.
 */
export function classifyAcpTurnPriority(input: ClassifiableAcpTurnInput): AcpTurnClassification {
  const als = ACP_TOOL_EXECUTION_ALS.getStore();
  if (
    als &&
    als.parentSessionId !== input.sessionId &&
    (!als.projectPath ||
      !input.projectPath ||
      normalizeAcpPathKey(als.projectPath) === normalizeAcpPathKey(input.projectPath))
  ) {
    return { priority: 'P0', depth: als.depth, reason: 'als-parent-tool-wait' };
  }

  const explicitPriority =
    input.priorityHint ?? lookupAcpTurnPriorityHint(input.projectPath, input.requestId);
  if (explicitPriority === 'P1') {
    if (SUBTASK_REQUEST_PREFIX.test(input.requestId) && input.projectPath) {
      const waitingParentDepth = maxActiveParentChildDepth(input.projectPath, input.sessionId);
      if (waitingParentDepth !== undefined) {
        return {
          priority: 'P0',
          depth: waitingParentDepth,
          reason: 'parent-tool-wait:explicit-priority-p1',
        };
      }
    }
    return { priority: 'P1', depth: 0, reason: 'explicit-priority-p1' };
  }

  let subtaskReason: string | undefined;
  if (explicitPriority === 'P2') {
    subtaskReason = 'explicit-priority-p2';
  } else if (SUBTASK_REQUEST_PREFIX.test(input.requestId)) {
    subtaskReason = 'request-id-prefix';
  } else if (
    input.jsonCompletionAllowance !== undefined ||
    input.markdownOutputAllocation !== undefined
  ) {
    subtaskReason = 'allocation-allowance';
  } else {
    subtaskReason = inspectDurableSessionSubtask(input);
  }

  if (subtaskReason !== undefined) {
    const waitingParentDepth = input.projectPath
      ? maxActiveParentChildDepth(input.projectPath, input.sessionId)
      : undefined;
    if (waitingParentDepth !== undefined) {
      return {
        priority: 'P0',
        depth: waitingParentDepth,
        reason: `parent-tool-wait:${subtaskReason}`,
      };
    }
    return { priority: 'P2', depth: 0, reason: subtaskReason };
  }

  const foregroundCompact =
    isLikelyCompactionShape(input) &&
    typeof input.system === 'string' &&
    COMPACTION_SYSTEM_HINT.test(input.system);
  return {
    priority: 'P1',
    depth: 0,
    reason: foregroundCompact ? 'compaction-foreground' : 'interactive-session',
  };
}

export function resetAcpPriorityClassifierForTest(): void {
  inFlightParentsByProject.clear();
  sessionKindCache.clear();
  resetAcpPriorityHintsForTest();
}
