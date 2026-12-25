import os from 'node:os';
import path from 'node:path';
import { getHostPathsPort } from '../core/hostPathsPort';

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials.json',
  'studio-preferences.json',
]);

const SENSITIVE_KEY_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.kdbx']);

const UNIX_SENSITIVE_IMPORT_SYSTEM_PREFIXES = [
  '/etc',
  '/private/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/root',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/var/run',
] as const;

function getElectronUserDataPathSafe(): string | null {
  try {
    const p = getHostPathsPort()?.getUserDataDir();
    if (typeof p === 'string' && p.length > 0) {
      return path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
    }
  } catch {
    // Non-Electron test runner or unregistered HostPathsPort
  }
  return null;
}

export function isSensitiveImportSource(resolved: string): boolean {
  const foldCase = process.platform !== 'linux';
  const norm = (p: string): string => {
    const posix = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return foldCase ? posix.toLowerCase() : posix;
  };
  const target = norm(resolved);
  const lower = resolved.replace(/\\/g, '/').toLowerCase();
  const baseName = path.basename(lower);
  if (
    SENSITIVE_BASENAMES.has(baseName) ||
    baseName.startsWith('.env.') ||
    SENSITIVE_KEY_EXTS.has(path.extname(baseName))
  ) {
    return true;
  }
  const home = norm(path.resolve(os.homedir()));
  const resolveXdgDir = (raw: string | undefined, fallback: string): string => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) return fallback;
    return norm(path.resolve(trimmed));
  };
  const xdgConfigHome = resolveXdgDir(process.env.XDG_CONFIG_HOME, `${home}/.config`);
  const xdgDataHome = resolveXdgDir(process.env.XDG_DATA_HOME, `${home}/.local/share`);
  const xdgStateHome = resolveXdgDir(process.env.XDG_STATE_HOME, `${home}/.local/state`);
  const xdgCacheHome = resolveXdgDir(process.env.XDG_CACHE_HOME, `${home}/.cache`);

  const denyExact = [
    `${home}/.ssh`,
    `${home}/.gnupg`,
    `${home}/.aws`,
    `${home}/.kube`,
    `${home}/.docker`,
    `${home}/.orison`,
    `${home}/.closure`,
    `${home}/.codex`,
    `${home}/.claude`,
    `${home}/.gemini`,
    `${home}/.mozilla`,
    `${home}/.config/agents`,
    `${home}/.config/gcloud`,
    `${home}/.config/google-chrome`,
    `${home}/.config/chromium`,
    `${home}/.config/microsoft-edge`,
    `${home}/.config/BraveSoftware`,
    `${home}/.config/Closure`,
    `${home}/.config/Orison`,
    `${home}/.config/closure`,
    `${home}/.local/share/keyrings`,
    `${home}/.local/share/kwalletd`,
    `${home}/.local/share/closure`,
    `${home}/.local/state/closure`,
    `${home}/.cache/closure`,
    `${xdgConfigHome}/Closure`,
    `${xdgConfigHome}/Orison`,
    `${xdgConfigHome}/closure`,
    `${xdgDataHome}/closure`,
    `${xdgDataHome}/keyrings`,
    `${xdgDataHome}/kwalletd`,
    `${xdgStateHome}/closure`,
    `${xdgCacheHome}/closure`,
    `${home}/appdata/roaming/closure`,
    `${home}/appdata/roaming/orison`,
    `${home}/appdata/roaming/mozilla`,
    `${home}/appdata/roaming/microsoft/protect`,
    `${home}/appdata/roaming/microsoft/credentials`,
    `${home}/appdata/local/closure`,
    `${home}/appdata/local/google/chrome/user data`,
    `${home}/appdata/local/microsoft/edge/user data`,
    `${home}/appdata/local/bravesoftware/brave-browser/user data`,
    `${home}/library/application support/closure`,
    `${home}/library/application support/google/chrome`,
    `${home}/library/keychains`,
  ].map(norm);
  const userDataDir = getElectronUserDataPathSafe();
  if (userDataDir) {
    const lowerUserData = userDataDir.toLowerCase();
    if (!lowerUserData.includes('/temp/') && !lowerUserData.includes('/tmp/')) {
      denyExact.push(norm(userDataDir));
    }
  }
  for (const d of denyExact) {
    if (target === d || target.startsWith(d + '/')) return true;
  }
  if (process.platform === 'win32') {
    if (
      lower.startsWith('c:/windows') ||
      lower.startsWith('c:/program files') ||
      lower.startsWith('c:/programdata')
    ) {
      return true;
    }
  } else {
    for (const prefix of UNIX_SENSITIVE_IMPORT_SYSTEM_PREFIXES) {
      if (target === prefix || target.startsWith(`${prefix}/`)) {
        return true;
      }
    }
  }
  return false;
}
