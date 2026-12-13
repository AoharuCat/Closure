/*
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 *
 * Adapted for Closure 0.5.0 cross-book transactional entity renaming from
 * StoryForge v4.0.9 `src/lib/editor/entity-rename.ts` (MIT License).
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import * as yaml from 'yaml';

export interface EntityRenameStorage {
  readText(relPath: string): Promise<string | undefined>;
  writeText(relPath: string, content: string): Promise<void>;
  listChapterFiles(): Promise<string[]>;
  listSettingFiles(): Promise<string[]>;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function normalizedName(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function normalizeForBoundaryCheck(p: string): string {
  return foldPathForDenyOrKey(path.resolve(p));
}

function isWithinNormalizedRoot(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return candidate.startsWith(prefix);
}

/**
 * Resolve `relPath` strictly inside `projectPath`, verifying BOTH lexical containment
 * (including Windows drive-root prefix compatibility) and `realpathSync` containment
 * (blocking symlinks and Windows directory junctions escaping the project root).
 */
export function resolveSafeProjectPathReal(
  projectPath: string,
  relPath: string,
  errorPrefix: string,
): string {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('\0') || clean.split('/').includes('..')) {
    throw new Error(`${errorPrefix}: unsafe relative path "${relPath}"`);
  }
  const rootAbs = path.resolve(projectPath);
  const resolvedAbs = path.resolve(rootAbs, clean);
  if (
    !isWithinNormalizedRoot(
      normalizeForBoundaryCheck(resolvedAbs),
      normalizeForBoundaryCheck(rootAbs),
    )
  ) {
    throw new Error(`${errorPrefix}: path escapes project root "${relPath}"`);
  }

  // Symlink / Windows junction escape guard via realpathSync on root and deepest existing ancestor/target
  const realRoot = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs;
  const normRealRoot = normalizeForBoundaryCheck(realRoot);

  let probe = resolvedAbs;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe);
    if (!isWithinNormalizedRoot(normalizeForBoundaryCheck(realProbe), normRealRoot)) {
      throw new Error(`${errorPrefix}: symlink or junction escapes project root "${relPath}"`);
    }
  }

  return resolvedAbs;
}

const ATOMIC_RENAME_TRANSIENT_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);
export const ATOMIC_RENAME_RETRY_DELAYS_MS: readonly number[] = [15, 45, 120, 250];

export interface AtomicWriteTextFileHandle {
  write(buffer: Uint8Array, offset?: number, length?: number): Promise<{ bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface AtomicWriteTextFileDeps {
  readonly open?: (filePath: string, flags: string) => Promise<AtomicWriteTextFileHandle>;
  readonly rename?: (oldPath: string, newPath: string) => Promise<void>;
  readonly unlink?: (filePath: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly retryDelaysMs?: readonly number[];
}

function defaultAsyncSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomic temp-file write + fsync + Windows transient-error retry rename so interrupted
 * writes never leave truncated files and transient AV/indexer locks do not fail renames.
 */
export async function atomicWriteTextFile(
  absPath: string,
  content: string,
  deps?: AtomicWriteTextFileDeps,
): Promise<void> {
  const openFn = deps?.open ?? ((p: string, flags: string) => open(p, flags));
  const renameFn = deps?.rename ?? rename;
  const unlinkFn = deps?.unlink ?? unlink;
  const sleepFn = deps?.sleep ?? defaultAsyncSleep;
  const retryDelaysMs = deps?.retryDelaysMs ?? ATOMIC_RENAME_RETRY_DELAYS_MS;
  const tmpPath = `${absPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;

  try {
    const fh = await openFn(tmpPath, 'w');
    let hasWriteErr = false;
    try {
      const buf = Buffer.from(content, 'utf8');
      let offset = 0;
      while (offset < buf.length) {
        const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
        if (bytesWritten <= 0) {
          throw new Error(`Short write while writing temporary file: ${tmpPath}`);
        }
        offset += bytesWritten;
      }
      await fh.sync();
    } catch (writeErr) {
      hasWriteErr = true;
      throw writeErr;
    } finally {
      if (hasWriteErr) {
        try {
          await fh.close();
        } catch {
          // Preserve the original write/sync error.
        }
      } else {
        await fh.close();
      }
    }

    for (let attempt = 0; ; attempt += 1) {
      try {
        await renameFn(tmpPath, absPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (attempt >= retryDelaysMs.length || !ATOMIC_RENAME_TRANSIENT_CODES.has(code ?? '')) {
          throw err;
        }
        await sleepFn(retryDelaysMs[attempt]!);
      }
    }
  } catch (err) {
    try {
      await unlinkFn(tmpPath);
    } catch {
      // Ignore cleanup error so the original write/sync/rename error is never masked.
    }
    throw err;
  }
}

/**
 * Protected-term-aware exact entity replacement (adapted from StoryForge MIT find-replace semantics).
 * Prevents renaming a shorter name (e.g. "林") from corrupting longer distinct entity names (e.g. "林渊").
 */
export function replaceProtectedEntityOccurrences(
  text: string,
  oldName: string,
  newName: string,
  protectedTerms: readonly string[],
): {
  readonly text: string;
  readonly count: number;
  readonly locations: readonly {
    readonly line: number;
    readonly column: number;
    readonly snippet: string;
  }[];
} {
  if (!oldName || !text.includes(oldName)) {
    return { text, count: 0, locations: [] };
  }

  const shieldTerms = Array.from(
    new Set(
      protectedTerms
        .map((t) => t.trim())
        .filter((t) => t.length > oldName.length && t.includes(oldName)),
    ),
  ).sort((a, b) => b.length - a.length);

  const isAsciiOnly = /^[A-Za-z0-9_\s-]+$/.test(oldName);
  const patternParts = [...shieldTerms.map(escapeRegExp), escapeRegExp(oldName)];
  const regex = new RegExp(patternParts.join('|'), 'g');

  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') lineStarts.push(i + 1);
  }
  const locatePos = (offset: number): { line: number; column: number; snippet: string } => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    const lineStart = lineStarts[lo]!;
    const lineEndIdx = text.indexOf('\n', lineStart);
    const lineText = text
      .slice(lineStart, lineEndIdx === -1 ? text.length : lineEndIdx)
      .replace(/\r$/, '');
    return {
      line: lo + 1,
      column: offset - lineStart + 1,
      snippet: lineText.slice(0, 140),
    };
  };

  let count = 0;
  const locations: Array<{ line: number; column: number; snippet: string }> = [];
  const replaced = text.replace(regex, (matched, offset: number) => {
    if (matched !== oldName) {
      return matched;
    }
    if (isAsciiOnly) {
      const prev = offset > 0 ? text[offset - 1] : undefined;
      const next = text[offset + matched.length];
      if (isAsciiWordChar(prev) || isAsciiWordChar(next)) {
        return matched;
      }
    }
    count += 1;
    locations.push(locatePos(offset));
    return newName;
  });

  return { text: replaced, count, locations };
}

export function createFsEntityRenameStorage(projectPath: string): EntityRenameStorage {
  const safeResolve = (relPath: string): string =>
    resolveSafeProjectPathReal(projectPath, relPath, 'entity-rename');

  // Recursive `.md` directory walker covering nested setting cards (e.g. `settings/characters/*.md`)
  // while skipping symlinks/junctions that could escape the project root.
  const listMdInDirRecursive = async (dirRel: string, depth = 0): Promise<string[]> => {
    if (depth > 8) return [];
    let absDir: string;
    try {
      absDir = safeResolve(dirRel);
    } catch {
      return [];
    }
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const results: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const childRel = `${dirRel}/${entry.name}`;
      if (entry.isDirectory()) {
        const nested = await listMdInDirRecursive(childRel, depth + 1);
        results.push(...nested);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        try {
          safeResolve(childRel);
          results.push(childRel);
        } catch {
          // Skip escaped or unsafe entry
        }
      }
    }
    return results.sort();
  };

  return {
    async readText(relPath: string) {
      try {
        return await readFile(safeResolve(relPath), 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
        throw err;
      }
    },
    async writeText(relPath: string, content: string) {
      const abs = safeResolve(relPath);
      await atomicWriteTextFile(abs, content);
    },
    listChapterFiles: () => listMdInDirRecursive('chapters'),
    listSettingFiles: () => listMdInDirRecursive('settings'),
  };
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function hasTextRecursive(value: unknown, needle: string): boolean {
  const key = normalizedName(needle);
  if (!key) return false;
  if (typeof value === 'string') return value.normalize('NFKC').toLocaleLowerCase().includes(key);
  if (Array.isArray(value)) return value.some((item) => hasTextRecursive(item, needle));
  if (value && typeof value === 'object')
    return Object.values(value).some((item) => hasTextRecursive(item, needle));
  return false;
}

/** Extract trimmed non-empty alias strings from an asset card (`aliases` and optional `details.aliases`). */
export function extractCardAliases(card: Record<string, unknown>): string[] {
  const out: string[] = [];
  const collect = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) out.push(item.trim());
    }
  };
  collect(card.aliases);
  const details = asRecord(card.details);
  if (details) collect(details.aliases);
  return Array.from(new Set(out));
}

/**
 * Split a markdown document (`settings` or `chapters`) into verbatim leading
 * YAML frontmatter prefix (preserving BOM and delimiters) and prose body so entity rename
 * only mutates prose body without corrupting frontmatter.
 *
 * Strictly anchors the opening `---` delimiter at offset 0 (after optional UTF-8 BOM) and
 * validates that the candidate frontmatter block is either empty or parses as a valid YAML
 * mapping (plain object), preventing leading blank lines or `---` horizontal rules around
 * prose scenes from being misclassified as frontmatter.
 */
export function splitSettingFrontmatterForRename(content: string): {
  readonly frontmatterPrefix: string;
  readonly body: string;
} {
  const hasBom = content.charCodeAt(0) === 0xfeff;
  const bom = hasBom ? '\uFEFF' : '';
  const stripped = hasBom ? content.slice(1) : content;
  const opening = stripped.match(/^---[ \t]*\r?\n/);
  if (!opening) return { frontmatterPrefix: '', body: content };
  const remainder = stripped.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|(?![\s\S]))/m.exec(remainder);
  if (!closing) return { frontmatterPrefix: '', body: content };

  const frontmatterYaml = remainder.slice(0, closing.index);
  if (frontmatterYaml.trim().length > 0) {
    try {
      const doc = yaml.parseDocument(frontmatterYaml);
      if (doc.errors.length > 0 || !asRecord(doc.toJS())) {
        return { frontmatterPrefix: '', body: content };
      }
    } catch {
      return { frontmatterPrefix: '', body: content };
    }
  }

  const bodyStart = opening[0].length + closing.index + closing[0].length;
  return {
    frontmatterPrefix: bom + stripped.slice(0, bodyStart),
    body: stripped.slice(bodyStart),
  };
}
