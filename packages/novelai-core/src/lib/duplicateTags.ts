/**
 * Duplicate Tag Detection & One-Click Deduplication (synced with NovelAIPromptStudio v2.0.9, GPL-3.0-only).
 *
 * Semantics:
 * - Computed strictly per section (base positive, each character positive/negative, base negative);
 *   the same tag appearing in different sections is NOT flagged as duplicate.
 * - Normalizes case, underscores vs spaces, surrounding braces `{}` / `[]` / `()`, and weight syntax `1.2::tag::`.
 * - Keeps the first occurrence; marks subsequent occurrences as:
 *   - `kind: 'redundant'` (`removable: true`) when effective weight & brace depth match the first occurrence
 *   - `kind: 'weight_conflict'` (`removable: false`) when weight or brace depth differs (mark-only, NEVER auto-deleted)
 * - Paragraphs (blocks without commas exceeding 8 words) and random `__pool__` blocks are skipped.
 *
 * Zero React/DOM dependencies.
 */

import type { PromptDocument } from './promptDocument';
import type { Tag } from '../shared/types';

export type DuplicateKind = 'redundant' | 'weight_conflict';

/**
 * Extracts the normalized core tag name from a single raw tag token
 * (strips `weight::...::` and outer `{}`, `[]`, `()` wrappers; skips multi-tag/prose strings).
 * Ported from upstream `src/lib/singleTag.js`.
 */
export function singleTagCore(value: string | null | undefined): string {
  const source = String(value ?? '');
  if (/[,，\r\n]/.test(source)) return '';
  let core = source
    .trim()
    .replace(/^-?[\d.]+::/, '')
    .replace(/::$/, '')
    .trim();
  const closers: Readonly<Record<string, string>> = { '{': '}', '[': ']', '(': ')' };
  while (core.length > 0 && closers[core[0]!]) {
    const close = closers[core[0]!]!;
    core = core.slice(1);
    if (core.endsWith(close)) core = core.slice(0, -1);
    core = core.trim();
  }
  // Ignore A1111 suffix weights like `(tag:1.2)` if still present
  if (/:[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(core)) return '';
  return core && core.split(/\s+/).length <= 6 && !/[.!?]$/.test(core) ? core : '';
}

/**
 * Canonical comparison key for duplicate tag detection:
 * case-insensitive, underscores folded to spaces, internal whitespace collapsed.
 */
export function tagKey(tag: string | null | undefined): string {
  const raw = String(tag ?? '').trim();
  if (!raw) return '';
  const stripped = singleTagCore(raw) || raw;
  return stripped.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface TextDuplicate {
  /** Start offset in the input string (excluding separating commas). */
  readonly start: number;
  /** End offset in the input string (excluding separating commas). */
  readonly end: number;
  readonly tag: string;
  readonly key: string;
  readonly line: number;
  readonly kind: DuplicateKind;
  readonly removable: boolean;
  readonly firstWeightSignature: string;
  readonly weightSignature: string;
}

/**
 * Text-mode duplicate detector (exact v2.0.9 semantics):
 * - Blank lines split blocks.
 * - Blocks with no commas and > 8 words are treated as natural-language paragraphs and skipped.
 * - Wildcard/random tokens starting with `__` are skipped.
 */
export function detectTextDuplicates(value: string): TextDuplicate[] {
  const out: TextDuplicate[] = [];
  const seen = new Map<string, string>();
  const blocks = value.split(/(\n[ \t]*\n)/);
  let offset = 0;

  for (const block of blocks) {
    const begin = offset;
    offset += block.length;
    if (!block.trim() || /^\n[ \t]*\n$/.test(block)) continue;
    if (!block.includes(',') && block.trim().split(/\s+/).length > 8) continue;

    let at = begin;
    for (const part of block.split(/([,\n])/)) {
      const start = at;
      at += part.length;
      if (part === ',' || part === '\n' || part.trim().startsWith('__')) continue;
      const core = singleTagCore(part);
      const key = core.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
      if (!key) continue;

      const trimmed = part.trim();
      const weightSignature = trimmed.replace(core, '').replace(/\s+/g, '');
      const first = seen.get(key);
      if (first === undefined) {
        seen.set(key, weightSignature);
        continue;
      }
      const lead = part.length - part.trimStart().length;
      const removable = first === weightSignature;
      out.push({
        start: start + lead,
        end: start + lead + trimmed.length,
        tag: core,
        key,
        line: value.slice(0, start + lead).split('\n').length,
        kind: removable ? 'redundant' : 'weight_conflict',
        removable,
        firstWeightSignature: first,
        weightSignature,
      });
    }
  }
  return out;
}

/**
 * Removes all `removable` (same-weight) duplicates from a prompt text string,
 * preserving first occurrences and weight-conflicting duplicates intact.
 */
export function removeTextDuplicates(
  value: string,
  list: readonly TextDuplicate[] = detectTextDuplicates(value),
): { text: string; removedCount: number; conflictCount: number } {
  const removable = [...list].filter((d) => d.removable).sort((a, b) => b.start - a.start);
  const conflictCount = list.length - removable.length;
  let next = value;

  for (const d of removable) {
    let start = d.start;
    let end = d.end;
    while (start > 0 && /[ \t]/.test(next[start - 1]!)) start--;
    if (next[end] === ',') end++;
    else if (start > 0 && next[start - 1] === ',') start--;
    if ((start === 0 || next[start - 1] === '\n') && next[end] === ' ') end++;
    next = next.slice(0, start) + next.slice(end);
  }
  return {
    text: next
      .replace(/[ \t]+,/g, ',')
      .replace(/,\s*$/g, '')
      .trim(),
    removedCount: removable.length,
    conflictCount,
  };
}

export interface DuplicateSectionInput {
  /** Section identifier, e.g. `'base:prompt'`, `'base:undesired'`, `'character:c1:prompt'`. */
  readonly sectionId: string;
  readonly label?: string;
  /** Raw text mode OR structured tag array (if both supplied, structured `tags` takes precedence). */
  readonly text?: string;
  readonly tags?: readonly Pick<Tag, 'id' | 'tag' | 'weight' | 'brace_depth'>[];
}

export interface SectionTagDuplicate {
  readonly sectionId: string;
  readonly tagId?: string;
  readonly index: number;
  readonly firstIndex: number;
  readonly firstTagId?: string;
  readonly tag: string;
  readonly key: string;
  readonly kind: DuplicateKind;
  readonly removable: boolean;
  readonly firstWeight: number;
  readonly weight: number;
  readonly note: string;
}

export interface SectionDuplicateReport {
  readonly sectionId: string;
  readonly label: string;
  readonly duplicates: SectionTagDuplicate[];
  readonly textDuplicates: TextDuplicate[];
  readonly removableCount: number;
  readonly conflictCount: number;
}

/**
 * Detects duplicate tags independently within each prompt section (base / per-character / negative).
 * Same tags across different sections are intentionally NOT reported as duplicates.
 */
export function detectSectionDuplicates(
  sections: readonly DuplicateSectionInput[],
): SectionDuplicateReport[] {
  return sections.map((section) => {
    const label = section.label ?? section.sectionId;
    if (Array.isArray(section.tags)) {
      const seen = new Map<
        string,
        { index: number; id?: string; weight: number; braceDepth: number }
      >();
      const duplicates: SectionTagDuplicate[] = [];
      for (let i = 0; i < section.tags.length; i++) {
        const entry = section.tags[i]!;
        const key = tagKey(entry.tag);
        if (!key) continue;
        const weight =
          typeof entry.weight === 'number' && Number.isFinite(entry.weight) ? entry.weight : 1;
        const braceDepth =
          typeof entry.brace_depth === 'number' && Number.isFinite(entry.brace_depth)
            ? entry.brace_depth
            : 0;
        const first = seen.get(key);
        if (!first) {
          seen.set(key, { index: i, id: entry.id, weight, braceDepth });
          continue;
        }
        const removable = first.weight === weight && first.braceDepth === braceDepth;
        duplicates.push({
          sectionId: section.sectionId,
          tagId: entry.id,
          index: i,
          firstIndex: first.index,
          firstTagId: first.id,
          tag: entry.tag,
          key,
          kind: removable ? 'redundant' : 'weight_conflict',
          removable,
          firstWeight: first.weight,
          weight,
          note: removable
            ? `与本节第 ${first.index + 1} 项重复（可一键去重）`
            : `与本节第 ${first.index + 1} 项重复（权重不同：${first.weight} vs ${weight}，只标不删）`,
        });
      }
      const removableCount = duplicates.filter((d) => d.removable).length;
      return {
        sectionId: section.sectionId,
        label,
        duplicates,
        textDuplicates: [],
        removableCount,
        conflictCount: duplicates.length - removableCount,
      };
    }

    const text = section.text ?? '';
    const textDups = detectTextDuplicates(text);
    const duplicates: SectionTagDuplicate[] = textDups.map((d, idx) => ({
      sectionId: section.sectionId,
      index: idx,
      firstIndex: 0,
      tag: d.tag,
      key: d.key,
      kind: d.kind,
      removable: d.removable,
      firstWeight: 1,
      weight: 1,
      note: d.removable
        ? `与本节前面第 ${d.line} 行附近重复（可一键去重）`
        : '与本节前面重复（权重写法不同，只标不删）',
    }));
    const removableCount = textDups.filter((d) => d.removable).length;
    return {
      sectionId: section.sectionId,
      label,
      duplicates,
      textDuplicates: textDups,
      removableCount,
      conflictCount: textDups.length - removableCount,
    };
  });
}

export interface DeduplicatedSectionResult {
  readonly sectionId: string;
  readonly text?: string;
  readonly tags?: readonly Pick<Tag, 'id' | 'tag' | 'weight' | 'brace_depth'>[];
  readonly removedCount: number;
  readonly conflictCount: number;
}

/**
 * One-click deduplication across sections:
 * removes ONLY `removable` (same-weight) duplicate tags per section, keeping first occurrences
 * and preserving all `weight_conflict` entries untouched.
 */
export function deduplicateSections(sections: readonly DuplicateSectionInput[]): {
  readonly sections: DeduplicatedSectionResult[];
  readonly totalRemoved: number;
  readonly totalConflicts: number;
} {
  const reports = detectSectionDuplicates(sections);
  let totalRemoved = 0;
  let totalConflicts = 0;

  const out: DeduplicatedSectionResult[] = sections.map((sec, idx) => {
    const report = reports[idx]!;
    if (Array.isArray(sec.tags)) {
      const dropIndices = new Set(report.duplicates.filter((d) => d.removable).map((d) => d.index));
      const kept = sec.tags.filter((_, i) => !dropIndices.has(i));
      totalRemoved += dropIndices.size;
      totalConflicts += report.conflictCount;
      return {
        sectionId: sec.sectionId,
        tags: kept,
        removedCount: dropIndices.size,
        conflictCount: report.conflictCount,
      };
    }
    const cleaned = removeTextDuplicates(sec.text ?? '', report.textDuplicates);
    totalRemoved += cleaned.removedCount;
    totalConflicts += cleaned.conflictCount;
    return {
      sectionId: sec.sectionId,
      text: cleaned.text,
      removedCount: cleaned.removedCount,
      conflictCount: cleaned.conflictCount,
    };
  });

  return { sections: out, totalRemoved, totalConflicts };
}

/**
 * Convenience wrapper for `@closure/novelai-core` `PromptDocument`:
 * checks every scope (base positive, base negative, each character positive/negative) separately,
 * skipping automatic quality/UC tags and non-tag blocks (paragraphs / random pools).
 */
export function detectDocumentDuplicates(doc: PromptDocument): SectionDuplicateReport[] {
  const sections: DuplicateSectionInput[] = doc.scopes.map((scopeDoc) => {
    const autoIds = new Set(scopeDoc.scope.automation?.tagIds ?? []);
    const tags = scopeDoc.blocks
      .filter((b) => b.type === 'tags')
      .flatMap((b) => b.tags)
      .filter((t) => !autoIds.has(t.id));
    return {
      sectionId: scopeDoc.scope.key,
      label: scopeDoc.scope.label,
      tags,
    };
  });
  return detectSectionDuplicates(sections);
}
