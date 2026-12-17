import { AsyncLocalStorage } from 'node:async_hooks';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import {
  doesEffectiveRatingTrackAllowAdult,
  hasExplicitR18Tag,
  resolveEffectiveRatingTrack,
  type ChapterTrackMetadata,
  type EffectiveRatingTrack,
  type EffectiveRatingTrackDecision,
  type SessionTrackScope,
} from '@closure/shared-contracts';
import { isDbOpen } from '../db/index';
import * as projectRepositoryMod from '../db/projectRepository';
import { normalizeScopePathForCompare } from '../platform/macosPath';
import { readCachedRawProjectYamlWithSha } from '../sync/projectDocumentCache';
import * as pathGuardMod from './pathGuard';
import {
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
} from './toolHandlers/restrictedBlockSanitizer';

/** `00000` 示范书统一只读/零计费执行策略总闸（命中抛 `ShowcaseSandboxReadonlyError`）。 */

export const SHOWCASE_SANDBOX_PROJECT_ID_CONST = '00000';

export const SHOWCASE_SANDBOX_SUBDIR = path.join('showcase-sandbox', 'magical-girl-rice-shower');

export const SHOWCASE_SANDBOX_READONLY_ERROR = 'showcase-sandbox-readonly';

export type ExecutionPolicyMode = 'normal' | 'showcase-readonly';

export interface ExecutionPolicy {
  readonly mode: ExecutionPolicyMode;
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly reason?: string;
}

export type ShowcaseOperationKind = 'write' | 'billing';

export class ShowcaseSandboxReadonlyError extends Error {
  readonly code = SHOWCASE_SANDBOX_READONLY_ERROR;
  readonly operation: ShowcaseOperationKind;
  readonly target?: string;

  constructor(operation: ShowcaseOperationKind = 'write', target?: string) {
    super(SHOWCASE_SANDBOX_READONLY_ERROR);
    this.name = 'ShowcaseSandboxReadonlyError';
    this.operation = operation;
    if (target) {
      this.target = target;
    }
  }
}

export function isShowcaseSandboxReadonlyError(err: unknown): err is ShowcaseSandboxReadonlyError {
  if (err instanceof ShowcaseSandboxReadonlyError) return true;
  if (err instanceof Error) {
    return (
      err.message === SHOWCASE_SANDBOX_READONLY_ERROR ||
      (err as { code?: unknown }).code === SHOWCASE_SANDBOX_READONLY_ERROR
    );
  }
  return false;
}

export interface ShowcaseTargetObject {
  projectId?: unknown;
  projectDir?: unknown;
  projectPath?: unknown;
  filePath?: unknown;
  targetPath?: unknown;
  dir?: unknown;
  watchedProjectDir?: unknown;
  event?: Pick<IpcMainInvokeEvent, 'sender'> | { sender?: { id?: number } } | null;
  senderId?: number | null;
}

export type ShowcaseTargetInput = string | ShowcaseTargetObject | null | undefined;

export type SenderProjectDirResolver = (senderId: number) => string | undefined;

let senderProjectDirResolver: SenderProjectDirResolver | null = null;
const observedSenderIds = new Set<number>();

export function registerShowcaseSenderProjectResolver(
  resolver: SenderProjectDirResolver | null,
): void {
  senderProjectDirResolver = resolver;
  if (!resolver) observedSenderIds.clear();
}

function getShowcaseProjectIdConst(): string {
  try {
    const exported = (projectRepositoryMod as { SHOWCASE_SANDBOX_PROJECT_ID?: unknown })
      .SHOWCASE_SANDBOX_PROJECT_ID;
    if (typeof exported === 'string' && exported.trim().length > 0) return exported;
  } catch {
    /* Partial mock in unit tests */
  }
  return SHOWCASE_SANDBOX_PROJECT_ID_CONST;
}

function getEphemeralShowcasePathSafe(): string | null {
  try {
    const getter = (
      projectRepositoryMod as { getEphemeralShowcaseProject?: () => { path?: string } | undefined }
    ).getEphemeralShowcaseProject;
    if (typeof getter !== 'function') return null;
    const p = getter()?.path;
    return typeof p === 'string' && p.trim().length > 0 ? p : null;
  } catch {
    return null;
  }
}

function canonicalizeExistingRealpath(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real =
        typeof realpathSync.native === 'function'
          ? realpathSync.native(current)
          : realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(target);
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function normalizePathForShowcaseCompare(candidate: string): string {
  const normalized = canonicalizeExistingRealpath(candidate).replace(/\\/g, '/');
  return process.platform !== 'linux' ? normalized.toLowerCase() : normalized;
}

function isShowcasePathString(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (trimmed === getShowcaseProjectIdConst()) return true;

  const normalized = normalizePathForShowcaseCompare(trimmed);
  const ephemeralPath = getEphemeralShowcasePathSafe();
  if (ephemeralPath) {
    const normalizedEphemeral = normalizePathForShowcaseCompare(ephemeralPath);
    if (normalized === normalizedEphemeral || normalized.startsWith(`${normalizedEphemeral}/`)) {
      return true;
    }
  }

  const rawSubdir = SHOWCASE_SANDBOX_SUBDIR.replace(/\\/g, '/');
  const normalizedSubdir = process.platform !== 'linux' ? rawSubdir.toLowerCase() : rawSubdir;
  if (
    normalized === normalizedSubdir ||
    normalized.endsWith(`/${normalizedSubdir}`) ||
    normalized.includes(`/${normalizedSubdir}/`)
  ) {
    return true;
  }

  return false;
}

function resolveSenderProjectDirFromInput(input: ShowcaseTargetObject): string | undefined {
  if (typeof input.watchedProjectDir === 'string' && input.watchedProjectDir.trim().length > 0) {
    return input.watchedProjectDir;
  }
  const sid =
    typeof input.senderId === 'number' && Number.isSafeInteger(input.senderId)
      ? input.senderId
      : typeof input.event?.sender?.id === 'number' && Number.isSafeInteger(input.event.sender.id)
        ? input.event.sender.id
        : undefined;
  if (sid === undefined || !senderProjectDirResolver) return undefined;
  observedSenderIds.add(sid);
  try {
    return senderProjectDirResolver(sid);
  } catch {
    return undefined;
  }
}

/** Fail-closed check identifying whether an IPC request or filesystem target is the `00000` sandbox. */
export function isShowcaseSandboxTarget(input: ShowcaseTargetInput): boolean {
  if (!input) return false;
  if (typeof input === 'string') {
    return isShowcasePathString(input);
  }

  const showcaseId = getShowcaseProjectIdConst();
  if (typeof input.projectId === 'string' && input.projectId.trim() === showcaseId) {
    return true;
  }

  const explicitPathCandidates = [
    input.projectDir,
    input.projectPath,
    input.filePath,
    input.targetPath,
    input.dir,
  ];

  for (const candidate of explicitPathCandidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (isShowcasePathString(candidate)) {
      return true;
    }
  }

  // Round 13 (Macro P1-2): 一旦发送方窗口当前绑定在 `00000` 示范沙盒，所有受
  // `deny-showcase-write` / `deny-showcase-billing` 约束的调用一律拒绝，严禁通过
  // 入参携带其他项目的 `projectId` / `projectDir` 穿透 `00000` 总闸。
  const watchedDir = resolveSenderProjectDirFromInput(input);
  if (watchedDir && isShowcasePathString(watchedDir)) {
    return true;
  }

  return false;
}

export function resolveExecutionPolicy(input?: ShowcaseTargetInput): ExecutionPolicy {
  if (isShowcaseSandboxTarget(input)) {
    const watchedDir =
      typeof input === 'object' && input ? resolveSenderProjectDirFromInput(input) : undefined;
    const projectPath =
      typeof input === 'string'
        ? input
        : watchedDir && isShowcasePathString(watchedDir)
          ? watchedDir
          : typeof input?.projectPath === 'string'
            ? input.projectPath
            : typeof input?.projectDir === 'string'
              ? input.projectDir
              : (getEphemeralShowcasePathSafe() ?? undefined);
    return Object.freeze({
      mode: 'showcase-readonly',
      projectId: getShowcaseProjectIdConst(),
      ...(projectPath ? { projectPath } : {}),
      reason: SHOWCASE_SANDBOX_READONLY_ERROR,
    });
  }
  const obj = typeof input === 'object' && input ? input : undefined;
  const projectPath =
    typeof obj?.projectPath === 'string'
      ? obj.projectPath
      : typeof obj?.projectDir === 'string'
        ? obj.projectDir
        : undefined;
  return Object.freeze({
    mode: 'normal',
    ...(typeof obj?.projectId === 'string' ? { projectId: obj.projectId } : {}),
    ...(projectPath ? { projectPath } : {}),
  });
}

function summarizeTarget(input: ShowcaseTargetInput): string | undefined {
  if (!input) return undefined;
  if (typeof input === 'string') return input;
  for (const v of [
    input.projectId,
    input.projectDir,
    input.projectPath,
    input.filePath,
    input.targetPath,
    input.dir,
  ]) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return resolveSenderProjectDirFromInput(input);
}

/** 写盘 / Git / 元数据 / 索引持久化统一门禁。 */
export function assertNotShowcaseSandboxWrite(targetOrInput: ShowcaseTargetInput): void {
  if (isShowcaseSandboxTarget(targetOrInput))
    throw new ShowcaseSandboxReadonlyError('write', summarizeTarget(targetOrInput));
}

/** 外部计费 / LLM / 生图 / 向量 / 重排 / 写章链 / 拆书 / 蒸馏 / 研究任务统一门禁。 */
export function assertNotShowcaseSandboxBilling(targetOrInput: ShowcaseTargetInput): void {
  if (isShowcaseSandboxTarget(targetOrInput))
    throw new ShowcaseSandboxReadonlyError('billing', summarizeTarget(targetOrInput));
}

const showcasePathGuardCallback = (resolvedPath: string): void => {
  assertNotShowcaseSandboxWrite(resolvedPath);
};
let pathGuardDisposer: (() => void) | null = null;

/** 将 `00000` 只读策略钩子幂等挂载至 `pathGuard.registerShowcaseWriteGuard`。 */
export function installShowcasePathWriteGuard(): () => void {
  const register = (
    pathGuardMod as {
      registerShowcaseWriteGuard?: (fn: (resolvedPath: string) => void) => () => void;
    }
  ).registerShowcaseWriteGuard;
  if (typeof register !== 'function') return () => {};
  pathGuardDisposer = register(showcasePathGuardCallback);
  return () => {
    pathGuardDisposer?.();
    pathGuardDisposer = null;
  };
}

try {
  installShowcasePathWriteGuard();
} catch {
  /* Partial mock in unit tests */
}

// ── 主进程单源 EffectiveRatingTrack 权威解析器（Wave A1 · 根治 M-P0-06 路径 A & D）──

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
  if (sid !== undefined) observedSenderIds.add(sid);
  return sid;
}

function pruneExpiredBootstrapGrants(grants: Map<string, number>, now: number): void {
  for (const [k, exp] of grants) {
    if (exp <= now) grants.delete(k);
  }
}

const bootstrapGrantKey = (dir: string) =>
  normalizeScopePathForCompare(canonicalizeExistingRealpath(dir));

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
  const key = bootstrapGrantKey(projectDir);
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
  if (grants.size === 0) senderProjectBootstrapGrants.delete(sid);
  return grants.has(bootstrapGrantKey(projectDir));
}

export function clearSenderProjectBootstrapGrants(eventOrSenderId?: SenderEventOrId): void {
  if (eventOrSenderId === undefined || eventOrSenderId === null) {
    senderProjectBootstrapGrants.clear();
    observedSenderIds.clear();
    return;
  }
  const sid = peekSenderId(eventOrSenderId);
  if (sid !== undefined) {
    senderProjectBootstrapGrants.delete(sid);
    observedSenderIds.delete(sid);
  }
}

export function resolveSenderWatchedProjectDirSafe(
  eventOrSenderId?: SenderEventOrId,
): string | undefined {
  const sid = extractSenderId(eventOrSenderId);
  if (sid === undefined || !senderProjectDirResolver) return undefined;
  try {
    return senderProjectDirResolver(sid);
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
  type RepoLike = {
    getProject?: (fp: string) => { projectId?: string; deletedAt?: string } | undefined;
    listProjects?: () => Array<{
      projectId?: string;
      path?: string;
      localFingerprint?: string;
      deletedAt?: string;
    }>;
  };
  const repo = projectRepositoryMod as RepoLike;
  for (const candidate of [projectDir, canonicalizeExistingRealpath(projectDir)]) {
    try {
      if (typeof repo.getProject !== 'function') break;
      const rec = repo.getProject(candidate);
      if (rec && !rec.deletedAt && typeof rec.projectId === 'string' && rec.projectId.trim())
        return rec.projectId.trim();
    } catch {
      /* ignore */
    }
  }
  try {
    if (typeof repo.listProjects === 'function') {
      const targetKey = normalizePathForShowcaseCompare(projectDir);
      for (const item of repo.listProjects()) {
        const itemPath = item.path ?? item.localFingerprint;
        if (
          !item.deletedAt &&
          typeof item.projectId === 'string' &&
          item.projectId.trim() &&
          itemPath &&
          normalizePathForShowcaseCompare(itemPath) === targetKey
        )
          return item.projectId.trim();
      }
    }
  } catch {
    /* ignore */
  }
  return null;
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
  if (!senderProjectDirResolver) return [];
  const ids = new Set<number>(observedSenderIds);
  if (candidateSenderIds) {
    for (const sid of candidateSenderIds)
      if (typeof sid === 'number' && Number.isSafeInteger(sid)) ids.add(sid);
  }
  const scopes: SenderActiveProjectScope[] = [];
  const seen = new Set<string>();
  let dbOpen = false;
  try {
    dbOpen = typeof isDbOpen === 'function' && isDbOpen();
  } catch {
    /* partial mock */
  }
  for (const sid of ids) {
    const watchedDir = resolveSenderWatchedProjectDirSafe(sid);
    if (!watchedDir || !watchedDir.trim()) {
      observedSenderIds.delete(sid);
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

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const ADULT_TRACK_MARKERS = new Set([
  'adult_only',
  'dual_adult',
  'dual_track_adult',
  'adult_native_r18',
  'r18',
  'adult',
  'nsfw',
  '18+',
  'internal_unlocked',
]);
const FRONTMATTER_HEAD_BYTES = 16_384;
const isTruthyFlag = (v: unknown): boolean =>
  v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
const pickTrimmedStr = (...vals: unknown[]): string | undefined => {
  for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim();
  return undefined;
};
const isInsideProjectDir = (base: string, target: string): boolean => {
  const rel = path.relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
function isAdultRatingValue(val: unknown): boolean {
  if (typeof val === 'string')
    return ADULT_TRACK_MARKERS.has(val.trim().toLowerCase()) || hasExplicitR18Tag(undefined, val);
  const rec = asPlainRecord(val);
  if (!rec) return false;
  const sex = typeof rec.sex === 'string' ? rec.sex.trim().toLowerCase() : '';
  return isTruthyFlag(rec.r18) || sex === 's3' || sex === 's4' || isAdultRatingValue(rec.rating);
}
function hasExplicitAdultRecordSignal(rec: Record<string, unknown>): boolean {
  if (
    isTruthyFlag(rec.adult_only) ||
    isTruthyFlag(rec.adultOnly) ||
    isTruthyFlag(rec.r18) ||
    isTruthyFlag(rec.explicitAdult) ||
    isTruthyFlag(rec.explicit_adult)
  )
    return true;
  if (pickTrimmedStr(rec.rating_scope, rec.ratingScope)?.toLowerCase() === 'adult_only')
    return true;
  const track = pickTrimmedStr(rec.track, rec.rating_track, rec.ratingTrack)?.toLowerCase();
  return (
    Boolean(track && ADULT_TRACK_MARKERS.has(track)) ||
    isAdultRatingValue(rec.content_rating) ||
    isAdultRatingValue(rec.contentRating)
  );
}
function readFrontmatterInfo(
  projectDir: string,
  relFile: string,
): { fm: Record<string, unknown>; rawAdult: boolean } {
  const resolvedBase = path.resolve(projectDir);
  const filePath = path.resolve(resolvedBase, relFile);
  if (!isInsideProjectDir(resolvedBase, filePath) || !existsSync(filePath))
    return { fm: {}, rawAdult: false };
  let fd: number | undefined;
  try {
    const realBase = canonicalizeExistingRealpath(resolvedBase);
    const realTarget = canonicalizeExistingRealpath(filePath);
    if (!isInsideProjectDir(realBase, realTarget)) return { fm: {}, rawAdult: false };
    fd = openSync(realTarget, 'r');
    const buf = Buffer.allocUnsafe(FRONTMATTER_HEAD_BYTES);
    const n = readSync(fd, buf, 0, FRONTMATTER_HEAD_BYTES, 0);
    if (n <= 0) return { fm: {}, rawAdult: false };
    const raw = buf.subarray(0, n).toString('utf-8');
    if (!raw.startsWith('---') && !raw.startsWith('\uFEFF---')) return { fm: {}, rawAdult: false };
    const rawAdult = hasRestrictedFrontmatterDocument(raw, {
      stripAuthorOnly: false,
      stripAdultOnly: true,
    });
    const match = raw.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
    let fm: Record<string, unknown> = {};
    if (match) {
      try {
        fm = asPlainRecord(yaml.parse(match[1] ?? '')) ?? {};
      } catch {
        /* fallback to rawAdult */
      }
    }
    return { fm, rawAdult };
  } catch {
    return { fm: {}, rawAdult: false };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function readProjectYamlRecord(projectDir: string): Record<string, unknown> | undefined {
  const cached = readCachedRawProjectYamlWithSha(projectDir, { populateOnMiss: true });
  if (cached) return cached.doc as Record<string, unknown>;
  const p = path.resolve(projectDir, 'project.yaml');
  if (!existsSync(p)) return undefined;
  try {
    return asPlainRecord(yaml.parse(readFileSync(p, 'utf-8').replace(/^\uFEFF/, '')));
  } catch {
    return undefined;
  }
}

export function readWritingRulesBookProfile(projectDir: string): string | undefined {
  const candidates = [
    path.resolve(projectDir, 'settings', 'writing-rules.json'),
    path.resolve(projectDir, '.closure', 'writing-rules.json'),
    path.resolve(projectDir, '.orison', 'writing-rules.json'),
  ];
  for (const rulesPath of candidates) {
    if (!existsSync(rulesPath)) continue;
    try {
      const parsed = asPlainRecord(JSON.parse(readFileSync(rulesPath, 'utf-8')));
      const profile = parsed?.bookDistributionProfile;
      if (typeof profile === 'string' && profile.trim().length > 0) {
        return profile.trim();
      }
    } catch {}
  }
  return undefined;
}

function readChapterOverridesRecord(projectDir: string): Record<string, Record<string, unknown>> {
  const candidates = [
    path.resolve(projectDir, 'settings', 'chapter-rule-overrides.json'),
    path.resolve(projectDir, '.closure', 'chapter-rule-overrides.json'),
    path.resolve(projectDir, '.orison', 'chapter-rule-overrides.json'),
  ];
  for (const overridesPath of candidates) {
    if (!existsSync(overridesPath)) continue;
    try {
      const parsed = asPlainRecord(JSON.parse(readFileSync(overridesPath, 'utf-8')));
      if (!parsed) continue;
      const container = asPlainRecord(parsed.overrides) ?? parsed;
      const out: Record<string, Record<string, unknown>> = {};
      for (const [key, val] of Object.entries(container)) {
        const rec = asPlainRecord(val);
        if (rec) out[key] = rec;
      }
      return out;
    } catch {
      // try next candidate
    }
  }
  return {};
}

function extractDistributionFromOverride(overrideRec: Record<string, unknown> | undefined): {
  distributionMode?: string;
  canonMemoryPolicy?: string;
} {
  if (!overrideRec) return {};
  const dist = asPlainRecord(overrideRec.distributionPolicy) ?? overrideRec;
  const distributionMode = pickTrimmedStr(dist.distributionMode, dist.distribution_mode);
  const canonMemoryPolicy = pickTrimmedStr(dist.canonMemoryPolicy, dist.canon_memory_policy);
  return {
    ...(distributionMode ? { distributionMode } : {}),
    ...(canonMemoryPolicy ? { canonMemoryPolicy } : {}),
  };
}

function chapterContentFileStem(ch: Record<string, unknown>): string | undefined {
  const firstSec = asPlainRecord((Array.isArray(ch.sections) ? ch.sections : [])[0]);
  const rel = pickTrimmedStr(firstSec?.content_file, firstSec?.contentFile);
  return rel ? path.posix.basename(rel.replace(/\\/g, '/')).replace(/\.md$/i, '') : undefined;
}

/** 构建单章双轨元数据（合并 `chapter-rule-overrides.json` > `project.yaml` 与磁盘 frontmatter 并集，兼容 BOM）。 */
function computeChapterTrackMetadata(
  projectDir: string,
  chId: string,
  ch: Record<string, unknown>,
  overrides: Record<string, unknown>,
  explicitRelFile?: string,
): ChapterTrackMetadata {
  const override = extractDistributionFromOverride(asPlainRecord(overrides[chId]));
  const firstSec = asPlainRecord((Array.isArray(ch.sections) ? ch.sections : [])[0]);
  const relFile =
    explicitRelFile ??
    pickTrimmedStr(firstSec?.content_file, firstSec?.contentFile) ??
    `chapters/${chId}.md`;
  const { fm, rawAdult } = readFrontmatterInfo(projectDir, relFile);
  const distributionMode =
    override.distributionMode ??
    pickTrimmedStr(
      ch.distribution_mode,
      ch.distributionMode,
      fm.distribution_mode,
      fm.distributionMode,
    );
  const canonMemoryPolicy =
    override.canonMemoryPolicy ??
    pickTrimmedStr(
      ch.canon_memory_policy,
      ch.canonMemoryPolicy,
      fm.canon_memory_policy,
      fm.canonMemoryPolicy,
    );
  const tags = [
    ...(Array.isArray(ch.tags) ? ch.tags : []),
    ...(Array.isArray(fm.tags) ? fm.tags : []),
  ].filter((t): t is string => typeof t === 'string');
  const explicitAdult =
    hasExplicitAdultRecordSignal(ch) ||
    hasExplicitAdultRecordSignal(fm) ||
    hasExplicitR18Tag(tags) ||
    tags.some((t) => ADULT_TRACK_MARKERS.has(t.trim().toLowerCase())) ||
    rawAdult ||
    isRestrictedAdultRelativePath(relFile);
  return {
    ...(distributionMode ? { distributionMode } : {}),
    ...(canonMemoryPolicy ? { canonMemoryPolicy } : {}),
    explicitAdult,
    ratingScope:
      distributionMode === 'internal_unlocked' ||
      canonMemoryPolicy === 'isolated_if_branch' ||
      canonMemoryPolicy === 'facts_only_sanitized' ||
      explicitAdult
        ? 'adult_only'
        : 'general',
  };
}
/** 读取单章轨道元数据（O(1) 章节文件读盘；未登记章仍读磁盘 frontmatter，绝不静默返 undefined）。 */
export function readProjectChapterTrackMetadata(
  projectDir: string,
  chapterId: string,
): ChapterTrackMetadata | undefined {
  const targetId = chapterId.trim().replace(/\.md$/i, '');
  if (!projectDir || !projectDir.trim() || !targetId) return undefined;
  const overrides = readChapterOverridesRecord(projectDir);
  const doc = readProjectYamlRecord(projectDir);
  const rawChapters = Array.isArray(asPlainRecord(doc?.novel)?.chapters)
    ? (asPlainRecord(doc?.novel)!.chapters as unknown[])
    : [];
  for (const rawCh of rawChapters) {
    const ch = asPlainRecord(rawCh);
    if (!ch || typeof ch.id !== 'string') continue;
    const chId = ch.id.trim();
    if (chId === targetId || chapterContentFileStem(ch) === targetId)
      return computeChapterTrackMetadata(projectDir, chId, ch, overrides);
  }
  const override = extractDistributionFromOverride(overrides[targetId]);
  const safeDiskId = !/[\\/]|\.\.|\0/.test(targetId);
  const hasDiskFile =
    safeDiskId && existsSync(path.resolve(projectDir, 'chapters', `${targetId}.md`));
  return hasDiskFile || override.distributionMode || override.canonMemoryPolicy
    ? computeChapterTrackMetadata(projectDir, targetId, {}, overrides)
    : undefined;
}
export function buildProjectChapterTrackMap(projectDir: string): Map<string, ChapterTrackMetadata> {
  const result = new Map<string, ChapterTrackMetadata>();
  if (!projectDir || !projectDir.trim()) return result;
  const overrides = readChapterOverridesRecord(projectDir);
  const doc = readProjectYamlRecord(projectDir);
  const rawChapters = Array.isArray(asPlainRecord(doc?.novel)?.chapters)
    ? (asPlainRecord(doc?.novel)!.chapters as unknown[])
    : [];
  for (const rawCh of rawChapters) {
    const ch = asPlainRecord(rawCh);
    if (!ch || typeof ch.id !== 'string' || !ch.id.trim()) continue;
    const chId = ch.id.trim();
    const meta = computeChapterTrackMetadata(projectDir, chId, ch, overrides);
    result.set(chId, meta);
    const stem = chapterContentFileStem(ch);
    if (stem && stem !== chId && !result.has(stem)) result.set(stem, meta);
  }
  for (const [key, rec] of Object.entries(overrides)) {
    if (result.has(key)) continue;
    const override = extractDistributionFromOverride(rec);
    if (override.distributionMode || override.canonMemoryPolicy)
      result.set(key, computeChapterTrackMetadata(projectDir, key, {}, overrides));
  }
  const chaptersDir = path.resolve(projectDir, 'chapters');
  const walkChapters = (dir: string, prefix: string, depth: number): void => {
    if (depth > 4 || !existsSync(dir)) return;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const relSub = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walkChapters(path.join(dir, entry.name), relSub, depth + 1);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const relStem = relSub.slice(0, -3);
        const baseStem = entry.name.slice(0, -3);
        const meta = computeChapterTrackMetadata(
          projectDir,
          relStem,
          {},
          overrides,
          `chapters/${relSub}`,
        );
        if (relStem && !result.has(relStem)) result.set(relStem, meta);
        if (baseStem && baseStem !== relStem && !result.has(baseStem)) result.set(baseStem, meta);
      }
    } catch {
      /* ignore unreadable chapters dir */
    }
  };
  walkChapters(chaptersDir, '', 0);
  return result;
}

export interface ResolveMainProjectRatingTrackOptions {
  targetChapterId?: string | null;
  targetEpisodeId?: string | null;
  sessionTrackScope?: SessionTrackScope | null;
  readContext?: unknown;
  globalExplicitAllowAdult?: boolean;
}

const shadowRatingTrackClampStorage = new AsyncLocalStorage<EffectiveRatingTrack>();
/** 在影子分支工具作用域内单调收紧 `resolveProjectEffectiveRatingTrack`（永不提权）。 */
export function runWithShadowRatingTrackClamp<T>(track: EffectiveRatingTrack, fn: () => T): T {
  return shadowRatingTrackClampStorage.run(track, fn);
}
function applyShadowRatingTrackClamp(
  decision: EffectiveRatingTrackDecision,
  resolvedDir?: string,
): EffectiveRatingTrackDecision {
  const als = shadowRatingTrackClampStorage.getStore();
  let reg: EffectiveRatingTrack | undefined;
  if (resolvedDir) {
    const fn = (globalThis as Record<symbol, unknown>)[
      Symbol.for('closure.shadowWorkspaceLockResolver')
    ] as ((d: string) => { effectiveRatingTrack?: EffectiveRatingTrack } | null) | undefined;
    if (typeof fn === 'function') {
      try {
        reg = fn(resolvedDir)?.effectiveRatingTrack;
      } catch {
        /* fail-closed */
      }
    }
  }
  const clamp =
    als && !doesEffectiveRatingTrackAllowAdult(als)
      ? als
      : reg && !doesEffectiveRatingTrackAllowAdult(reg)
        ? reg
        : (als ?? reg);
  if (!clamp || doesEffectiveRatingTrackAllowAdult(clamp) || !decision.allowAdult) return decision;
  return {
    track: clamp,
    allowAdult: false,
    ratingScope: 'general',
    source: 'fail_closed',
    reason: 'shadow-branch-rating-track-clamped',
  };
}

/** 主进程单源计算项目/目标章权威 `EffectiveRatingTrack`（严禁采信渲染进程自报权限）。 */
export function resolveProjectEffectiveRatingTrack(
  projectDir?: string | null,
  options?: ResolveMainProjectRatingTrackOptions,
): EffectiveRatingTrackDecision {
  if (!projectDir || !projectDir.trim())
    return applyShadowRatingTrackClamp(
      resolveEffectiveRatingTrack({
        inProjectContext: false,
        globalExplicitAllowAdult: options?.globalExplicitAllowAdult === true,
      }),
    );

  const resolvedDir = path.resolve(projectDir);
  if (isShowcaseSandboxTarget({ projectDir: resolvedDir }))
    return {
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
      source: 'fail_closed',
      reason: 'showcase-sandbox-all-ages',
    };
  let bookDistributionProfile = readWritingRulesBookProfile(resolvedDir);
  const doc = readProjectYamlRecord(resolvedDir);
  const meta = asPlainRecord(doc?.meta);
  const brief = asPlainRecord(doc?.creative_brief);

  // 若 writing-rules.json 缺席，检查 creative_brief 中的明确双轨/成人轨声明
  if (!bookDistributionProfile && brief) {
    const briefRating = [
      brief.bookDistributionProfile,
      brief.book_distribution_profile,
      brief.content_rating,
      brief.contentMode,
      brief.content_mode,
      brief.track,
    ]
      .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
      ?.trim()
      .toLowerCase();
    if (briefRating === 'dual_track_hybrid') {
      bookDistributionProfile = 'dual_track_hybrid';
    } else if (
      briefRating === 'adult_native_r18' ||
      briefRating === 'adult_only' ||
      briefRating === 'adult' ||
      briefRating === 'r18' ||
      briefRating === 'dual_adult'
    ) {
      bookDistributionProfile = 'adult_native_r18';
    } else if (briefRating === 'public_serialized' || briefRating === 'all_ages') {
      bookDistributionProfile = 'public_serialized';
    }
  }

  // 解析目标章 ID / episodeId（优先显式参数，其次 readContext）
  const rcObj = asPlainRecord(options?.readContext);
  const rcTarget = asPlainRecord(rcObj?.target);
  const rcH = asPlainRecord(rcObj?.h);
  const rcOrder = asPlainRecord(rcObj?.presentationOrder);
  const orderedIds = Array.isArray(rcOrder?.orderedEpisodeIds)
    ? rcOrder.orderedEpisodeIds.filter((v): v is string => typeof v === 'string')
    : [];
  const readStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
  const readChapterIdStr = (v: unknown): string | undefined => {
    const normalized = readStr(v)?.replace(/\.md$/i, '').trim();
    return normalized && normalized.length > 0 ? normalized : undefined;
  };

  let targetChapterId =
    readChapterIdStr(options?.targetChapterId) ??
    readChapterIdStr(rcTarget?.chapterId) ??
    readChapterIdStr(rcObj?.targetChapterId) ??
    readChapterIdStr(rcObj?.chapterId);
  let targetEpisodeId =
    readStr(options?.targetEpisodeId) ??
    readStr(rcTarget?.episodeId) ??
    readStr(rcObj?.targetEpisodeId) ??
    readStr(rcObj?.episodeId);

  if (
    !targetEpisodeId &&
    rcH?.kind === 'chapter-bounded' &&
    typeof rcH.targetOrdinal === 'number'
  ) {
    const ep = orderedIds[rcH.targetOrdinal];
    if (ep) targetEpisodeId = ep;
  }

  const chapterMap = buildProjectChapterTrackMap(resolvedDir);
  if (!targetChapterId && targetEpisodeId && doc) {
    const novel = asPlainRecord(doc.novel);
    const rawChapters = Array.isArray(novel?.chapters) ? novel.chapters : [];
    const episodes = Array.isArray(doc.episode_outlines) ? doc.episode_outlines : [];
    // 先找 episodeRefs 显式匹配
    for (const rawCh of rawChapters) {
      const ch = asPlainRecord(rawCh);
      if (
        ch &&
        typeof ch.id === 'string' &&
        Array.isArray(ch.episodeRefs) &&
        ch.episodeRefs.includes(targetEpisodeId)
      ) {
        targetChapterId = ch.id.trim();
        break;
      }
    }
    // 再按 sort_order === episode.index 映射
    if (!targetChapterId) {
      const epRec = episodes
        .map((e) => asPlainRecord(e))
        .find((e) => e && e.id === targetEpisodeId);
      const epIdx = typeof epRec?.index === 'number' ? epRec.index : undefined;
      if (epIdx !== undefined) {
        const chRec = rawChapters
          .map((c) => asPlainRecord(c))
          .find((c) => c && c.sort_order === epIdx);
        if (chRec && typeof chRec.id === 'string') {
          targetChapterId = chRec.id.trim();
        }
      }
    }
  }

  const normalizedTargetChapterId = targetChapterId?.trim().replace(/\.md$/i, '');
  const chapterMeta =
    (targetChapterId ? chapterMap.get(targetChapterId) : undefined) ??
    (normalizedTargetChapterId ? chapterMap.get(normalizedTargetChapterId) : undefined) ??
    (targetEpisodeId ? chapterMap.get(targetEpisodeId) : undefined);

  // 仅当无明确 bookDistributionProfile 时的历史项目兼容回落
  let legacyBookAllowAdult = false;
  if (!bookDistributionProfile) {
    const metaCr = asPlainRecord(meta?.content_rating);
    const metaTags = Array.isArray(meta?.tags)
      ? meta.tags.filter((t): t is string => typeof t === 'string')
      : undefined;
    if (
      meta?.content_rating === 'r18' ||
      metaCr?.r18 === true ||
      metaCr?.rating === 'r18' ||
      metaCr?.sex === 'S3' ||
      metaCr?.sex === 'S4' ||
      hasExplicitR18Tag(
        metaTags,
        typeof meta?.content_rating === 'string' ? meta.content_rating : undefined,
      ) ||
      brief?.allowAdult === true ||
      brief?.adult_mode === true
    ) {
      legacyBookAllowAdult = true;
    }
  }

  return applyShadowRatingTrackClamp(
    resolveEffectiveRatingTrack({
      bookDistributionProfile,
      chapterDistributionMode: chapterMeta?.distributionMode,
      sessionTrackScope: options?.sessionTrackScope,
      chapterCanonMemoryPolicy: chapterMeta?.canonMemoryPolicy,
      legacyBookAllowAdult,
      inProjectContext: true,
    }),
    resolvedDir,
  );
}
