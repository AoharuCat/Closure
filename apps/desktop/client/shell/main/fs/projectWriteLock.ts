import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
/**
 * Per-project write serialization.
 *
 * Several IPC handlers and the field-sync bridge all do a read-modify-write on
 * the same `project.yaml` (load → mutate → save, bumping `meta.version`). Those
 * handlers contain `await` points, so two concurrent ones can both read the same
 * version, each mutate their own clone, and the later save clobbers the earlier
 * one (lost update + non-monotonic version).
 *
 * `withProjectLock` chains operations for a given project path so they run one
 * at a time, in submission order, across every caller that uses it.
 *
 * Key canonicalization (2026-10-06, MR-6 R5 seam): callers historically passed
 * mixed spellings of the same project dir — the raw input string (field:sync /
 * field:toggle-lock / closureChainIpc / tool handlers) vs `path.resolve(...)`
 * (settingMdIpc, authorApplicationLane). On Windows an absolute forward-slash
 * path resolves to a backslash spelling, so two spellings of the SAME input
 * string became two Map keys and the two lock chains never excluded each other
 * (leaf-a-lock fixture: lane apply settled `applied` while field-side lock was
 * still held). The key is now canonicalized HERE — `path.resolve` — so every
 * caller shares one chain per project dir regardless of slash form; no call
 * site changed. This only MERGES previously divergent keys (adds exclusion
 * where exclusion was broken); it cannot break any currently-correct
 * exclusion. Verified no synchronous same-project nesting exists among the 37
 * call sites (writers are plain local-bff functions; backupScheduler acquires
 * on an independent async chain; project-saved listeners are lock-free), so
 * merging keys introduces no re-entrant deadlock. process-local only — not an
 * OS/cross-process lock; case/8.3 variants still need registry-level identity
 * (R6/D5).
 */
import path from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { LEGACY_WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertWorkbenchWriteGuard } from '../runtime/piDurable/workbenchWriteGuard';
import type { NativeRestoreWriteOwner } from '../runtime/piDurable/nativeRestoreAuthorWrite';
import { assertNoPendingNativeRestore } from '../runtime/piDurable/nativeRestoreReceipt';
import { pendingClosurePiStorageOpen } from '../runtime/piDurable/storage';
import type { ShadowWorkspaceRegistration } from '../runtime/deepInquiry/branchShadowWorkspace';

type ShadowWorkspaceContextResolver = (projectDir: string) => ShadowWorkspaceRegistration | null;

export function registerShadowWorkspaceLockResolver(
  resolver: ShadowWorkspaceContextResolver | null,
): void {
  (globalThis as Record<symbol, unknown>)[Symbol.for('closure.shadowWorkspaceLockResolver')] =
    resolver;
}

async function resolveShadowWorkspaceForLock(
  projectDir: string,
): Promise<ShadowWorkspaceRegistration | null> {
  const registered = (globalThis as Record<symbol, unknown>)[
    Symbol.for('closure.shadowWorkspaceLockResolver')
  ] as ShadowWorkspaceContextResolver | null | undefined;
  if (typeof registered === 'function') {
    return registered(projectDir);
  }
  try {
    const mod = await import('../runtime/deepInquiry/branchShadowWorkspace');
    if (typeof mod.resolveShadowWorkspaceContext === 'function') {
      registerShadowWorkspaceLockResolver(mod.resolveShadowWorkspaceContext);
      return mod.resolveShadowWorkspaceContext(projectDir);
    }
  } catch {
    // Lightweight unit tests with partial electron mocks treat unknown dirs as non-shadow.
  }
  return null;
}

interface ProjectChain {
  tail?: Promise<unknown>;
  restoreOwner?: NativeRestoreWriteOwner;
  identityMaintenance?: object;
}
const chains = new Map<string, ProjectChain>();
interface HeldProjectLock {
  readonly key: string;
  active: boolean;
  readonly parent?: HeldProjectLock;
}
const heldLock = new AsyncLocalStorage<HeldProjectLock>();
const SLOW_LOCK_WARN_MS = 15_000;

export interface ProjectLockOptions {
  /**
   * Explicitly permit re-entering the lock when the current async call chain
   * already holds the same project lock. Defaults to `false` (fail-fast error
   * instead of silent permanent FIFO deadlock).
   */
  allowReentrant?: boolean;
}

/**
 * One canonical writer key, resolving `realpathSync.native` on the nearest
 * existing ancestor so symlinks, junctions, slash spellings, Windows casing,
 * and not-yet-created project directories all map to the exact same lock key.
 */
export function projectWriteKey(projectDir: string): string {
  const resolved = path.resolve(projectDir);
  let probe = resolved;
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync.native(probe);
      const combined = tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      return foldPathForDenyOrKey(combined);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) {
        return foldPathForDenyOrKey(resolved);
      }
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}
export function assertProjectRestoreAdmissionOpen(projectDir: string): void {
  if (chains.get(projectWriteKey(projectDir))?.identityMaintenance)
    throw new Error('project-identity-migration-in-progress');
  if (existsSync(path.join(projectDir, LEGACY_WORKSPACE_DIRECTORY_NAME)))
    throw new Error('project-identity-migration-required');
  if (chains.get(projectWriteKey(projectDir))?.restoreOwner)
    throw new Error('project-restore-in-progress');
  assertNoPendingNativeRestore(projectDir);
}
export function isProjectRestoreSealed(projectDir: string): boolean {
  return chains.get(projectWriteKey(projectDir))?.restoreOwner !== undefined;
}
export function isProjectLockHeld(projectDir: string): boolean {
  const key = projectWriteKey(projectDir);
  for (let token = heldLock.getStore(); token; token = token.parent)
    if (token.active && token.key === key) return true;
  return false;
}
export function assertProjectLockHeld(projectDir: string): void {
  if (!isProjectLockHeld(projectDir)) {
    throw new Error(`project-write-lock-not-held: ${projectWriteKey(projectDir)}`);
  }
}
function enqueue<T>(
  projectDir: string,
  op: () => Promise<T> | T,
  owner?: NativeRestoreWriteOwner,
  options?: ProjectLockOptions,
): Promise<T> {
  const key = projectWriteKey(projectDir);
  // AsyncLocalStorage re-entrancy detection: prevent silent permanent FIFO
  // self-deadlock when a call chain indirectly re-enters the same project lock.
  if (isProjectLockHeld(projectDir)) {
    if (options?.allowReentrant) {
      return Promise.resolve().then(() => op());
    }
    return Promise.reject(new Error(`project-write-lock-reentrant-deadlock: ${key}`));
  }
  const entry = chains.get(key) ?? {};
  if (entry.identityMaintenance)
    return Promise.reject(new Error('project-identity-migration-in-progress'));
  if (!owner && existsSync(path.join(projectDir, LEGACY_WORKSPACE_DIRECTORY_NAME)))
    return Promise.reject(new Error('project-identity-migration-required'));
  if (owner ? entry.restoreOwner !== owner : entry.restoreOwner !== undefined)
    return Promise.reject(new Error('project-restore-in-progress'));
  const opening = owner
    ? undefined
    : pendingClosurePiStorageOpen(
        path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      );
  if (!owner && !opening) {
    try {
      assertNoPendingNativeRestore(projectDir);
    } catch (err) {
      return Promise.reject(err);
    }
  }
  chains.set(key, entry);
  const execute = () => {
    // Ordinary callbacks reached this FIFO before the synchronous seal. New enqueue is refused above.
    if (owner && entry.restoreOwner !== owner) throw new Error('project-restore-in-progress');
    const token: HeldProjectLock = { key, active: true, parent: heldLock.getStore() };
    return heldLock.run(token, async () => {
      const slowWarnTimer = setTimeout(() => {
        console.warn('[projectWriteLock] slow project lock held >15s', key);
      }, SLOW_LOCK_WARN_MS);
      slowWarnTimer.unref?.();
      try {
        if (owner) owner.assertDrained();
        else {
          const shadowCtx = await resolveShadowWorkspaceForLock(projectDir);
          if (shadowCtx) {
            const { assertNotShowcaseSandboxWrite } = await import(
              '../ipc/showcaseExecutionPolicy'
            );
            assertNotShowcaseSandboxWrite({
              projectDir: shadowCtx.mainProjectPath,
              projectId: shadowCtx.parentProjectId,
            });
          } else {
            // Join only known canonical initialization; an arbitrary incomplete
            // store still fails its cold guard. Storage open never takes this FIFO.
            await opening;
            await pendingClosurePiStorageOpen(
              path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
            );
            if (!entry.restoreOwner) assertNoPendingNativeRestore(projectDir);
            await assertWorkbenchWriteGuard(projectDir);
          }
        }
        return await op();
      } finally {
        clearTimeout(slowWarnTimer);
        token.active = false;
      }
    });
  };
  const prev = entry.tail ?? Promise.resolve();
  const result = prev.then(execute, execute);
  const tail = result.then(clear, clear);
  function clear() {
    if (entry.tail === tail) {
      entry.tail = undefined;
      if (!entry.restoreOwner && !entry.identityMaintenance && chains.get(key) === entry)
        chains.delete(key);
    }
  }
  entry.tail = tail;
  return result;
}
export function withProjectLock<T>(
  projectDir: string,
  op: () => Promise<T> | T,
  options?: ProjectLockOptions,
): Promise<T> {
  return enqueue(projectDir, op, undefined, options);
}
/** Run `op` immediately if this async chain already holds the project lock, else acquire it. */
export function runWithinProjectLock<T>(projectDir: string, op: () => Promise<T> | T): Promise<T> {
  return enqueue(projectDir, op, undefined, { allowReentrant: true });
}
/** The same FIFO, entered only by its unique main-process maintenance owner. */
export function withRestoreProjectLock<T>(
  owner: NativeRestoreWriteOwner,
  op: () => Promise<T> | T,
): Promise<T> {
  return enqueue(owner.projectPath, op, owner);
}
export function sealProjectWritesForRestore(owner: NativeRestoreWriteOwner): void {
  const key = projectWriteKey(owner.projectPath);
  const entry = chains.get(key) ?? {};
  if (entry.restoreOwner || entry.identityMaintenance) throw new Error('project-restore-busy');
  assertNoPendingNativeRestore(owner.projectPath);
  entry.restoreOwner = owner;
  chains.set(key, entry);
  owner.attach('project', {
    assertSealed() {
      if (chains.get(key) !== entry || entry.restoreOwner !== owner)
        throw new Error('restore-project-owner-changed');
    },
    async drain() {
      await entry.tail;
      if (entry.tail) await entry.tail;
    },
    release() {
      if (entry.restoreOwner !== owner) throw new Error('restore-project-owner-changed');
      entry.restoreOwner = undefined;
      if (!entry.tail && chains.get(key) === entry) chains.delete(key);
    },
  });
}

/** Seal ordinary host/writer admission synchronously, then join the SAME FIFO.
 * The callback closes the original resource owners before touching directories.
 */
export async function withProjectIdentityMaintenance<T>(
  projectDir: string,
  op: () => Promise<T>,
): Promise<T> {
  const key = projectWriteKey(projectDir),
    entry = chains.get(key) ?? {};
  if (entry.restoreOwner || entry.identityMaintenance) throw new Error('project-maintenance-busy');
  const seal = {};
  entry.identityMaintenance = seal;
  chains.set(key, entry);
  try {
    await entry.tail;
    if (entry.identityMaintenance !== seal) throw new Error('project-maintenance-owner-changed');
    const token: HeldProjectLock = { key, active: true, parent: heldLock.getStore() };
    return await heldLock.run(token, async () => {
      try {
        return await op();
      } finally {
        token.active = false;
      }
    });
  } finally {
    entry.identityMaintenance = undefined;
    if (!entry.tail && !entry.restoreOwner && chains.get(key) === entry) chains.delete(key);
  }
}
