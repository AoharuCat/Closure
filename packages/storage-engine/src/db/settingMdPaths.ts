import path from 'node:path';
import { lstatSync, readdirSync, type BigIntStats } from 'node:fs';
import { isMacosSystemJunkName, type PiNativeConsumedFileState } from '@closure/shared-contracts';
import { BYTE_LIMIT, readNativeConsumedFile } from '../fs/nativeConsumedFiles';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { deriveSettingId, parseSettingMd } from './settingMd';
import { getLogger } from '@closure/shell-core/logger';

export type SettingMdFile = { filePath: string; settingId: string; projectDir: string };
export type SettingMdInventoryDocument = SettingMdFile & {
  relativePath: string;
  source?: PiNativeConsumedFileState;
  issue?: string;
};
export type SettingMdInventory = {
  complete: boolean;
  documents: SettingMdInventoryDocument[];
  issues: { relativePath: string; reason: string }[];
};

/** Observation of all bounded ordinary setting inputs, never a publication witness. */
export function scanSettingMdInventory(
  projectDir: string,
  signal?: AbortSignal,
): SettingMdInventory {
  const documents: SettingMdInventoryDocument[] = [],
    issues: SettingMdInventory['issues'] = [];
  const relative = (file: string) => path.relative(projectDir, file).replace(/\\/g, '/');
  let entriesSeen = 0,
    admittedBytes = 0,
    limited = false;
  const fingerprint = (stat: BigIntStats) =>
    [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
  const issue = (file: string, reason: string) => {
    issues.push({ relativePath: relative(file), reason });
  };
  const visit = (directory: string, depth: number) => {
    signal?.throwIfAborted();
    if (depth > 16) {
      issue(directory, 'setting-link-inventory-depth-limit');
      return;
    }
    try {
      assertWithinProject(projectDir, directory);
      const stat = lstatSync(directory, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('setting-link-inventory-directory-unsupported');
      const before = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
      const names = readdirSync(directory).sort();
      if (names.length > 8192 - entriesSeen) {
        issue(directory, 'setting-link-inventory-work-limit');
        limited = true;
        return;
      }
      for (const name of names) {
        signal?.throwIfAborted();
        if (isMacosSystemJunkName(name)) continue;
        if (++entriesSeen > 8192) {
          if (!limited) issue(directory, 'setting-link-inventory-work-limit');
          limited = true;
          break;
        }
        const filePath = path.join(directory, name);
        try {
          assertWithinProject(projectDir, filePath);
          const child = lstatSync(filePath, { bigint: true });
          if (child.isSymbolicLink()) throw new Error('setting-link-inventory-link-unsupported');
          if (child.isDirectory()) {
            visit(filePath, depth + 1);
            if (limited) break;
            continue;
          }
          if (!name.toLowerCase().endsWith('.md')) continue;
          if (documents.length >= 4096) {
            issue(filePath, 'setting-link-inventory-work-limit');
            limited = true;
            break;
          }
          const document: SettingMdInventoryDocument = {
            filePath,
            projectDir,
            relativePath: relative(filePath),
            settingId: '',
          };
          documents.push(document);
          try {
            if (!child.isFile() || child.nlink !== 1n)
              throw new Error('native-consumed-file-kind-unsupported');
            if (child.size > BigInt(BYTE_LIMIT))
              throw new Error('native-consumed-file-window-unsupported');
            const admittedSize = Number(child.size),
              admission = fingerprint(child);
            if (admittedSize > 64 * 1024 * 1024 - admittedBytes) {
              limited = true;
              throw new Error('setting-link-inventory-work-limit');
            }
            admittedBytes += admittedSize;
            let read: ReturnType<typeof readNativeConsumedFile>;
            try {
              read = readNativeConsumedFile(filePath, projectDir);
            } catch (error) {
              signal?.throwIfAborted();
              // Invalid UTF8 consumed its admitted bytes. A changed/unknown read
              // window stops this scan: the two-argument native reader cannot
              // accept a remaining-byte allowance or report partial read work.
              limited = true;
              if (error instanceof Error && error.message === 'native-consumed-file-not-utf8') {
                try {
                  limited = fingerprint(lstatSync(filePath, { bigint: true })) !== admission;
                } catch {
                  /* Unavailable post-read identity leaves the scan stopped. */
                }
              }
              throw error;
            }
            if (!read.bytes) throw new Error('setting-link-inventory-source-disappeared');
            const state = read.source.fingerprint;
            if (
              !state ||
              [state.dev, state.ino, state.size, state.mtimeNs, state.ctimeNs].join(':') !==
                admission
            ) {
              limited = true;
              throw new Error('setting-link-inventory-source-changed-before-read');
            }
            document.source = read.source;
            document.settingId = deriveSettingId(
              name,
              parseSettingMd(read.bytes.toString('utf8')).frontmatter,
            );
            if (!document.settingId) throw new Error('setting-link-setting-identity-missing');
          } catch (error) {
            signal?.throwIfAborted();
            document.issue =
              error instanceof Error ? error.message : 'setting-link-inventory-source-unreadable';
            issue(filePath, document.issue);
          }
        } catch (error) {
          signal?.throwIfAborted();
          const reason =
            error instanceof Error ? error.message : 'setting-link-inventory-entry-unreadable';
          if (name.toLowerCase().endsWith('.md'))
            documents.push({
              filePath,
              projectDir,
              relativePath: relative(filePath),
              settingId: '',
              issue: reason,
            });
          issue(filePath, reason);
        }
        if (limited) break;
      }
      const after = lstatSync(directory, { bigint: true });
      if (before !== `${after.dev}:${after.ino}:${after.mtimeNs}:${after.ctimeNs}`)
        issue(directory, 'setting-link-inventory-directory-changed');
    } catch (error) {
      signal?.throwIfAborted();
      issue(
        directory,
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'setting-link-inventory-directory-missing'
          : error instanceof Error
            ? error.message
            : 'setting-link-inventory-directory-unreadable',
      );
    }
  };
  visit(path.join(projectDir, 'settings'), 0);
  const ids = new Map<string, SettingMdInventoryDocument[]>();
  for (const document of documents) {
    if (!document.settingId) continue;
    const group = ids.get(document.settingId) ?? [];
    group.push(document);
    ids.set(document.settingId, group);
  }
  for (const group of ids.values())
    if (group.length > 1)
      for (const document of group) {
        document.issue = 'setting-link-inventory-identity-ambiguous';
        issue(document.filePath, document.issue);
      }
  return { complete: issues.length === 0, documents, issues };
}

/** Best effort body indexing retains first duplicate; completion uses the strict inventory. */
export function listSettingMdFiles(projectDir: string): SettingMdFile[] {
  const inventory = scanSettingMdInventory(projectDir),
    seen = new Set<string>();
  if (!inventory.complete)
    getLogger().warn(
      {
        documentCount: inventory.documents.length,
        issueCount: inventory.issues.length,
        issues: inventory.issues.slice(0, 8),
      },
      'setting_md: incomplete settings inventory',
    );
  return inventory.documents
    .filter((document) => {
      if (!document.settingId || !document.source || seen.has(document.settingId)) return false;
      seen.add(document.settingId);
      return true;
    })
    .map(({ filePath, settingId, projectDir: directory }) => ({
      filePath,
      settingId,
      projectDir: directory,
    }));
}
