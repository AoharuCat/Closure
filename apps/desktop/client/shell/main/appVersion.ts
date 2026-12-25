import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from 'electron';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';

declare const __CLOSURE_APP_VERSION__: string | undefined;

const SHELL_PACKAGE_NAME = '@closure/desktop-shell';
type AppVersionDeps = {
  app?: { isPackaged?: boolean; getVersion?: () => string } | null;
  baseDirs?: string[];
  compiledVersion?: string | undefined;
};

let cachedShellVersion: string | null | undefined;
export function resetAppVersionCacheForTest(): void {
  cachedShellVersion = undefined;
}

function defaultBaseDirs(): string[] {
  const dirs: string[] = [];
  if (typeof __dirname === 'string' && __dirname.length > 0) dirs.push(__dirname);
  try {
    dirs.push(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    /* import.meta.url may be unavailable in CJS eval */
  }
  return dirs;
}

function readPackageVersionAt(dir: string): string | null {
  for (const rel of ['..', '../..']) {
    const pkgPath = path.resolve(dir, rel, 'package.json');
    try {
      if (!existsSync(pkgPath)) continue;
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      const v = typeof pkg.version === 'string' ? pkg.version.trim() : '';
      if (pkg.name === SHELL_PACKAGE_NAME && v) return v;
    } catch {
      /* ignore unreadable or malformed candidate */
    }
  }
  return null;
}

export function readShellPackageVersion(baseDirs?: string[]): string | null {
  if (!baseDirs && cachedShellVersion !== undefined) return cachedShellVersion;
  let found: string | null = null;
  for (const dir of baseDirs ?? defaultBaseDirs()) {
    found = readPackageVersionAt(dir);
    if (found) break;
  }
  if (!baseDirs) cachedShellVersion = found;
  return found;
}

function safeElectronVersion(electronApp: AppVersionDeps['app']): string | null {
  try {
    const v = electronApp?.getVersion?.();
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

export function getAppVersionOrFallback(fallback: string, deps?: AppVersionDeps): string {
  const electronApp = deps && 'app' in deps ? deps.app : app;
  if (isPackagedRuntime(electronApp)) return safeElectronVersion(electronApp) ?? fallback;
  const pkgVersion = readShellPackageVersion(deps?.baseDirs);
  if (pkgVersion) return pkgVersion;
  const compiled =
    deps && 'compiledVersion' in deps
      ? deps.compiledVersion
      : typeof __CLOSURE_APP_VERSION__ === 'string'
        ? __CLOSURE_APP_VERSION__
        : undefined;
  if (typeof compiled === 'string' && compiled.trim()) return compiled.trim();
  return safeElectronVersion(electronApp) ?? fallback;
}

export function getAppVersion(deps?: AppVersionDeps): string {
  return getAppVersionOrFallback('0.0.0-dev', deps);
}
