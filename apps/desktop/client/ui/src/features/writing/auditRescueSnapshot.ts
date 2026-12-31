import { getDesktopBridge } from '../../shared/api/callDesktop';
import { readTypedStorage, STORAGE_KEYS } from '../../shared/store/storage';
import { normalizePath } from '../../shared/utils/paths';

export interface LoadedPreAuditUncutSnapshot {
  content: string;
  snapshotRef?: string;
}

interface SnapshotDirEntryLike {
  name?: string;
  path?: string;
  isDir?: boolean;
  children?: SnapshotDirEntryLike[];
}

function collectSnapshotFiles(
  entries: unknown,
  baseDir: string,
  out: Array<{ name: string; path: string }>,
): void {
  if (!Array.isArray(entries)) return;
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as SnapshotDirEntryLike;
    if (item.children && Array.isArray(item.children)) {
      collectSnapshotFiles(item.children, baseDir, out);
    }
    if (item.isDir) continue;
    const name = typeof item.name === 'string' ? item.name : '';
    const itemPath =
      typeof item.path === 'string' && item.path.length > 0
        ? normalizePath(item.path)
        : name
          ? `${baseDir}/${name}`
          : '';
    if (name && itemPath) {
      out.push({ name, path: itemPath });
    }
  }
}

export async function readLatestPreAuditUncutSnapshot(
  projectPath: string | null,
  chapterId: string,
): Promise<LoadedPreAuditUncutSnapshot | null> {
  if (!chapterId) return null;
  const desktop = typeof window !== 'undefined' ? getDesktopBridge() : undefined;
  const normProj = projectPath ? normalizePath(projectPath) : null;
  const safeStem = chapterId.replace(/[^a-zA-Z0-9_-]/g, '_');

  // 1. Primary unified backend disk location: `.closure/snapshots/pre_audit_uncut/<safeStem>-<stamp>.md`
  if (
    normProj &&
    typeof desktop?.fs?.readDirectory === 'function' &&
    typeof desktop?.fs?.readFile === 'function'
  ) {
    const snapshotDir = `${normProj}/.closure/snapshots/pre_audit_uncut`;
    try {
      const entries = await desktop.fs.readDirectory(snapshotDir, 1);
      const files: Array<{ name: string; path: string }> = [];
      collectSnapshotFiles(entries, snapshotDir, files);
      const matching = files
        .filter((f) => {
          if (!f.name.endsWith('.md')) return false;
          return (
            f.name.startsWith(`${safeStem}-`) ||
            f.name.startsWith(`${chapterId}-`) ||
            f.name === `${safeStem}.md` ||
            f.name === `${chapterId}.md`
          );
        })
        .sort((a, b) => b.name.localeCompare(a.name));
      for (const candidate of matching) {
        try {
          const content = await desktop.fs.readFile(candidate.path);
          if (typeof content === 'string' && content.length > 0) {
            return {
              content,
              snapshotRef: `.closure/snapshots/pre_audit_uncut/${candidate.name}`,
            };
          }
        } catch {
          // Try next older snapshot or fallback
        }
      }
    } catch {
      // Directory may not exist yet before first snapshot
    }
  }

  // 2. LocalStorage snapshot record (with disk ref or inline uncut content)
  try {
    const raw = readTypedStorage(
      STORAGE_KEYS.writingPreAuditSnapshot(projectPath ?? 'local', chapterId),
    );
    if (raw) {
      const parsed = JSON.parse(raw) as { snapshotRef?: unknown; uncutContent?: unknown };
      const ref = typeof parsed.snapshotRef === 'string' ? parsed.snapshotRef : undefined;
      if (ref && normProj && typeof desktop?.fs?.readFile === 'function') {
        try {
          const diskContent = await desktop.fs.readFile(`${normProj}/${ref}`);
          if (typeof diskContent === 'string' && diskContent.length > 0) {
            return { content: diskContent, snapshotRef: ref };
          }
        } catch {
          // Fall through to inline cached content
        }
      }
      if (typeof parsed.uncutContent === 'string' && parsed.uncutContent.length > 0) {
        return { content: parsed.uncutContent, ...(ref ? { snapshotRef: ref } : {}) };
      }
    }
  } catch {
    // Ignore malformed/blocked storage
  }

  // 3. Legacy fallback path (`chapters/.snapshots/<chapterId>.pre_audit_uncut.md`)
  if (normProj && typeof desktop?.fs?.readFile === 'function') {
    const legacyRel = `chapters/.snapshots/${chapterId}.pre_audit_uncut.md`;
    try {
      const legacyContent = await desktop.fs.readFile(`${normProj}/${legacyRel}`);
      if (typeof legacyContent === 'string' && legacyContent.length > 0) {
        return { content: legacyContent, snapshotRef: legacyRel };
      }
    } catch {
      // Ignore missing legacy snapshot
    }
  }

  return null;
}
