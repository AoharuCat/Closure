import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { getLoadablePath } from '@photostructure/sqlite-vec';
import git from 'isomorphic-git';
import { getDb, openManagedSqliteDatabase } from '../db';
import type { NativeRestoreWriteOwner } from '../runtime/piDurable/nativeRestoreAuthorWrite';
import { isMacosSystemJunkName } from '@closure/shared-contracts';
import type { GitRestoreProtectionRef } from '@closure/shared-contracts';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';

const MAX_FILES = 100_000,
  MAX_BYTES = 2_000_000_000;
const sqliteName = (name: string) => /\.(?:sqlite(?:3)?|db)(?:-(?:wal|shm|journal))?$/i.test(name);
const sqlitePath = (file: string) =>
  process.platform === 'win32' ? path.toNamespacedPath(file) : file;
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const inside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error('restore-footprint-outside-project');
};
interface FileImage {
  relative: string;
  sha256: string;
  bytes: number;
  archive?: string;
}
export interface RestoreProtectionReservation {
  directory: string;
  priorHeadOid: string;
  index?: FileImage;
}
export interface RestoreProtection {
  root: string;
  directory: string;
  preOid: string;
  ref: GitRestoreProtectionRef;
  files: readonly FileImage[];
  sqliteFiles: ReadonlySet<string>;
  indexSha256: string;
}
async function hashFile(file: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
const sqliteHeader = Buffer.from('SQLite format 3\0', 'binary');
async function hasSqliteHeader(file: string): Promise<boolean> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, 'r');
    const bytes = Buffer.alloc(16);
    const read = await handle.read(bytes, 0, 16, 0);
    return read.bytesRead === 16 && bytes.equals(sqliteHeader);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  } finally {
    await handle?.close();
  }
}
async function sqliteAssets(
  files: readonly { absolute: string; relative: string }[],
): Promise<Set<string>> {
  const result = new Set<string>();
  for (const file of files) {
    if (/-(?:wal|shm|journal)$/i.test(file.relative)) {
      const base = file.absolute.replace(/-(?:wal|shm|journal)$/i, '');
      if (!sqliteName(base) && !(await hasSqliteHeader(base)))
        throw new Error('restore-unqualified-sqlite-sidecar');
      result.add(file.relative);
    } else if (sqliteName(file.relative) || (await hasSqliteHeader(file.absolute)))
      result.add(file.relative);
  }
  return result;
}
async function durableJson(file: string, value: unknown): Promise<void> {
  const handle = await fs.promises.open(file, 'wx');
  try {
    await handle.writeFile(JSON.stringify(value, null, 2) + '\n');
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function regularTree(
  root: string,
): Promise<Array<{ absolute: string; relative: string; size: number }>> {
  const result: Array<{ absolute: string; relative: string; size: number }> = [];
  let total = 0;
  const visit = async (dir: string) => {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (
        (dir === root && entry.name.toLowerCase() === '.git') ||
        isMacosSystemJunkName(entry.name)
      )
        continue;
      const file = path.join(dir, entry.name),
        relative = path.relative(root, file).split(path.sep).join('/');
      inside(root, file);
      const stat = await fs.promises.lstat(file);
      if (
        stat.isSymbolicLink() ||
        path.resolve(await fs.promises.realpath(file)) !== path.resolve(file)
      )
        throw new Error('restore-footprint-link');
      if (stat.isDirectory()) await visit(file);
      else if (stat.isFile()) {
        total += stat.size;
        if (result.length >= MAX_FILES || total > MAX_BYTES)
          throw new Error('restore-footprint-limit');
        result.push({ absolute: file, relative, size: stat.size });
      } else throw new Error('restore-footprint-special-file');
    }
  };
  await visit(root);
  return result.sort((a, b) => a.relative.localeCompare(b.relative));
}
/** Windows 文件系统等价折叠（task2 2026-10-22 channel fix，blind5）：普通 Windows FS 大小写不敏感——`.ORISON/` 与 `.orison/` 寻址同一目录；尾点/空格被 Win32 剥掉——`.git.`/`.orison ` 同名。折叠只用于「有实义名字」的比较（受保护段名/运行时前缀），保留原拼写/provenance 不动，仅判定侧折叠。 */
const winFold = (piece: string): string => piece.toLowerCase().replace(/[. ]+$/u, '');
const PROTECTED_RUNTIME_DIRS = new Set([
  '.git',
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
]);
export const isProtectedRuntimePiece = (pieceOrPath: string): boolean => {
  // gate-v4 E9 修正：raw `..`（及 `.. `/`...` 等 Windows 拼写）整个是尾点/空格段，被 winFold
  // 剥成**空串**——旧判 `folded==='..'` 永不失配（死代码），恶意 tree 的 traversal 段直接过
  // qualifyTracked。修正规则：纯点/空格段（剥尾后为空）只能是 `.`/`..` 的原始或 Win32 归一
  // 拼写（Win32 剥尾点/空格后 `.. ` 同样寻址父目录），git 合法 tree 不可能含这类段——一律拒。
  const segments = pieceOrPath.replaceAll('\\', '/').split('/');
  return segments.some((piece) => {
    const folded = winFold(piece);
    if (folded.length === 0) return piece.length > 0;
    return PROTECTED_RUNTIME_DIRS.has(folded);
  });
};
function qualifyTracked(filepath: string): void {
  const pieces = filepath.replaceAll('\\', '/').split('/');
  if (
    pieces.some(isProtectedRuntimePiece) ||
    pieces.some((p) => sqliteName(winFold(p))) ||
    path.isAbsolute(filepath)
  )
    throw new Error('restore-tracked-runtime-or-sqlite');
}
async function qualifyGitDirectory(gitDir: string): Promise<void> {
  let count = 0;
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (
        (dir === gitDir && entry.name.toLowerCase() === 'closure-restore') ||
        isMacosSystemJunkName(entry.name)
      )
        continue;
      if (++count > MAX_FILES) throw new Error('restore-gitdir-footprint-limit');
      const file = path.join(dir, entry.name),
        stat = await fs.promises.lstat(file);
      if (
        stat.isSymbolicLink() ||
        path.resolve(await fs.promises.realpath(file)) !== path.resolve(file)
      )
        throw new Error('restore-gitdir-link');
      if (entry.name.endsWith('.lock')) throw new Error('restore-gitdir-active-lock');
      if (stat.isDirectory()) await visit(file);
      else if (!stat.isFile()) throw new Error('restore-gitdir-special-file');
    }
  };
  await visit(gitDir);
}
/** Validate BOTH current index/HEAD and selected tree before protection creates a Git node. */
export async function qualifyRestoreFootprint(
  root: string,
  targetOid: string,
  owner?: NativeRestoreWriteOwner,
): Promise<void> {
  if (path.resolve(await fs.promises.realpath(root)) !== path.resolve(root))
    throw new Error('restore-project-alias');
  const gitDir = path.join(root, '.git'),
    stat = await fs.promises.lstat(gitDir);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    path.resolve(await fs.promises.realpath(gitDir)) !== path.resolve(gitDir) ||
    fs.existsSync(path.join(gitDir, 'commondir')) ||
    fs.existsSync(path.join(gitDir, 'worktrees'))
  )
    throw new Error('restore-gitdir-unsupported');
  await qualifyGitDirectory(gitDir);
  for (const name of await git.listFiles({ fs, dir: root })) {
    qualifyTracked(name);
    if (await hasSqliteHeader(path.join(root, name)))
      throw new Error('restore-tracked-sqlite-header');
  }
  let targetFiles = 0,
    targetBytes = 0;
  await git.walk({
    fs,
    dir: root,
    trees: [git.TREE({ ref: targetOid })],
    map: async (filepath, entries) => {
      if (filepath === '.') return;
      qualifyTracked(filepath);
      const entry = entries?.[0];
      if (!entry) return;
      if ((await entry.mode()) === 0o120000) throw new Error('restore-target-link');
      const type = await entry.type();
      if (type === 'commit' || type === 'special') throw new Error('restore-target-special');
      if (type === 'blob') {
        const bytes = await entry.content();
        targetFiles++;
        targetBytes += bytes?.byteLength ?? 0;
        if (targetFiles > MAX_FILES || targetBytes > MAX_BYTES)
          throw new Error('restore-target-footprint-limit');
        if (bytes && Buffer.from(bytes.subarray(0, 16)).equals(sqliteHeader))
          throw new Error('restore-target-sqlite-header');
      }
    },
  });
  const files = await regularTree(root),
    sqliteFiles = await sqliteAssets(files);
  // Only stores with actual sealed native/transcript/inquiry/derived owners may be snapshotted.
  // `.closure/project.sqlite` (and legacy `.orison/project.sqlite`) is closed before protection/checkout
  // and invalidated/rebuilt post-transition. Legacy runs.sqlite additionally requires its actual
  // post-settlement strict-close hold; arbitrary DBs remain refused.
  const ownedSqlite = new Set<string>();
  for (const wsDir of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    ownedSqlite.add(`${wsDir}/project.sqlite`);
    ownedSqlite.add(`${wsDir}/runtime/pi-durable.sqlite`);
    ownedSqlite.add(`${wsDir}/sessions/index.db`);
    ownedSqlite.add(`${wsDir}/inquiry/inquiry.sqlite`);
  }
  if (owner) {
    owner.assertResourceDrained('legacy-durable');
    for (const wsDir of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
      ownedSqlite.add(`${wsDir}/runtime/runs.sqlite`);
    }
  }
  const normalizeSqliteRel = (rel: string): string => {
    const stripped = rel.replace(/-(?:wal|shm|journal)$/i, '');
    return stripped
      .split('/')
      .map((seg) => winFold(seg))
      .join('/');
  };
  for (const relative of sqliteFiles)
    if (!ownedSqlite.has(normalizeSqliteRel(relative)))
      throw new Error('restore-unsupported-sqlite-owner');
  // Dual-namespace runtime prefix check (`.closure/` and legacy `.orison/`, including `trash/`, `inquiry/`, etc.):
  // every file under either workspace runtime directory MUST be git-ignored.
  const runtimePrefixFolded = (rel: string): string => {
    const first = rel.split('/')[0] ?? '';
    return `${winFold(first)}/${rel.slice(first.length + 1)}`;
  };
  const isProtectedWorkspaceRel = (rel: string): boolean => {
    const folded = runtimePrefixFolded(rel.toLowerCase());
    return (
      folded.startsWith(`${WORKSPACE_DIRECTORY_NAME}/`) ||
      folded.startsWith(`${LEGACY_WORKSPACE_DIRECTORY_NAME}/`)
    );
  };
  for (const file of files)
    if (
      isProtectedWorkspaceRel(file.relative) &&
      !(await git.isIgnored({ fs, dir: root, filepath: file.relative }))
    )
      throw new Error('restore-runtime-not-ignored');
}
/** Archive-local connection only: the live loader's one-connection availability cache is not an image qualification. */
function loadImageExtensions(image: Database.Database): void {
  if (
    image
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND lower(sql) LIKE '%using vec0%' LIMIT 1",
      )
      .get()
  )
    image.loadExtension(getLoadablePath());
}
async function onlineImage(source: Database.Database, destination: string): Promise<FileImage> {
  await source.backup(sqlitePath(destination));
  const image = openManagedSqliteDatabase(sqlitePath(destination), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    loadImageExtensions(image);
    const result = image.pragma('integrity_check', { simple: true });
    if (result !== 'ok') throw new Error('restore-sqlite-image-corrupt');
  } finally {
    image.close();
  }
  const handle = await fs.promises.open(destination, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  return {
    relative: path.basename(destination),
    sha256: await hashFile(destination),
    bytes: (await fs.promises.stat(destination)).size,
  };
}
/** Qualify the selected project's actual manual/derived rows in the real online image. Other projects are never installed or rewound. */
function projectRowsFingerprint(db: Database.Database, owner: NativeRestoreWriteOwner): string {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as { name: string }[];
  const qualified: unknown[] = [];
  let count = 0;
  for (const { name } of tables) {
    const quoted = '"' + name.replaceAll('"', '""') + '"';
    const columns = db.prepare(`PRAGMA table_info(${quoted})`).all() as { name: string }[];
    const column = columns.some((c) => c.name === 'project_id')
      ? 'project_id'
      : columns.some((c) => c.name === 'registry_id')
        ? 'registry_id'
        : columns.some((c) => c.name === 'work_id')
          ? 'work_id'
          : undefined;
    if (!column) continue;
    const value = column === 'work_id' ? owner.work.workId : owner.work.registryId;
    const rows = db.prepare(`SELECT * FROM ${quoted} WHERE "${column}"=? LIMIT 100001`).all(value);
    count += rows.length;
    if (count > 100000) throw new Error('restore-machine-image-row-limit');
    qualified.push([name, rows.map((row) => JSON.stringify(row)).sort()]);
  }
  return hash(JSON.stringify(qualified));
}
/** Real online images plus raw assets; no live WAL copy and no installation into projects.db. */
export async function reserveRestoreProtection(
  owner: NativeRestoreWriteOwner,
  root: string,
): Promise<RestoreProtectionReservation> {
  owner.assertDrained();
  const gitDir = path.join(root, '.git'),
    base = path.join(gitDir, 'closure-restore');
  if (fs.existsSync(base)) {
    const stat = await fs.promises.lstat(base);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.promises.realpath(base)) !== base)
      throw new Error('restore-protection-directory-invalid');
  } else await fs.promises.mkdir(base);
  const directory = path.join(base, hash(owner.request.actionId));
  await fs.promises.mkdir(directory);
  await fs.promises.mkdir(path.join(directory, 'raw'));
  await fs.promises.mkdir(path.join(directory, 'sqlite'));
  const priorHeadOid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' }),
    indexFile = path.join(gitDir, 'index');
  let index: FileImage | undefined;
  if (fs.existsSync(indexFile)) {
    const indexCopy = path.join(directory, 'index.before');
    await fs.promises.copyFile(indexFile, indexCopy, fs.constants.COPYFILE_EXCL);
    const handle = await fs.promises.open(indexCopy, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const digest = await hashFile(indexCopy);
    if (digest !== (await hashFile(indexFile))) throw new Error('restore-index-preimage-changed');
    index = {
      relative: '.git/index',
      archive: 'index.before',
      sha256: digest,
      bytes: (await fs.promises.stat(indexFile)).size,
    };
  }
  await durableJson(path.join(directory, 'git-before.json'), {
    priorHeadOid,
    index: index ?? null,
  });
  return { directory, priorHeadOid, ...(index ? { index } : {}) };
}
export async function createRestoreProtection(
  owner: NativeRestoreWriteOwner,
  root: string,
  preOid: string,
  reservation: RestoreProtectionReservation,
): Promise<RestoreProtection> {
  owner.assertDrained();
  const directory = reservation.directory;
  const rawDir = path.join(directory, 'raw'),
    sqlDir = path.join(directory, 'sqlite');
  const before = await regularTree(root),
    files: FileImage[] = [],
    sqlites: FileImage[] = [];
  const sqliteFiles = await sqliteAssets(before),
    indexSha256 = await hashFile(path.join(root, '.git/index'));
  const machine = getDb();
  const scopedBefore = projectRowsFingerprint(machine, owner);
  sqlites.push(await onlineImage(machine, path.join(sqlDir, 'projects.db')));
  const machineImage = openManagedSqliteDatabase(sqlitePath(path.join(sqlDir, 'projects.db')), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    loadImageExtensions(machineImage);
    const row = machineImage
      .prepare('SELECT project_id,project_path FROM projects WHERE project_id=?')
      .get(owner.work.registryId) as { project_id: string; project_path: string } | undefined;
    if (!row || path.resolve(row.project_path) !== path.resolve(root))
      throw new Error('restore-machine-image-project-mismatch');
    if (
      projectRowsFingerprint(machineImage, owner) !== scopedBefore ||
      projectRowsFingerprint(machine, owner) !== scopedBefore
    )
      throw new Error('restore-machine-image-project-changed');
  } finally {
    machineImage.close();
  }
  for (const file of before) {
    if (/-(?:wal|shm|journal)$/i.test(file.relative) && sqliteFiles.has(file.relative)) continue;
    if (sqliteFiles.has(file.relative)) {
      const name = hash(file.relative) + '.sqlite',
        db = openManagedSqliteDatabase(sqlitePath(file.absolute), {
          readonly: true,
          fileMustExist: true,
        });
      try {
        const image = await onlineImage(db, path.join(sqlDir, name));
        sqlites.push({ ...image, relative: file.relative, archive: `sqlite/${name}` });
      } finally {
        db.close();
      }
      continue;
    }
    const destination = path.join(rawDir, ...file.relative.split('/'));
    inside(rawDir, destination);
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    await fs.promises.copyFile(file.absolute, destination, fs.constants.COPYFILE_EXCL);
    const handle = await fs.promises.open(destination, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const original = await hashFile(file.absolute),
      copied = await hashFile(destination);
    if (original !== copied) throw new Error('restore-raw-image-changed');
    files.push({ relative: file.relative, sha256: copied, bytes: file.size });
  }
  const after = await regularTree(root);
  const afterSqlite = await sqliteAssets(after);
  const rawAfter = after.filter((file) => !afterSqlite.has(file.relative));
  if (rawAfter.length !== files.length) throw new Error('restore-raw-footprint-changed');
  for (let i = 0; i < files.length; i++)
    if (
      rawAfter[i].relative !== files[i].relative ||
      (await hashFile(rawAfter[i].absolute)) !== files[i].sha256
    )
      throw new Error('restore-raw-footprint-changed');
  const manifest = {
    version: 1,
    kind: 'closure.git-restore-protection',
    projectPath: root,
    work: owner.work,
    actionId: owner.request.actionId,
    selectedOid: owner.request.targetOid,
    preOid,
    priorHeadOid: reservation.priorHeadOid,
    index: reservation.index ?? null,
    protectedIndexSha256: indexSha256,
    files,
    sqlite: sqlites,
    wholeMachineDatabaseIsArchiveOnly: true,
  };
  const manifestPath = path.join(directory, 'manifest.json');
  await durableJson(manifestPath, manifest);
  const manifestSha256 = await hashFile(manifestPath);
  const parsed = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
  if (hash(JSON.stringify(parsed)) !== hash(JSON.stringify(manifest)))
    throw new Error('restore-protection-readback-mismatch');
  return {
    root,
    directory,
    preOid,
    files,
    sqliteFiles,
    indexSha256,
    ref: { manifestPath, manifestSha256, preOid },
  };
}
/** Exact actual source bytes immediately before checkout, excluding native control SQLite. */
export async function assertRestoreProtectionCurrent(protection: RestoreProtection): Promise<void> {
  if ((await hashFile(protection.ref.manifestPath)) !== protection.ref.manifestSha256)
    throw new Error('restore-protection-manifest-changed');
  await qualifyGitDirectory(path.join(protection.root, '.git'));
  if ((await hashFile(path.join(protection.root, '.git/index'))) !== protection.indexSha256)
    throw new Error('restore-protected-index-changed');
  const all = await regularTree(protection.root),
    sqlites = await sqliteAssets(all);
  // SQLite's own read-only online backup may materialize WAL/SHM beside a
  // strictly closed, already qualified main file. Only that same base is allowed;
  // any new/disappeared main DB still refuses before checkout.
  if (
    [...sqlites].some(
      (file) => !protection.sqliteFiles.has(file.replace(/-(?:wal|shm|journal)$/i, '')),
    ) ||
    [...protection.sqliteFiles].some(
      (file) => !sqlites.has(file) && !/-(?:wal|shm|journal)$/i.test(file),
    )
  )
    throw new Error('restore-sqlite-footprint-changed');
  const current = all.filter((file) => !sqlites.has(file.relative));
  if (current.length !== protection.files.length)
    throw new Error('restore-protected-source-changed');
  for (let i = 0; i < current.length; i++)
    if (
      current[i].relative !== protection.files[i].relative ||
      (await hashFile(current[i].absolute)) !== protection.files[i].sha256
    )
      throw new Error('restore-protected-source-changed');
}
