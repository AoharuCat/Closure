/**
 * Tier-0 Cross-Host Main-Frame / Request-Authority Guard Port (`FrameGuardPort`) — ZERO Electron imports.
 *
 * Replaces direct `ipc/nativeMainFrame.ts` (`IpcMainInvokeEvent` mainFrame check) imports in
 * Layers 1–5 (`documentParseService`, `globalMaterialOwner`, etc.):
 * - Desktop Electron registers a guard verifying `event.sender` & `event.senderFrame === mainFrame`.
 * - BS Mode 2 headless server registers an authenticated HTTP/RPC request context guard.
 *
 * Security invariant: **strictly Fail-Closed** when no `FrameGuardPort` is registered.
 */

export interface ElectronIpcRequestContext {
  readonly kind: 'electron-ipc';
  readonly sender?: unknown;
  readonly senderFrame?: unknown;
}

export interface HeadlessRpcRequestContext {
  readonly kind: 'http-rpc';
  readonly sessionId?: string;
  readonly principalId?: string;
  readonly origin?: string;
  readonly trusted?: boolean;
}

export type HostRequestContext =
  ElectronIpcRequestContext | HeadlessRpcRequestContext | Readonly<Record<string, unknown>>;

export interface FrameGuardPort {
  /**
   * Asserts that `context` originates from a live, trusted main frame (Electron) or an
   * authenticated server RPC session (BS Mode 2). Throws on untrusted/destroyed context.
   */
  assertTrustedRequestContext(context: unknown): void;
  /** Non-throwing boolean check mirroring `assertTrustedRequestContext`. */
  isTrustedRequestContext?(context: unknown): boolean;
}

const SYM = Symbol.for('closure.frameGuardPort');

export function registerFrameGuardPort(port: FrameGuardPort): FrameGuardPort {
  (globalThis as Record<symbol, unknown>)[SYM] = port;
  return port;
}

export function getFrameGuardPort(): FrameGuardPort | undefined {
  return (globalThis as Record<symbol, unknown>)[SYM] as FrameGuardPort | undefined;
}

/**
 * Fail-Closed authority check: throws `Error('core-port-unregistered:frameGuardPort')` if no
 * host guard is registered, or rethrows the guard's untrusted-frame error.
 */
export function assertTrustedRequestContextViaPort(context: unknown): void {
  const port = getFrameGuardPort();
  if (!port || typeof port.assertTrustedRequestContext !== 'function') {
    throw new Error('core-port-unregistered:frameGuardPort');
  }
  port.assertTrustedRequestContext(context);
}

/**
 * Non-throwing Fail-Closed check: returns `false` whenever unregistered or rejected.
 */
export function isTrustedRequestContextViaPort(context: unknown): boolean {
  const port = getFrameGuardPort();
  if (!port) return false;
  if (typeof port.isTrustedRequestContext === 'function') {
    try {
      return Boolean(port.isTrustedRequestContext(context));
    } catch {
      return false;
    }
  }
  try {
    port.assertTrustedRequestContext(context);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a BS Mode 2 headless server `FrameGuardPort` backed by a caller-supplied
 * request authentication verifier. Rejects missing or unverified contexts Fail-Closed.
 */
export function createHeadlessFrameGuardPort(
  verifyRequest: (context: HeadlessRpcRequestContext) => boolean,
): FrameGuardPort {
  const check = (context: unknown): boolean => {
    if (!context || typeof context !== 'object' || Array.isArray(context)) return false;
    const rec = context as Record<string, unknown>;
    if (rec.kind !== 'http-rpc') return false;
    return Boolean(verifyRequest(rec as unknown as HeadlessRpcRequestContext));
  };

  return {
    assertTrustedRequestContext(context: unknown): void {
      if (!check(context)) {
        throw new Error('native IPC: untrusted-frame');
      }
    },
    isTrustedRequestContext(context: unknown): boolean {
      return check(context);
    },
  };
}

export function resetFrameGuardPortForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}
