/**
 * Pure append-only author-profile filesystem persistence extracted from
 * `ipc/toolHandlers/authorProfileHandlers.ts` (blueprint §2.2 G4 #31) so
 * `runtime/researchAuthor/authorApplicationLane.ts` has zero upward `ipc/` imports.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  getAuthorProfilePath,
  sanitizeProfileNoteLines,
} from '@closure/shell-core/core/authorProfilePure';
import { getLogger } from '@closure/shell-core/logger';

/** Entry text: `## YYYY-MM-DD HH:mm\n<note>\n` (local time, minute granularity). */
export function formatAuthorProfileEntry(note: string, at: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return `## ${stamp}\n${note}\n`;
}

export type ReadAuthorProfileResult =
  { ok: true; content?: string } | { ok: false; reason: string };

export function readAuthorProfileFile(filePath: string): ReadAuthorProfileResult {
  try {
    // sync-fs-allow: moved-security-guard
    if (!existsSync(filePath)) return { ok: true };
    // sync-fs-allow: moved-security-guard
    return { ok: true, content: readFileSync(filePath, 'utf-8') };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, filePath }, '[author_profile] profile read failed');
    return { ok: false, reason };
  }
}

/** Trailing `## ` entry from current author profile (for suggest preview). */
export function extractLastEntry(content: string): string {
  if (!content) return '';
  const idx = content.lastIndexOf('\n## ');
  if (idx >= 0) return content.slice(idx + 1).trim();
  return content.trim().startsWith('## ') ? content.trim() : '';
}

export function entrySeparator(previous: string): string {
  if (previous.length === 0) return '';
  return previous.endsWith('\n') ? '\n' : '\n\n';
}

/**
 * Append-only persist core shared by native auto leaf and author Apply:
 * mkdir -> read current -> append dated entry (creates file if absent). Never throws.
 */
export function appendAuthorProfileNote(
  note: string,
  at: Date = new Date(),
  beforeWrite?: () => void,
): { ok: true; filePath: string } | { ok: false; reason: string; effectUncertain?: true } {
  const trimmed = sanitizeProfileNoteLines(note.trim());
  if (!trimmed || trimmed.length > 4000)
    return { ok: false, reason: 'note 必须是 1–4000 字符的观察笔记' };

  const filePath = getAuthorProfilePath();
  let attempted = false;
  try {
    // sync-fs-allow: moved-security-guard
    mkdirSync(path.dirname(filePath), { recursive: true });
    const entry = formatAuthorProfileEntry(trimmed, at);
    // sync-fs-allow: moved-security-guard
    if (!existsSync(filePath)) {
      beforeWrite?.();
      attempted = true;
      atomicWriteFileSync(filePath, entry, 'utf-8');
      return { ok: true, filePath };
    }
    const read = readAuthorProfileFile(filePath);
    if (!read.ok) {
      return {
        ok: false,
        reason: `无法读取当前档案（${read.reason}）——请检查文件权限，或确认它是常规文件`,
      };
    }
    beforeWrite?.();
    attempted = true;
    // sync-fs-allow: moved-security-guard
    appendFileSync(filePath, `${entrySeparator(read.content ?? '')}${entry}`, 'utf-8');
    return { ok: true, filePath };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, filePath }, '[author_profile] append failed');
    return { ok: false, reason, ...(attempted ? { effectUncertain: true as const } : {}) };
  }
}
