import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { getHostElectronNetApis } from '@closure/shell-core/core/hostNetPort';
import {
  createElectronNetRequestFetch,
  createSsrfGuardedSystemFetch,
  type ElectronNetLike,
} from '@closure/shell-core/net/systemFetch';
import {
  HF_MIRROR_ORIGINS,
  HF_TRUSTED_DOWNLOAD_DOMAINS,
  expandHfMirrorUrls,
} from '@closure/shell-core/tools/artifactMirrors';
import { AtomicDirSwapError, atomicSwapDirectory } from '@closure/shell-core/tools/atomicDirSwap';
import { DownloadSpeedTracker } from '@closure/shell-core/tools/downloadSpeedTracker';
import {
  ArtifactIntegrityError,
  ArtifactSecurityError,
  assertAllowedHttpsArtifactUrl,
  downloadVerifiedArtifactToFile,
  isHostnameAllowed,
  type ArtifactFetchFn,
  type ArtifactUrlGuard,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import { VerifiedRangeTransferError } from '@closure/shell-core/tools/verifiedRangeTransfer';
import { isLinkFreeDirectoryUnderCanonicalRoot } from '../linuxCanonicalRootGuard';
import {
  ARTIFACT_FILES,
  ARTIFACT_ID,
  MODEL,
  REVISION,
} from '@closure/storage-engine/model/localEmbedding/catalog';
import { verifyArtifactsForLoad, type VerifiedArtifacts } from './artifacts';
import { GTE_FILES, GTE_MODEL, GTE_REVISION } from '../localReranker/catalog';
import { verifyGteArtifacts } from '../localReranker/artifacts';

export const ARTIFACT_STORE_ALLOWED_DOMAINS: readonly string[] = HF_TRUSTED_DOWNLOAD_DOMAINS;
export const DEFAULT_ARTIFACT_MIRROR_ORIGINS: readonly string[] = HF_MIRROR_ORIGINS;
export const RERANK_ARTIFACT_ID = createHash('sha256')
  .update(JSON.stringify({ model: GTE_MODEL, revision: GTE_REVISION, files: GTE_FILES }))
  .digest('hex');

export interface ArtifactManifestFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface ArtifactManifestCatalog {
  readonly id: string;
  readonly stagingPrefix?: string;
  readonly files: readonly ArtifactManifestFile[];
  readonly buildUrls: (file: ArtifactManifestFile, mirrors: readonly string[]) => readonly string[];
  readonly allowedDomains?: readonly string[];
  readonly redirectAllowedDomains?: readonly string[];
  readonly verifyRoot?: (
    root: string,
    signal: AbortSignal,
  ) => Promise<Pick<VerifiedArtifacts, 'directory' | 'assertUnchanged'>>;
}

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
  /** Built-in Main-owned catalog family (`'embedding' | 'reranker'`); ignored when `catalog` is provided. */
  family?: 'embedding' | 'reranker';
  /** Generic Main-owned manifest catalog (e.g. `'mineru-weights'`); never renderer-supplied. */
  catalog?: ArtifactManifestCatalog;
  /** Trusted server roots only; never renderer-supplied paths. */
  packageRoot: string;
  writableRoot: string;
  logError?: (code: string, error: unknown) => void;
  mirrors?: readonly string[];
  request?: (
    url: URL,
    listener: (response: IncomingMessage) => void,
    headers?: Readonly<Record<string, string>>,
  ) => ClientRequest;
  fetchFn?: ArtifactFetchFn;
  urlGuard?: ArtifactUrlGuard;
}

export interface ManifestArtifactStoreOptions
  extends ArtifactManifestCatalog,
    Omit<ArtifactStoreOptions, 'family' | 'catalog'> {}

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

const samePath = (a: string, b: string) => foldPathForDenyOrKey(a) === foldPathForDenyOrKey(b);

function assertSafeManifestRelativePath(relPath: string): string {
  const norm = relPath.replace(/\\/g, '/').trim();
  if (
    !norm ||
    norm.includes('\0') ||
    norm.startsWith('/') ||
    /^[a-zA-Z]:/.test(norm) ||
    norm.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new ArtifactStoreError('artifact-path-invalid');
  }
  return norm;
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
  if (!(await statOrMissing(directory))) {
    const parent = path.dirname(directory);
    if (parent === directory) throw new ArtifactStoreError('artifact-path-invalid');
    await ensureDirectory(parent);
    await mkdir(directory);
  }
  await ordinaryDirectory(directory);
}

async function matches(
  file: string,
  entry: ArtifactManifestFile,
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

async function verifyGenericManifestRoot(
  root: string,
  files: readonly ArtifactManifestFile[],
  signal: AbortSignal,
): Promise<Pick<VerifiedArtifacts, 'directory' | 'assertUnchanged'>> {
  await ordinaryDirectory(root);
  const snaps: Array<{
    file: string;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
  }> = [];
  for (const entry of files) {
    signal.throwIfAborted();
    const full = path.join(root, assertSafeManifestRelativePath(entry.path));
    if (!(await matches(full, entry, signal)))
      throw new ArtifactStoreError('artifact-verification-failed');
    const st = await lstat(full);
    snaps.push({
      file: full,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
    });
  }
  return {
    directory: root,
    async assertUnchanged() {
      await ordinaryDirectory(root);
      for (const s of snaps) {
        const c = await lstat(s.file);
        if (
          !c.isFile() ||
          c.isSymbolicLink() ||
          c.nlink !== 1 ||
          c.dev !== s.dev ||
          c.ino !== s.ino ||
          c.size !== s.size ||
          c.mtimeMs !== s.mtimeMs ||
          c.ctimeMs !== s.ctimeMs
        ) {
          throw new ArtifactStoreError('artifact-verification-failed');
        }
      }
    },
  };
}

/** Static HTTPS + allowlist guard for hardcoded model catalogs (no OS DNS/DoH preflight). */
export async function assertAllowedArtifactStoreHopUrl(
  rawUrl: string | URL,
  options: {
    readonly allowedDomains?: readonly string[];
    readonly urlGuard?: ArtifactUrlGuard;
    readonly signal?: AbortSignal;
  } = {},
): Promise<URL> {
  options.signal?.throwIfAborted();
  try {
    return await assertAllowedHttpsArtifactUrl(rawUrl instanceof URL ? rawUrl.href : rawUrl, {
      allowedDomains: options.allowedDomains ?? ARTIFACT_STORE_ALLOWED_DOMAINS,
      guard: options.urlGuard,
      rejectCredentialsOrHash: true,
      signal: options.signal,
    });
  } catch (err) {
    throw new ArtifactStoreError('artifact-source-invalid', err);
  }
}

function resolveMirrorOrigins(
  mirrors: readonly string[] | undefined,
  allowedDomains: readonly string[],
): readonly string[] {
  if (!mirrors || mirrors.length === 0) return DEFAULT_ARTIFACT_MIRROR_ORIGINS;
  const cleaned: string[] = [];
  for (const raw of mirrors) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new ArtifactStoreError('artifact-source-invalid');
    }
    const host = parsed.hostname
      .replace(/^\[|\]$/g, '')
      .toLowerCase()
      .replace(/\.+$/, '');
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      !host ||
      !isHostnameAllowed(host, allowedDomains)
    ) {
      throw new ArtifactStoreError('artifact-source-invalid');
    }
    cleaned.push(parsed.origin);
  }
  return Object.freeze(cleaned);
}

function isTimeoutError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === 'ETIMEDOUT' ||
    msg === 'system-fetch-idle-timeout' ||
    msg.includes('ERR_TIMED_OUT') ||
    msg.includes('ERR_CONNECTION_TIMED_OUT')
  );
}

async function createProductionStoreFetch(): Promise<ArtifactFetchFn> {
  let baseFetch: ArtifactFetchFn;
  try {
    const electronNet = getHostElectronNetApis()?.net as ElectronNetLike | undefined;
    baseFetch =
      electronNet && typeof electronNet.request === 'function'
        ? createElectronNetRequestFetch(electronNet, { idleTimeoutMs: 60_000 })
        : createSsrfGuardedSystemFetch({ allowRedirects: false });
  } catch {
    baseFetch = createSsrfGuardedSystemFetch({ allowRedirects: false });
  }
  return async (url, init) => {
    try {
      return await baseFetch(url, init);
    } catch (err) {
      if (init?.signal?.aborted || err instanceof ArtifactStoreError) throw err;
      throw new ArtifactStoreError(
        isTimeoutError(err) ? 'artifact-timeout' : 'artifact-http-failed',
        err,
      );
    }
  };
}

const isClosedEmitter = (emitter: unknown): boolean =>
  Boolean(
    emitter &&
      typeof emitter === 'object' &&
      'closed' in emitter &&
      (emitter as { closed?: unknown }).closed === true,
  );

function adaptClientRequestToFetch(
  transport: NonNullable<ArtifactStoreOptions['request']>,
): ArtifactFetchFn {
  return (urlStr, init) =>
    new Promise<Response>((resolveRes, rejectRes) => {
      const signal = init?.signal ?? undefined;
      if (signal?.aborted) {
        rejectRes(new ArtifactStoreError('artifact-cancelled'));
        return;
      }
      const headersRecord: Record<string, string> = {};
      if (init?.headers instanceof Headers) init.headers.forEach((v, k) => (headersRecord[k] = v));
      else if (init?.headers && !Array.isArray(init.headers))
        Object.assign(headersRecord, init.headers);

      let settled = false;
      let response: IncomingMessage | undefined;
      let responseClose: Promise<void> = Promise.resolve();
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let teardownPromise: Promise<void> | undefined;
      let failActiveStream: ((err: unknown) => void) | undefined;

      const clearIdle = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const request = transport(
        new URL(urlStr),
        (incoming) => {
          response = incoming;
          responseClose = isClosedEmitter(incoming)
            ? Promise.resolve()
            : new Promise<void>((done) => incoming.once('close', done));
          const status = incoming.statusCode ?? 0;
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(incoming.headers ?? {})) {
            if (typeof v === 'string') resHeaders.set(k, v);
            else if (Array.isArray(v)) for (const item of v) resHeaders.append(k, item);
          }
          if ([301, 302, 303, 307, 308].includes(status)) {
            if (settled) return;
            settled = true;
            void closeBoth().then(() =>
              resolveRes(new Response(null, { status, headers: resHeaders })),
            );
            return;
          }
          if (settled) {
            incoming.destroy();
            return;
          }
          settled = true;
          let streamClosed = false;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const fail = (err: unknown) => {
                if (streamClosed) return;
                streamClosed = true;
                void closeBoth(err instanceof Error ? err : undefined).then(() => {
                  try {
                    controller.error(err);
                  } catch {
                    /* already closed */
                  }
                });
              };
              failActiveStream = fail;
              resetIdle();
              incoming.on('data', (chunk: Buffer | string) => {
                if (streamClosed) return;
                resetIdle();
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                try {
                  controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
                } catch {
                  /* already closed */
                }
              });
              incoming.once('end', () => {
                if (streamClosed) return;
                streamClosed = true;
                void closeBoth().then(() => {
                  try {
                    controller.close();
                  } catch {
                    /* already closed */
                  }
                });
              });
              incoming.on('error', (err) => fail(err));
              incoming.once('close', () => {
                if (!streamClosed) fail(new ArtifactStoreError('artifact-operation-failed'));
              });
            },
            async cancel() {
              streamClosed = true;
              await closeBoth();
            },
          });
          resolveRes(
            new Response(body, {
              status: status >= 200 && status <= 599 ? status : 502,
              headers: resHeaders,
            }),
          );
        },
        headersRecord,
      );
      const requestClose = isClosedEmitter(request)
        ? Promise.resolve()
        : new Promise<void>((done) => request.once('close', done));
      const closeBoth = (err?: Error): Promise<void> => {
        clearIdle();
        signal?.removeEventListener('abort', onAbort);
        if (!teardownPromise) {
          request.destroy(err);
          response?.destroy(err);
          teardownPromise = Promise.all([requestClose, responseClose]).then(() => undefined);
        }
        return teardownPromise;
      };
      const failBefore = (err: unknown) => {
        if (settled) return;
        settled = true;
        void closeBoth(err instanceof Error ? err : undefined).then(() => rejectRes(err));
      };
      const resetIdle = () => {
        clearIdle();
        idleTimer = setTimeout(() => {
          const timeoutErr = new ArtifactStoreError('artifact-timeout');
          if (!settled) failBefore(timeoutErr);
          else failActiveStream?.(timeoutErr);
        }, 60_000);
      };
      const onAbort = () => {
        const abortErr = new ArtifactStoreError('artifact-cancelled');
        if (!settled) failBefore(abortErr);
        else failActiveStream?.(abortErr);
      };
      request.on('error', (err) => (!settled ? failBefore(err) : failActiveStream?.(err)));
      signal?.addEventListener('abort', onAbort, { once: true });
      resetIdle();
    });
}

function mapDownloadErrorToStoreError(err: unknown): ArtifactStoreError {
  if (err instanceof ArtifactStoreError) return err;
  if (err instanceof Error && err.cause instanceof ArtifactStoreError) return err.cause;
  if (err instanceof ArtifactIntegrityError)
    return new ArtifactStoreError('artifact-hash-mismatch', err);
  if (err instanceof ArtifactSecurityError) {
    return new ArtifactStoreError(
      err.code === 'size-limit-exceeded' || err.code === 'empty-payload'
        ? 'artifact-size-mismatch'
        : 'artifact-source-invalid',
      err,
    );
  }
  if (err instanceof VerifiedRangeTransferError) {
    if (err.code === 'part-path-invalid')
      return new ArtifactStoreError('artifact-path-invalid', err);
    if (err.code === 'range-corrupt') return new ArtifactStoreError('artifact-range-corrupt', err);
    if (err.code === 'sha256-mismatch')
      return new ArtifactStoreError('artifact-hash-mismatch', err);
    if (err.code === 'size-limit-exceeded')
      return new ArtifactStoreError('artifact-size-mismatch', err);
    if (err.code === 'size-mismatch') {
      return new ArtifactStoreError(
        err.shouldDeletePart ? 'artifact-size-mismatch' : 'artifact-operation-failed',
        err,
      );
    }
    if (
      err.code === 'http-error' ||
      err.code === 'empty-body' ||
      err.code === 'transparent-encoding'
    ) {
      return new ArtifactStoreError('artifact-http-failed', err);
    }
  }
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  if (isTimeoutError(err) || isTimeoutError(cause))
    return new ArtifactStoreError('artifact-timeout', cause);
  if ((err as NodeJS.ErrnoException)?.code === 'ENOSPC')
    return new ArtifactStoreError('artifact-space-unavailable', err);
  return new ArtifactStoreError('artifact-operation-failed', cause);
}

/** Owns a locked Main-side multi-file model/artifact catalog (embedding, reranker, or custom manifest). */
export class ArtifactStore {
  private readonly family: 'embedding' | 'reranker' | 'custom';
  private readonly stagingPrefix: string;
  private readonly files: readonly ArtifactManifestFile[];
  private readonly catalogId: string;
  private readonly allowedDomains: readonly string[];
  private readonly redirectAllowedDomains?: readonly string[];
  private readonly buildFileUrls: (
    file: ArtifactManifestFile,
    mirrors: readonly string[],
  ) => readonly string[];
  private readonly customVerifyRoot?: ArtifactManifestCatalog['verifyRoot'];
  private readonly packageRoot: string;
  private readonly writableRoot: string;
  private readonly mirrors: readonly string[];
  private readonly customRequest?: ArtifactStoreOptions['request'];
  private readonly customFetchFn?: ArtifactFetchFn;
  private readonly urlGuard?: ArtifactUrlGuard;
  private readonly logError: NonNullable<ArtifactStoreOptions['logError']>;
  private readonly listeners = new Set<(snapshot: Readonly<ArtifactStoreSnapshot>) => void>();
  private readonly speedTracker = new DownloadSpeedTracker();
  private verified?: Pick<VerifiedArtifacts, 'directory' | 'assertUnchanged'>;
  private work?: string;
  private active?: { id: string; controller: AbortController; done: Promise<void> };
  private value: ArtifactStoreSnapshot;

  constructor(options: ArtifactStoreOptions) {
    if (options.catalog) {
      this.family = 'custom';
      this.catalogId = options.catalog.id;
      this.files = options.catalog.files;
      this.stagingPrefix = options.catalog.stagingPrefix ?? '.artifact-model-';
      this.allowedDomains = options.catalog.allowedDomains ?? ARTIFACT_STORE_ALLOWED_DOMAINS;
      this.redirectAllowedDomains = options.catalog.redirectAllowedDomains;
      this.buildFileUrls = options.catalog.buildUrls;
      this.customVerifyRoot = options.catalog.verifyRoot;
    } else {
      const fam = options.family ?? 'embedding';
      this.family = fam;
      this.files = fam === 'reranker' ? GTE_FILES : ARTIFACT_FILES;
      this.catalogId = fam === 'reranker' ? RERANK_ARTIFACT_ID : ARTIFACT_ID;
      this.stagingPrefix = fam === 'reranker' ? '.reranker-model-' : '.embedding-model-';
      this.allowedDomains = ARTIFACT_STORE_ALLOWED_DOMAINS;
      const model = fam === 'reranker' ? GTE_MODEL : MODEL;
      const revision = fam === 'reranker' ? GTE_REVISION : REVISION;
      this.buildFileUrls = (file, mirrors) =>
        expandHfMirrorUrls(`${model}/resolve/${revision}/${file.path}`, mirrors);
    }

    this.mirrors = resolveMirrorOrigins(options.mirrors, this.allowedDomains);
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
      const rel = path.relative(a, b);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    };
    if (nested(this.packageRoot, this.writableRoot) || nested(this.writableRoot, this.packageRoot))
      throw new ArtifactStoreError('artifact-path-invalid');
    this.customRequest = options.request;
    this.customFetchFn = options.fetchFn;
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
      if (!(await statOrMissing(parent))) return { removed, skipped };
      await ordinaryDirectory(parent);
    } catch {
      return { removed, skipped };
    }
    const protectedWritable = path.resolve(this.writableRoot);
    const protectedPackage = path.resolve(this.packageRoot);
    try {
      for (const entry of await readdir(parent, { withFileTypes: true })) {
        if (this.active) break;
        const fullPath = path.resolve(parent, entry.name);
        if (samePath(fullPath, protectedWritable) || samePath(fullPath, protectedPackage)) continue;
        if (this.work && samePath(fullPath, path.resolve(this.work))) {
          skipped.push(fullPath);
          continue;
        }
        const isTempDir = entry.name.startsWith(this.stagingPrefix);
        const isPartialFile = entry.name.toLowerCase().endsWith('.partial');
        if (!isTempDir && !isPartialFile) continue;
        try {
          const stat = await lstat(fullPath);
          const tooNew =
            (options?.createdBeforeMs !== undefined && stat.mtimeMs > options.createdBeforeMs) ||
            (options?.minAgeMs !== undefined &&
              options.minAgeMs > 0 &&
              (options.now ?? Date.now)() - stat.mtimeMs < options.minAgeMs);
          if (
            stat.isSymbolicLink() ||
            (isTempDir && !stat.isDirectory()) ||
            (isPartialFile && !stat.isFile()) ||
            tooNew ||
            this.active ||
            (this.work && samePath(fullPath, path.resolve(this.work)))
          ) {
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

  private verifyRoot(root: string, signal: AbortSignal) {
    if (this.customVerifyRoot) return this.customVerifyRoot(root, signal);
    if (this.family === 'reranker') return verifyGteArtifacts(root, signal);
    if (this.family === 'embedding') return verifyArtifactsForLoad(root, signal);
    return verifyGenericManifestRoot(root, this.files, signal);
  }

  private async existing(signal: AbortSignal) {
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
    const done = new Promise<void>((resolve) => (settle = resolve));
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
    const verified = this.verified;
    if (!verified) throw new ArtifactStoreError('artifact-not-verified');
    await verified.assertUnchanged();
    return verified.directory;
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
      async (ownedSignal) => {
        const installed = await this.existing(ownedSignal);
        if (installed) {
          this.verified = installed;
          return;
        }
        const parent = path.dirname(this.writableRoot);
        await ensureDirectory(parent);
        if (!this.work) {
          this.work = await mkdtemp(path.join(parent, this.stagingPrefix));
          await mkdir(path.join(this.work, 'model'));
          await mkdir(path.join(this.work, 'parts'));
        }
        const stage = path.join(this.work, 'model');
        await ordinaryDirectory(this.work);
        await ordinaryDirectory(stage);

        const fetchFn = this.customRequest
          ? adaptClientRequestToFetch(this.customRequest)
          : (this.customFetchFn ?? (await createProductionStoreFetch()));

        let verifiedFiles = 0;
        for (const [index, entry] of this.files.entries()) {
          ownedSignal.throwIfAborted();
          const safeRel = assertSafeManifestRelativePath(entry.path);
          const target = path.join(stage, safeRel);
          await ensureDirectory(path.dirname(target));
          if (!(await matches(target, entry, ownedSignal))) {
            if (await statOrMissing(target)) await rm(target);
            let reused = false;
            for (const root of [this.packageRoot, this.writableRoot]) {
              if (!(await statOrMissing(root))) continue;
              await ordinaryDirectory(root);
              if (await matches(path.join(root, safeRel), entry, ownedSignal)) {
                await copyFile(path.join(root, safeRel), target, constants.COPYFILE_EXCL);
                reused = true;
                break;
              }
            }
            if (!reused) {
              const partial = path.join(this.work, 'parts', `${index}.partial`);
              await ordinaryDirectory(path.dirname(partial));
              await this.downloadManifestFileToPartial(partial, entry, fetchFn, ownedSignal);
              ownedSignal.throwIfAborted();
              await rename(partial, target);
            }
          }
          verifiedFiles += 1;
          this.update({ verifiedFiles });
        }

        this.speedTracker.reset();
        this.update({ phase: 'verifying', speedBytesPerSec: null });
        await this.verifyRoot(stage, ownedSignal);
        ownedSignal.throwIfAborted();

        const workDir = this.work;
        try {
          await atomicSwapDirectory(stage, this.writableRoot, {
            backupDir: path.join(workDir, 'previous'),
            preCheckTarget: (dir) => ordinaryDirectory(dir),
            keepBackupOnSuccess: true,
          });
        } catch (error) {
          if (error instanceof AtomicDirSwapError) {
            throw error.code === 'swap-restore-failed'
              ? new ArtifactStoreError('artifact-publish-restore-failed', {
                  error: error.cause,
                  restore: error.restoreCause,
                })
              : new ArtifactStoreError('artifact-publish-failed', error.cause);
          }
          throw error;
        }
        this.verified = await this.verifyRoot(this.writableRoot, ownedSignal);
        this.work = undefined;
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      },
      signal,
    );
  }

  private async downloadManifestFileToPartial(
    partial: string,
    entry: ArtifactManifestFile,
    fetchFn: ArtifactFetchFn,
    signal: AbortSignal,
  ): Promise<void> {
    const urls = this.buildFileUrls(entry, this.mirrors);
    if (urls.length === 0) throw new ArtifactStoreError('artifact-source-invalid');
    const baseReceivedBytes = this.value.receivedBytes ?? 0;
    let lastReportedFileBytes = 0;
    try {
      await downloadVerifiedArtifactToFile({
        urls,
        destPath: partial,
        partPath: partial,
        keepPartAtDest: true,
        resume: true,
        maxBytes: entry.size,
        expectedBytes: entry.size,
        expectedSha256: entry.sha256,
        requireSha256: true,
        allowedDomains: this.allowedDomains,
        redirectAllowedDomains: this.redirectAllowedDomains,
        maxRedirects: 5,
        fetchFn,
        ...(this.urlGuard ? { guard: this.urlGuard } : {}),
        rejectCredentialsOrHash: true,
        omitDefaultUserAgent: true,
        headers: { 'accept-encoding': 'identity' },
        requireExactRangeEnd: true,
        rejectTransparentEncoding: true,
        strictPartPath: true,
        allowArrayBufferFallback: false,
        preserveLastError: true,
        speedTracker: this.speedTracker,
        signal,
        onProgressDetail: (info) => {
          const fileBytes = Math.min(entry.size, Math.max(0, info.receivedBytes));
          if (info.deltaBytes <= 0 && fileBytes === lastReportedFileBytes) return;
          lastReportedFileBytes = fileBytes;
          this.update(
            {
              receivedBytes: Math.min(this.value.totalBytes, baseReceivedBytes + fileBytes),
              speedBytesPerSec: info.speedBytesPerSec,
            },
            info.shouldNotify,
          );
        },
        onMirrorFallback: (_failedUrl, _nextUrl, err) =>
          this.logError('artifact-mirror-fallback', err),
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw mapDownloadErrorToStoreError(err);
    }
    if (!(await matches(partial, entry, signal))) {
      await rm(partial, { force: true }).catch(() => {});
      throw new ArtifactStoreError('artifact-hash-mismatch');
    }
  }
}

export function createManifestArtifactStore(options: ManifestArtifactStoreOptions): ArtifactStore {
  const {
    id,
    stagingPrefix,
    files,
    buildUrls,
    allowedDomains,
    redirectAllowedDomains,
    verifyRoot,
    ...rest
  } = options;
  const catalog: ArtifactManifestCatalog = {
    id,
    stagingPrefix,
    files,
    buildUrls,
    allowedDomains,
    redirectAllowedDomains,
    verifyRoot,
  };
  return new ArtifactStore({ ...rest, catalog });
}
