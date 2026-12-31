import { app, shell, type BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import electronUpdater from 'electron-updater';
import type { UpdateCheckResult, UpdateEvent } from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import { getAppVersion } from '../appVersion';
import { createDomainActionRegistrar } from '../security/domainAction';

// electron-updater is CommonJS. Accessing `.autoUpdater` is a GETTER that
// constructs NsisUpdater and reads `app.getVersion()` eagerly — doing that at
// module load crashes before the Electron app is ready (and in plain-node dev).
// Resolve it lazily so it's only built inside packaged-only code paths.
type AutoUpdater = typeof electronUpdater.autoUpdater;
let cachedAutoUpdater: AutoUpdater | null = null;
function getAutoUpdater(): AutoUpdater {
  if (!cachedAutoUpdater) cachedAutoUpdater = electronUpdater.autoUpdater;
  return cachedAutoUpdater;
}

// 更新源（08-28 快速发布回填）：GitHub 公仓 AoharuCat/Closure Releases。检查/下载/
// releases 页跳转链路自此恢复；electron-builder.yml 的 publish 段已同步回填。
const UPDATE_REPO: { owner: string; repo: string } = { owner: 'AoharuCat', repo: 'Closure' };

function releasesPage(): string {
  return UPDATE_REPO
    ? `https://github.com/${UPDATE_REPO.owner}/${UPDATE_REPO.repo}/releases/latest`
    : '';
}

function latestReleaseApi(): string {
  return UPDATE_REPO
    ? `https://api.github.com/repos/${UPDATE_REPO.owner}/${UPDATE_REPO.repo}/releases/latest`
    : '';
}

const NUMERIC_PRERELEASE_ID_RE = /^\d+$/;

function parseSemverParts(raw: string): { core: number[]; prerelease: string[] } {
  const withoutPrefix = raw.trim().replace(/^v/i, '');
  const withoutBuild = withoutPrefix.split('+')[0] ?? '';
  const dashIdx = withoutBuild.indexOf('-');
  const coreStr = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
  const preStr = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : '';
  const core = coreStr.split('.').map((seg) => Number.parseInt(seg, 10) || 0);
  const prerelease = preStr.length > 0 ? preStr.split('.') : [];
  return { core, prerelease };
}

/**
 * SemVer 2.0.0 precedence comparison.
 * Returns positive if a > b, negative if a < b, 0 if equal.
 * Tolerates leading "v", omits "+build" metadata, and compares prerelease identifiers.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  const coreLen = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < coreLen; i++) {
    const ai = pa.core[i] ?? 0;
    const bi = pb.core[i] ?? 0;
    if (ai !== bi) return ai - bi;
  }

  const preA = pa.prerelease;
  const preB = pb.prerelease;
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;

  const minPreLen = Math.min(preA.length, preB.length);
  for (let i = 0; i < minPreLen; i++) {
    const idA = preA[i]!;
    const idB = preB[i]!;
    if (idA === idB) continue;
    const numA = NUMERIC_PRERELEASE_ID_RE.test(idA);
    const numB = NUMERIC_PRERELEASE_ID_RE.test(idB);
    if (numA && numB) {
      const diff = BigInt(idA) - BigInt(idB);
      return diff < 0n ? -1 : 1;
    }
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }

  return preA.length - preB.length;
}

/** True when the major version increased from `current` to `latest`. */
export function isMajorBump(current: string, latest: string): boolean {
  const major = (v: string) =>
    Number.parseInt(v.trim().replace(/^v/i, '').split('.')[0] ?? '0', 10) || 0;
  return major(latest) > major(current);
}

/**
 * Whether electron-updater can self-update this install.
 *
 * The NSIS installer ships `app-update.yml` next to the resources; the portable
 * (`target: dir`) build does NOT, so `autoUpdater.checkForUpdates()` throws and
 * download/install silently no-op. We gate on the file's presence and fall back
 * to a manual GitHub-release download for portable builds.
 */
export function canSelfUpdate(): boolean {
  if (!isPackagedRuntime(app)) return false;
  if (process.platform === 'darwin') return false;
  if (process.platform === 'linux' && !process.env.APPIMAGE) return false;
  try {
    return existsSync(path.join(process.resourcesPath, 'app-update.yml'));
  } catch {
    return false;
  }
}

/**
 * Portable fallback: query the GitHub releases API directly (no app-update.yml
 * needed) so portable users still get notified of new versions, with a manual
 * download link instead of an in-app install.
 */
async function checkViaGitHubApi(): Promise<UpdateCheckResult> {
  const currentVersion = getAppVersion();
  try {
    const res = await fetch(latestReleaseApi(), {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Closure' },
    });
    if (!res.ok) {
      return { status: 'error', message: `GitHub API ${res.status}` };
    }
    const data = (await res.json()) as { tag_name?: string; name?: string; body?: string };
    const latestVersion = (data.tag_name ?? data.name ?? '').trim().replace(/^v/i, '');
    if (!latestVersion) {
      return { status: 'up-to-date', currentVersion, latestVersion: currentVersion };
    }
    if (compareSemver(latestVersion, currentVersion) <= 0) {
      return { status: 'up-to-date', currentVersion, latestVersion };
    }
    return {
      status: 'available',
      currentVersion,
      latestVersion,
      isMajor: isMajorBump(currentVersion, latestVersion),
      releaseNotes: typeof data.body === 'string' ? data.body : undefined,
      downloadUrl: releasesPage(),
      manual: true,
    };
  } catch (err) {
    getLogger().warn({ err }, 'portable update check (GitHub API) threw');
    return { status: 'error', message: err instanceof Error ? err.message : 'Network error' };
  }
}

let configured = false;
let registered = false;
let getWin: () => BrowserWindow | null = () => null;

function send(event: UpdateEvent): void {
  const w = getWin();
  if (!w || w.isDestroyed?.() || !w.webContents || w.webContents.isDestroyed?.()) return;
  try {
    w.webContents.send('update:event', event);
  } catch {}
}

function configureAutoUpdater(): void {
  if (configured) return;
  configured = true;

  const logger = getLogger();
  const autoUpdater = getAutoUpdater();
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => send({ type: 'checking' }));

  autoUpdater.on('update-available', (info) => {
    const current = getAppVersion();
    send({
      type: 'available',
      currentVersion: current,
      latestVersion: info.version,
      isMajor: isMajorBump(current, info.version),
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
    });
  });

  autoUpdater.on('update-not-available', () => {
    send({ type: 'not-available', currentVersion: getAppVersion() });
  });

  autoUpdater.on('download-progress', (progress) => {
    send({ type: 'download-progress', percent: Math.round(progress.percent) });
  });

  autoUpdater.on('update-downloaded', (info) => {
    send({ type: 'downloaded', latestVersion: info.version });
  });

  autoUpdater.on('error', (err) => {
    logger.warn({ err }, 'auto-updater error');
    send({ type: 'error', message: err instanceof Error ? err.message : 'Update error' });
  });
}

export async function checkForUpdate(): Promise<UpdateCheckResult> {
  const currentVersion = getAppVersion();

  // electron-updater throws when unpackaged — surface a dev status instead.
  if (!isPackagedRuntime(app)) {
    return { status: 'dev', currentVersion };
  }

  // Portable / dir build: no app-update.yml, so electron-updater can't run.
  // Check GitHub directly and offer a manual download.
  if (!canSelfUpdate()) {
    return checkViaGitHubApi();
  }

  configureAutoUpdater();

  try {
    const result = await getAutoUpdater().checkForUpdates();
    const latestVersion = result?.updateInfo?.version;
    if (!latestVersion) {
      return { status: 'up-to-date', currentVersion, latestVersion: currentVersion };
    }
    if (compareSemver(latestVersion, currentVersion) <= 0) {
      return { status: 'up-to-date', currentVersion, latestVersion };
    }
    const notes = result?.updateInfo?.releaseNotes;
    return {
      status: 'available',
      currentVersion,
      latestVersion,
      isMajor: isMajorBump(currentVersion, latestVersion),
      releaseNotes: typeof notes === 'string' ? notes : undefined,
      downloadUrl: releasesPage(),
    };
  } catch (err) {
    getLogger().warn({ err }, 'update check threw');
    return { status: 'error', message: err instanceof Error ? err.message : 'Network error' };
  }
}

/** Silently check on startup; only the renderer surfaces a prompt if a version is found. */
export async function checkForUpdateOnStartup(): Promise<void> {
  if (!isPackagedRuntime(app)) return;
  // NSIS builds drive the renderer via autoUpdater's own events. Portable builds
  // have no event stream, so push an `available` event from the API result.
  if (!canSelfUpdate()) {
    const result = await checkViaGitHubApi().catch(() => null);
    if (result?.status === 'available') {
      send({
        type: 'available',
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        isMajor: result.isMajor,
        releaseNotes: result.releaseNotes,
        manual: true,
        downloadUrl: result.downloadUrl,
      });
    }
    return;
  }
  await checkForUpdate().catch(() => {});
}

async function openReleasePageSafely(page: string, channel: string): Promise<void> {
  try {
    await shell.openExternal(page);
  } catch (err) {
    getLogger().warn(
      {
        channel,
        platform: process.platform,
        err: err instanceof Error ? err.message : String(err),
        hint:
          process.platform === 'linux'
            ? 'Ensure xdg-open and a default browser are installed (headless Linux sessions cannot open external URLs).'
            : undefined,
      },
      'updateIpc: shell.openExternal failed for releases page',
    );
  }
}

export function registerUpdateIpc(windowGetter: () => BrowserWindow | null): void {
  getWin = windowGetter;
  // Handlers are registered once for the app lifetime; a recreated window is
  // picked up through `getWin`. Guard against a second registration throwing.
  if (registered) return;
  registered = true;

  const reg = createDomainActionRegistrar({
    frame: 'main',
    auth: 'frame-only',
    redactDto: true,
    idempotent: false,
  });

  reg.action({
    channel: 'app:get-version',
    sandboxWrite: 'allow',
    handler: () => getAppVersion(),
  });
  reg.action({
    channel: 'update:check',
    sandboxWrite: 'allow',
    handler: () => checkForUpdate(),
  });

  reg.action({
    channel: 'update:download',
    sandboxWrite: 'allow',
    handler: async () => {
      // Only NSIS installs can self-download. Portable builds open the releases
      // page instead (the renderer also handles `manual`, this is a safety net).
      if (!canSelfUpdate()) {
        const page = releasesPage(); // 未发布占位：无 releases 页可开则 no-op
        if (page) await openReleasePageSafely(page, 'update:download');
        return;
      }
      configureAutoUpdater();
      await getAutoUpdater().downloadUpdate();
    },
  });

  reg.action({
    channel: 'update:install',
    sandboxWrite: 'allow',
    handler: async () => {
      if (!canSelfUpdate()) {
        // Dev / portable fallback: open the releases page for a manual swap.
        const page = releasesPage();
        if (page) await openReleasePageSafely(page, 'update:install');
        return;
      }
      getAutoUpdater().quitAndInstall();
    },
  });
}

/** Test-only reset seam allowing fresh IPC registration across isolated test cases. */
export function _resetUpdateIpcRegistrationForTest(): void {
  registered = false;
  configured = false;
  cachedAutoUpdater = null;
}
