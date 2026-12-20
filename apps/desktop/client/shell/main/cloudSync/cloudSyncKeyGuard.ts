import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { isSafeBookGitBranchName, isSafeGitBranchName } from '@closure/shared-contracts';
import yaml from 'yaml';
import {
  CLOUD_SYNC_GLOBAL_HINDSIGHT_KEY,
  CloudSyncError,
  type GlobalSyncBundleEntry,
} from './types';

export const LOCAL_ONLY_PREFERENCE_KEYS: ReadonlySet<string> = new Set([
  'wallpaperUrl',
  'readingFontFamily',
  'closeBehavior',
  'showTrayIcon',
  'interfaceScale',
  'updateManifestUrl',
]);

export function extractPortablePreferencesYaml(rawYaml: string): string {
  const parsed = yaml.parse(rawYaml);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  const portable: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!LOCAL_ONLY_PREFERENCE_KEYS.has(k)) portable[k] = v;
  }
  return yaml.stringify(portable, { lineWidth: 120 });
}

export function mergePortablePreferencesYaml(existingRaw: string, incomingRaw: string): string {
  const localObj = existingRaw.trim() ? yaml.parse(existingRaw) : {};
  const incomingObj = incomingRaw.trim() ? yaml.parse(incomingRaw) : {};
  const result: Record<string, unknown> =
    localObj && typeof localObj === 'object' && !Array.isArray(localObj)
      ? { ...(localObj as Record<string, unknown>) }
      : {};
  if (incomingObj && typeof incomingObj === 'object' && !Array.isArray(incomingObj)) {
    for (const [k, v] of Object.entries(incomingObj as Record<string, unknown>)) {
      if (!LOCAL_ONLY_PREFERENCE_KEYS.has(k)) result[k] = v;
    }
  }
  return yaml.stringify(result, { lineWidth: 120 });
}

export const SAFE_CLOUD_SYNC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
export const S3_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function assertSafeCloudSyncId(
  id: string,
  label: 'syncId' | 'snapshotId' | 'headId' | 'bundleId',
): string {
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (!SAFE_CLOUD_SYNC_ID_RE.test(trimmed)) {
    throw new CloudSyncError('path-unsafe', `Unsafe cloud sync ${label}: "${String(id)}"`);
  }
  return trimmed;
}

export function assertValidS3BucketName(rawBucket: string): string {
  const bucket = typeof rawBucket === 'string' ? rawBucket.trim() : '';
  if (!bucket) {
    throw new CloudSyncError('not-configured', 'S3 bucket is required');
  }
  if (
    !S3_BUCKET_NAME_RE.test(bucket) ||
    bucket.includes('..') ||
    bucket.includes('.-') ||
    bucket.includes('-.')
  ) {
    throw new CloudSyncError('path-unsafe', `Invalid S3 bucket name: "${bucket}"`);
  }
  return bucket;
}

export function assertValidVHostBucketHostname(bucket: string, baseHostname: string): void {
  const bare =
    baseHostname.startsWith('[') && baseHostname.endsWith(']')
      ? baseHostname.slice(1, -1)
      : baseHostname;
  if (isIP(bare) !== 0) {
    throw new CloudSyncError(
      'path-unsafe',
      `Virtual-hosted-style S3 bucket "${bucket}" cannot be used with IP endpoint "${baseHostname}".`,
    );
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) <= 0x1f) return true;
  }
  return false;
}

export function assertSafeRemoteKey(rawKey: string, expectedPrefix?: string): string {
  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    throw new CloudSyncError('path-unsafe', 'Remote object key must be non-empty.');
  }
  if (rawKey.includes('\\') || hasControlChar(rawKey)) {
    throw new CloudSyncError('path-unsafe', `Unsafe remote object key: "${rawKey}"`);
  }
  const normalized = rawKey.replace(/^\/+/, '');
  if (!normalized || normalized.includes('//')) {
    throw new CloudSyncError('path-unsafe', `Malformed remote object key: "${rawKey}"`);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new CloudSyncError('path-unsafe', `Path traversal in remote key: "${rawKey}"`);
    }
  }
  if (expectedPrefix && !normalized.startsWith(expectedPrefix)) {
    throw new CloudSyncError(
      'path-unsafe',
      `Remote key "${normalized}" escaped required prefix "${expectedPrefix}".`,
    );
  }
  return normalized;
}

export function assertValidProjectManifestKey(syncId: string, manifestKey: string): string {
  const safeId = assertSafeCloudSyncId(syncId, 'syncId');
  return assertSafeRemoteKey(manifestKey, `projects/${safeId}/`);
}

export function assertValidGlobalBundleKey(bundleKey: string): string {
  return assertSafeRemoteKey(bundleKey, 'global/');
}

export function assertValidGlobalPullEntryPath(
  scope: GlobalSyncBundleEntry['scope'],
  rel: string,
  tavernRootFiles: ReadonlySet<string>,
  tavernSubdirs: ReadonlySet<string>,
): string {
  if (scope === 'preferences') {
    if (rel === 'user/preferences.yaml') return rel;
  } else if (scope === 'authorHindsight') {
    if (rel === CLOUD_SYNC_GLOBAL_HINDSIGHT_KEY) return rel;
  } else if (scope === 'presetHub') {
    if (rel.startsWith('preset-hub/') && rel.length > 'preset-hub/'.length) return rel;
  } else if (scope === 'taskModels') {
    if (
      rel === 'model/task-models.yaml' ||
      rel === 'model/redacted-model-skeleton.json' ||
      (rel.startsWith('model/task-model-presets/') && /\.ya?ml$/i.test(rel))
    ) {
      return rel;
    }
  } else if (scope === 'tavernCompat') {
    if (rel.startsWith('tavern-compat/')) {
      const sub = rel.slice('tavern-compat/'.length);
      const parts = sub.split('/');
      const valid =
        (parts.length === 1 && tavernRootFiles.has(parts[0]!)) ||
        (parts.length === 2 &&
          tavernSubdirs.has(parts[0]!) &&
          parts[1]!.toLowerCase().endsWith('.json'));
      if (valid) return rel;
    }
  }
  throw new CloudSyncError(
    'path-unsafe',
    `Disallowed global sync pull path "${rel}" for scope "${scope}".`,
  );
}

export function sanitizeCloneDirectoryName(rawCandidate: string): string {
  const cleaned = Array.from(rawCandidate, (ch) =>
    ch.charCodeAt(0) <= 0x1f || /[<>:"/\\|?*]/.test(ch) ? '_' : ch,
  )
    .join('')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `project-${randomBytes(3).toString('hex')}`;
  }
  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    return `project-${cleaned}`;
  }
  return cleaned;
}

const GIT_REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const GIT_CHUNK_PATH_RE = /^\.closure\/sync-chunks\/[a-f0-9]{64}\.part\d{3}$/;
const GITHUB_OWNER_REPO_SEG_RE = /^[A-Za-z0-9._-]+$/;

export function assertSafeGitBranchName(rawBranch: string): string {
  const branch = typeof rawBranch === 'string' ? rawBranch.trim() : '';
  if (!isSafeGitBranchName(branch)) {
    throw new CloudSyncError('path-unsafe', `Unsafe Git branch name: "${String(rawBranch)}"`);
  }
  return branch;
}

export function assertSafeBookBranchName(rawBranch: string): string {
  const branch = assertSafeGitBranchName(rawBranch);
  if (!isSafeBookGitBranchName(branch)) {
    throw new CloudSyncError(
      'path-unsafe',
      `Reserved Git branch "${branch}" cannot be used for a book project.`,
    );
  }
  return branch;
}

export function assertSafeGitRepoName(rawName: string): string {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!GIT_REPO_NAME_RE.test(name) || name.includes('..') || name.endsWith('.')) {
    throw new CloudSyncError('path-unsafe', `Unsafe Git repository name: "${String(rawName)}"`);
  }
  return name;
}

export function assertSafeGitChunkPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !GIT_CHUNK_PATH_RE.test(rawPath)) {
    throw new CloudSyncError('path-unsafe', `Unsafe Git chunk path: "${String(rawPath)}"`);
  }
  return rawPath;
}

export function normalizeGitRepoUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new CloudSyncError('not-configured', 'Git repository URL is required.');
  }
  if (/^https?:\/\/[^/]*@/i.test(trimmed)) {
    throw new CloudSyncError(
      'path-unsafe',
      'Embedded credentials in Git repository URL are forbidden.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new CloudSyncError('path-unsafe', `Invalid Git repository URL: "${trimmed}"`, { cause });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CloudSyncError(
      'insecure-http-blocked',
      `Unsupported Git protocol: ${parsed.protocol}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new CloudSyncError(
      'path-unsafe',
      'Embedded credentials in Git repository URL are forbidden.',
    );
  }
  parsed.hash = '';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = pathname || '/';
  return !pathname && !parsed.search ? parsed.href.replace(/\/$/, '') : parsed.href;
}

export function computeGitMirrorHash(rawRepoUrl: string): string {
  const canonical = normalizeGitRepoUrl(rawRepoUrl);
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 24);
}

export function parseGitHubOwnerRepo(rawRepoUrl: string): { owner: string; repo: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(normalizeGitRepoUrl(rawRepoUrl));
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length !== 2) return null;
  const owner = parts[0]!;
  const repo = parts[1]!.replace(/\.git$/i, '');
  if (
    !owner ||
    !repo ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    !GITHUB_OWNER_REPO_SEG_RE.test(owner) ||
    !GITHUB_OWNER_REPO_SEG_RE.test(repo)
  ) {
    return null;
  }
  return { owner, repo };
}
