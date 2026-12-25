import { createHash, randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CodexCliError } from '@closure/model-protocols/codex-cli';
import type { GenerationUsage } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  PRIVATE_AUTH_HELPER_TIMEOUT_MS,
  PrivateAuthGuardError,
  PrivateAuthRootError,
  assertPrivateAuthActive,
  createPrivateAuthDirectoryRoot,
  formatPrivateAuthGuardSuffix,
  inspectTrustedPrivateAcl,
  isLinkFreeSamePath,
  makePrivateAuthGuardDiagnostic,
  sameNormalizedPath,
  securePrivateAuthDirectoryRoot,
  type PrivateAuthGuardDiagnostic,
  type PrivateAuthGuardReason,
  type PrivateAuthGuardStage,
} from '../../../auth/chatgpt/privateDirectory';
import type { CodexManagedAuthLease } from './managedAuth';

export interface CodexAuthenticationDiagnostic {
  sourceChanged: boolean;
  ownedChanged: boolean;
  ownershipVerified: boolean;
  aclVerified: boolean;
  retention: 'none' | 'pending' | 'retained' | 'unverified';
}
export type CodexAuthenticationGuardStage = PrivateAuthGuardStage;
export type CodexAuthenticationGuardReason = PrivateAuthGuardReason;
export type CodexAuthenticationGuardDiagnostic = PrivateAuthGuardDiagnostic;

export const CODEX_AUTHENTICATION_HELPER_TIMEOUT_MS = PRIVATE_AUTH_HELPER_TIMEOUT_MS;
export const authenticationGuardSuffix = formatPrivateAuthGuardSuffix;

export class CodexAuthenticationGuardError extends CodexCliError {
  override readonly name: string;
  constructor(
    code: string,
    readonly guardDiagnostic: Readonly<CodexAuthenticationGuardDiagnostic>,
  ) {
    super(code);
    this.guardDiagnostic = Object.freeze({ ...guardDiagnostic });
    this.name =
      guardDiagnostic.reason === 'helper-cancelled'
        ? 'AbortError'
        : guardDiagnostic.reason === 'helper-deadline'
          ? 'TimeoutError'
          : 'CodexCliError';
    this.message = `${this.code}${authenticationGuardSuffix(this.guardDiagnostic)}`;
  }
}

export class CodexAuthenticationStateError extends CodexCliError {
  constructor(
    readonly authenticationDiagnostic: CodexAuthenticationDiagnostic,
    usage?: GenerationUsage,
    readonly guardDiagnostic?: Readonly<CodexAuthenticationGuardDiagnostic>,
  ) {
    super('codex-authentication-state-changed', usage);
    this.message = `${this.code}${authenticationSuffix(authenticationDiagnostic)}${guardDiagnostic ? authenticationGuardSuffix(guardDiagnostic) : ''}`;
  }
}

export function authenticationSuffix(state: CodexAuthenticationDiagnostic): string {
  return `|sourceChanged=${state.sourceChanged}|ownedChanged=${state.ownedChanged}|ownership=${state.ownershipVerified}|acl=${state.aclVerified}|retention=${state.retention}`;
}

export class CodexAuthenticationRootError extends CodexAuthenticationGuardError {
  constructor(
    code: string,
    readonly retainedEmptyRoot?: string,
    readonly rootPhase?: 'creation' | 'directory' | 'marker',
    readonly aclReason?: CodexAuthenticationGuardReason,
    diagnostic?: CodexAuthenticationGuardDiagnostic,
  ) {
    super(
      code,
      diagnostic ??
        makePrivateAuthGuardDiagnostic(
          rootPhase === 'directory'
            ? 'root-directory'
            : rootPhase === 'marker'
              ? 'root-marker'
              : 'root-create',
          aclReason ??
            (code === 'codex-authentication-directory-exists' ? 'collision' : 'filesystem'),
        ),
    );
  }
}

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function rethrowCodexGuardError(error: unknown): never {
  if (error instanceof PrivateAuthRootError) {
    throw new CodexAuthenticationRootError(
      error.code,
      error.retainedEmptyRoot,
      error.rootPhase,
      error.aclReason,
      error.guardDiagnostic,
    );
  }
  if (error instanceof PrivateAuthGuardError) {
    throw new CodexAuthenticationGuardError(error.code, error.guardDiagnostic);
  }
  throw error;
}

export function assertCodexAuthenticationActive(
  signal: AbortSignal | undefined,
  stage: CodexAuthenticationGuardStage,
): void {
  try {
    assertPrivateAuthActive(signal, stage);
  } catch (error) {
    rethrowCodexGuardError(error);
  }
}

export async function secureCodexAuthenticationRoot(
  root: string,
  stage: CodexAuthenticationGuardStage = 'root-directory',
  signal?: AbortSignal,
): Promise<void> {
  try {
    await securePrivateAuthDirectoryRoot(root, stage, signal);
  } catch (error) {
    rethrowCodexGuardError(error);
  }
}

/** Post-login snapshot gate, after the exact CLI has closed. No ACL mutation. */
export async function verifyCodexAuthenticationFiles(
  root: string,
  files: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  await secureCodexAuthenticationRoot(root, 'auth-initialize', signal);
  if (files.length > 4) throw new CodexCliError('codex-authentication-ownership-unverified');
  for (const file of files) {
    assertWithinProject(root, file);
    const stat = await lstat(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > 256 * 1024 ||
      !(await isLinkFreeSamePath(file))
    ) {
      throw new CodexCliError('codex-authentication-ownership-unverified');
    }
  }
  const acl = await inspectTrustedPrivateAcl([root, ...files], 'auth-initialize', signal);
  if (!acl.verified)
    throw new CodexAuthenticationGuardError('codex-authentication-acl-unverified', acl.diagnostic!);
}

/** Creates a new object with its initial permissions; never sets an existing ACL. */
export async function createCodexAuthenticationRoot(
  parent: string,
  signal?: AbortSignal,
  fixedName?: 'codex-managed-auth' | 'codex-dedicated-auth' | 'chatgpt-auth',
): Promise<string> {
  try {
    return await createPrivateAuthDirectoryRoot(parent, signal, fixedName);
  } catch (error) {
    rethrowCodexGuardError(error);
  }
}

/** Watches only the explicitly selected source and its exact invocation copy. */
export class CodexAuthenticationLifecycle {
  readonly controller = new AbortController();
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  private readonly state: CodexAuthenticationDiagnostic = {
    sourceChanged: false,
    ownedChanged: false,
    ownershipVerified: false,
    aclVerified: false,
    retention: 'none',
  };
  private readonly marker: string;
  private readonly expectedMarker = Buffer.from(`Closure owned authentication ${randomUUID()}`);
  private watchers: FSWatcher[] = [];
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private pendingWriteTimer?: ReturnType<typeof setTimeout>;
  private pendingWriteTimerDeadline?: number;
  private unsubscribePendingWrite?: () => void;
  private stopped = false;
  private pending: Promise<void> = Promise.resolve();
  private retentionReceiptWritten = false;
  private guardFailure?: CodexAuthenticationGuardDiagnostic;
  private managedFailure?: CodexCliError;

  private constructor(
    private readonly root: string,
    private readonly home: string,
    private readonly source: string,
    private readonly sourceRealPath: string,
    private readonly sourceHash: string,
    private ownedHash: string,
    private readonly managed?: CodexManagedAuthLease,
  ) {
    this.marker = path.join(root, '.closure-auth-owner');
  }

  static create(
    root: string,
    home: string,
    source: string,
    sourceRealPath: string,
    sourceBytes: Uint8Array,
    ownedBytes: Uint8Array,
    managed?: CodexManagedAuthLease,
  ): CodexAuthenticationLifecycle {
    return new CodexAuthenticationLifecycle(
      root,
      home,
      source,
      sourceRealPath,
      hash(sourceBytes),
      hash(ownedBytes),
      managed,
    );
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    assertCodexAuthenticationActive(signal, 'auth-initialize');
    await writeFile(this.marker, this.expectedMarker, { flag: 'wx', mode: 0o600 });
    await this.verifyOwnership();
    const acl = await inspectTrustedPrivateAcl(
      [this.root, this.home, this.ownedFile, this.marker],
      'auth-initialize',
      signal,
    );
    this.state.aclVerified = acl.verified;
    if (!acl.verified)
      throw new CodexAuthenticationGuardError(
        'codex-authentication-acl-unverified',
        acl.diagnostic!,
      );
    assertCodexAuthenticationActive(signal, 'auth-initialize');
    if (!this.signal.aborted) {
      this.stopped = false;
      this.startWatchers();
      this.unsubscribePendingWrite?.();
      this.unsubscribePendingWrite = this.managed?.onPendingWrite?.((deadline) => {
        this.schedulePendingWriteDeadline(deadline);
      });
      if (this.managed?.hasPendingWrite()) {
        this.schedulePendingWriteDeadline(this.managed.pendingWriteDeadline?.());
      }
    }
    await this.check();
  }

  private scheduleCheck(): void {
    if (this.stopped) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (this.stopped) return;
      void this.check(undefined, false).catch(() => undefined);
    }, 100);
    this.debounceTimer.unref();
  }

  private schedulePendingWriteDeadline(deadline?: number): void {
    if (this.stopped || !this.managed?.hasPendingWrite()) return;
    const effectiveDeadline =
      deadline ?? this.managed.pendingWriteDeadline?.() ?? Date.now() + 10_000;
    if (
      this.pendingWriteTimer &&
      this.pendingWriteTimerDeadline !== undefined &&
      this.pendingWriteTimerDeadline <= effectiveDeadline
    ) {
      return;
    }
    if (this.pendingWriteTimer) {
      clearTimeout(this.pendingWriteTimer);
      this.pendingWriteTimer = undefined;
    }
    this.pendingWriteTimerDeadline = effectiveDeadline;
    const delayMs = Math.max(1, effectiveDeadline - Date.now() + 1);
    this.pendingWriteTimer = setTimeout(() => {
      this.pendingWriteTimer = undefined;
      this.pendingWriteTimerDeadline = undefined;
      if (this.stopped) return;
      void this.check(undefined, false).catch(() => undefined);
    }, delayMs);
    this.pendingWriteTimer.unref();
  }

  private closeWatchers(): void {
    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch {
        /* ignore */
      }
    }
    this.watchers = [];
  }

  private startWatchers(): void {
    this.closeWatchers();
    if (this.stopped) return;
    // Watch unique parent directories so atomic temp-file + rename() or unlink/recreate events are observed.
    const dirTargets = new Map<string, { dir: string; names: string[] }>();
    for (const target of [this.source, this.ownedFile]) {
      const dir = path.dirname(target);
      const name = path.basename(target);
      const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
      const entry = dirTargets.get(key);
      if (entry) {
        if (!entry.names.some((existing) => sameNormalizedPath(existing, name)))
          entry.names.push(name);
      } else {
        dirTargets.set(key, { dir, names: [name] });
      }
    }
    for (const { dir, names } of dirTargets.values()) {
      try {
        const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
          if (this.stopped) return;
          if (
            filename == null ||
            names.some((name) => sameNormalizedPath(String(filename), name))
          ) {
            this.scheduleCheck();
          }
        });
        watcher.on('error', () => {
          this.scheduleCheck();
        });
        this.watchers.push(watcher);
      } catch {
        // Virtual test paths or unsupported FS fall back to on-demand check() at turn boundaries.
      }
    }
  }

  private get ownedFile(): string {
    return path.join(this.home, 'auth.json');
  }

  private async verifyOwnership(): Promise<void> {
    for (const value of [this.root, this.home, this.ownedFile, this.marker]) {
      assertWithinProject(this.root, value);
      const stat = await lstat(value);
      if (stat.isSymbolicLink() || !(await isLinkFreeSamePath(value))) {
        throw new CodexCliError('codex-authentication-ownership-unverified');
      }
      if (value === this.root || value === this.home) {
        if (!stat.isDirectory())
          throw new CodexCliError('codex-authentication-ownership-unverified');
      } else if (!stat.isFile() || stat.size > 256 * 1024) {
        throw new CodexCliError('codex-authentication-ownership-unverified');
      }
    }
    if (!(await readFile(this.marker)).equals(this.expectedMarker)) {
      throw new CodexCliError('codex-authentication-ownership-unverified');
    }
    this.state.ownershipVerified = true;
  }

  check(signal?: AbortSignal, waitForManagedWrite = true): Promise<void> {
    const scan = async () => {
      try {
        await this.verifyOwnership();
      } catch {
        this.state.ownershipVerified = false;
        this.state.aclVerified = false;
        this.state.retention = 'unverified';
        this.stop();
        throw this.failure();
      }
      try {
        const sourceStat = await lstat(this.source);
        // Compare live canonical path against the frozen canonical path recorded at freeze time to catch symlink retargets.
        this.state.sourceChanged ||=
          !sourceStat.isFile() ||
          sourceStat.isSymbolicLink() ||
          sourceStat.size > 256 * 1024 ||
          !sameNormalizedPath(await realpath(this.source), this.sourceRealPath) ||
          hash(await readFile(this.source)) !== this.sourceHash;
      } catch {
        this.state.sourceChanged = true;
      }
      try {
        let bytes = await readFile(this.ownedFile);
        if (this.managed && !this.state.sourceChanged) {
          const checked = this.managed.observationSignal(signal, waitForManagedWrite);
          await this.managed.assertCurrent(checked);
          while (hash(bytes) !== this.ownedHash || this.managed.hasPendingWrite()) {
            const result = await this.managed.observe(bytes, checked, waitForManagedWrite);
            if (result === 'accepted') {
              const acl = await inspectTrustedPrivateAcl(
                [this.root, this.home, this.ownedFile, this.marker],
                'auth-initialize',
                checked,
              );
              this.state.aclVerified = acl.verified;
              if (!acl.verified) {
                this.guardFailure = acl.diagnostic;
                throw new CodexAuthenticationGuardError(
                  'codex-authentication-acl-unverified',
                  acl.diagnostic!,
                );
              }
              await this.verifyOwnership();
              await this.managed.assertCurrent(checked);
              const latest = await readFile(this.ownedFile);
              if (!latest.equals(bytes)) {
                bytes = latest;
                continue;
              }
              this.ownedHash = hash(bytes);
              if (!this.managed.hasPendingWrite()) break;
            }
            if (result === 'refused') {
              if (hash(bytes) === this.ownedHash)
                throw new CodexCliError('codex-managed-auth-write-unconfirmed');
              this.state.ownedChanged = true;
              break;
            }
            if (!waitForManagedWrite) {
              this.schedulePendingWriteDeadline(this.managed.pendingWriteDeadline?.());
              return;
            }
            bytes = await readFile(this.ownedFile);
          }
        } else {
          this.state.ownedChanged ||= hash(bytes) !== this.ownedHash;
        }
      } catch (error) {
        if (
          error instanceof CodexAuthenticationGuardError ||
          (error instanceof CodexCliError && error.code.startsWith('codex-managed-auth-'))
        ) {
          this.managedFailure = error;
          this.stop();
          if (!this.signal.aborted) this.controller.abort(error);
          throw error;
        }
        this.state.ownershipVerified = false;
        this.state.aclVerified = false;
        this.state.retention = 'unverified';
        this.stop();
        throw this.failure();
      }
      if (this.state.sourceChanged || this.state.ownedChanged) {
        this.state.retention = this.state.ownedChanged ? 'pending' : 'none';
        this.stop();
        throw this.failure();
      }
    };
    const current = this.pending.then(scan, scan);
    this.pending = current.catch(() => undefined);
    return current;
  }

  private failure(): CodexAuthenticationStateError {
    const error = new CodexAuthenticationStateError(
      { ...this.state },
      undefined,
      this.guardFailure,
    );
    if (!this.signal.aborted) this.controller.abort(error);
    return error;
  }

  invalidateSourceSelection(): never {
    this.state.sourceChanged = true;
    this.stop();
    throw this.failure();
  }

  stop(): void {
    this.stopped = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.pendingWriteTimer) {
      clearTimeout(this.pendingWriteTimer);
      this.pendingWriteTimer = undefined;
    }
    this.pendingWriteTimerDeadline = undefined;
    this.unsubscribePendingWrite?.();
    this.unsubscribePendingWrite = undefined;
    this.closeWatchers();
  }

  async finish(): Promise<void> {
    this.stop();
    await this.managed?.stopQuery();
    await this.pending;
    try {
      await this.check();
    } catch {
      /* Preserve state for the exact cleanup decision. */
    }
    if (this.managedFailure) throw this.managedFailure;
    if (!this.state.ownershipVerified) throw this.failure();
    if (this.state.ownedChanged) {
      try {
        await this.verifyOwnership();
      } catch {
        this.state.ownershipVerified = false;
        this.state.aclVerified = false;
        this.state.retention = 'unverified';
        throw this.failure();
      }
      const acl = await inspectTrustedPrivateAcl(
        [this.root, this.home, this.ownedFile, this.marker],
        'auth-retention',
      );
      this.state.aclVerified = acl.verified;
      if (!acl.verified) {
        this.guardFailure = acl.diagnostic;
        this.state.retention = 'unverified';
        throw this.failure();
      }
      this.state.retention = 'retained';
      if (!this.retentionReceiptWritten) {
        try {
          await writeFile(
            path.join(this.root, '.closure-auth-retained.json'),
            JSON.stringify({
              code: 'codex-authentication-state-changed',
              ...this.state,
              instruction:
                'Invocation-owned credentials changed. Execution stopped. Preserve this directory; no shared writeback or automatic reuse was performed.',
            }),
            { flag: 'wx', mode: 0o600 },
          );
          this.retentionReceiptWritten = true;
        } catch {
          this.state.retention = 'unverified';
          throw this.failure();
        }
      }
      throw this.failure();
    }
  }

  diagnostic(): CodexAuthenticationDiagnostic {
    return { ...this.state };
  }
}
