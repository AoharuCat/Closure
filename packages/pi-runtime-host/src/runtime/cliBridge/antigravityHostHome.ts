import { lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';

const MAX_ADMISSION_LOG_BYTES = 64 * 1024;
const ADMISSION_KIND = 'closure-private-profile-bootstrap';

const LOGIN_CREDENTIAL_RELATIVES = [
  'oauth_creds.json',
  path.join('antigravity-cli', 'antigravity-oauth-token'),
  'jetski-standalone-oauth-token',
] as const;

function pathContains(parent: string, child: string, platform: NodeJS.Platform): boolean {
  const normalizedParent = foldPathForDenyOrKey(path.resolve(parent), platform);
  const normalizedChild = foldPathForDenyOrKey(path.resolve(child), platform);
  if (normalizedChild === normalizedParent) return true;
  const prefix = normalizedParent.endsWith('/') ? normalizedParent : `${normalizedParent}/`;
  return normalizedChild.startsWith(prefix);
}

function isInsideDirectory(parent: string, candidate: string, platform: NodeJS.Platform): boolean {
  if (pathContains(parent, candidate, platform)) return true;
  try {
    return pathContains(realpathSync(parent), realpathSync(candidate), platform);
  } catch {
    return false;
  }
}

function isAbsoluteForPlatform(candidate: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? path.win32.isAbsolute(candidate) : path.posix.isAbsolute(candidate);
}

function readHostHomeFromAdmission(
  profileDir: string,
  platform: NodeJS.Platform,
): string | undefined {
  const admissionPath = path.join(profileDir, 'bootstrap-admission.json');
  try {
    const stat = lstatSync(admissionPath);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size === 0 ||
      stat.size > MAX_ADMISSION_LOG_BYTES
    ) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(readFileSync(admissionPath, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as {
      kind?: unknown;
      envRedirect?: Record<string, { from?: unknown } | undefined>;
    };
    if (record.kind !== ADMISSION_KIND) return undefined;
    const envRedirect = record.envRedirect;
    if (!envRedirect || typeof envRedirect !== 'object' || Array.isArray(envRedirect))
      return undefined;
    const keys = platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME', 'USERPROFILE'];
    for (const key of keys) {
      const raw = envRedirect[key]?.from;
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || !isAbsoluteForPlatform(trimmed, platform)) continue;
      const resolved = path.resolve(trimmed);
      if (!isInsideDirectory(profileDir, resolved, platform)) {
        return resolved;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export interface ResolvePrivateProfileHostHomeOptions {
  readonly currentHome?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly osUserHome?: () => string | undefined;
}

/**
 * When `CLOSURE_PRIVATE_PROFILE` / `ORISON_PRIVATE_PROFILE` is active and `os.homedir()`
 * has been redirected inside that private profile root, resolve the pre-redirect host OS
 * user home directory for read-only CLI login discovery.
 *
 * Returns `undefined` when no private profile is active or when `currentHome` is outside
 * the configured private profile root (preserving normal runs and mocked-`homedir` tests).
 */
export function resolvePrivateProfileHostHome(
  options: ResolvePrivateProfileHostHomeOptions = {},
): string | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const currentHome = options.currentHome ?? os.homedir();

  let rawProfile: string | undefined;
  try {
    rawProfile = readNamespaceEnvironment('PRIVATE_PROFILE', env);
  } catch {
    return undefined;
  }
  if (!rawProfile || rawProfile.trim().length === 0) return undefined;

  const profileDir = path.resolve(rawProfile.trim());
  if (!isInsideDirectory(profileDir, currentHome, platform)) return undefined;

  // 1. Prefer the exact pre-redirect home recorded by privateProfile.ts at startup.
  const fromAdmission = readHostHomeFromAdmission(profileDir, platform);
  if (fromAdmission) return fromAdmission;

  // 2. Windows fallback: HOMEDRIVE + HOMEPATH is left intact by privateProfile.ts.
  if (platform === 'win32') {
    const drive = env.HOMEDRIVE?.trim();
    const homePath = env.HOMEPATH?.trim();
    if (drive && homePath) {
      const combined = `${drive}${homePath}`;
      if (isAbsoluteForPlatform(combined, platform)) {
        const resolved = path.resolve(combined);
        if (!isInsideDirectory(profileDir, resolved, platform)) {
          return resolved;
        }
      }
    }
  }

  // 3. Cross-platform OS fallback (GetUserProfileDirectoryW / getpwuid_r).
  try {
    const nativeHome = options.osUserHome ? options.osUserHome() : os.userInfo().homedir;
    if (typeof nativeHome === 'string') {
      const trimmed = nativeHome.trim();
      if (trimmed && isAbsoluteForPlatform(trimmed, platform)) {
        const resolved = path.resolve(trimmed);
        if (!isInsideDirectory(profileDir, resolved, platform)) {
          return resolved;
        }
      }
    }
  } catch {
    // Containerized / UID-less POSIX environments may reject os.userInfo().
  }

  return undefined;
}

type SafeLstatResult = { kind: 'missing' } | { kind: 'stat'; stat: Stats } | { kind: 'error' };

function safeLstat(targetPath: string): SafeLstatResult {
  try {
    return { kind: 'stat', stat: lstatSync(targetPath) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { kind: 'missing' };
    }
    return { kind: 'error' };
  }
}

/**
 * Resolve the read-only home directory containing the user's `.gemini` settings/login
 * when no explicit `realHome` override is provided.
 *
 * Keeps any explicit synthetic `.gemini` placed inside the private profile taking
 * precedence, while falling back to the host user home under `CLOSURE_PRIVATE_PROFILE`.
 * Strictly fail-closed: any symlink, broken link, unexpected file type, or non-ENOENT
 * error on the private profile's `.gemini` tree returns `currentHome` rather than
 * silently falling back to `hostHome`.
 */
export function resolveDefaultAgyRealHome(
  options: ResolvePrivateProfileHostHomeOptions = {},
): string {
  const currentHome = options.currentHome ?? os.homedir();
  const hostHome = resolvePrivateProfileHostHome({ ...options, currentHome });
  if (!hostHome) return currentHome;

  const profileGemini = path.join(currentHome, '.gemini');
  const geminiRes = safeLstat(profileGemini);
  if (geminiRes.kind === 'missing') {
    return hostHome;
  }
  if (
    geminiRes.kind === 'error' ||
    geminiRes.stat.isSymbolicLink() ||
    !geminiRes.stat.isDirectory()
  ) {
    return currentHome;
  }

  const cliDir = path.join(profileGemini, 'antigravity-cli');
  const cliDirRes = safeLstat(cliDir);
  if (cliDirRes.kind === 'error') {
    return currentHome;
  }
  if (cliDirRes.kind === 'stat') {
    if (cliDirRes.stat.isSymbolicLink() || !cliDirRes.stat.isDirectory()) {
      return currentHome;
    }
    const settingsRes = safeLstat(path.join(cliDir, 'settings.json'));
    if (settingsRes.kind !== 'missing') {
      return currentHome;
    }
  }

  for (const relative of LOGIN_CREDENTIAL_RELATIVES) {
    const credRes = safeLstat(path.join(profileGemini, relative));
    if (credRes.kind === 'missing') {
      continue;
    }
    if (credRes.kind === 'error' || credRes.stat.isSymbolicLink() || !credRes.stat.isFile()) {
      return currentHome;
    }
    if (credRes.stat.size > 0) {
      return currentHome;
    }
  }

  return hostHome;
}
