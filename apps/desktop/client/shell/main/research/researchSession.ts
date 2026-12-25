/**
 * Research partition session (Story 3.6 CR 2026-08-15 P2).
 *
 * ALL research outbound — `netFetch` (ses.fetch), the render_page sandbox
 * BrowserWindow (`webPreferences.partition: 'research'`), every search/wiki/
 * doc-parser request — rides ONE dedicated `session.fromPartition('research')`
 * singleton:
 *
 *   1. Partition isolation with unified app proxy: `appProxyManager` applies
 *      the user's unified app-wide proxy policy synchronously to BOTH
 *      `session.defaultSession` and THIS dedicated `research` partition, while
 *      keeping cookies, cache, permission locks, and protocol guards strictly
 *      isolated between the two sessions.
 *   2. Protocol-only net-filter (2026-11-29): `webRequest.onBeforeRequest`
 *      enforces `about:blank` + `http:`/`https:` for mainFrame (and `data:`/`blob:`
 *      for subresources), blocking `file:`/`javascript:`/`ftp:`/custom schemes
 *      without private-IP/loopback blocking.
 */
import { session } from 'electron';
import {
  registerResearchSessionProvider,
  type HostElectronSessionProxyLike,
} from '@closure/shell-core/core/hostNetPort';

/** The research partition name (shared with renderCapture's BrowserWindow). */
export const RESEARCH_PARTITION = 'research';

export type ResearchUrlSyncDecision =
  | { allowed: true }
  | { allowed: false; reason: 'invalid-url' | 'scheme' | 'private-ip'; message: string };

/**
 * Synchronous protocol guard shared by `researchSession`'s `webRequest.onBeforeRequest`
 * and `renderCapture`'s `will-redirect` hook (fail-closed on disallowed schemes):
 * - Allows controlled `about:blank`.
 * - Enforces `http:`/`https:` scheme whitelist for `mainFrame` (subresources also
 *   permit in-memory `data:`/`blob:`).
 * - Blocks `file:`, `javascript:`, `ftp:`, and unknown schemes.
 */
export function evaluateResearchUrlSync(
  rawUrl: string,
  options: {
    isMainFrame?: boolean;
    allowlist?: readonly string[];
    useSessionAllowlist?: boolean;
  } = {},
): ResearchUrlSyncDecision {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (trimmed.toLowerCase() === 'about:blank') return { allowed: true };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: 'invalid-url', message: `URL 格式非法：${rawUrl}` };
  }

  const isMainFrame = options.isMainFrame === true;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    if (!isMainFrame && (parsed.protocol === 'data:' || parsed.protocol === 'blob:')) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: 'scheme',
      message: `非 http/https 协议已拦截（${parsed.protocol}）：${rawUrl}`,
    };
  }

  return { allowed: true };
}

let researchSession: Electron.Session | undefined;
let guardInstalled = false;
let sandboxLocksInstalled = false;
const mineruAdmissions = new Map<string, { assertCurrent(): void }>();

/**
 * Install fail-closed permission and download guards on a sandboxed Electron session (M-P1-04).
 * - Correct 4-arg Electron `setPermissionRequestHandler((_wc, _perm, cb) => cb(false))`
 * - `setPermissionCheckHandler(() => false)`
 * - Session-level `will-download` cancellation (`will-download` is a Session event, never WebContents!)
 */
export function installSandboxedSessionSecurityLocks(target: Electron.Session): void {
  if (typeof target?.setPermissionRequestHandler === 'function') {
    try {
      target.setPermissionRequestHandler((_webContents, _permission, callback) => {
        callback(false);
      });
    } catch {
      // Ignore in partial test stubs
    }
  }
  if (typeof target?.setPermissionCheckHandler === 'function') {
    try {
      target.setPermissionCheckHandler(() => false);
    } catch {
      // Ignore in partial test stubs
    }
  }
  if (typeof target?.on === 'function') {
    try {
      target.on('will-download', (event, item) => {
        event.preventDefault();
        try {
          item.cancel();
        } catch {
          // Best-effort cancel
        }
      });
    } catch {
      // Ignore in partial test stubs
    }
  }
}

/** Retained by the actual physical lease, independently of saved configuration. */
export function retainMineruMainRequestOrigin(
  endpoint: string,
  assertCurrent: () => void,
): () => void {
  const parsed = new URL(endpoint);
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    endpoint !== `http://127.0.0.1:${parsed.port || '80'}`
  ) {
    throw new Error('mineru-main-request-origin-invalid');
  }
  assertCurrent();
  const admission = { assertCurrent };
  mineruAdmissions.set(parsed.origin, admission);
  return () => {
    if (mineruAdmissions.get(parsed.origin) === admission) mineruAdmissions.delete(parsed.origin);
  };
}

/**
 * The research partition session (lazy singleton, `cache: false` — research
 * responses are one-shot tool data, never worth a disk cache).
 */
export function getResearchSession(): Electron.Session {
  if (!researchSession) {
    researchSession = session.fromPartition(RESEARCH_PARTITION, { cache: false });
    installRequestGuard(researchSession);
    if (!sandboxLocksInstalled) {
      sandboxLocksInstalled = true;
      installSandboxedSessionSecurityLocks(researchSession);
    }
  }
  return researchSession;
}

registerResearchSessionProvider(
  () => getResearchSession() as unknown as HostElectronSessionProxyLike,
);

/**
 * Compatibility no-op kept for existing callers after private-IP allowlist removal.
 */
export function setResearchSessionAllowlist(_origins: readonly string[]): void {
  // No-op: protocol-only guard permits http/https without private-IP allowlists.
}

/**
 * Install the protocol-only net-filter on the research session (idempotent).
 * Covers BOTH `mainFrame` navigations/redirects and subresources synchronously
 * (protocol whitelist only; blocks `file:`/`javascript:`/`ftp:`/custom schemes).
 */
function installRequestGuard(target: Electron.Session): void {
  if (guardInstalled) return;
  guardInstalled = true;
  try {
    target.webRequest.onBeforeRequest((details, callback) => {
      const isMainFrame = details.resourceType === 'mainFrame';
      try {
        const decision = evaluateResearchUrlSync(details.url, { isMainFrame });
        if (decision.allowed) {
          callback({});
          return;
        }
        callback({ cancel: true });
      } catch {
        // Fail closed on unexpected guard failure.
        callback({ cancel: true });
      }
    });
  } catch {
    // webRequest unavailable (tests / exotic embeds) — the netFetch-side guard
    // remains the primary line; do not brick session creation.
    guardInstalled = false;
  }
}
