import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_KEYCHAIN_TIMEOUT_MS = 2000;
const MAX_KEYCHAIN_OUTPUT_BYTES = 256 * 1024;
const MACOS_SECURITY_BIN = '/usr/bin/security';

export type KeychainReadFailureReason =
  | 'unsupported-platform'
  | 'invalid-query'
  | 'not-found'
  | 'locked'
  | 'denied'
  | 'timeout'
  | 'error';

export type MacosKeychainReadResult =
  | { readonly found: true; readonly secret: string }
  | { readonly found: false; readonly reason: KeychainReadFailureReason };

export interface MacosKeychainQuery {
  readonly service: string;
  readonly account?: string;
}

export interface MacosKeychainDeps {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly execFileAsync?: (
    file: string,
    args: readonly string[],
    options: {
      timeout: number;
      maxBuffer: number;
      encoding: 'utf8';
    },
  ) => Promise<{ stdout: string; stderr: string }>;
}

function isValidKeychainIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/[\0\r\n]/.test(value);
}

function classifySecurityError(err: unknown): KeychainReadFailureReason {
  if (!err || typeof err !== 'object') return 'error';
  const rec = err as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
    stderr?: unknown;
    message?: unknown;
  };
  if (rec.killed === true || rec.code === 'ETIMEDOUT' || rec.signal === 'SIGTERM') {
    return 'timeout';
  }
  // Security CLI exit codes: 44 = errSecItemNotFound, 36 = errSecAuthFailed / locked, 128 = user canceled
  const numericCode = typeof rec.code === 'number' ? rec.code : undefined;
  if (numericCode === 44) return 'not-found';
  if (numericCode === 36) return 'locked';
  if (numericCode === 128) return 'denied';

  const stderr = typeof rec.stderr === 'string' ? rec.stderr : '';
  if (/could not be found|SecKeychainSearchCopyNext|errSecItemNotFound/i.test(stderr)) {
    return 'not-found';
  }
  if (/User interaction is not allowed|keychain is locked/i.test(stderr)) {
    return 'locked';
  }
  if (/User canceled|denied/i.test(stderr)) {
    return 'denied';
  }
  return 'error';
}

/**
 * 100% read-only, zero-shell macOS Keychain generic-password reader.
 * Never logs or interpolates secret bytes into any error message.
 */
export async function readMacosKeychainGenericPassword(
  query: MacosKeychainQuery,
  deps: MacosKeychainDeps = {},
): Promise<MacosKeychainReadResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { found: false, reason: 'unsupported-platform' };
  }
  if (!isValidKeychainIdentifier(query.service)) {
    return { found: false, reason: 'invalid-query' };
  }
  if (query.account !== undefined && !isValidKeychainIdentifier(query.account)) {
    return { found: false, reason: 'invalid-query' };
  }

  const args: string[] = ['find-generic-password', '-s', query.service];
  if (query.account !== undefined) {
    args.push('-a', query.account);
  }
  args.push('-w');

  const runExec =
    deps.execFileAsync ?? ((file, argv, opts) => execFileAsync(file, [...argv], opts));
  try {
    const { stdout } = await runExec(MACOS_SECURITY_BIN, args, {
      timeout: deps.timeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS,
      maxBuffer: MAX_KEYCHAIN_OUTPUT_BYTES,
      encoding: 'utf8',
    });
    const secret = stdout.replace(/\r?\n$/, '');
    if (!secret) {
      return { found: false, reason: 'not-found' };
    }
    return { found: true, secret };
  } catch (err) {
    return { found: false, reason: classifySecurityError(err) };
  }
}

export interface ClaudeCodeKeychainProbeResult {
  readonly found: boolean;
  /** Raw JSON string kept strictly in main-process memory; never log or return via IPC. */
  readonly rawJson?: string;
  readonly expired?: boolean;
  readonly reason?: KeychainReadFailureReason | 'invalid-payload';
}

const CLAUDE_CODE_KEYCHAIN_SERVICES = ['Claude Code-credentials'] as const;

/**
 * Safely probes macOS Keychain for Claude Code OAuth credentials (`Claude Code-credentials`).
 */
export async function probeClaudeCodeKeychainCredentials(
  deps: MacosKeychainDeps = {},
): Promise<ClaudeCodeKeychainProbeResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { found: false, reason: 'unsupported-platform' };
  }

  let lastReason: KeychainReadFailureReason = 'not-found';
  for (const service of CLAUDE_CODE_KEYCHAIN_SERVICES) {
    const result = await readMacosKeychainGenericPassword({ service }, deps);
    if (!result.found) {
      lastReason = result.reason;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(result.secret);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { found: false, reason: 'invalid-payload' };
      }
      const oauth = (parsed as Record<string, unknown>).claudeAiOauth;
      if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)) {
        return { found: false, reason: 'invalid-payload' };
      }
      const oauthRec = oauth as Record<string, unknown>;
      if (typeof oauthRec.accessToken !== 'string' || oauthRec.accessToken.length === 0) {
        return { found: false, reason: 'invalid-payload' };
      }
      const expiresAt = oauthRec.expiresAt;
      const expired =
        typeof expiresAt === 'number' &&
        Number.isSafeInteger(expiresAt) &&
        expiresAt > 0 &&
        expiresAt <= Date.now();
      return {
        found: true,
        rawJson: result.secret,
        expired,
      };
    } catch {
      return { found: false, reason: 'invalid-payload' };
    }
  }

  return { found: false, reason: lastReason };
}

export interface CodexKeychainProbeResult {
  readonly found: boolean;
  /** Raw JSON string kept strictly in main-process memory; never log or return via IPC. */
  readonly rawJson?: string;
  readonly hasApiKey?: boolean;
  readonly hasTokens?: boolean;
  readonly reason?: KeychainReadFailureReason | 'invalid-payload';
}

const CODEX_KEYCHAIN_SERVICES = ['Codex Auth', 'codex-auth', 'openai-codex'] as const;

/**
 * Safely probes macOS Keychain for Codex CLI credentials stored in the OS keyring.
 */
export async function probeCodexKeychainCredentials(
  deps: MacosKeychainDeps = {},
): Promise<CodexKeychainProbeResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { found: false, reason: 'unsupported-platform' };
  }

  let lastReason: KeychainReadFailureReason = 'not-found';
  for (const service of CODEX_KEYCHAIN_SERVICES) {
    const result = await readMacosKeychainGenericPassword({ service }, deps);
    if (!result.found) {
      lastReason = result.reason;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(result.secret);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { found: false, reason: 'invalid-payload' };
      }
      const rec = parsed as Record<string, unknown>;
      const hasApiKey =
        typeof rec.OPENAI_API_KEY === 'string' && rec.OPENAI_API_KEY.trim().length > 0;
      const tokens = rec.tokens;
      const hasTokens = Boolean(
        tokens &&
          typeof tokens === 'object' &&
          !Array.isArray(tokens) &&
          typeof (tokens as Record<string, unknown>).access_token === 'string' &&
          ((tokens as Record<string, unknown>).access_token as string).length > 0,
      );
      if (!hasApiKey && !hasTokens) {
        return { found: false, reason: 'invalid-payload' };
      }
      return {
        found: true,
        rawJson: result.secret,
        hasApiKey,
        hasTokens,
      };
    } catch {
      return { found: false, reason: 'invalid-payload' };
    }
  }

  return { found: false, reason: lastReason };
}
