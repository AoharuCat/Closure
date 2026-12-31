import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { registerSelfWrite } from '../fs/projectWatcher';

interface ChapterOrderCarrier {
  id?: unknown;
  sort_order?: unknown;
  sections?: Array<{ content_file?: unknown; contentFile?: unknown }>;
}

interface ParsedChapterFrontmatter {
  bom: string;
  opening: string;
  body: string;
  closing: string;
  rest: string;
}

const ORDER_KEY_PRESENT_RE = /^(?:order|sort_order|sortOrder)[ \t]*:/m;

function isPlainYamlMapping(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parse a leading YAML frontmatter block anchored at offset 0 (after optional UTF-8 BOM).
 * Supports trailing horizontal whitespace on `---` fences and empty blocks (`---\n---`)
 * without swallowing prose before a later Markdown horizontal rule `---`.
 * Non-empty blocks must parse as a valid YAML mapping.
 */
function parseChapterFrontmatter(content: string): ParsedChapterFrontmatter | null {
  const hasBom = content.charCodeAt(0) === 0xfeff;
  const bom = hasBom ? '\uFEFF' : '';
  const stripped = hasBom ? content.slice(1) : content;
  const opening = stripped.match(/^---[ \t]*\r?\n/);
  if (!opening) return null;

  const remainder = stripped.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|(?![\s\S]))/m.exec(remainder);
  if (!closing) return null;

  const body = remainder.slice(0, closing.index);
  if (body.trim().length > 0) {
    try {
      const doc = yaml.parseDocument(body);
      if (doc.errors.length > 0 || !isPlainYamlMapping(doc.toJS())) {
        return null;
      }
    } catch {
      return null;
    }
  }

  return {
    bom,
    opening: opening[0],
    body,
    closing: closing[0],
    rest: remainder.slice(closing.index + closing[0].length),
  };
}

function extractTrailingYamlCommentOrSpace(valueAndComment: string): string {
  if (!valueAndComment) return '';
  if (valueAndComment.startsWith('#')) return ` ${valueAndComment}`;
  if (valueAndComment.startsWith('"')) {
    let i = 1;
    while (i < valueAndComment.length) {
      if (valueAndComment[i] === '\\') {
        i += 2;
        continue;
      }
      if (valueAndComment[i] === '"') {
        const rest = valueAndComment.slice(i + 1);
        const tailMatch = /^([ \t]*(?:#.*)?)$/.exec(rest);
        return tailMatch ? tailMatch[1]! : '';
      }
      i += 1;
    }
    return '';
  }
  if (valueAndComment.startsWith("'")) {
    let i = 1;
    while (i < valueAndComment.length) {
      if (valueAndComment[i] === "'") {
        if (valueAndComment[i + 1] === "'") {
          i += 2;
          continue;
        }
        const rest = valueAndComment.slice(i + 1);
        const tailMatch = /^([ \t]*(?:#.*)?)$/.exec(rest);
        return tailMatch ? tailMatch[1]! : '';
      }
      i += 1;
    }
    return '';
  }
  const commentIdx = valueAndComment.search(/[ \t]+#/);
  if (commentIdx >= 0) {
    return valueAndComment.slice(commentIdx);
  }
  return valueAndComment.match(/[ \t]+$/)?.[0] ?? '';
}

function replaceFrontmatterOrderLines(fmBody: string, order: number): string {
  return fmBody
    .split('\n')
    .map((line) => {
      const hasCr = line.endsWith('\r');
      const raw = hasCr ? line.slice(0, -1) : line;
      const match = /^(order|sort_order|sortOrder)([ \t]*:)(.*)$/.exec(raw);
      if (!match) return line;
      const key = match[1]!;
      const colon = match[2]!;
      const afterColon = match[3]!;
      if (afterColon.length > 0 && afterColon[0] !== ' ' && afterColon[0] !== '\t') {
        return line;
      }
      const leadWs = afterColon.match(/^[ \t]*/)?.[0] ?? '';
      const valueAndComment = afterColon.slice(leadWs.length);
      const effectiveLeadWs = leadWs.length > 0 ? leadWs : ' ';
      const suffix = extractTrailingYamlCommentOrSpace(valueAndComment);
      return `${key}${colon}${effectiveLeadWs}${order}${suffix}${hasCr ? '\r' : ''}`;
    })
    .join('\n');
}

export function updateFrontmatterOrderIfPresent(content: string, order: number): string {
  const parsed = parseChapterFrontmatter(content);
  if (!parsed || !ORDER_KEY_PRESENT_RE.test(parsed.body)) return content;
  const nextBody = replaceFrontmatterOrderLines(parsed.body, order);
  if (nextBody === parsed.body) return content;
  return `${parsed.bom}${parsed.opening}${nextBody}${parsed.closing}${parsed.rest}`;
}

export function upsertFrontmatterOrder(content: string, order: number): string {
  const parsed = parseChapterFrontmatter(content);
  if (parsed) {
    const eol = parsed.opening.includes('\r\n') || content.includes('\r\n') ? '\r\n' : '\n';
    const nextBody = ORDER_KEY_PRESENT_RE.test(parsed.body)
      ? replaceFrontmatterOrderLines(parsed.body, order)
      : parsed.body.trim().length === 0
        ? `order: ${order}${eol}`
        : `${parsed.body}order: ${order}${eol}`;
    return `${parsed.bom}${parsed.opening}${nextBody}${parsed.closing}${parsed.rest}`;
  }
  const hasBom = content.charCodeAt(0) === 0xfeff;
  const bom = hasBom ? '\uFEFF' : '';
  const stripped = hasBom ? content.slice(1) : content;
  const eol = stripped.includes('\r\n') ? '\r\n' : '\n';
  return `${bom}---${eol}order: ${order}${eol}---${eol}${stripped}`;
}

function didChapterOrderChange(
  prevChapters: ReadonlyArray<ChapterOrderCarrier>,
  nextChapters: ReadonlyArray<ChapterOrderCarrier>,
): boolean {
  if (prevChapters.length === 0 || nextChapters.length === 0) return false;
  const prevById = new Map<string, number>();
  for (const ch of prevChapters) {
    if (typeof ch?.id === 'string' && typeof ch.sort_order === 'number') {
      prevById.set(ch.id, ch.sort_order);
    }
  }
  for (const ch of nextChapters) {
    if (typeof ch?.id !== 'string' || typeof ch.sort_order !== 'number') continue;
    const prevOrder = prevById.get(ch.id);
    if (prevOrder !== undefined && prevOrder !== ch.sort_order) return true;
  }
  const prevIds = prevChapters.map((c) => String(c?.id ?? '')).filter(Boolean);
  const nextIds = nextChapters.map((c) => String(c?.id ?? '')).filter(Boolean);
  if (prevIds.length === nextIds.length) {
    for (let i = 0; i < prevIds.length; i++) {
      if (prevIds[i] !== nextIds[i]) return true;
    }
  }
  return false;
}

/**
 * When chapter ordering in `project.yaml` changes (e.g. drag-reorder), synchronize YAML frontmatter
 * `order:` across chapter markdown files on disk so cold restart and manuscript export match
 * `project.yaml` strictly (D5 P1-2).
 */
export function syncChapterFrontmatterOrdersIfReordered(
  projectDir: string,
  prevChapters: ReadonlyArray<ChapterOrderCarrier>,
  nextChapters: ReadonlyArray<ChapterOrderCarrier>,
): number {
  if (!didChapterOrderChange(prevChapters, nextChapters)) return 0;
  let updatedFiles = 0;
  for (const ch of nextChapters) {
    if (
      typeof ch?.id !== 'string' ||
      typeof ch.sort_order !== 'number' ||
      !Number.isInteger(ch.sort_order) ||
      ch.sort_order < 0
    ) {
      continue;
    }
    const sections = Array.isArray(ch.sections) ? ch.sections : [];
    const relFiles =
      sections.length > 0
        ? sections.map((s) => String(s?.content_file ?? s?.contentFile ?? `chapters/${ch.id}.md`))
        : [`chapters/${ch.id}.md`];
    for (const rel of relFiles) {
      try {
        const abs = path.join(projectDir, rel);
        assertWithinProject(projectDir, abs);
        if (!existsSync(abs)) continue;
        const current = readFileSync(abs, 'utf8');
        const nextContent = upsertFrontmatterOrder(current, ch.sort_order);
        if (nextContent !== current) {
          registerSelfWrite(abs);
          atomicWriteFileSync(abs, nextContent);
          updatedFiles += 1;
        }
      } catch {
        // Best-effort frontmatter order sync; never blocks project.yaml persistence.
      }
    }
  }
  return updatedFiles;
}
