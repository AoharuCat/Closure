import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getLogger } from '../../logger';
import {
  createElectronNetRequestFetch,
  createSsrfGuardedSystemFetch,
  type ElectronNetLike,
} from '../../net/systemFetch';
import { isHostnameAllowed, type ArtifactUrlGuard } from '../../tools/verifiedArtifactDownloader';
import { isLinkFreeDirectoryUnderCanonicalRoot } from '../linuxCanonicalRootGuard';
import { parseContentRangeHeader } from '../localLlama/h2oRangeDownload';
import { ARTIFACT_FILES, ARTIFACT_ID, MODEL, REVISION } from './catalog';
import { verifyArtifactsForLoad, type VerifiedArtifacts } from './artifacts';
import { GTE_FILES, GTE_MODEL, GTE_REVISION } from '../localReranker/catalog';
import { verifyGteArtifacts } from '../localReranker/artifacts';
import { DownloadSpeedTracker } from '../downloadSpeedTracker';

export const ARTIFACT_STORE_ALLOWED_DOMAINS: readonly string[] = Object.freeze([
  'huggingface.co',
  'hf-mirror.com',
  'hf.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cas-bridge.xethub.hf.co',
  'xethub.hf.co',
]);
function normalizeHopHostname(hostname: string): string {
  return hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.+$/, '');
}
/** Ordered Hugging Face mirror origins: prioritizes domestic `hf-mirror.com` with automatic fallback to `huggingface.co`. */
export const DEFAULT_ARTIFACT_MIRROR_ORIGINS: readonly string[] = Object.freeze([
  'https://hf-mirror.com',
  'https://huggingface.co',
]);

export const RERANK_ARTIFACT_ID = createHash('sha256')
  .update(JSON.stringify({ model: GTE_MODEL, revision: GTE_REVISION, files: GTE_FILES }))
  .digest('hex');

export interface ArtifactStoreSnapshot {
  catalogId: string;
  phase:
    | 'unknown'
    | 'missing'
    | 'verification-required'
    | 'downloading'
    | 'verifying'
    | 'downloaded'
    | 'cancelled'
    | 'failed';
  operationId: string | null;
  totalFiles: number;
  totalBytes: number;
  verifiedFiles: number | null;
  receivedBytes: number | null;
  speedBytesPerSec?: number | null;
  errorCode: string | null;
  canRetry: boolean;
}
export interface ArtifactStoreOptions {
  /** Two fixed Main-owned catalogs only; never renderer-supplied manifests/URLs. */
  family?: 'embedding' | 'reranker';
  /** Trusted server roots only; never renderer-supplied paths. */
  packageRoot: string;
  writableRoot: string;
  logError?: (code: string, error: unknown) => void;
  /** Optional ordered mirror origins (each must match `ARTIFACT_STORE_ALLOWED_DOMAINS`). Defaults to `['https://hf-mirror.com', 'https://huggingface.co']`. */
  mirrors?: readonly string[];
  /** Explicit test transport seam. Production uses Electron Chromium net (system CA & proxy) with pinned Node HTTPS fallback. */
  request?: (
    url: URL,
    listener: (response: IncomingMessage) => void,
    headers?: Readonly<Record<string, string>>,
  ) => ClientRequest;
  /** Optional custom URL guard seam for unit tests (production uses zero-false-positive static HTTPS + allowlist + TLS + SHA-256 verification without DNS/DoH preflight). */
  urlGuard?: ArtifactUrlGuard;
}
export class ArtifactStoreError extends Error {
  constructor(
    readonly code: string,
    cause?: unknown,
  ) {
    super(code, { cause });
  }
}
async function statOrMissing(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
function samePath(a: string, b: string) {
  return foldPathForDenyOrKey(a) === foldPathForDenyOrKey(b);
}
async function ordinaryDirectory(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !(await isLinkFreeDirectoryUnderCanonicalRoot(directory))
  ) {
    throw new ArtifactStoreError('artifact-path-invalid');
  }
}
async function ensureDirectory(directory: string): Promise<void> {
  const info = await statOrMissing(directory);
  if (!info) {
    const parent = path.dirname(directory);
    if (parent === directory) throw new ArtifactStoreError('artifact-path-invalid');
    await ensureDirectory(parent);
    await mkdir(directory);
  }
  await ordinaryDirectory(directory);
}
async function matches(
  file: string,
  entry: (typeof ARTIFACT_FILES)[number],
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  const before = await statOrMissing(file);
  if (!before) return false;
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)
    throw new ArtifactStoreError('artifact-path-invalid');
  await ordinaryDirectory(path.dirname(file));
  if (before.size !== entry.size) return false;
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file, { signal })) hash.update(bytes);
  const after = await lstat(file);
  return (
    after.isFile() &&
    !after.isSymbolicLink() &&
    after.nlink === 1 &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    hash.digest('hex') === entry.sha256
  );
}

/** Static HTTPS + allowlist guard for hardcoded model catalogs (no OS DNS/DoH preflight; backed by OS-CA TLS + SHA-256). */
export async function assertAllowedArtifactStoreHopUrl(
  rawUrl: string | URL,
  options: {
    readonly allowedDomains?: readonly string[];
    readonly urlGuard?: ArtifactUrlGuard;
    readonly signal?: AbortSignal;
  } = {},
): Promise<URL> {
  options.signal?.throwIfAborted();
  let parsed: URL;
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
  } catch (err) {
    throw new ArtifactStoreError('artifact-source-invalid', err);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new ArtifactStoreError('artifact-source-invalid');
  }
  const host = normalizeHopHostname(parsed.hostname);
  const allowedDomains = options.allowedDomains ?? ARTIFACT_STORE_ALLOWED_DOMAINS;
  if (!host || !isHostnameAllowed(host, allowedDomains)) {
    throw new ArtifactStoreError('artifact-source-invalid');
  }
  if (options.urlGuard) {
    try {
      await options.urlGuard(parsed.href, options.signal);
    } catch (err) {
      throw new ArtifactStoreError('artifact-source-invalid', err);
    }
  }
  return parsed;
}

function resolveMirrorOrigins(mirrors: readonly string[] | undefined): readonly string[] {
  if (!mirrors || mirrors.length === 0) return DEFAULT_ARTIFACT_MIRROR_ORIGINS;
  const cleaned: string[] = [];
  for (const raw of mirrors) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new ArtifactStoreError('artifact-source-invalid');
    }
    const host = normalizeHopHostname(parsed.hostname);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      !host ||
      !isHostnameAllowed(host, ARTIFACT_STORE_ALLOWED_DOMAINS)
    ) {
      throw new ArtifactStoreError('artifact-source-invalid');
    }
    cleaned.push(parsed.origin);
  }
  return Object.freeze(cleaned);
}

async function resolveProductionRangeFetch(): Promise<typeof fetch> {
  try {
    const mod = (await import('electron')) as {
      net?: ElectronNetLike;
      default?: { net?: ElectronNetLike };
    };
    const electronNet = mod.net ?? mod.default?.net;
    if (electronNet && typeof electronNet.request === 'function') {
      return createElectronNetRequestFetch(electronNet, { idleTimeoutMs: 60_000 });
    }
  } catch {
    /* Non-Electron Node fallback below. */
  }
  return createSsrfGuardedSystemFetch({ allowRedirects: false });
}

function shouldDeletePartialOnError(error: unknown): boolean {
  return (
    error instanceof ArtifactStoreError &&
    (error.code === 'artifact-hash-mismatch' ||
      error.code === 'artifact-size-mismatch' ||
      error.code === 'artifact-range-corrupt')
  );
}

/** Owns only the locked model catalog's data. It neither selects nor loads a runtime. */
export class ArtifactStore {
  private readonly family: 'embedding' | 'reranker';
  private readonly files: typeof ARTIFACT_FILES;
  private readonly catalogId: string;
  private readonly model: string;
  private readonly revision: string;
  private readonly packageRoot: string;
  private readonly writableRoot: string;
  private readonly mirrors: readonly string[];
  private readonly customRequest?: ArtifactStoreOptions['request'];
  private readonly urlGuard?: ArtifactUrlGuard;
  private readonly logError: NonNullable<ArtifactStoreOptions['logError']>;
  private readonly listeners = new Set<(snapshot: Readonly<ArtifactStoreSnapshot>) => void>();
  private readonly speedTracker = new DownloadSpeedTracker();
  private verified?: Pick<VerifiedArtifacts, 'directory' | 'assertUnchanged'>;
  private work?: string;
  private active?: { id: string; controller: AbortController; done: Promise<void> };
  private value: ArtifactStoreSnapshot;

  constructor(options: ArtifactStoreOptions) {
    this.family = options.family ?? 'embedding';
    this.files = this.family === 'reranker' ? GTE_FILES : ARTIFACT_FILES;
    this.catalogId = this.family === 'reranker' ? RERANK_ARTIFACT_ID : ARTIFACT_ID;
    this.model = this.family === 'reranker' ? GTE_MODEL : MODEL;
    this.revision = this.family === 'reranker' ? GTE_REVISION : REVISION;
    this.mirrors = resolveMirrorOrigins(options.mirrors);
    this.value = {
      catalogId: this.catalogId,
      phase: 'unknown',
      operationId: null,
      totalFiles: this.files.length,
      totalBytes: this.files.reduce((sum, file) => sum + file.size, 0),
      verifiedFiles: null,
      receivedBytes: null,
      speedBytesPerSec: null,
      errorCode: null,
      canRetry: false,
    };
    this.packageRoot = path.resolve(options.packageRoot);
    this.writableRoot = path.resolve(options.writableRoot);
    const nested = (a: string, b: string) => {
      const relative = path.relative(a, b);
      return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    };
    if (nested(this.packageRoot, this.writableRoot) || nested(this.writableRoot, this.packageRoot))
      throw new ArtifactStoreError('artifact-path-invalid');
    this.customRequest = options.request;
    this.urlGuard = options.urlGuard;
    this.logError =
      options.logError ??
      ((code, error) => getLogger().warn({ code, err: error }, 'local model artifact store'));
  }
  get snapshot(): Readonly<ArtifactStoreSnapshot> {
    return Object.freeze({ ...this.value });
  }
  isOperationActive(): boolean {
    return Boolean(this.active);
  }
  /**
   * Safely sweeps leftover staging directories (`.embedding-model-*` / `.reranker-model-*`)
   * and stray `.partial` files from prior crashed/killed downloads under `dirname(writableRoot)`.
   * Never touches active downloads, `this.work`, symlinks, or verified model roots.
   */
  async sweepStaleStagingDirectories(options?: {
    readonly createdBeforeMs?: number;
    readonly minAgeMs?: number;
    readonly now?: () => number;
  }): Promise<{ readonly removed: string[]; readonly skipped: string[] }> {
    const removed: string[] = [];
    const skipped: string[] = [];
    if (this.active) return { removed, skipped };

    const parent = path.dirname(this.writableRoot);
    try {
      const parentInfo = await statOrMissing(parent);
      if (!parentInfo) return { removed, skipped };
      await ordinaryDirectory(parent);
    } catch {
      return { removed, skipped };
    }

    const prefix = this.family === 'reranker' ? '.reranker-model-' : '.embedding-model-';
    const protectedWritable = path.resolve(this.writableRoot);
    const protectedPackage = path.resolve(this.packageRoot);

    try {
      const entries = await readdir(parent, { withFileTypes: true });
      for (const entry of entries) {
        if (this.active) break;
        const fullPath = path.resolve(parent, entry.name);
        if (samePath(fullPath, protectedWritable) || samePath(fullPath, protectedPackage)) continue;
        if (this.work && samePath(fullPath, path.resolve(this.work))) {
          skipped.push(fullPath);
          continue;
        }
        const isTempDir = entry.name.startsWith(prefix);
        const isPartialFile = entry.name.toLowerCase().endsWith('.partial');
        if (!isTempDir && !isPartialFile) continue;
        try {
          const stat = await lstat(fullPath);
          if (
            stat.isSymbolicLink() ||
            (isTempDir && !stat.isDirectory()) ||
            (isPartialFile && !stat.isFile())
          ) {
            skipped.push(fullPath);
            continue;
          }
          if (options?.createdBeforeMs !== undefined && stat.mtimeMs > options.createdBeforeMs) {
            skipped.push(fullPath);
            continue;
          }
          if (
            options?.minAgeMs !== undefined &&
            options.minAgeMs > 0 &&
            (options.now ?? Date.now)() - stat.mtimeMs < options.minAgeMs
          ) {
            skipped.push(fullPath);
            continue;
          }
          if (this.active || (this.work && samePath(fullPath, path.resolve(this.work)))) {
            skipped.push(fullPath);
            continue;
          }
          await rm(fullPath, { recursive: isTempDir, force: true });
          removed.push(fullPath);
        } catch {
          skipped.push(fullPath);
        }
      }
    } catch {
      // Best-effort startup debris scan.
    }

    return { removed, skipped };
  }
  subscribe(listener: (snapshot: Readonly<ArtifactStoreSnapshot>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private update(patch: Partial<ArtifactStoreSnapshot>, notify = true): void {
    this.value = { ...this.value, ...patch };
    if (!notify) return;
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot);
      } catch (error) {
        this.logError('artifact-listener-failed', error);
      }
    }
  }
  async inspect(): Promise<void> {
    if (this.active) throw new ArtifactStoreError('artifact-busy');
    const observed = this.value;
    let present = false;
    for (const root of [this.packageRoot, this.writableRoot]) {
      if (await statOrMissing(root)) {
        await ordinaryDirectory(root);
        present = true;
      }
    }
    if (this.value !== observed) return;
    this.verified = undefined;
    this.speedTracker.reset();
    this.update({
      phase: present ? 'verification-required' : 'missing',
      operationId: null,
      verifiedFiles: null,
      receivedBytes: null,
      speedBytesPerSec: null,
      errorCode: null,
      canRetry: false,
    });
  }
  private verifyRoot(
    root: string,
    signal: AbortSignal,
  ): Promise<Pick<VerifiedArtifacts, 'directory' | 'assertUnchanged'>> {
    return this.family === 'reranker'
      ? verifyGteArtifacts(root, signal)
      : verifyArtifactsForLoad(root, signal);
  }
  private async existing(
    signal: AbortSignal,
  ): Promise<Pick<VerifiedArtifacts, 'directory' | 'assertUnchanged'> | undefined> {
    for (const root of [this.packageRoot, this.writableRoot]) {
      signal.throwIfAborted();
      if (!(await statOrMissing(root))) continue;
      await ordinaryDirectory(root);
      try {
        return await this.verifyRoot(root, signal);
      } catch (error) {
        signal.throwIfAborted();
        this.logError('artifact-existing-invalid', error);
      }
    }
  }
  private async operation(
    phase: 'verifying' | 'downloading',
    job: (signal: AbortSignal) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.active) throw new ArtifactStoreError('artifact-busy');
    signal?.throwIfAborted();
    const controller = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const current = { id: randomUUID(), controller, done };
    this.active = current;
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (phase === 'downloading') this.speedTracker.begin();
    else this.speedTracker.reset();
    this.update({
      phase,
      operationId: current.id,
      verifiedFiles: null,
      receivedBytes: phase === 'downloading' ? 0 : null,
      speedBytesPerSec: null,
      errorCode: null,
      canRetry: false,
    });
    try {
      await job(controller.signal);
      controller.signal.throwIfAborted();
      this.speedTracker.reset();
      this.update({
        phase: 'downloaded',
        operationId: null,
        verifiedFiles: this.files.length,
        speedBytesPerSec: null,
        errorCode: null,
        canRetry: false,
      });
    } catch (error) {
      const cancelled = controller.signal.aborted;
      const code = cancelled
        ? 'artifact-cancelled'
        : error instanceof ArtifactStoreError
          ? error.code
          : (error as NodeJS.ErrnoException).code === 'ENOSPC'
            ? 'artifact-space-unavailable'
            : 'artifact-operation-failed';
      this.logError(code, error);
      this.speedTracker.reset();
      this.update({
        phase: cancelled ? 'cancelled' : 'failed',
        operationId: null,
        speedBytesPerSec: null,
        errorCode: code,
        canRetry: true,
      });
      throw error instanceof ArtifactStoreError && error.code === code
        ? error
        : new ArtifactStoreError(code, error);
    } finally {
      signal?.removeEventListener('abort', abort);
      this.active = undefined;
      settle();
    }
  }
  verify(signal?: AbortSignal): Promise<void> {
    return this.operation(
      'verifying',
      async (owned) => {
        const verified = await this.existing(owned);
        if (!verified) throw new ArtifactStoreError('artifact-verification-failed');
        this.verified = verified;
      },
      signal,
    );
  }
  async getVerifiedDirectory(): Promise<string> {
    if (!this.verified) throw new ArtifactStoreError('artifact-not-verified');
    await this.verified.assertUnchanged();
    return this.verified.directory;
  }
  async cancel(operationId: string): Promise<void> {
    const operation = this.active;
    if (!operation || operation.id !== operationId)
      throw new ArtifactStoreError('artifact-operation-not-current');
    operation.controller.abort(new ArtifactStoreError('artifact-cancelled'));
    await operation.done;
  }
  download(catalogId: string, signal?: AbortSignal): Promise<void> {
    if (catalogId !== this.catalogId)
      return Promise.reject(new ArtifactStoreError('artifact-catalog-invalid'));
    return this.operation(
      'downloading',
      async (signal) => {
        const installed = await this.existing(signal);
        if (installed) {
          this.verified = installed;
          return;
        }
        const parent = path.dirname(this.writableRoot);
        await ensureDirectory(parent);
        if (!this.work) {
          this.work = await mkdtemp(
            path.join(
              parent,
              this.family === 'reranker' ? '.reranker-model-' : '.embedding-model-',
            ),
          );
          await mkdir(path.join(this.work, 'model'));
          await mkdir(path.join(this.work, 'parts'));
        }
        const stage = path.join(this.work, 'model');
        await ordinaryDirectory(this.work);
        await ordinaryDirectory(stage);
        let verifiedFiles = 0;
        for (const [index, entry] of this.files.entries()) {
          signal.throwIfAborted();
          const target = path.join(stage, entry.path);
          await ensureDirectory(path.dirname(target));
          if (!(await matches(target, entry, signal))) {
            if (await statOrMissing(target)) await rm(target);
            let reused = false;
            for (const root of [this.packageRoot, this.writableRoot]) {
              if (!(await statOrMissing(root))) continue;
              await ordinaryDirectory(root);
              if (await matches(path.join(root, entry.path), entry, signal)) {
                await copyFile(path.join(root, entry.path), target, constants.COPYFILE_EXCL);
                reused = true;
                break;
              }
            }
            if (!reused) {
              const partial = path.join(this.work, 'parts', String(index) + '.partial');
              await ordinaryDirectory(path.dirname(partial));
              await this.receiveWithMirrors(partial, entry, signal);
              signal.throwIfAborted();
              await rename(partial, target);
            }
          }
          verifiedFiles++;
          this.update({ verifiedFiles });
        }
        this.speedTracker.reset();
        this.update({ phase: 'verifying', speedBytesPerSec: null });
        await this.verifyRoot(stage, signal);
        signal.throwIfAborted();
        const workDir = this.work;
        const previous = await statOrMissing(this.writableRoot);
        const backup = path.join(workDir, 'previous');
        if (previous) {
          await ordinaryDirectory(this.writableRoot);
          await rename(this.writableRoot, backup);
        }
        try {
          await rename(stage, this.writableRoot);
        } catch (error) {
          if (previous) {
            try {
              await rename(backup, this.writableRoot);
            } catch (restore) {
              throw new ArtifactStoreError('artifact-publish-restore-failed', { error, restore });
            }
          }
          throw new ArtifactStoreError('artifact-publish-failed', error);
        }
        this.verified = await this.verifyRoot(this.writableRoot, signal);
        this.work = undefined;
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      },
      signal,
    );
  }

  private async inspectPartialForResume(
    partial: string,
    entry: (typeof ARTIFACT_FILES)[number],
    signal: AbortSignal,
  ): Promise<{ readonly complete: boolean; readonly offset: number }> {
    const old = await statOrMissing(partial);
    if (!old) return { complete: false, offset: 0 };
    if (!old.isFile() || old.isSymbolicLink() || old.nlink !== 1) {
      throw new ArtifactStoreError('artifact-path-invalid');
    }
    if (old.size === entry.size) {
      if (await matches(partial, entry, signal)) {
        return { complete: true, offset: entry.size };
      }
      await rm(partial, { force: true });
      return { complete: false, offset: 0 };
    }
    if (old.size <= 0 || old.size > entry.size) {
      await rm(partial, { force: true });
      return { complete: false, offset: 0 };
    }
    return { complete: false, offset: old.size };
  }

  private async receiveWithMirrors(
    partial: string,
    entry: (typeof ARTIFACT_FILES)[number],
    signal: AbortSignal,
  ): Promise<void> {
    let lastError: unknown;
    for (let i = 0; i < this.mirrors.length; i++) {
      const origin = this.mirrors[i]!;
      const url = new URL(`${origin}/${this.model}/resolve/${this.revision}/${entry.path}`);
      try {
        await this.receive(url, partial, entry, signal);
        return;
      } catch (err) {
        if (shouldDeletePartialOnError(err)) {
          await rm(partial, { force: true }).catch(() => {});
        }
        if (signal.aborted) throw err;
        lastError = err;
        if (i + 1 < this.mirrors.length) {
          this.logError('artifact-mirror-fallback', err);
          continue;
        }
      }
    }
    throw lastError ?? new ArtifactStoreError('artifact-operation-failed');
  }

  private async validateHopUrl(url: URL, signal: AbortSignal): Promise<void> {
    await assertAllowedArtifactStoreHopUrl(url, {
      allowedDomains: ARTIFACT_STORE_ALLOWED_DOMAINS,
      ...(this.urlGuard ? { urlGuard: this.urlGuard } : {}),
      signal,
    });
  }

  private async receive(
    initial: URL,
    partial: string,
    entry: (typeof ARTIFACT_FILES)[number],
    signal: AbortSignal,
  ): Promise<void> {
    for (let rangeAttempt = 0; rangeAttempt < 2; rangeAttempt++) {
      const inspected = await this.inspectPartialForResume(partial, entry, signal);
      if (inspected.complete) return;

      const resumeOffset = inspected.offset;
      const requestHeaders: Record<string, string> = {
        'accept-encoding': 'identity',
        ...(resumeOffset > 0 ? { Range: `bytes=${resumeOffset}-` } : {}),
      };

      const outcome = this.customRequest
        ? await this.receiveViaCustomRequest(
            initial,
            partial,
            entry,
            resumeOffset,
            requestHeaders,
            signal,
          )
        : await this.receiveViaProductionFetch(
            initial,
            partial,
            entry,
            resumeOffset,
            requestHeaders,
            signal,
          );

      if (outcome === 'done') {
        // Mandatory full-file streaming SHA-256 verification before atomic rename.
        if (!(await matches(partial, entry, signal))) {
          await rm(partial, { force: true }).catch(() => {});
          throw new ArtifactStoreError('artifact-hash-mismatch');
        }
        return;
      }
      // outcome === 'retry-from-zero'
      await rm(partial, { force: true }).catch(() => {});
      if (rangeAttempt === 1) {
        throw new ArtifactStoreError('artifact-range-corrupt');
      }
    }
  }

  private async handleRangeOrFullStream(
    statusCode: number,
    headers: {
      readonly contentEncoding?: string;
      readonly contentLength?: string;
      readonly contentRange?: string;
    },
    bodyStream: Readable,
    partial: string,
    entry: (typeof ARTIFACT_FILES)[number],
    resumeOffset: number,
    signal: AbortSignal,
    onChunk: () => void,
  ): Promise<'done' | 'retry-from-zero'> {
    if (statusCode === 416 && resumeOffset > 0) {
      bodyStream.destroy();
      const parsed = parseContentRangeHeader(headers.contentRange ?? null);
      if (
        parsed?.total === entry.size &&
        resumeOffset === entry.size &&
        (await matches(partial, entry, signal))
      ) {
        return 'done';
      }
      return 'retry-from-zero';
    }

    const encoding = headers.contentEncoding?.trim().toLowerCase();
    if (encoding && encoding !== 'identity') {
      throw new ArtifactStoreError('artifact-http-failed');
    }

    let appendMode = false;
    let writtenBytes = 0;

    if (statusCode === 206) {
      if (resumeOffset <= 0) return 'retry-from-zero';
      const parsed = parseContentRangeHeader(headers.contentRange ?? null);
      if (
        !parsed ||
        parsed.start !== resumeOffset ||
        parsed.end === null ||
        parsed.total !== entry.size ||
        parsed.end !== entry.size - 1
      ) {
        bodyStream.destroy();
        return 'retry-from-zero';
      }
      const expectedSlice = parsed.end - parsed.start + 1;
      if (headers.contentLength !== undefined && Number(headers.contentLength) !== expectedSlice) {
        bodyStream.destroy();
        return 'retry-from-zero';
      }
      appendMode = true;
      writtenBytes = resumeOffset;
    } else if (statusCode === 200) {
      if (headers.contentLength !== undefined && Number(headers.contentLength) !== entry.size) {
        throw new ArtifactStoreError('artifact-size-mismatch');
      }
      if (resumeOffset > 0) {
        await rm(partial, { force: true });
      }
      appendMode = false;
      writtenBytes = 0;
    } else {
      throw new ArtifactStoreError('artifact-http-failed');
    }

    const progress = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        onChunk();
        writtenBytes += chunk.length;
        const { speedBytesPerSec, shouldNotify } = this.speedTracker.record(chunk.length);
        this.update(
          { receivedBytes: (this.value.receivedBytes ?? 0) + chunk.length, speedBytesPerSec },
          shouldNotify,
        );
        if (writtenBytes > entry.size) {
          callback(new ArtifactStoreError('artifact-size-mismatch'));
          return;
        }
        callback(null, chunk);
      },
    });

    const outStream = createWriteStream(partial, { flags: appendMode ? 'a' : 'wx' });
    await pipeline(bodyStream, progress, outStream, { signal });
    if (writtenBytes !== entry.size) {
      // Short read keeps partial for Range resume; exact mismatch without EOF drop handled by caller.
      throw new ArtifactStoreError('artifact-operation-failed');
    }
    return 'done';
  }

  private async receiveViaCustomRequest(
    initial: URL,
    partial: string,
    entry: (typeof ARTIFACT_FILES)[number],
    resumeOffset: number,
    requestHeaders: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<'done' | 'retry-from-zero'> {
    const transport = this.customRequest!;
    let url = initial;
    for (let redirects = 0; redirects <= 5; redirects++) {
      signal.throwIfAborted();
      await this.validateHopUrl(url, signal);

      let response: IncomingMessage | undefined;
      let responseClose: Promise<void> = Promise.resolve();
      let resolve!: (response: IncomingMessage) => void;
      let reject!: (error: unknown) => void;
      const arrived = new Promise<IncomingMessage>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutError: ArtifactStoreError | undefined;
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          timeoutError = new ArtifactStoreError('artifact-timeout');
          request.destroy(timeoutError);
          response?.destroy(timeoutError);
          reject(timeoutError);
        }, 60_000);
      };
      const isClosed = (emitter: unknown): boolean =>
        Boolean(
          emitter &&
            typeof emitter === 'object' &&
            'closed' in emitter &&
            (emitter as { closed?: unknown }).closed === true,
        );
      const request = transport(
        url,
        (message) => {
          response = message;
          responseClose = isClosed(message)
            ? Promise.resolve()
            : new Promise<void>((done) => message.once('close', done));
          resetIdle();
          resolve(message);
        },
        requestHeaders,
      );
      const requestClose = isClosed(request)
        ? Promise.resolve()
        : new Promise<void>((done) => request.once('close', done));
      request.on('error', reject);
      const abort = () => {
        request.destroy(new ArtifactStoreError('artifact-cancelled'));
        response?.destroy();
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();

      try {
        resetIdle();
        const incoming = await arrived;
        const status = incoming.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          if (!incoming.headers.location || redirects === 5)
            throw new ArtifactStoreError('artifact-source-invalid');
          url = new URL(incoming.headers.location, url);
          continue;
        }
        return await this.handleRangeOrFullStream(
          status,
          {
            contentEncoding:
              typeof incoming.headers['content-encoding'] === 'string'
                ? incoming.headers['content-encoding']
                : undefined,
            contentLength:
              typeof incoming.headers['content-length'] === 'string'
                ? incoming.headers['content-length']
                : undefined,
            contentRange:
              typeof incoming.headers['content-range'] === 'string'
                ? incoming.headers['content-range']
                : undefined,
          },
          incoming,
          partial,
          entry,
          resumeOffset,
          signal,
          resetIdle,
        );
      } catch (error) {
        throw timeoutError ?? error;
      } finally {
        clearTimeout(idleTimer);
        signal.removeEventListener('abort', abort);
        request.destroy();
        response?.destroy();
        await Promise.all([requestClose, responseClose]);
      }
    }
    throw new ArtifactStoreError('artifact-source-invalid');
  }

  private async receiveViaProductionFetch(
    initial: URL,
    partial: string,
    entry: (typeof ARTIFACT_FILES)[number],
    resumeOffset: number,
    requestHeaders: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<'done' | 'retry-from-zero'> {
    const fetchFn = await resolveProductionRangeFetch();
    let url = initial;
    for (let redirects = 0; redirects <= 5; redirects++) {
      signal.throwIfAborted();
      await this.validateHopUrl(url, signal);

      let response: Response;
      try {
        response = await fetchFn(url.href, {
          method: 'GET',
          redirect: 'manual',
          headers: requestHeaders,
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        if (err instanceof ArtifactStoreError) throw err;
        const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
        const errMessage = err instanceof Error ? err.message : String(err);
        if (
          errCode === 'ETIMEDOUT' ||
          errMessage === 'system-fetch-idle-timeout' ||
          errMessage.includes('ERR_TIMED_OUT') ||
          errMessage.includes('ERR_CONNECTION_TIMED_OUT')
        ) {
          throw new ArtifactStoreError('artifact-timeout', err);
        }
        throw new ArtifactStoreError('artifact-http-failed', err);
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location || redirects === 5) throw new ArtifactStoreError('artifact-source-invalid');
        try {
          url = new URL(location, url);
        } catch (err) {
          throw new ArtifactStoreError('artifact-source-invalid', err);
        }
        continue;
      }
      if (response.status === 416 && resumeOffset > 0) {
        await response.body?.cancel().catch(() => {});
        const parsed = parseContentRangeHeader(response.headers.get('content-range'));
        if (
          parsed?.total === entry.size &&
          resumeOffset === entry.size &&
          (await matches(partial, entry, signal))
        ) {
          return 'done';
        }
        return 'retry-from-zero';
      }
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel().catch(() => {});
        throw new ArtifactStoreError('artifact-http-failed');
      }
      if (!response.body) {
        throw new ArtifactStoreError('artifact-http-failed');
      }
      const nodeStream = Readable.fromWeb(
        response.body as import('node:stream/web').ReadableStream,
      );
      // Prevent uncaught 'error' events if response.body errors synchronously before pipeline attaches.
      nodeStream.on('error', () => {});
      try {
        return await this.handleRangeOrFullStream(
          response.status,
          {
            contentEncoding: response.headers.get('content-encoding') ?? undefined,
            contentLength: response.headers.get('content-length') ?? undefined,
            contentRange: response.headers.get('content-range') ?? undefined,
          },
          nodeStream,
          partial,
          entry,
          resumeOffset,
          signal,
          () => {},
        );
      } catch (err) {
        if (!signal.aborted && !(err instanceof ArtifactStoreError)) {
          const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
          const errMessage = err instanceof Error ? err.message : String(err);
          if (errCode === 'ETIMEDOUT' || errMessage === 'system-fetch-idle-timeout') {
            throw new ArtifactStoreError('artifact-timeout', err);
          }
        }
        throw err;
      } finally {
        nodeStream.destroy();
      }
    }
    throw new ArtifactStoreError('artifact-source-invalid');
  }
}
