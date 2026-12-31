import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
  AGY_ACP_QUOTA_SAVER_DEFAULT,
  normalizeBooleanPreference,
  parseFlatYaml,
} from '@closure/shared-contracts';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  AntigravityAcpContextResetError,
  AntigravityAcpInputTransferError,
} from './antigravityAcpTurn';

export const ACP_MAX_CONCURRENT = 4;
export const ACP_MAX_SUBAGENT_BACKGROUND_SLOTS = 3;
export const ACP_CONSERVATIVE_MAX_CONCURRENT = 2;
export const ACP_CONSERVATIVE_MAX_SUBAGENT_BACKGROUND_SLOTS = 1;
export const ACP_NORMAL_LAUNCH_JITTER_MIN_MS = 650;
export const ACP_NORMAL_LAUNCH_JITTER_MAX_MS = 1_400;
export const ACP_CONSERVATIVE_LAUNCH_JITTER_MIN_MS = 1_400;
export const ACP_CONSERVATIVE_LAUNCH_JITTER_MAX_MS = 2_400;
export const ACP_THROTTLED_LAUNCH_JITTER_MIN_MS = 2_500;
export const ACP_THROTTLED_LAUNCH_JITTER_MAX_MS = 4_500;
export const ACP_RISK_COOLDOWN_DEFAULT_MS = 90_000;
export const ACP_RISK_COOLDOWN_MAX_MS = 300_000;

export interface AgyAcpQuotaPolicySnapshot {
  readonly quotaSaver: boolean;
  readonly conservativeConcurrency: boolean;
}

export interface AcpConcurrencyPolicyProfile {
  readonly conservative: boolean;
  readonly maxConcurrent: number;
  readonly maxSubagentBackgroundSlots: number;
  readonly normalLaunchJitterMinMs: number;
  readonly normalLaunchJitterMaxMs: number;
  readonly throttledLaunchJitterMinMs: number;
  readonly throttledLaunchJitterMaxMs: number;
}

export const ACP_STANDARD_CONCURRENCY_POLICY: AcpConcurrencyPolicyProfile = Object.freeze({
  conservative: false,
  maxConcurrent: ACP_MAX_CONCURRENT,
  maxSubagentBackgroundSlots: ACP_MAX_SUBAGENT_BACKGROUND_SLOTS,
  normalLaunchJitterMinMs: ACP_NORMAL_LAUNCH_JITTER_MIN_MS,
  normalLaunchJitterMaxMs: ACP_NORMAL_LAUNCH_JITTER_MAX_MS,
  throttledLaunchJitterMinMs: ACP_THROTTLED_LAUNCH_JITTER_MIN_MS,
  throttledLaunchJitterMaxMs: ACP_THROTTLED_LAUNCH_JITTER_MAX_MS,
});

export const ACP_CONSERVATIVE_CONCURRENCY_POLICY: AcpConcurrencyPolicyProfile = Object.freeze({
  conservative: true,
  maxConcurrent: ACP_CONSERVATIVE_MAX_CONCURRENT,
  maxSubagentBackgroundSlots: ACP_CONSERVATIVE_MAX_SUBAGENT_BACKGROUND_SLOTS,
  normalLaunchJitterMinMs: ACP_CONSERVATIVE_LAUNCH_JITTER_MIN_MS,
  normalLaunchJitterMaxMs: ACP_CONSERVATIVE_LAUNCH_JITTER_MAX_MS,
  throttledLaunchJitterMinMs: ACP_THROTTLED_LAUNCH_JITTER_MIN_MS,
  throttledLaunchJitterMaxMs: ACP_THROTTLED_LAUNCH_JITTER_MAX_MS,
});

/**
 * Live-verified declarative `permissions.deny` tool list written to
 * `<geminiDir>/<appDataSubdir>/settings.json` in 1x quota-saver mode
 * (when `--agent` is omitted so `agy acp` runs with the 1x default agent).
 */
export const ACP_QUOTA_SAVER_DENIED_BUILTIN_TOOLS = Object.freeze([
  'search_web',
  'read_url_content',
  'google_web_search',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'run_command',
  'command_status',
  'send_command_input',
  'find_by_name',
  'grep_search',
  'list_dir',
  'browser_subagent',
  'read_browser_page',
  'generate_image',
] as const);

export function buildQuotaSaverCliSettingsJson(): string {
  return `${JSON.stringify(
    {
      permissions: {
        deny: [...ACP_QUOTA_SAVER_DENIED_BUILTIN_TOOLS],
      },
    },
    null,
    2,
  )}\n`;
}

const DEFAULT_POLICY: AgyAcpQuotaPolicySnapshot = Object.freeze({
  quotaSaver: AGY_ACP_QUOTA_SAVER_DEFAULT,
  conservativeConcurrency: AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
});

let testPolicyReaderOverride: (() => Partial<AgyAcpQuotaPolicySnapshot>) | null = null;
let cachedDiskPolicy:
  | {
      readonly filePath: string;
      readonly mtimeMs: number;
      readonly size: number;
      readonly policy: AgyAcpQuotaPolicySnapshot;
    }
  | undefined;

const policyChangeListeners = new Set<() => void>();

export function subscribeAgyAcpQuotaPolicyChange(listener: () => void): () => void {
  policyChangeListeners.add(listener);
  return () => {
    policyChangeListeners.delete(listener);
  };
}

export function notifyAgyAcpQuotaPolicyChanged(): void {
  cachedDiskPolicy = undefined;
  for (const listener of [...policyChangeListeners]) {
    try {
      listener();
    } catch {
      // Best-effort hot-reload notification; never break preference persistence.
    }
  }
}

export function readAgyAcpQuotaPolicy(): AgyAcpQuotaPolicySnapshot {
  if (testPolicyReaderOverride) {
    const partial = testPolicyReaderOverride();
    return {
      quotaSaver: normalizeBooleanPreference(partial.quotaSaver, AGY_ACP_QUOTA_SAVER_DEFAULT),
      conservativeConcurrency: normalizeBooleanPreference(
        partial.conservativeConcurrency,
        AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
      ),
    };
  }
  try {
    const filePath = path.join(resolveClosureConfigDir(), 'user', 'preferences.yaml');
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(filePath);
    } catch {
      cachedDiskPolicy = undefined;
      return DEFAULT_POLICY;
    }
    if (
      cachedDiskPolicy &&
      cachedDiskPolicy.filePath === filePath &&
      cachedDiskPolicy.mtimeMs === st.mtimeMs &&
      cachedDiskPolicy.size === st.size
    ) {
      return cachedDiskPolicy.policy;
    }
    const raw = parseFlatYaml(readFileSync(filePath, 'utf-8'));
    const policy: AgyAcpQuotaPolicySnapshot = Object.freeze({
      quotaSaver: normalizeBooleanPreference(raw?.agyAcpQuotaSaver, AGY_ACP_QUOTA_SAVER_DEFAULT),
      conservativeConcurrency: normalizeBooleanPreference(
        raw?.agyAcpConservativeConcurrency,
        AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT,
      ),
    });
    cachedDiskPolicy = { filePath, mtimeMs: st.mtimeMs, size: st.size, policy };
    return policy;
  } catch {
    return DEFAULT_POLICY;
  }
}

export function resolveAcpConcurrencyPolicy(conservative?: boolean): AcpConcurrencyPolicyProfile {
  const isConservative = conservative ?? readAgyAcpQuotaPolicy().conservativeConcurrency;
  return isConservative ? ACP_CONSERVATIVE_CONCURRENCY_POLICY : ACP_STANDARD_CONCURRENCY_POLICY;
}

export function setAgyAcpQuotaPolicyReaderForTest(
  reader: (() => Partial<AgyAcpQuotaPolicySnapshot>) | null,
): void {
  testPolicyReaderOverride = reader;
  notifyAgyAcpQuotaPolicyChanged();
}

export function resetAgyAcpQuotaPolicyCacheForTest(): void {
  testPolicyReaderOverride = null;
  cachedDiskPolicy = undefined;
}

const UPSTREAM_RISK_CONTROL_PATTERN =
  /\b429\b|too\s+many\s+requests|resource_exhausted|rate[_\s-]?limit|goaway|enhance[_\s-]?your[_\s-]?calm|http\/2[^\n]*stream[^\n]*reset/i;
const ACP_UPSTREAM_RATE_LIMIT_ERROR_CODES = new Set([
  'cli-acp-resource-exhausted',
  'cli-acp-quota-reached',
  'cli-acp-server-overloaded',
]);
const ACP_UPSTREAM_RATE_LIMIT_PREFIX =
  /^(?:cli-acp-resource-exhausted|cli-acp-quota-reached|cli-acp-server-overloaded)(?=$|[\s:(\[])/;
const LOCAL_GUARD_ERROR_PREFIX =
  /^(?:cli-native-|cli-acp-|acp-spike-|cli-tool-isolation-|agy-live-tool-)/;

export function isUpstreamRiskControlError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof DOMException && error.name === 'AbortError') return false;
  if (
    error instanceof AntigravityAcpInputTransferError ||
    error instanceof AntigravityAcpContextResetError
  ) {
    return false;
  }
  const obj = typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  if (obj?.name === 'AbortError') return false;
  const message =
    typeof obj?.message === 'string' ? obj.message : typeof error === 'string' ? error : '';
  const code = typeof obj?.code === 'string' ? obj.code : '';
  if (
    ACP_UPSTREAM_RATE_LIMIT_ERROR_CODES.has(code) ||
    ACP_UPSTREAM_RATE_LIMIT_PREFIX.test(message)
  ) {
    return true;
  }
  if (LOCAL_GUARD_ERROR_PREFIX.test(message)) return false;

  if (UPSTREAM_RISK_CONTROL_PATTERN.test(message)) return true;
  if (obj?.status === 429 || obj?.statusCode === 429) return true;
  if (obj?.data !== undefined) {
    try {
      const serialized = JSON.stringify(obj.data);
      if (
        serialized &&
        serialized.length <= 4096 &&
        UPSTREAM_RISK_CONTROL_PATTERN.test(serialized)
      ) {
        return true;
      }
    } catch {
      // Ignore non-serializable error data.
    }
  }
  return false;
}

export function extractRetryAfterMs(error: unknown): number {
  if (error && typeof error === 'object') {
    const obj = error as { retryAfterMs?: unknown; data?: { retryAfterMs?: unknown } };
    const candidate =
      typeof obj.retryAfterMs === 'number'
        ? obj.retryAfterMs
        : typeof obj.data?.retryAfterMs === 'number'
          ? obj.data.retryAfterMs
          : undefined;
    if (candidate !== undefined && Number.isFinite(candidate)) {
      return Math.min(
        ACP_RISK_COOLDOWN_MAX_MS,
        Math.max(ACP_RISK_COOLDOWN_DEFAULT_MS, Math.round(candidate)),
      );
    }
  }
  return ACP_RISK_COOLDOWN_DEFAULT_MS;
}
