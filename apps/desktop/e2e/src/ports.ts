/**
 * Shared CDP / E2E drive port resolution helpers for the desktop E2E harness.
 *
 * Canonical env vars use the `CLOSURE_*` prefix, with `ORISON_*` fallbacks
 * preserved for older local scripts.
 */

export const DEFAULT_CDP_PORT = 9222;
export const DEFAULT_E2E_PORT = 3137;

export function parseValidPort(raw: string | undefined): number | null {
  const value = raw?.trim() ?? '';
  if (!/^\d+$/.test(value)) return null;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * Validate a CDP port string (`1-65535`). Treats `"0"` as invalid because the
 * Electron shell uses `"0"` to disable remote debugging.
 */
export function resolveCdpPort(raw: string | undefined): number {
  const port = parseValidPort(raw);
  if (port === null) {
    throw new Error(
      `invalid CLOSURE_CDP_PORT/ORISON_CDP_PORT value "${raw ?? ''}" — expected a decimal number 1-65535 ` +
        '(the shell treats "0" as "CDP disabled"; start the app without CLOSURE_CDP_PORT=0)',
    );
  }
  return port;
}

export function resolveCdpPortFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw =
    env.CLOSURE_CDP_PORT?.trim() || env.ORISON_CDP_PORT?.trim() || String(DEFAULT_CDP_PORT);
  return resolveCdpPort(raw);
}

export function resolveCdpEndpoint(port: number = resolveCdpPortFromEnv()): string {
  return `http://127.0.0.1:${port}`;
}

/**
 * Resolve the E2E drive HTTP port (`CLOSURE_E2E_PORT`, then legacy
 * `CLOSURE_DRIVE_PORT` / `ORISON_DRIVE_PORT`, defaulting to 3137).
 */
export function resolveE2ePortFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  for (const candidate of [env.CLOSURE_E2E_PORT, env.CLOSURE_DRIVE_PORT, env.ORISON_DRIVE_PORT]) {
    const port = parseValidPort(candidate);
    if (port !== null) return port;
  }
  return DEFAULT_E2E_PORT;
}
