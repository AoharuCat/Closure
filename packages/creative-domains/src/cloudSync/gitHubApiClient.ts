import { randomBytes } from 'node:crypto';
import type * as C from '@closure/shared-contracts';
import * as KG from './cloudSyncKeyGuard';
import { type CloudSyncDnsResolver, createCloudSyncGuardedFetch } from './cloudSyncNetworkGuard';
import { redactGitSecrets } from './gitHttpClient';
import { CloudSyncError } from './types';

export const DEFAULT_GITHUB_OAUTH_BASE_URL = 'https://github.com' as const;
export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com' as const;

type Obj = Record<string, unknown>;
const API_HDRS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'Closure-CloudSync',
} as const;
const OAUTH_HDRS = {
  accept: 'application/json',
  'content-type': 'application/x-www-form-urlencoded',
  'user-agent': 'Closure-CloudSync',
} as const;

export interface GitHubApiTransportOptions {
  readonly oauthBaseUrl?: string;
  readonly apiBaseUrl?: string;
  readonly allowInsecureHttp?: boolean;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly dnsLookup?: CloudSyncDnsResolver;
  readonly timeoutMs?: number;
}
export interface GitHubDeviceOAuthManagerOptions extends GitHubApiTransportOptions {
  readonly defaultClientId?: string;
  readonly maxActiveSessions?: number;
  readonly now?: () => number;
}
export type GitHubDeviceOAuthPollOutcome =
  | {
      readonly status: Exclude<C.CloudSyncGitOAuthPollStatus, 'authorized'>;
      readonly intervalSec: number;
    }
  | {
      readonly status: 'authorized';
      readonly intervalSec: number;
      readonly accessToken: string;
      readonly accountLogin: string;
    };

interface ActiveSession {
  readonly clientId: string;
  readonly deviceCode: string;
  readonly expiresAtMs: number;
  intervalSec: number;
  readonly abort: AbortController;
}

const trimSlash = (u: string) => u.trim().replace(/\/+$/, '');
const str = (o: Obj | undefined, k: string) =>
  typeof o?.[k] === 'string' ? (o[k] as string).trim() : '';
const joinSig = (a?: AbortSignal, b?: AbortSignal) =>
  !a || !b
    ? (a ?? b)
    : typeof AbortSignal.any === 'function'
      ? AbortSignal.any([a, b])
      : a.aborted
        ? a
        : b;

async function fetchJson(
  opts: GitHubApiTransportOptions,
  url: string,
  init: RequestInit,
  secrets: readonly string[] = [],
): Promise<{ status: number; ok: boolean; body: Obj }> {
  const fn = createCloudSyncGuardedFetch({
    allowRedirects: true,
    maxRedirects: 5,
    allowInsecureHttp: opts.allowInsecureHttp,
    baseFetch: opts.fetchFn,
    resolveHost: opts.dnsLookup,
    timeoutMs: opts.timeoutMs ?? 20_000,
  });
  let res: Response;
  try {
    res = await fn(url, init);
  } catch (err) {
    if (err instanceof CloudSyncError) {
      const clean = redactGitSecrets(err.message, secrets);
      if (clean === err.message) throw err;
      throw new CloudSyncError(err.code, clean, {
        statusCode: err.statusCode,
        retryable: err.retryable,
      });
    }
    const msg = redactGitSecrets(err instanceof Error ? err.message : String(err), secrets);
    throw new CloudSyncError('network-failed', `GitHub API failed: ${msg}`, { retryable: true });
  }
  let body: Obj = {};
  const text = await res.text();
  if (text.trim()) {
    try {
      const p = JSON.parse(text) as unknown;
      if (p && typeof p === 'object' && !Array.isArray(p)) body = p as Obj;
    } catch {
      /* non-JSON */
    }
  }
  return { status: res.status, ok: res.ok, body };
}

function failStatus(
  status: number,
  label: string,
  code: 'network-failed' | 'repo-create-failed' = 'network-failed',
): never {
  const errCode = status === 401 || status === 403 ? 'auth-failed' : code;
  throw new CloudSyncError(errCode, `${label} (HTTP ${status}).`, {
    statusCode: status,
    retryable: status >= 500,
  });
}

function assertTrustedUri(rawUri: string, oauthBase: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    throw new CloudSyncError('auth-failed', 'Invalid OAuth verification_uri.');
  }
  const allowed = new Set([new URL(DEFAULT_GITHUB_OAUTH_BASE_URL).origin]);
  try {
    allowed.add(new URL(oauthBase).origin);
  } catch {
    /* ignore */
  }
  if (!allowed.has(parsed.origin)) {
    throw new CloudSyncError('auth-failed', `Untrusted verification_uri origin: ${parsed.origin}`);
  }
  return parsed.href;
}

function parseOwnerRepo(repoUrl: string, apiBase?: string) {
  const direct = KG.parseGitHubOwnerRepo(repoUrl);
  if (direct || !apiBase) return direct;
  try {
    const parsed = new URL(KG.normalizeGitRepoUrl(repoUrl));
    if (parsed.origin !== new URL(apiBase).origin) return null;
    const segs = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (segs.length !== 2) return null;
    const [owner, repo] = [segs[0]!, segs[1]!.replace(/\.git$/i, '')];
    return owner && repo && owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..'
      ? { owner, repo }
      : null;
  } catch {
    return null;
  }
}

export async function fetchGitHubAuthenticatedUser(
  p: GitHubApiTransportOptions & { readonly token: string; readonly signal?: AbortSignal },
): Promise<{ login: string }> {
  const token = p.token.trim();
  if (!token) throw new CloudSyncError('auth-failed', 'GitHub access token is required.');
  const base = trimSlash(p.apiBaseUrl || DEFAULT_GITHUB_API_BASE_URL);
  const headers = { ...API_HDRS, authorization: `Bearer ${token}` };
  const r = await fetchJson(p, `${base}/user`, { method: 'GET', headers, signal: p.signal }, [
    token,
  ]);
  if (!r.ok) failStatus(r.status, 'GitHub /user failed');
  const login = str(r.body, 'login');
  if (!login) throw new CloudSyncError('auth-failed', 'GitHub /user missing login.');
  return { login };
}

export async function verifyGitHubRepository(
  p: GitHubApiTransportOptions & {
    readonly repoUrl: string;
    readonly token?: string;
    readonly signal?: AbortSignal;
  },
): Promise<C.CloudSyncGitVerifyRepoResult> {
  const target = parseOwnerRepo(p.repoUrl, p.apiBaseUrl);
  if (!target) return { exists: false, visibility: 'unknown' };
  const base = trimSlash(p.apiBaseUrl || DEFAULT_GITHUB_API_BASE_URL);
  const token = p.token?.trim();
  const headers = { ...API_HDRS, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const url = `${base}/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
  const r = await fetchJson(
    p,
    url,
    { method: 'GET', headers, signal: p.signal },
    token ? [token] : [],
  );
  if (r.status === 404) return { exists: false, visibility: 'unknown' };
  if (!r.ok) failStatus(r.status, 'GitHub repo verify failed');
  const perms = r.body.permissions as Obj | undefined;
  const ownerObj = r.body.owner as Obj | undefined;
  const branch = str(r.body, 'default_branch');
  return {
    exists: true,
    visibility:
      r.body.private === true ? 'private' : r.body.private === false ? 'public' : 'unknown',
    ...(typeof perms?.push === 'boolean' ? { canPush: perms.push } : {}),
    ownerLogin: str(ownerObj, 'login') || target.owner,
    repoFullName: str(r.body, 'full_name') || `${target.owner}/${target.repo}`,
    ...(branch ? { defaultBranch: branch } : {}),
  };
}

export async function createPrivateGitHubRepository(
  p: GitHubApiTransportOptions & {
    readonly repoName: string;
    readonly description?: string;
    readonly token: string;
    readonly signal?: AbortSignal;
  },
): Promise<C.CloudSyncGitCreatePrivateRepoResult> {
  const safeName = KG.assertSafeGitRepoName(p.repoName);
  const token = p.token.trim();
  if (!token) throw new CloudSyncError('auth-failed', 'GitHub access token is required.');
  const base = trimSlash(p.apiBaseUrl || DEFAULT_GITHUB_API_BASE_URL);
  const desc = p.description?.trim();
  const body = JSON.stringify({
    name: safeName,
    ...(desc ? { description: desc } : {}),
    private: true,
    auto_init: false,
  });
  const headers = {
    ...API_HDRS,
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  const r = await fetchJson(
    p,
    `${base}/user/repos`,
    { method: 'POST', headers, body, signal: p.signal },
    [token],
  );
  if (!r.ok) {
    const detail = str(r.body, 'message');
    failStatus(
      r.status,
      redactGitSecrets(`Create private repo failed${detail ? `: ${detail}` : ''}`, [token]),
      'repo-create-failed',
    );
  }
  if (r.body.private !== true)
    throw new CloudSyncError('repo-create-failed', 'Repo failed private verification.');
  const rawUrl = str(r.body, 'clone_url') || str(r.body, 'html_url');
  if (!rawUrl) throw new CloudSyncError('repo-create-failed', 'Missing repository URL.');
  return {
    repoUrl: KG.normalizeGitRepoUrl(rawUrl),
    fullName: str(r.body, 'full_name') || safeName,
    isPrivate: true,
  };
}

/** Manages GitHub OAuth Device Flow sessions with RAM-only `device_code`, TTL expiry, and abort cleanup. */
export class GitHubDeviceOAuthManager {
  private readonly opts: GitHubDeviceOAuthManagerOptions;
  private readonly sessions = new Map<string, ActiveSession>();

  constructor(options: GitHubDeviceOAuthManagerOptions = {}) {
    this.opts = options;
  }

  private nowMs = () => (this.opts.now ? this.opts.now() : Date.now());
  private oauthBase = () => trimSlash(this.opts.oauthBaseUrl || DEFAULT_GITHUB_OAUTH_BASE_URL);
  private prune(): void {
    const now = this.nowMs();
    for (const [id, s] of this.sessions.entries()) {
      if (s.expiresAtMs <= now) {
        s.abort.abort();
        this.sessions.delete(id);
      }
    }
  }

  get activeSessionCount(): number {
    this.prune();
    return this.sessions.size;
  }
  hasActiveSession(sessionId: string): boolean {
    this.prune();
    return this.sessions.has(sessionId);
  }

  async startDeviceFlow(
    p: { readonly clientId?: string; readonly scope?: string; readonly signal?: AbortSignal } = {},
  ): Promise<C.CloudSyncGitOAuthStartResult> {
    this.prune();
    const clientId = (p.clientId ?? this.opts.defaultClientId ?? '').trim();
    if (!clientId)
      throw new CloudSyncError('not-configured', 'GitHub OAuth Client ID is required.');
    const base = this.oauthBase();
    const body = new URLSearchParams({
      client_id: clientId,
      scope: p.scope?.trim() || 'repo',
    }).toString();
    const r = await fetchJson(this.opts, `${base}/login/device/code`, {
      method: 'POST',
      headers: OAUTH_HDRS,
      body,
      signal: p.signal,
    });
    if (!r.ok)
      throw new CloudSyncError('auth-failed', `OAuth start failed (HTTP ${r.status}).`, {
        statusCode: r.status,
      });
    const [deviceCode, userCode, rawUri] = [
      str(r.body, 'device_code'),
      str(r.body, 'user_code'),
      str(r.body, 'verification_uri'),
    ];
    if (!deviceCode || !userCode || !rawUri)
      throw new CloudSyncError('auth-failed', 'Malformed device code response.');
    const verificationUri = assertTrustedUri(rawUri, base);
    const expiresIn = Math.max(60, Math.min(3600, Number(r.body.expires_in) || 900));
    const intervalSec = Math.max(1, Math.min(60, Number(r.body.interval) || 5));
    const cap = Math.max(1, this.opts.maxActiveSessions ?? 8);
    while (this.sessions.size >= cap) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.cancel(oldest);
    }
    const sessionId = randomBytes(16).toString('hex');
    const expiresAtMs = this.nowMs() + expiresIn * 1000;
    this.sessions.set(sessionId, {
      clientId,
      deviceCode,
      expiresAtMs,
      intervalSec,
      abort: new AbortController(),
    });
    return {
      sessionId,
      userCode,
      verificationUri,
      expiresAt: new Date(expiresAtMs).toISOString(),
      intervalSec,
    };
  }

  async pollDeviceFlow(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<GitHubDeviceOAuthPollOutcome> {
    const s = this.sessions.get(sessionId);
    if (!s) return { status: 'cancelled', intervalSec: 5 };
    if (this.nowMs() >= s.expiresAtMs) {
      this.cancel(sessionId);
      return { status: 'expired', intervalSec: s.intervalSec };
    }
    const bodyStr = new URLSearchParams({
      client_id: s.clientId,
      device_code: s.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }).toString();
    let body: Obj;
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: OAUTH_HDRS,
        body: bodyStr,
        signal: joinSig(s.abort.signal, signal),
      };
      body = (
        await fetchJson(this.opts, `${this.oauthBase()}/login/oauth/access_token`, init, [
          s.deviceCode,
        ])
      ).body;
    } catch (err) {
      if (s.abort.signal.aborted) return { status: 'cancelled', intervalSec: s.intervalSec };
      throw err;
    }
    const accessToken = str(body, 'access_token');
    if (accessToken) {
      const { intervalSec } = s;
      this.sessions.delete(sessionId);
      const { login } = await fetchGitHubAuthenticatedUser({
        ...this.opts,
        token: accessToken,
        signal,
      });
      return { status: 'authorized', intervalSec, accessToken, accountLogin: login };
    }
    const err = str(body, 'error');
    if (err === 'authorization_pending') return { status: 'pending', intervalSec: s.intervalSec };
    if (err === 'slow_down') {
      const srv = typeof body.interval === 'number' ? body.interval : 0;
      s.intervalSec = Math.min(60, srv > s.intervalSec ? srv : s.intervalSec + 5);
      return { status: 'slow-down', intervalSec: s.intervalSec };
    }
    this.cancel(sessionId);
    if (err === 'expired_token') return { status: 'expired', intervalSec: s.intervalSec };
    if (err === 'access_denied') return { status: 'denied', intervalSec: s.intervalSec };
    const desc = redactGitSecrets(str(body, 'error_description') || err || 'unknown', [
      s.deviceCode,
    ]);
    throw new CloudSyncError('auth-failed', `GitHub OAuth failed: ${desc}`);
  }

  cancel(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    this.sessions.delete(sessionId);
    s.abort.abort();
    return true;
  }
  dispose(): void {
    for (const s of this.sessions.values()) s.abort.abort();
    this.sessions.clear();
  }
}
