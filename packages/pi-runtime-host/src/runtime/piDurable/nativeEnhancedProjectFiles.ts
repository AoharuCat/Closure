import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey, type PiNativeConsumedFileState } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

type FileFingerprint = NonNullable<PiNativeConsumedFileState['fingerprint']>;
export type NativeEnhancedProjectFileInventory = readonly {
  relativePath: string;
  fingerprint: FileFingerprint;
}[];

const fingerprint = (stat: BigIntStats): FileFingerprint => ({
  dev: String(stat.dev),
  ino: String(stat.ino),
  size: String(stat.size),
  mtimeNs: String(stat.mtimeNs),
  ctimeNs: String(stat.ctimeNs),
});
const sameFile = (left: FileFingerprint, right: FileFingerprint): boolean =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs;
const pathKey = (value: string): string => foldPathForDenyOrKey(value);
const visibleName = (name: string): boolean =>
  !name.startsWith('.') && pathKey(name) !== 'node_modules';
const inventoryPath = (value: string): boolean =>
  value.length > 0 &&
  !value.includes('\\') &&
  !value.includes('\0') &&
  path.win32.parse(value).root === '' &&
  !path.posix.isAbsolute(value) &&
  value.split('/').every((part) => part.length > 0 && part !== '..' && visibleName(part));

/** Serialized identity facts only: no filesystem access or permission is created. */
export function parseNativeEnhancedProjectFiles(
  value: unknown,
): NativeEnhancedProjectFileInventory {
  if (!Array.isArray(value)) throw new Error('native-enhanced-project-files-malformed');
  const seen = new Set<string>();
  return Array.from(value, (entry: unknown) => {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      Array.isArray(entry) ||
      !('relativePath' in entry) ||
      typeof entry.relativePath !== 'string' ||
      !inventoryPath(entry.relativePath) ||
      !('fingerprint' in entry) ||
      typeof entry.fingerprint !== 'object' ||
      entry.fingerprint === null ||
      Array.isArray(entry.fingerprint)
    )
      throw new Error('native-enhanced-project-files-malformed');
    const source = entry.fingerprint as Record<string, unknown>;
    const field = (name: keyof FileFingerprint, pattern: RegExp): string => {
      const value = source[name];
      if (typeof value !== 'string' || !pattern.test(value))
        throw new Error('native-enhanced-project-files-malformed');
      return value;
    };
    const key = pathKey(entry.relativePath);
    if (seen.has(key)) throw new Error('native-enhanced-project-files-duplicate');
    seen.add(key);
    return {
      relativePath: entry.relativePath,
      fingerprint: {
        dev: field('dev', /^\d+$/),
        ino: field('ino', /^\d+$/),
        size: field('size', /^\d+$/),
        mtimeNs: field('mtimeNs', /^-?\d+$/),
        ctimeNs: field('ctimeNs', /^-?\d+$/),
      },
    };
  });
}

function inspectProjectPath(
  projectPath: string,
  fullPath: string,
  kind: 'file' | 'directory',
): { relativePath: string; stat: BigIntStats } {
  const root = path.resolve(projectPath);
  const relativePath = path.relative(root, path.resolve(fullPath)).replaceAll('\\', '/');
  if (!(kind === 'directory' && relativePath === '') && !inventoryPath(relativePath)) {
    throw new Error('native-enhanced-project-file-path-unsupported');
  }
  const rootStat = lstatSync(root, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new Error('native-enhanced-project-file-path-unsupported');
  if (relativePath === '') return { relativePath, stat: rootStat };
  let current = root;
  const parts = relativePath.split('/');
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const stat = lstatSync(current, { bigint: true });
    if (stat.isSymbolicLink()) throw new Error('native-enhanced-project-file-link-unsupported');
    assertWithinProject(root, current);
    if (index === parts.length - 1) {
      if (kind === 'file' ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory()) {
        throw new Error('native-enhanced-project-file-kind-unsupported');
      }
      return { relativePath, stat };
    }
    if (!stat.isDirectory()) throw new Error('native-enhanced-project-file-path-unsupported');
  }
  throw new Error('native-enhanced-project-file-path-unsupported');
}

/** Capture before model intake. Hidden roots (including .closure/.orison) never enter this inventory. */
export function captureNativeEnhancedProjectFiles(
  projectPath: string,
): NativeEnhancedProjectFileInventory {
  const root = path.resolve(projectPath);
  const inventory: { relativePath: string; fingerprint: FileFingerprint }[] = [];
  const directories = [root];
  while (directories.length > 0) {
    const directory = directories.pop()!;
    inspectProjectPath(root, directory, 'directory');
    for (const name of readdirSync(directory).sort()) {
      if (!visibleName(name)) continue;
      const fullPath = path.join(directory, name);
      const entry = lstatSync(fullPath, { bigint: true });
      if (entry.isSymbolicLink()) continue;
      assertWithinProject(root, fullPath);
      if (entry.isDirectory()) directories.push(fullPath);
      else if (entry.isFile() && entry.nlink === 1n) {
        const current = inspectProjectPath(root, fullPath, 'file');
        if (!sameFile(fingerprint(entry), fingerprint(current.stat)))
          throw new Error('native-enhanced-project-file-capture-race');
        inventory.push({
          relativePath: current.relativePath,
          fingerprint: fingerprint(current.stat),
        });
      }
    }
  }
  return inventory;
}

function qualifiedFile(
  projectPath: string,
  fullPath: string,
  inventory: NativeEnhancedProjectFileInventory,
): FileFingerprint {
  const current = inspectProjectPath(projectPath, fullPath, 'file');
  const original = inventory.find(
    (entry) => pathKey(entry.relativePath) === pathKey(current.relativePath),
  );
  const actual = fingerprint(current.stat);
  if (!original || !sameFile(original.fingerprint, actual))
    throw new Error('native-enhanced-project-file-not-original');
  return actual;
}

/** Exact original file identity only; the host still owns read scope and current authority. */
export function qualifyNativeEnhancedProjectFile(
  projectPath: string,
  fullPath: string,
  inventory: NativeEnhancedProjectFileInventory,
): boolean {
  try {
    qualifiedFile(projectPath, fullPath, inventory);
    return true;
  } catch {
    return false;
  }
}

function readCurrentFile(
  projectPath: string,
  fullPath: string,
  expected: FileFingerprint,
): { bytes: Buffer; source: PiNativeConsumedFileState } {
  const current = inspectProjectPath(projectPath, fullPath, 'file');
  if (!sameFile(expected, fingerprint(current.stat)))
    throw new Error('native-enhanced-project-file-changed');
  const fd = openSync(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || !sameFile(expected, fingerprint(before))) {
      throw new Error('native-enhanced-project-file-read-race');
    }
    const bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    const actual = inspectProjectPath(projectPath, fullPath, 'file');
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      BigInt(bytes.length) !== before.size ||
      !sameFile(expected, fingerprint(after)) ||
      !sameFile(expected, fingerprint(actual.stat))
    ) {
      throw new Error('native-enhanced-project-file-read-race');
    }
    return {
      bytes,
      source: {
        sha256: createHash('sha256').update(bytes).digest('hex'),
        fingerprint: fingerprint(after),
      },
    };
  } finally {
    closeSync(fd);
  }
}

/** Read unchanged original bytes without decoding or adding a size/encoding policy. */
export function readNativeEnhancedProjectFile(
  projectPath: string,
  fullPath: string,
  inventory: NativeEnhancedProjectFileInventory,
): {
  bytes: Buffer;
  source: PiNativeConsumedFileState;
  assertCurrent(): void;
} {
  const expected = qualifiedFile(projectPath, fullPath, inventory);
  const read = readCurrentFile(projectPath, fullPath, expected);
  const sha256 = read.source.sha256;
  return {
    ...read,
    assertCurrent() {
      if (readCurrentFile(projectPath, fullPath, expected).source.sha256 !== sha256) {
        throw new Error('native-enhanced-project-file-changed');
      }
    },
  };
}
