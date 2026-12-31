import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHostPathsPort } from '@closure/shell-core/core/hostPathsPort';
import { resolveManagedFfmpegExecutables } from '../managedTools';
import { findMediaExecutable, type MediaExecutables } from './mediaProcess';

const ASAR_SEGMENT_RE = /([\\/])app\.asar([\\/])/i;
const ASAR_PATH_RE = /(?:^|[\\/])app\.asar(?:[\\/]|$)/i;

export interface ResolveMediaWorkerPathOptions {
  moduleDir?: string;
  isPackaged?: boolean;
  resourcesPath?: string;
  exists?: (candidate: string) => boolean;
}

/**
 * Resolve the standalone `mediaWorker.mjs` entry executed under
 * `ELECTRON_RUN_AS_NODE=1`.
 *
 * In packaged Electron builds, `ELECTRON_RUN_AS_NODE=1` runs pure Node ESM
 * without asar patching, so the worker script and its sibling
 * `node_modules/dsh-video-storyboard/**` must resolve outside `app.asar`
 * (preferring `app.asar.unpacked/dist/research-media/mediaWorker.mjs`).
 */
export function resolveMediaWorkerPath(options: ResolveMediaWorkerPathOptions = {}): string {
  const exists = options.exists ?? existsSync;
  const moduleDir = options.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));
  const rawWorker = path.resolve(moduleDir, '..', 'research-media', 'mediaWorker.mjs');
  const hostPaths = resolveHostPathsPort();
  const packaged = options.isPackaged ?? (hostPaths.isPackaged() || ASAR_PATH_RE.test(rawWorker));
  const resourcesPath = options.resourcesPath ?? hostPaths.getResourcesPath();

  const candidates: string[] = [];
  const pushUnique = (candidate: string | undefined) => {
    if (!candidate) return;
    if (!candidates.includes(candidate)) candidates.push(candidate);
  };

  if (packaged) {
    if (ASAR_SEGMENT_RE.test(rawWorker)) {
      pushUnique(rawWorker.replace(ASAR_SEGMENT_RE, '$1app.asar.unpacked$2'));
    }
    if (resourcesPath) {
      pushUnique(
        path.join(resourcesPath, 'app.asar.unpacked', 'dist', 'research-media', 'mediaWorker.mjs'),
      );
      pushUnique(path.join(resourcesPath, 'research-media', 'mediaWorker.mjs'));
    }
    if (!ASAR_PATH_RE.test(rawWorker)) {
      pushUnique(rawWorker);
    }
  } else {
    pushUnique(rawWorker);
    pushUnique(path.resolve(moduleDir, 'mediaWorker.mjs'));
  }

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  throw new Error('media-worker-asset-missing:' + (candidates[0] ?? rawWorker));
}

/** Main is bundled under dist/main; buildStart publishes the separate OS entry. */
export function defaultMediaExecutables(): MediaExecutables {
  const worker = resolveMediaWorkerPath();
  const resolved = resolveManagedFfmpegExecutables();
  return {
    node: process.execPath,
    worker,
    ffmpeg: findMediaExecutable('ffmpeg', resolved.ffmpeg),
    ffprobe: findMediaExecutable('ffprobe', resolved.ffprobe),
  };
}
