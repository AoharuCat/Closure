/**
 * Sender bootstrap grants and active project scope verification.
 * Split from `showcaseSandboxPolicy.ts` so every `core/` module stays <= 450L.
 */
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { getExecutionPolicyPorts } from './executionPolicyPorts';
import {
  getObservedSenderIds,
  getShowcaseProjectIdConst,
  getShowcaseSenderProjectResolver,
  isShowcasePathString,
  normalizePathForShowcaseCompare,
} from './showcaseSandboxPolicy';

type SenderEventOrId =
  | Pick<IpcMainInvokeEvent, 'sender'>
  | { sender?: { id?: number; once?: (ev: string, fn: () => void) => unknown } }
  | number
  | null
  | undefined;

const SENDER_PROJECT_BOOTSTRAP_GRANT_TTL_MS = 5 * 60_000;
const MAX_SENDER_PROJECT_BOOTSTRAP_GRANTS = 8;
const SENDER_PROJECT_BOOTSTRAP_ALLOWLIST_CHANNELS = new Set([
  'project:load-meta',
  'project:save-meta',
  'project:ensure-document',
  'project:copy-cover-image',
  'project:path-exists',
  'writing-rules:init-content-mode',
]);
const senderProjectBootstrapGrants = new Map<number, Map<string, number>>();
const bootstrapGrantDestroyBound = new WeakSet<object>();

function peekSenderId(eventOrSenderId?: SenderEventOrId): number | undefined {
  if (eventOrSenderId === undefined || eventOrSenderId === null) return undefined;
  const sid = typeof eventOrSenderId === 'number' ? eventOrSenderId : eventOrSenderId.sender?.id;
  return typeof sid === 'number' && Number.isSafeInteger(sid) ? sid : undefined;
}

function extractSenderId(eventOrSenderId?: SenderEventOrId): number | undefined {
  const sid = peekSenderId(eventOrSenderId);
  if (sid !== undefined) getObservedSenderIds().add(sid);
  return sid;
}

function pruneExpiredBootstrapGrants(grants: Map<string, number>, now: number): void {
  for (const [k, exp] of grants) {
    if (exp <= now) grants.delete(k);
  }
}

export function grantSenderProjectBootstrapDir(
  eventOrSenderId: SenderEventOrId,
  projectDir: string,
  ttlMs = SENDER_PROJECT_BOOTSTRAP_GRANT_TTL_MS,
): void {
  const sid = extractSenderId(eventOrSenderId);
  if (sid === undefined || typeof projectDir !== 'string' || !projectDir.trim()) return;
  const now = Date.now();
  const effectiveTtl =
    typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0
      ? ttlMs
      : SENDER_PROJECT_BOOTSTRAP_GRANT_TTL_MS;
  let grants = senderProjectBootstrapGrants.get(sid);
  if (!grants) {
    grants = new Map();
    senderProjectBootstrapGrants.set(sid, grants);
  }
  pruneExpiredBootstrapGrants(grants, now);
  const key = normalizePathForShowcaseCompare(projectDir);
  grants.delete(key);
  while (grants.size >= MAX_SENDER_PROJECT_BOOTSTRAP_GRANTS) {
    const oldest = grants.keys().next().value;
    if (oldest !== undefined) grants.delete(oldest);
    else break;
  }
  grants.set(key, now + effectiveTtl);
  const senderObj =
    typeof eventOrSenderId === 'object' && eventOrSenderId ? eventOrSenderId.sender : undefined;
  if (
    senderObj &&
    typeof senderObj === 'object' &&
    typeof (senderObj as { once?: unknown }).once === 'function' &&
    !bootstrapGrantDestroyBound.has(senderObj)
  ) {
    bootstrapGrantDestroyBound.add(senderObj);
    try {
      (senderObj as { once: (ev: string, fn: () => void) => void }).once('destroyed', () =>
        clearSenderProjectBootstrapGrants(sid),
      );
    } catch {
      /* ignore */
    }
  }
}

export function hasSenderProjectBootstrapGrant(
  eventOrSenderId: SenderEventOrId,
  projectDir: string,
  now = Date.now(),
): boolean {
  const sid = extractSenderId(eventOrSenderId);
  if (sid === undefined || typeof projectDir !== 'string' || !projectDir.trim()) return false;
  const grants = senderProjectBootstrapGrants.get(sid);
  if (!grants) return false;
  pruneExpiredBootstrapGrants(grants, now);
  if (grants.size === 0) {
    senderProjectBootstrapGrants.delete(sid);
    return false;
  }
  const exp = grants.get(normalizePathForShowcaseCompare(projectDir));
  return exp !== undefined && exp > now;
}

export function clearSenderProjectBootstrapGrants(eventOrSenderId?: SenderEventOrId): void {
  if (eventOrSenderId === undefined || eventOrSenderId === null) {
    senderProjectBootstrapGrants.clear();
    getObservedSenderIds().clear();
    return;
  }
  const sid = peekSenderId(eventOrSenderId);
  if (sid !== undefined) {
    senderProjectBootstrapGrants.delete(sid);
    getObservedSenderIds().delete(sid);
  }
}

export function resolveSenderWatchedProjectDirSafe(
  eventOrSenderId?: SenderEventOrId,
): string | undefined {
  const sid = extractSenderId(eventOrSenderId);
  const resolver = getShowcaseSenderProjectResolver();
  if (sid === undefined || !resolver) return undefined;
  try {
    return resolver(sid);
  } catch {
    return undefined;
  }
}

export interface SenderActiveProjectScope {
  readonly watchedDir: string;
  readonly projectId: string | null;
  readonly isShowcase: boolean;
}

export interface AssertSenderProjectBindingTarget {
  readonly projectId?: string | null;
  readonly projectDir?: string | null;
  readonly channel?: string;
}

function lookupProjectIdByPathSafe(projectDir: string): string | null {
  try {
    const fn = getExecutionPolicyPorts().lookupProjectIdByPath;
    if (typeof fn !== 'function') return null;
    return fn(projectDir);
  } catch {
    return null;
  }
}

export function resolveSenderActiveProjectScope(
  eventOrSenderId?: SenderEventOrId,
): SenderActiveProjectScope | undefined {
  const watchedDir = resolveSenderWatchedProjectDirSafe(eventOrSenderId);
  if (!watchedDir || !watchedDir.trim()) return undefined;
  const resolvedDir = path.resolve(watchedDir);
  if (isShowcasePathString(resolvedDir))
    return { watchedDir: resolvedDir, projectId: getShowcaseProjectIdConst(), isShowcase: true };
  return {
    watchedDir: resolvedDir,
    projectId: lookupProjectIdByPathSafe(resolvedDir),
    isShowcase: false,
  };
}

export function getActiveBoundProjectScopes(
  candidateSenderIds?: Iterable<number>,
): SenderActiveProjectScope[] {
  if (!getShowcaseSenderProjectResolver()) return [];
  const observed = getObservedSenderIds();
  const ids = new Set<number>(observed);
  if (candidateSenderIds) {
    for (const sid of candidateSenderIds)
      if (typeof sid === 'number' && Number.isSafeInteger(sid)) ids.add(sid);
  }
  const scopes: SenderActiveProjectScope[] = [];
  const seen = new Set<string>();
  let dbOpen = false;
  try {
    const isDbOpenFn = getExecutionPolicyPorts().isDbOpen;
    dbOpen = typeof isDbOpenFn === 'function' && isDbOpenFn();
  } catch {
    /* partial mock */
  }
  for (const sid of ids) {
    const watchedDir = resolveSenderWatchedProjectDirSafe(sid);
    if (!watchedDir || !watchedDir.trim()) {
      observed.delete(sid);
      continue;
    }
    const resolvedDir = path.resolve(watchedDir);
    const key = normalizePathForShowcaseCompare(resolvedDir);
    if (seen.has(key)) continue;
    seen.add(key);
    const isShowcase = isShowcasePathString(resolvedDir);
    scopes.push({
      watchedDir: resolvedDir,
      projectId: isShowcase
        ? getShowcaseProjectIdConst()
        : dbOpen
          ? lookupProjectIdByPathSafe(resolvedDir)
          : null,
      isShowcase,
    });
  }
  return scopes;
}

export function assertSenderBoundToProject(
  eventOrSenderId: SenderEventOrId,
  target: AssertSenderProjectBindingTarget,
): SenderActiveProjectScope | undefined {
  const active = resolveSenderActiveProjectScope(eventOrSenderId);
  if (!active) return undefined;
  const label = target.channel ?? 'ipc';
  if (
    typeof target.projectDir === 'string' &&
    target.projectDir.trim().length > 0 &&
    SENDER_PROJECT_BOOTSTRAP_ALLOWLIST_CHANNELS.has(label) &&
    (!active.isShowcase || label === 'project:load-meta' || label === 'project:path-exists') &&
    hasSenderProjectBootstrapGrant(eventOrSenderId, target.projectDir)
  ) {
    return active;
  }
  if (typeof target.projectId === 'string' && target.projectId.trim().length > 0) {
    if (!active.projectId || active.projectId !== target.projectId.trim())
      throw new Error(`${label}: cross-project access denied`);
  }
  if (
    typeof target.projectDir === 'string' &&
    target.projectDir.trim().length > 0 &&
    normalizePathForShowcaseCompare(target.projectDir) !==
      normalizePathForShowcaseCompare(active.watchedDir)
  ) {
    throw new Error(`${label}: cross-project access denied`);
  }
  return active;
}
