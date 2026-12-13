/**
 * Antigravity CLI ACP quota-saver, conservative-concurrency & version capability contracts.
 *
 * ZERO-DEPENDENCY LEAF MODULE (Zod-free / Node-free):
 * Safe to import from sandboxed Electron preload, renderer UI, main process, and Vitest.
 */

export const AGY_ACP_QUOTA_SAVER_DEFAULT = false;
export const AGY_ACP_CONSERVATIVE_CONCURRENCY_DEFAULT = false;

/**
 * First `agy` CLI version where custom `--agent` profiles incur 4x quota multiplier
 * compared to the 1x default agent.
 */
export const AGY_FOUR_X_CUSTOM_AGENT_MIN_VERSION = '1.5.17';

/**
 * First `agy` CLI version where `_meta.antigravity.forceAllToolsEager` is honored
 * to prevent lazy MCP tool loading from hiding `mcp_<server>_<tool>` schemas.
 */
export const AGY_EAGER_MCP_META_MIN_VERSION = '1.5.26';

/**
 * First `agy` CLI version advertising native ACP `session/fork`.
 */
export const AGY_SESSION_FORK_MIN_VERSION = '1.5.28';

/**
 * Recommended minimum `agy` CLI version (soft advisory only; never a hard version lock).
 */
export const AGY_RECOMMENDED_MIN_VERSION = '1.5.30';

export interface ParsedAgySemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly normalized: string;
}

const SEMVER_TRIPLE_RE = /\b(?:v)?(\d+)\.(\d+)\.(\d+)\b/i;

/**
 * Parses a semantic version triple `(major, minor, patch)` from raw `agy --version` output.
 * Returns `undefined` for empty strings, unparseable tokens, or `'synthetic-test-only'`.
 */
export function parseAgySemver(version?: string): ParsedAgySemver | undefined {
  if (typeof version !== 'string') return undefined;
  const trimmed = version.trim();
  if (!trimmed || trimmed === 'synthetic-test-only') return undefined;
  const match = SEMVER_TRIPLE_RE.exec(trimmed);
  if (!match) return undefined;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }
  return { major, minor, patch, normalized: `${major}.${minor}.${patch}` };
}

/**
 * Compares two semantic version strings (or parsed triples) by `(major, minor, patch)`.
 * Returns `-1` when `a < b`, `0` when equal (or when either side cannot be parsed), and `1` when `a > b`.
 */
export function compareSemver(a: string | ParsedAgySemver, b: string | ParsedAgySemver): number {
  const left = typeof a === 'string' ? parseAgySemver(a) : a;
  const right = typeof b === 'string' ? parseAgySemver(b) : b;
  if (!left || !right) return 0;
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  return 0;
}

/**
 * Returns true when `version` parses cleanly and is `>= minVersion`.
 */
export function isAgyVersionAtLeast(version: string | undefined, minVersion: string): boolean {
  const parsed = parseAgySemver(version);
  const minParsed = parseAgySemver(minVersion);
  if (!parsed || !minParsed) return false;
  return compareSemver(parsed, minParsed) >= 0;
}

/**
 * Returns true when `version` parses as semantic version in `[1.5.17, 1.5.30)`
 * (versions where custom `--agent` profiles carry 4x quota billing before 1.5.30 reverted it).
 */
export function isAgyFourXCustomAgentVersion(version?: string): boolean {
  return (
    isAgyVersionAtLeast(version, AGY_FOUR_X_CUSTOM_AGENT_MIN_VERSION) &&
    !isAgyVersionAtLeast(version, AGY_RECOMMENDED_MIN_VERSION)
  );
}

/**
 * Returns true when `version` parses cleanly and is strictly older than `AGY_RECOMMENDED_MIN_VERSION`.
 * Unknown or synthetic test versions return `false` (no false upgrade nag).
 */
export function isAgyVersionOutdated(version?: string): boolean {
  const parsed = parseAgySemver(version);
  const minParsed = parseAgySemver(AGY_RECOMMENDED_MIN_VERSION);
  if (!parsed || !minParsed) return false;
  return compareSemver(parsed, minParsed) < 0;
}
