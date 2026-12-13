import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface InstalledElectronRuntime {
  readonly electron: string;
  readonly modules: string;
}

const SHELL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function readInstalledElectronVersion(): string {
  const installedPkg = join(SHELL_ROOT, 'node_modules', 'electron', 'package.json');
  if (existsSync(installedPkg)) {
    const version = (
      JSON.parse(readFileSync(installedPkg, 'utf8')) as { version?: string }
    ).version?.trim();
    if (version) return version;
  }
  const shellPkg = JSON.parse(readFileSync(join(SHELL_ROOT, 'package.json'), 'utf8')) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const declared = (
    shellPkg.devDependencies?.electron ??
    shellPkg.dependencies?.electron ??
    ''
  ).trim();
  const normalized = declared.replace(/^[^\d]*/, '');
  if (!normalized)
    throw new Error('Unable to resolve installed Electron version from shell package metadata');
  return normalized;
}

function readInstalledElectronModulesAbi(expectedElectron: string): string {
  const abiFile = join(SHELL_ROOT, 'node_modules', 'electron', 'abi_version');
  if (existsSync(abiFile)) {
    const abi = readFileSync(abiFile, 'utf8').trim();
    if (abi) return abi;
  }
  if (process.versions.electron === expectedElectron && process.versions.modules) {
    return process.versions.modules;
  }
  return '';
}

const electron = readInstalledElectronVersion();
export const INSTALLED_ELECTRON_RUNTIME: InstalledElectronRuntime = Object.freeze({
  electron,
  modules: readInstalledElectronModulesAbi(electron),
});
