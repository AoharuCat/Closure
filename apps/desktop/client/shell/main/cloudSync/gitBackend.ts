import fs from 'node:fs';
import type * as C from '@closure/shared-contracts';
import git from 'isomorphic-git';
import * as KG from '@closure/creative-domains/cloudSync/cloudSyncKeyGuard';
import { type CloudSyncDnsResolver, classifyEndpoint } from '@closure/creative-domains/cloudSync/cloudSyncNetworkGuard';
import type { CloudSyncRemoteAdapter, RemoteProjectTarget } from './cloudSyncRemoteAdapter';
import * as Snap from './cloudSyncSnapshotService';
import * as Ops from './gitBackendOps';
import { type GitHttpAuth, createCloudSyncGitHttpClient } from '@closure/creative-domains/cloudSync/gitHttpClient';
import { verifyGitHubRepository } from '@closure/creative-domains/cloudSync/gitHubApiClient';
import * as Mirror from '@closure/creative-domains/cloudSync/gitMirrorManager';
import * as TreeCodec from '@closure/creative-domains/cloudSync/gitTreeCodec';
import * as Tree from '@closure/creative-domains/cloudSync/portableSyncTree';
import * as T from '@closure/creative-domains/cloudSync/types';

export {
  buildSnapshotTagRef,
  deriveBookBranchName,
  generateGitSnapshotId,
  shortSyncId,
} from './gitBackendOps';

const HARD_TEST_ERRS = new Set<C.CloudSyncErrorCode>([
  'repo-not-private',
  'ssrf-metadata-blocked',
  'insecure-http-blocked',
  'path-unsafe',
]);

export interface GitRemoteAdapterOptions {
  readonly config: T.GitBackendConfig;
  readonly credentials: T.GitCredentials | null;
  readonly mirrorsRoot?: string;
  readonly apiBaseUrl?: string;
  readonly chunkThresholdBytes?: number;
  readonly chunkSizeBytes?: number;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly dnsLookup?: CloudSyncDnsResolver;
  readonly timeoutMs?: number;
}

function buildAuth(cfg: T.GitBackendConfig, cr: T.GitCredentials | null): GitHttpAuth | undefined {
  const password = cr?.token?.trim() || '';
  if (!password) return undefined;
  const username =
    cfg.authMode === 'generic-https'
      ? cr?.username?.trim() || cfg.username.trim() || 'git'
      : 'x-access-token';
  return { type: 'basic', username, password };
}

function isGitHubTarget(repoUrl: string, apiBaseUrl?: string): boolean {
  if (KG.parseGitHubOwnerRepo(repoUrl)) return true;
  if (!apiBaseUrl) return false;
  try {
    return new URL(repoUrl).origin === new URL(apiBaseUrl).origin;
  } catch {
    return false;
  }
}

/** Creates a `CloudSyncRemoteAdapter` backed by isolated bare Git mirrors and Smart HTTP. */
export function createGitRemoteAdapter(opts: GitRemoteAdapterOptions): CloudSyncRemoteAdapter {
  const { config: cfg, credentials: cr, apiBaseUrl, fetchFn, dnsLookup, timeoutMs } = opts;
  const defUrl = cfg.repoUrl.trim() ? KG.normalizeGitRepoUrl(cfg.repoUrl) : '';
  const defHash = defUrl ? KG.computeGitMirrorHash(defUrl) : undefined;
  const mirrorsRoot = opts.mirrorsRoot ?? Mirror.resolveDefaultGitMirrorsRoot();
  const httpBase = {
    allowInsecureHttp: cfg.allowInsecureHttp,
    fetchFn,
    dnsLookup,
    timeoutMs,
    auth: buildAuth(cfg, cr),
  };
  const ghBase = {
    token: cr?.token,
    apiBaseUrl,
    allowInsecureHttp: cfg.allowInsecureHttp,
    fetchFn,
    dnsLookup,
    timeoutMs,
  };
  const makeHttp = (signal?: AbortSignal) => createCloudSyncGitHttpClient({ ...httpBase, signal });

  const ctx: Ops.GitOpsContext = {
    chunkThresholdBytes: opts.chunkThresholdBytes,
    chunkSizeBytes: opts.chunkSizeBytes,
    repoOf(target) {
      const customUrl = target?.customGitRepoUrl?.trim();
      if (customUrl) {
        const url = KG.normalizeGitRepoUrl(customUrl);
        const branch = target?.customGitBranch?.trim()
          ? KG.assertSafeBookBranchName(target.customGitBranch)
          : 'main';
        return { url, hash: KG.computeGitMirrorHash(url), custom: true, branch };
      }
      if (!defUrl || !defHash) {
        throw new T.CloudSyncError('not-configured', 'Git repository URL is required.');
      }
      return { url: defUrl, hash: defHash, custom: false };
    },
    async withLock(repo, fn) {
      const gitdir = await Mirror.ensureBareMirror(mirrorsRoot, repo.hash);
      return Mirror.withMirrorLock(gitdir, () => fn(gitdir));
    },
    listRefs: (url, prefix, signal, peelTags = false) =>
      Mirror.listRemoteRefsSafe({ http: makeHttp(signal), url, prefix, peelTags, signal }),
    async exactRef(url, ref, signal) {
      const refs = await ctx.listRefs(url, ref, signal);
      return refs.find((r) => r.ref === ref && Ops.isValidGitOid(r.oid))?.oid ?? null;
    },
    async fetchObj(gitdir, url, ref, oid, signal, tags = false) {
      if (!(await Ops.hasLocalGitObj(gitdir, oid))) {
        await Mirror.fetchRefSafe({
          gitdir,
          http: makeHttp(signal),
          url,
          ref,
          remoteRef: ref,
          tags,
          signal,
        });
      }
    },
    pushCas: (gitdir, url, ref, exp, signal, deleteOid) =>
      Mirror.pushRefWithCas({
        gitdir,
        http: makeHttp(signal),
        url,
        ref,
        remoteRef: ref,
        expectedRemoteOid: deleteOid ? undefined : exp,
        deleteRef: Boolean(deleteOid),
        remoteOidForDelete: deleteOid,
        signal,
      }),
    async assertPrivate(repoUrl, signal) {
      if (cfg.allowPublicRepo || !isGitHubTarget(repoUrl, apiBaseUrl)) return;
      const res = await verifyGitHubRepository({ ...ghBase, repoUrl, signal });
      if (res.visibility === 'public' || (res.exists && res.visibility !== 'private')) {
        throw new T.CloudSyncError(
          'repo-not-private',
          `Repository "${res.repoFullName ?? repoUrl}" is not private; explicit authorization required.`,
        );
      }
    },
  };

  async function findBookRef(
    syncId: string,
    target: RemoteProjectTarget | undefined,
    repo: Ops.GitRepoHandle,
    gitdir: string,
    signal?: AbortSignal,
  ): Promise<{ branch: string; fullRef: string; oid: string } | null> {
    const direct = repo.custom
      ? repo.branch!
      : target?.gitBranch?.trim()
        ? KG.assertSafeBookBranchName(target.gitBranch)
        : null;
    if (direct) {
      const fullRef = `refs/heads/${direct}`;
      const oid = await ctx.exactRef(repo.url, fullRef, signal);
      if (oid) return { branch: direct, fullRef, oid };
      if (repo.custom) return null;
    }
    const suf = `-${Ops.shortSyncId(syncId)}`;
    for (const r of await ctx.listRefs(repo.url, 'refs/heads/book/', signal)) {
      if (
        !r.ref.startsWith('refs/heads/book/') ||
        !r.ref.toLowerCase().endsWith(suf) ||
        !Ops.isValidGitOid(r.oid)
      ) {
        continue;
      }
      await ctx.fetchObj(gitdir, repo.url, r.ref, r.oid, signal);
      const raw = await TreeCodec.readRawBlobAtPath(
        gitdir,
        r.oid,
        T.CLOUD_SYNC_GIT_MANIFEST_REL_PATH,
      );
      try {
        if (raw && Ops.parseJsonBytes<{ syncId?: string }>(raw).syncId === syncId) {
          return { branch: r.ref.slice('refs/heads/'.length), fullRef: r.ref, oid: r.oid };
        }
      } catch {
        /* skip malformed manifest */
      }
    }
    return null;
  }

  return {
    kind: 'git',
    endpoint: defUrl,
    endpointClass: classifyEndpoint(defUrl),
    ...(defHash ? { repoHash: defHash } : {}),

    async testConnection(signal) {
      const start = Date.now();
      const repo = ctx.repoOf();
      await ctx.assertPrivate(repo.url, signal);
      try {
        await ctx.listRefs(repo.url, undefined, signal);
        return {
          ok: true,
          latencyMs: Math.max(0, Date.now() - start),
          endpointClass: classifyEndpoint(repo.url),
        };
      } catch (err) {
        if (err instanceof T.CloudSyncError && HARD_TEST_ERRS.has(err.code)) throw err;
        const e =
          err instanceof T.CloudSyncError
            ? err
            : new T.CloudSyncError('network-failed', String(err));
        return {
          ok: false,
          latencyMs: Math.max(0, Date.now() - start),
          endpointClass: classifyEndpoint(repo.url),
          errorCode: e.code,
          detail: e.message,
        };
      }
    },

    async listRemoteProjects(signal) {
      const repo = ctx.repoOf();
      const refs = await ctx.listRefs(repo.url, 'refs/heads/book/', signal);
      if (!refs.length) return [];
      return ctx.withLock(repo, async (gitdir) => {
        const out: C.CloudSyncRemoteProjectSummary[] = [];
        for (const r of refs) {
          if (!r.ref.startsWith('refs/heads/book/') || !Ops.isValidGitOid(r.oid)) continue;
          await ctx.fetchObj(gitdir, repo.url, r.ref, r.oid, signal);
          const rd = await TreeCodec.readTreeEntries(gitdir, r.oid);
          const hm = rd.headMeta;
          const sid = hm?.syncId || rd.manifest?.syncId;
          if (!sid) continue;
          const st = Ops.sumTreeStats(rd.entries);
          const localOnly = hm?.localModelOnly ?? rd.manifest?.localModelOnly;
          out.push({
            syncId: sid,
            title: hm?.title || rd.manifest?.title || r.ref.slice('refs/heads/'.length),
            headId: r.oid,
            updatedAt: hm?.updatedAt || rd.manifest?.createdAt || new Date(0).toISOString(),
            deviceName: hm?.deviceName || rd.manifest?.deviceName || 'git',
            fileCount: hm?.fileCount ?? st.fileCount,
            totalBytes: hm?.totalBytes ?? st.totalBytes,
            ...(localOnly !== undefined ? { localModelOnly: localOnly } : {}),
          });
        }
        return Ops.sortByDescTime(out, (x) => x.updatedAt);
      });
    },

    readProjectHeadAndTree(syncId, target) {
      const sid = KG.assertSafeCloudSyncId(syncId, 'syncId');
      const repo = ctx.repoOf(target);
      return ctx.withLock(repo, async (gitdir) => {
        const hit = await findBookRef(sid, target, repo, gitdir, target?.signal);
        if (!hit) return null;
        await ctx.fetchObj(gitdir, repo.url, hit.fullRef, hit.oid, target?.signal);
        const [{ commit }, rd] = await Promise.all([
          git.readCommit({ fs, gitdir, oid: hit.oid }),
          TreeCodec.readTreeEntries(gitdir, hit.oid),
        ]);
        const iso = new Date(commit.committer.timestamp * 1000).toISOString();
        const st = Ops.sumTreeStats(rd.entries);
        const tree =
          rd.manifest ??
          Ops.synthFallbackTree(sid, hit.branch, iso, commit.author.name || 'git', rd.entries);
        const hm = rd.headMeta;
        const localOnly = hm?.localModelOnly ?? tree.localModelOnly;
        return {
          head: {
            schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
            syncId: hm?.syncId || tree.syncId || sid,
            headId: hit.oid,
            ...(commit.parent[0] ? { parentHeadId: commit.parent[0] } : {}),
            manifestKey: T.CLOUD_SYNC_GIT_MANIFEST_REL_PATH,
            manifestSha256: Ops.sha256Hex(hit.oid),
            title: hm?.title || tree.title,
            updatedAt: hm?.updatedAt || tree.createdAt || iso,
            deviceId: hm?.deviceId || tree.deviceId,
            deviceName: hm?.deviceName || tree.deviceName,
            fileCount: hm?.fileCount ?? st.fileCount,
            totalBytes: hm?.totalBytes ?? st.totalBytes,
            ...(localOnly !== undefined ? { localModelOnly: localOnly } : {}),
          },
          tree,
          etag: hit.oid,
          gitBranch: hit.branch,
        };
      });
    },

    readProjectTreeByHeadId(syncId, headId, target) {
      KG.assertSafeCloudSyncId(syncId, 'syncId');
      if (!Ops.GIT_OID_RE.test(headId)) return Promise.resolve(null);
      return ctx.withLock(ctx.repoOf(target), async (gitdir) =>
        (await Ops.hasLocalGitObj(gitdir, headId))
          ? (await TreeCodec.readTreeEntries(gitdir, headId)).manifest
          : null,
      );
    },

    downloadProjectEntry(syncId, entry, dlOpts) {
      const sid = KG.assertSafeCloudSyncId(syncId, 'syncId');
      const repo = ctx.repoOf(dlOpts);
      return ctx.withLock(repo, async (gitdir) => {
        let oid: string;
        if (dlOpts?.snapshotId) {
          const ref = Ops.buildSnapshotTagRef(sid, dlOpts.snapshotId);
          let tagOid = await git.resolveRef({ fs, gitdir, ref }).catch(() => null);
          if (!tagOid || !(await Ops.hasLocalGitObj(gitdir, tagOid))) {
            tagOid = await ctx.exactRef(repo.url, ref, dlOpts.signal);
            if (!tagOid) throw new T.CloudSyncError('snapshot-not-found', `Missing tag: ${ref}`);
            await ctx.fetchObj(gitdir, repo.url, ref, tagOid, dlOpts.signal, true);
          }
          oid = (await git.readTag({ fs, gitdir, oid: tagOid })).tag.object;
        } else if (dlOpts?.headId && Ops.GIT_OID_RE.test(dlOpts.headId)) {
          oid = dlOpts.headId;
          if (!(await Ops.hasLocalGitObj(gitdir, oid))) {
            const hit = await findBookRef(sid, dlOpts, repo, gitdir, dlOpts.signal);
            if (hit?.oid !== oid) {
              throw new T.CloudSyncError('integrity-mismatch', `Commit unavailable: ${oid}`);
            }
            await ctx.fetchObj(gitdir, repo.url, hit.fullRef, hit.oid, dlOpts.signal);
          }
        } else {
          const hit = await findBookRef(sid, dlOpts, repo, gitdir, dlOpts?.signal);
          if (!hit) throw new T.CloudSyncError('integrity-mismatch', `Branch missing: ${sid}`);
          await ctx.fetchObj(gitdir, repo.url, hit.fullRef, hit.oid, dlOpts?.signal);
          oid = hit.oid;
        }
        const bytes = await TreeCodec.readBlobAtPath(gitdir, oid, entry.path, { entry });
        if (!bytes) throw new T.CloudSyncError('integrity-mismatch', `Missing blob: ${entry.path}`);
        if (!entry.chunked && entry.sha256 && Ops.sha256Hex(bytes) !== entry.sha256.toLowerCase()) {
          throw new T.CloudSyncError('integrity-mismatch', `Checksum mismatch: ${entry.path}`);
        }
        return bytes;
      });
    },

    async pushProjectTreeCas(p) {
      const sid = KG.assertSafeCloudSyncId(p.state.syncId, 'syncId');
      const sig = p.signal ?? p.target?.signal;
      const repo = ctx.repoOf(p.target);
      await ctx.assertPrivate(repo.url, sig);
      return ctx.withLock(repo, async (gitdir) => {
        const now = p.now ?? new Date();
        const iso = now.toISOString();
        const cand = p.target?.gitBranch?.trim() || p.state.gitBranch?.trim();
        const branch = repo.custom
          ? repo.branch!
          : cand && (cand.startsWith('book/') || p.state.lastSyncedRepoHash === repo.hash)
            ? KG.assertSafeBookBranchName(cand)
            : ((await findBookRef(sid, p.target, repo, gitdir, sig))?.branch ??
              Ops.deriveBookBranchName(sid, p.localTree.title));
        const ref = `refs/heads/${branch}`;
        const exp =
          p.ifNoneMatch !== '*' && Ops.isValidGitOid(p.parentHeadId) ? p.parentHeadId : null;
        const w = await TreeCodec.writeTreeFromEntries({
          gitdir,
          manifest: { ...p.localTree, createdAt: iso },
          loadBytes: async (rel) => {
            const direct =
              p.overrideEntries?.get(rel) ??
              Snap.readLocalPortableBytes(p.projectPath, rel, p.virtualEntries);
            if (direct) return direct;
            if (exp && (await Ops.hasLocalGitObj(gitdir, exp))) {
              return TreeCodec.readBlobAtPath(gitdir, exp, rel, {
                entry: p.localTree.entries[rel],
              });
            }
            return null;
          },
          chunkThresholdBytes: opts.chunkThresholdBytes,
          chunkSizeBytes: p.chunkSizeBytes ?? opts.chunkSizeBytes,
        });
        const headId = await TreeCodec.commitGitTree({
          gitdir,
          treeOid: w.treeOid,
          parents: exp ? [exp] : [],
          message: `sync(${p.deviceName}): ${p.localTree.title}`,
          ref,
          timestampSec: Math.floor(now.getTime() / 1000),
        });
        await ctx.pushCas(gitdir, repo.url, ref, exp, sig);
        const nextState: T.LocalSyncState = {
          ...p.state,
          enabled: true,
          lastSyncedHeadId: headId,
          lastSyncedBackend: 'git',
          lastSyncedRepoHash: repo.hash,
          gitBranch: branch,
          lastSyncedAt: iso,
          remoteEtag: headId,
          baseTree: w.manifest,
          lastErrorCode: undefined,
          lastErrorMessage: undefined,
          unresolvedConflicts: undefined,
        };
        Tree.writeLocalSyncState(p.projectPath, nextState);
        return {
          headId,
          updatedAt: iso,
          etag: headId,
          gitBranch: branch,
          repoHash: repo.hash,
          tree: w.manifest,
          nextState,
        };
      });
    },

    listSnapshots: (syncId, target) => Ops.listGitSnapshots(ctx, syncId, target),
    createSnapshot: (p) => Ops.createGitSnapshot(ctx, p),
    readSnapshotManifest: (syncId, snapshotId, target) =>
      Ops.readGitSnapshotManifest(ctx, syncId, snapshotId, target),
    deleteSnapshot: (syncId, snapshotId, target) =>
      Ops.deleteGitSnapshot(ctx, syncId, snapshotId, target),
    pruneSnapshots: (syncId, keepCount, target) =>
      Ops.pruneGitSnapshots(ctx, syncId, keepCount, target),
    readGlobalBundle: (signal) => Ops.readGitGlobalBundle(ctx, signal),
    pushGlobalBundle: (p) => Ops.pushGitGlobalBundle(ctx, p),
  };
}
