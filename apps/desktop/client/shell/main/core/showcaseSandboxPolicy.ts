import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { getExecutionPolicyPorts } from './executionPolicyPorts';
import { registerShowcaseWriteGuard } from './pathGuard';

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
    if (target) this.target = target;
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

export function getShowcaseSenderProjectResolver(): SenderProjectDirResolver | null {
  return senderProjectDirResolver;
}

export function getObservedSenderIds(): Set<number> {
  return observedSenderIds;
}

export function getShowcaseProjectIdConst(): string {
  const id = getExecutionPolicyPorts().showcaseProjectId;
  return typeof id === 'string' && id.trim().length > 0 ? id : SHOWCASE_SANDBOX_PROJECT_ID_CONST;
}

function getEphemeralShowcasePathSafe(): string | null {
  try {
    const getter = getExecutionPolicyPorts().getEphemeralShowcasePath;
    if (typeof getter !== 'function') return null;
    const p = getter();
    return typeof p === 'string' && p.trim().length > 0 ? p : null;
  } catch {
    return null;
  }
}

export function canonicalizeExistingRealpath(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real =
        typeof realpathSync.native === 'function'
          ? realpathSync.native(current) // sync-fs-allow: moved-security-guard
          : realpathSync(current); // sync-fs-allow: moved-security-guard
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function normalizePathForShowcaseCompare(candidate: string): string {
  const normalized = canonicalizeExistingRealpath(candidate).replace(/\\/g, '/');
  return process.platform !== 'linux' ? normalized.toLowerCase() : normalized;
}

export function isShowcasePathString(candidate: string): boolean {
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
  return (
    normalized === normalizedSubdir ||
    normalized.endsWith(`/${normalizedSubdir}`) ||
    normalized.includes(`/${normalizedSubdir}/`)
  );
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
  if (typeof input === 'string') return isShowcasePathString(input);

  const showcaseId = getShowcaseProjectIdConst();
  if (typeof input.projectId === 'string' && input.projectId.trim() === showcaseId) return true;

  for (const candidate of [
    input.projectDir,
    input.projectPath,
    input.filePath,
    input.targetPath,
    input.dir,
  ]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (isShowcasePathString(candidate)) return true;
  }

  const watchedDir = resolveSenderProjectDirFromInput(input);
  return Boolean(watchedDir && isShowcasePathString(watchedDir));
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

export function assertNotShowcaseSandboxWrite(targetOrInput: ShowcaseTargetInput): void {
  if (isShowcaseSandboxTarget(targetOrInput))
    throw new ShowcaseSandboxReadonlyError('write', summarizeTarget(targetOrInput));
}

export function assertNotShowcaseSandboxBilling(targetOrInput: ShowcaseTargetInput): void {
  if (isShowcaseSandboxTarget(targetOrInput))
    throw new ShowcaseSandboxReadonlyError('billing', summarizeTarget(targetOrInput));
}

const showcasePathGuardCallback = (resolvedPath: string): void => {
  assertNotShowcaseSandboxWrite(resolvedPath);
};
let pathGuardDisposer: (() => void) | null = null;

export function installShowcasePathWriteGuard(): () => void {
  if (typeof registerShowcaseWriteGuard !== 'function') return () => {};
  pathGuardDisposer = registerShowcaseWriteGuard(showcasePathGuardCallback);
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
