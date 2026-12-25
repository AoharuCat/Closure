import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import type {
  TavernAllowlistDecision,
  TavernDomainAllowlistEntry,
} from '@closure/shared-contracts';
import {
  isShowcaseSandboxTarget,
  ShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { DnsLookupFn } from '@closure/shell-core/research/netGuard';
import {
  allowlistKey,
  defaultResolveHost,
  executePinnedAllowlistFetch,
  waitWithAbort,
  type TavernCleanExternalFetchRequest,
  type TavernCleanExternalFetchResponse,
  type TavernPendingAllowlistRequest,
  type VerifiedPublicAddress,
} from './allowlistFetchExecutor';
import {
  assertPublicHostnameLexical,
  createPinnedPublicLookup,
  executeDnsPinnedNodeFetch,
  isPrivateOrReservedIp,
  isPrivateOrReservedIpv4,
  isPrivateOrReservedIpv6,
  isVirtualBridgeUrl,
  normalizeAllowlistHostname,
  sanitizeCleanExternalHeaders,
  TAVERN_VIRTUAL_BRIDGE_HOST,
  TAVERN_VIRTUAL_BRIDGE_ORIGIN,
  TavernAllowlistError,
  type TavernAllowlistErrorCode,
} from './ssrfPublicIpGuard';

export {
  assertPublicHostnameLexical,
  createPinnedPublicLookup,
  executeDnsPinnedNodeFetch,
  isPrivateOrReservedIp,
  isPrivateOrReservedIpv4,
  isPrivateOrReservedIpv6,
  isVirtualBridgeUrl,
  normalizeAllowlistHostname,
  sanitizeCleanExternalHeaders,
  TAVERN_VIRTUAL_BRIDGE_HOST,
  TAVERN_VIRTUAL_BRIDGE_ORIGIN,
  TavernAllowlistError,
  type TavernAllowlistDecision,
  type TavernAllowlistErrorCode,
  type TavernCleanExternalFetchRequest,
  type TavernCleanExternalFetchResponse,
  type TavernDomainAllowlistEntry,
  type TavernPendingAllowlistRequest,
};

/**
 * R3 Default-Deny Outbound Network Guard + `(projectId | '*', scriptId, hostname)` Allowlist
 * + Credential-Free Clean Proxy Fetch.
 */

export const DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_EXTERNAL_FETCH_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_APPROVAL_TIMEOUT_MS = 30_000;

export type TavernAllowlistResolution = TavernAllowlistDecision | 'deny_once';

export interface DomainAllowlistGuardOptions {
  readonly initialEntries?: readonly TavernDomainAllowlistEntry[];
  readonly onEntriesChanged?: (
    entries: readonly TavernDomainAllowlistEntry[],
  ) => void | Promise<void>;
  readonly onPendingApproval?: (request: TavernPendingAllowlistRequest) => void;
  readonly onAuditBlocked?: (event: {
    projectId: string;
    scriptId: string;
    url: string;
    hostname: string;
    code: TavernAllowlistErrorCode;
    reason: string;
  }) => void;
  readonly resolveHost?: DnsLookupFn;
  readonly baseFetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly approvalTimeoutMs?: number;
  readonly knownSecretsProvider?: () => Iterable<string | null | undefined>;
}

interface PendingWaiter {
  readonly request: TavernPendingAllowlistRequest;
  readonly promise: Promise<boolean>;
  readonly resolve: (allowed: boolean) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class TavernDomainAllowlistGuard {
  private readonly entries = new Map<string, TavernDomainAllowlistEntry>();
  private readonly pendingById = new Map<string, PendingWaiter>();
  private readonly pendingByScopeKey = new Map<string, PendingWaiter>();
  private readonly resolveHostFn: DnsLookupFn;
  private readonly injectedBaseFetch?: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly approvalTimeoutMs: number;
  private readonly options: DomainAllowlistGuardOptions;

  constructor(options: DomainAllowlistGuardOptions = {}) {
    this.options = options;
    this.resolveHostFn = options.resolveHost ?? defaultResolveHost;
    this.injectedBaseFetch = options.baseFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_EXTERNAL_FETCH_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_EXTERNAL_FETCH_MAX_BYTES;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    for (const entry of options.initialEntries ?? []) {
      const normalized: TavernDomainAllowlistEntry = {
        ...entry,
        hostname: normalizeAllowlistHostname(entry.hostname),
      };
      this.entries.set(
        allowlistKey(normalized.projectId, normalized.scriptId, normalized.hostname),
        normalized,
      );
    }
  }

  listEntries(): TavernDomainAllowlistEntry[] {
    return [...this.entries.values()];
  }

  listPendingRequests(): TavernPendingAllowlistRequest[] {
    return [...this.pendingById.values()].map((w) => w.request);
  }

  setRule(
    projectId: string,
    scriptId: string,
    hostname: string,
    decision: Exclude<TavernAllowlistDecision, 'allow_once'>,
  ): TavernDomainAllowlistEntry {
    const normHost = normalizeAllowlistHostname(hostname);
    const key = allowlistKey(projectId, scriptId, normHost);
    const prev = this.entries.get(key);
    const now = new Date().toISOString();
    const rec: TavernDomainAllowlistEntry = {
      id: prev?.id ?? `al_${randomUUID()}`,
      projectId,
      scriptId,
      hostname: normHost,
      decision,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    this.entries.set(key, rec);
    void Promise.resolve(this.options.onEntriesChanged?.(this.listEntries())).catch(
      () => undefined,
    );
    return rec;
  }

  revokeRule(projectId: string, scriptId: string, hostname: string): boolean {
    const deleted = this.entries.delete(allowlistKey(projectId, scriptId, hostname));
    if (deleted)
      void Promise.resolve(this.options.onEntriesChanged?.(this.listEntries())).catch(
        () => undefined,
      );
    return deleted;
  }

  revokeRuleById(entryId: string): boolean {
    for (const [k, v] of this.entries.entries()) {
      if (v.id === entryId) {
        this.entries.delete(k);
        void Promise.resolve(this.options.onEntriesChanged?.(this.listEntries())).catch(
          () => undefined,
        );
        return true;
      }
    }
    return false;
  }

  lookupRule(
    projectId: string,
    scriptId: string,
    hostname: string,
  ): TavernDomainAllowlistEntry | undefined {
    const normHost = normalizeAllowlistHostname(hostname);
    return (
      this.entries.get(allowlistKey(projectId, scriptId, normHost)) ??
      this.entries.get(allowlistKey('*', scriptId, normHost))
    );
  }

  resolvePendingApproval(
    requestId: string,
    resolution: TavernAllowlistResolution,
    scope: 'project' | 'global' = 'project',
  ): boolean {
    const waiter = this.pendingById.get(requestId);
    if (!waiter) return false;
    this.cleanupPending(waiter);
    const scopeProject = scope === 'global' ? '*' : waiter.request.projectId;
    if (resolution === 'allow_permanent') {
      this.setRule(
        scopeProject,
        waiter.request.scriptId,
        waiter.request.hostname,
        'allow_permanent',
      );
      waiter.resolve(true);
    } else if (resolution === 'allow_once') {
      waiter.resolve(true);
    } else if (resolution === 'deny_permanent') {
      this.setRule(
        scopeProject,
        waiter.request.scriptId,
        waiter.request.hostname,
        'deny_permanent',
      );
      waiter.resolve(false);
    } else {
      waiter.resolve(false);
    }
    return true;
  }

  cancelPendingForProject(projectId: string): number {
    let count = 0;
    for (const waiter of [...this.pendingById.values()]) {
      if (waiter.request.projectId === projectId) {
        this.cleanupPending(waiter);
        waiter.resolve(false);
        count += 1;
      }
    }
    return count;
  }

  cancelAllPending(): void {
    for (const waiter of [...this.pendingById.values()]) {
      this.cleanupPending(waiter);
      waiter.resolve(false);
    }
  }

  private cleanupPending(waiter: PendingWaiter): void {
    clearTimeout(waiter.timer);
    this.pendingById.delete(waiter.request.requestId);
    const sk = allowlistKey(
      waiter.request.projectId,
      waiter.request.scriptId,
      waiter.request.hostname,
    );
    if (this.pendingByScopeKey.get(sk) === waiter) this.pendingByScopeKey.delete(sk);
  }

  async assertPublicAddress(rawUrl: string): Promise<VerifiedPublicAddress> {
    const { parsed, hostname } = assertPublicHostnameLexical(rawUrl);
    if (isIP(hostname) !== 0) return { parsed, hostname, pinnedIp: hostname };
    let addresses: string[];
    try {
      addresses = await this.resolveHostFn(hostname);
    } catch {
      throw new TavernAllowlistError(
        'dns-failed',
        rawUrl,
        `DNS resolution failed for "${hostname}"`,
        hostname,
      );
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new TavernAllowlistError(
        'dns-failed',
        rawUrl,
        `DNS returned no addresses for "${hostname}"`,
        hostname,
      );
    }
    for (const addr of addresses) {
      if (isPrivateOrReservedIp(addr)) {
        throw new TavernAllowlistError(
          'ssrf-private-blocked',
          rawUrl,
          `DNS resolved "${hostname}" to private/reserved address "${addr}"`,
          hostname,
        );
      }
    }
    return { parsed, hostname, pinnedIp: addresses[0]! };
  }

  /**
   * Synchronous policy check for Electron `session.webRequest.onBeforeRequest`.
   * Blocks ALL direct `http(s)://` / `ws(s)://` / `file://` / `data:text/html` egress at Chromium level.
   */
  evaluateWebRequest(rawUrl: string): { cancel: boolean; reason?: string } {
    if (
      rawUrl === 'about:blank' ||
      rawUrl === 'about:srcdoc' ||
      rawUrl === 'closure-tavern-sandbox://sandbox/index.html' ||
      rawUrl.startsWith('blob:')
    ) {
      return { cancel: false };
    }
    if (/^data:(?:image|font|text\/css|application\/octet-stream)\b/i.test(rawUrl)) {
      return { cancel: false };
    }
    return { cancel: true, reason: `sandbox-direct-network-blocked:${rawUrl.slice(0, 120)}` };
  }

  async authorizeExternalRequest(
    req: TavernCleanExternalFetchRequest,
  ): Promise<VerifiedPublicAddress> {
    if (isShowcaseSandboxTarget({ projectId: req.projectId, projectDir: req.projectDir })) {
      throw new ShowcaseSandboxReadonlyError('billing', req.projectId);
    }

    let parsed: URL;
    let hostname: string;
    let pinnedIp: string;
    try {
      const checked = await this.assertPublicAddress(req.url);
      parsed = checked.parsed;
      hostname = checked.hostname;
      pinnedIp = checked.pinnedIp;
    } catch (err) {
      if (err instanceof TavernAllowlistError) {
        this.options.onAuditBlocked?.({
          projectId: req.projectId,
          scriptId: req.scriptId,
          url: req.url,
          hostname: err.hostname ?? '',
          code: err.code,
          reason: err.message,
        });
      }
      throw err;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new TavernAllowlistError(
        'scheme-blocked',
        req.url,
        `Proxy fetch only supports http/https: ${parsed.protocol}`,
        hostname,
      );
    }

    const existing = this.lookupRule(req.projectId, req.scriptId, hostname);
    if (existing?.decision === 'allow_permanent') return { parsed, hostname, pinnedIp };
    if (existing?.decision === 'deny_permanent') {
      this.options.onAuditBlocked?.({
        projectId: req.projectId,
        scriptId: req.scriptId,
        url: req.url,
        hostname,
        code: 'denied-permanent',
        reason: 'Host is permanently denied for this script.',
      });
      throw new TavernAllowlistError(
        'denied-permanent',
        req.url,
        `Host "${hostname}" is permanently denied for script "${req.scriptId}".`,
        hostname,
      );
    }

    if (!this.options.onPendingApproval) {
      this.options.onAuditBlocked?.({
        projectId: req.projectId,
        scriptId: req.scriptId,
        url: req.url,
        hostname,
        code: 'denied-default',
        reason: 'Default-deny: host not in allowlist.',
      });
      throw new TavernAllowlistError(
        'denied-default',
        req.url,
        `Host "${hostname}" is blocked by default allowlist policy.`,
        hostname,
      );
    }

    const sk = allowlistKey(req.projectId, req.scriptId, hostname);
    let waiter = this.pendingByScopeKey.get(sk);
    if (!waiter) {
      const now = Date.now();
      const requestId = `taw_${randomUUID()}`;
      const pendingReq: TavernPendingAllowlistRequest = {
        requestId,
        projectId: req.projectId,
        scriptId: req.scriptId,
        scriptName: req.scriptName ?? req.scriptId,
        hostname,
        path: `${parsed.pathname}${parsed.search}`,
        url: parsed.href,
        method: (req.method ?? 'GET').toUpperCase(),
        requestedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.approvalTimeoutMs).toISOString(),
      };
      let resolveFn!: (allowed: boolean) => void;
      const promise = new Promise<boolean>((resolve) => {
        resolveFn = resolve;
      });
      const timer = setTimeout(() => {
        const current = this.pendingById.get(requestId);
        if (current) {
          this.cleanupPending(current);
          current.resolve(false);
        }
      }, this.approvalTimeoutMs);
      waiter = { request: pendingReq, promise, resolve: resolveFn, timer };
      this.pendingById.set(requestId, waiter);
      this.pendingByScopeKey.set(sk, waiter);
      this.options.onPendingApproval(pendingReq);
    }

    const allowed = await waitWithAbort(waiter.promise, req.signal, parsed.href, hostname);
    if (!allowed) {
      this.options.onAuditBlocked?.({
        projectId: req.projectId,
        scriptId: req.scriptId,
        url: req.url,
        hostname,
        code: 'approval-timeout',
        reason: 'Approval denied, cancelled, or timed out (Fail-Closed).',
      });
      throw new TavernAllowlistError(
        'denied-default',
        req.url,
        `External request to "${hostname}" was not approved.`,
        hostname,
      );
    }
    return { parsed, hostname, pinnedIp };
  }

  /**
   * Executes a DNS-pinned, credential-free clean proxy fetch after full authorization + SSRF verification.
   */
  async executeCleanExternalFetch(
    req: TavernCleanExternalFetchRequest,
  ): Promise<TavernCleanExternalFetchResponse> {
    const verified = await this.authorizeExternalRequest(req);
    return executePinnedAllowlistFetch({
      verified,
      req,
      assertPublicAddress: (hopUrl) => this.assertPublicAddress(hopUrl),
      injectedBaseFetch: this.injectedBaseFetch,
      timeoutMs: this.timeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      knownSecretsProvider: this.options.knownSecretsProvider,
    });
  }
}
