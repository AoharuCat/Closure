import fs from 'node:fs';
import path from 'node:path';
import git, {
  type AuthCallback,
  type FetchResult,
  type HttpClient,
  type PushResult,
  type ServerRef,
} from 'isomorphic-git';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { assertStrictlyInside } from '@closure/shell-core/core/pathGuard';
import { redactGitSecrets } from './gitHttpClient';
import { CloudSyncError } from './types';

export const GIT_ZERO_OID = '0000000000000000000000000000000000000000' as const;
const REPO_HASH_RE = /^[a-f0-9]{8,64}$/i;
const CAS_RE =
  /non-fast-forward|not-fast-forward|fetch first|stale|cannot lock ref|tag-exists|rejected/i;
const mirrorLocks = new Map<string, Promise<void>>();

export interface GitRemoteTransportParams {
  readonly http: HttpClient;
  readonly url: string;
  readonly onAuth?: AuthCallback;
  readonly signal?: AbortSignal;
}

const lockKey = (d: string) =>
  process.platform === 'win32' ? path.resolve(d).toLowerCase() : path.resolve(d);

export const resolveDefaultGitMirrorsRoot = () =>
  path.join(resolveClosureDataDir(), 'cloud-sync', 'git-mirrors');

export function resolveBareMirrorPath(mirrorsRoot: string, repoHash: string): string {
  const hash = typeof repoHash === 'string' ? repoHash.trim().toLowerCase() : '';
  if (!REPO_HASH_RE.test(hash)) {
    throw new CloudSyncError('path-unsafe', `Invalid Git mirror repoHash: "${String(repoHash)}"`);
  }
  const root = path.resolve(mirrorsRoot);
  const mirrorDir = path.resolve(root, `${hash}.git`);
  try {
    assertStrictlyInside(root, mirrorDir);
  } catch (cause) {
    throw new CloudSyncError('path-unsafe', `Mirror path escapes mirrorsRoot.`, { cause });
  }
  return mirrorDir;
}

/** Serializes async operations per bare mirror directory inside the current process. */
export async function withMirrorLock<R>(gitdir: string, fn: () => Promise<R>): Promise<R> {
  const key = lockKey(gitdir);
  const prev = mirrorLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const tail = prev.then(() => new Promise<void>((r) => void (release = r)));
  mirrorLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (mirrorLocks.get(key) === tail) mirrorLocks.delete(key);
  }
}

/** Ensures `<mirrorsRoot>/<repoHash>.git` exists as an isolated bare Git mirror. */
export async function ensureBareMirror(mirrorsRoot: string, repoHash: string): Promise<string> {
  const gitdir = resolveBareMirrorPath(mirrorsRoot, repoHash);
  return withMirrorLock(gitdir, async () => {
    fs.mkdirSync(gitdir, { recursive: true });
    if (!fs.existsSync(path.join(gitdir, 'HEAD'))) {
      await git.init({ fs, bare: true, gitdir, defaultBranch: 'main' });
    }
    return gitdir;
  });
}

function getErrCode(err: unknown): string {
  const r = err as { code?: unknown; name?: unknown } | null;
  return typeof r?.code === 'string' ? r.code : typeof r?.name === 'string' ? r.name : '';
}

function mapGitError(err: unknown, ctx: string): CloudSyncError {
  if (err instanceof CloudSyncError) return err;
  const code = getErrCode(err);
  const r = err as {
    message?: unknown;
    statusCode?: unknown;
    data?: { statusCode?: unknown; prettyDetails?: unknown };
  } | null;
  const details = `${String(r?.message ?? '')} ${String(r?.data?.prettyDetails ?? '')}`;
  if (code === 'PushRejectedError' || (code === 'GitPushError' && CAS_RE.test(details))) {
    return new CloudSyncError('cas-conflict', `${ctx}: remote ref changed.`, { retryable: true });
  }
  const status =
    typeof r?.data?.statusCode === 'number'
      ? r.data.statusCode
      : typeof r?.statusCode === 'number'
        ? r.statusCode
        : undefined;
  if (status === 401 || status === 403) {
    return new CloudSyncError('auth-failed', `${ctx}: auth failed (HTTP ${status}).`, {
      statusCode: status,
    });
  }
  const safe = redactGitSecrets(err instanceof Error ? err.message : String(err));
  return new CloudSyncError('network-failed', `${ctx}: ${safe}`, {
    statusCode: status,
    retryable: status === undefined || status >= 500 || status === 429,
  });
}

export async function listRemoteRefsSafe(
  p: GitRemoteTransportParams & { readonly prefix?: string; readonly peelTags?: boolean },
): Promise<ServerRef[]> {
  p.signal?.throwIfAborted();
  try {
    return await git.listServerRefs({
      http: p.http,
      url: p.url,
      prefix: p.prefix,
      peelTags: p.peelTags ?? false,
      protocolVersion: 1,
      onAuth: p.onAuth,
    });
  } catch (err) {
    throw mapGitError(err, 'Git listServerRefs failed');
  }
}

export async function fetchRefSafe(
  p: GitRemoteTransportParams & {
    readonly gitdir: string;
    readonly ref: string;
    readonly remoteRef?: string;
    readonly tags?: boolean;
  },
): Promise<FetchResult> {
  p.signal?.throwIfAborted();
  const base = {
    fs,
    gitdir: p.gitdir,
    http: p.http,
    url: p.url,
    ref: p.ref,
    remoteRef: p.remoteRef,
    singleBranch: true,
    tags: p.tags ?? false,
    onAuth: p.onAuth,
  };
  try {
    return await git.fetch({ ...base, depth: 1 });
  } catch (err) {
    if (getErrCode(err) === 'RemoteCapabilityError') {
      p.signal?.throwIfAborted();
      try {
        return await git.fetch(base);
      } catch (retryErr) {
        throw mapGitError(retryErr, `Git fetch fallback failed (${p.ref})`);
      }
    }
    throw mapGitError(err, `Git fetch failed (${p.ref})`);
  }
}

export async function pushRefWithCas(
  p: GitRemoteTransportParams & {
    readonly gitdir: string;
    readonly ref: string;
    readonly remoteRef?: string;
    readonly expectedRemoteOid?: string | null;
    readonly deleteRef?: boolean;
    readonly remoteOidForDelete?: string;
  },
): Promise<PushResult> {
  p.signal?.throwIfAborted();
  const isDelete = p.deleteRef === true;
  const expected =
    p.expectedRemoteOid !== undefined
      ? (p.expectedRemoteOid ?? GIT_ZERO_OID).toLowerCase()
      : isDelete
        ? null
        : GIT_ZERO_OID;
  let casRejected = false;
  let wroteTempRef = false;

  if (isDelete) {
    const exists = await git.resolveRef({ fs, gitdir: p.gitdir, ref: p.ref }).then(
      () => true,
      () => false,
    );
    if (!exists) {
      const value = (p.remoteOidForDelete ?? p.expectedRemoteOid ?? GIT_ZERO_OID).toLowerCase();
      await git.writeRef({ fs, gitdir: p.gitdir, ref: p.ref, value, force: true });
      wroteTempRef = true;
    }
  }

  try {
    const result = await git.push({
      fs,
      gitdir: p.gitdir,
      http: p.http,
      url: p.url,
      ref: p.ref,
      remoteRef: p.remoteRef ?? p.ref,
      force: false,
      delete: isDelete,
      onAuth: p.onAuth,
      signal: p.signal,
      onPrePush: async (args) => {
        if (expected !== null && (args.remoteRef.oid || GIT_ZERO_OID).toLowerCase() !== expected) {
          casRejected = true;
          return false;
        }
        return true;
      },
    });
    if (casRejected)
      throw new CloudSyncError('cas-conflict', `Git CAS mismatch (${p.ref})`, { retryable: true });
    if (!result.ok) {
      const errs = Object.entries(result.refs ?? {})
        .filter(([, s]) => !s.ok)
        .map(([r, s]) => `${r}: ${s.error}`);
      const summary = redactGitSecrets([result.error ?? '', ...errs].filter(Boolean).join('; '));
      if (CAS_RE.test(summary))
        throw new CloudSyncError('cas-conflict', `CAS rejected: ${summary}`, { retryable: true });
      throw new CloudSyncError('network-failed', `Git push failed: ${summary || 'unknown error'}`);
    }
    return result;
  } catch (err) {
    if (casRejected)
      throw new CloudSyncError('cas-conflict', `Git CAS mismatch (${p.ref})`, { retryable: true });
    throw mapGitError(err, `Git push failed (${p.ref})`);
  } finally {
    if (isDelete || wroteTempRef) {
      await git.deleteRef({ fs, gitdir: p.gitdir, ref: p.ref }).catch(() => undefined);
    }
  }
}

export async function removeBareMirrorSafe(
  mirrorsRoot: string,
  repoHash: string,
): Promise<boolean> {
  const gitdir = resolveBareMirrorPath(mirrorsRoot, repoHash);
  return withMirrorLock(gitdir, async () => {
    if (!fs.existsSync(gitdir)) return false;
    if (fs.lstatSync(gitdir).isSymbolicLink()) {
      throw new CloudSyncError('path-unsafe', `Refusing to remove symlink mirror: ${gitdir}`);
    }
    await fs.promises.rm(gitdir, { recursive: true, force: true });
    return true;
  });
}
