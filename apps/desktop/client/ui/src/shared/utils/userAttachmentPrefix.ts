import type { ImageAttachment } from '@closure/shared-contracts';
import type { Attachment, FileAttachment, SelectionAttachment } from '../types/attachment';

export type UserMessageReference = Attachment | (ImageAttachment & { dataUrl?: string });

export interface ExtractedUserAttachmentPrefix {
  content: string;
  references: UserMessageReference[];
  stripped: boolean;
}

const SELECTION_HEADER_RE = /^\[选段引用 · (.+)\]$/;
const SELECTION_SOURCE_RE = /^来源: (章节|文件) (.+)$/;
const SELECTION_POS_RE = /^位置提示: 字符 (\d+)-(\d+)$/;
const SELECTION_CLOSING_SENTINEL = '\n"""\n(用户正在讨论这段正文。)';

const CHAPTER_LINE_RE = /^\[引用章节: (.+)\] \(chapterId: (.+)\)$/;
const PATTERN_LINE_RE =
  /^\[结构 pattern: (.+)\] \(作者选定此结构骨架作起步方向；据此塑造主线，非逐字套用\)$/;
const MATERIAL_HEADER_RE = /^\[引用参考材料: (.+)\] \(materialId: (.+)\)$/;
const MATERIAL_CLOSING_RE =
  /^\(这是参考材料虚拟引用，非磁盘文件路径；请使用 recall_story\(mode="materials", query=".*"\) 检索正文与摘录\)$/;
const CRAFT_KB_HEADER_RE = /^\[引用手艺指南: (.+)\] \(craftKbDocId: (.+)\)$/;
const CRAFT_KB_CLOSING_RE =
  /^\(这是内置手艺指南虚拟引用，非磁盘文件路径；请使用 search_craft\(mode="read", docId=".*"\) 整篇回读指南正文\)$/;
const CRAFT_CARD_HEADER_RE = /^\[引用手艺卡: (.+)\] \(craftCardId: (.+)\)$/;
const CRAFT_CARD_CLOSING_RE =
  /^\(这是手艺卡片虚拟引用，非磁盘文件路径；请使用 search_craft\(mode="craft", query=".*"\) 检索该手艺卡正文与技法要点\)$/;
const FILE_HEADER_RE = /^\[引用文件: (.+)\] \(path: (.+)\)$/;
const UPLOADED_FILE_CLOSING_EXACT =
  '(随消息上传的文件，请先阅读后再依据它回应，勿凭文件名猜测内容)';
const UPLOADED_FILE_STALE_CLOSING_RE =
  /^\(文件最后改动 [^\n]+随消息上传的文件，请先阅读后再依据它回应，勿凭文件名猜测内容\)$/;
const IMAGE_LINE_RE = /^\[图片引用 · (.+)\] \(path: (.+)\)$/;

const DESCRIPTION_LINE_RE = /^描述(?:\(生成于 [^)]+\))?: (.*)$/;
const PREVIEW_LINE_RE = /^预览: (.*)$/;

const STEERING_HEADER = '## [Author Mid-Run Steering Directives — Prioritize Immediately]';
const STEERING_ITEM_RE = /^- \(#\d+\) /;

function isBlockBoundary(src: string, idx: number): boolean {
  return (
    src.startsWith('\n\n', idx) || src.startsWith('\n---\n', idx) || src.slice(idx) === '\n---'
  );
}

function findLineEnd(src: string, pos: number): number {
  const nl = src.indexOf('\n', pos);
  return nl === -1 ? src.length : nl;
}

function parseMetaLines(lines: readonly string[]): { description?: string; preview?: string } {
  let description: string | undefined;
  let preview: string | undefined;
  let inPreview = false;

  for (const line of lines) {
    if (!inPreview) {
      const descMatch = DESCRIPTION_LINE_RE.exec(line);
      if (descMatch && description === undefined) {
        description = descMatch[1];
        continue;
      }
      const prevMatch = PREVIEW_LINE_RE.exec(line);
      if (prevMatch && preview === undefined) {
        preview = prevMatch[1];
        inPreview = true;
        continue;
      }
    } else if (preview !== undefined) {
      preview += `\n${line}`;
    }
  }

  return {
    ...(description !== undefined ? { description } : {}),
    ...(preview !== undefined ? { preview } : {}),
  };
}

function scanMultilineBlockWithClosing(
  src: string,
  afterHeaderLineEnd: number,
  isClosingLine: (line: string) => boolean,
): { middleLines: string[]; endPos: number } | null {
  if (src[afterHeaderLineEnd] !== '\n') return null;
  let cursor = afterHeaderLineEnd + 1;
  const middleLines: string[] = [];

  while (cursor <= src.length) {
    const lineEnd = findLineEnd(src, cursor);
    const line = src.slice(cursor, lineEnd);
    if (isClosingLine(line) && isBlockBoundary(src, lineEnd)) {
      return { middleLines, endPos: lineEnd };
    }
    middleLines.push(line);
    if (lineEnd >= src.length) return null;
    cursor = lineEnd + 1;
  }
  return null;
}

function parseOneAttachmentBlock(
  src: string,
  pos: number,
  blockIndex: number,
): { ref: UserMessageReference; endPos: number } | null {
  const firstEnd = findLineEnd(src, pos);
  const firstLine = src.slice(pos, firstEnd);

  // 1. Selection block (`[选段引用 · ...]`)
  const selHeader = SELECTION_HEADER_RE.exec(firstLine);
  if (selHeader) {
    if (src[firstEnd] !== '\n') return null;
    const line2Start = firstEnd + 1;
    const line2End = findLineEnd(src, line2Start);
    const sourceMatch = SELECTION_SOURCE_RE.exec(src.slice(line2Start, line2End));
    if (!sourceMatch || src[line2End] !== '\n') return null;

    const line3Start = line2End + 1;
    const line3End = findLineEnd(src, line3Start);
    const posMatch = SELECTION_POS_RE.exec(src.slice(line3Start, line3End));
    if (!posMatch || src[line3End] !== '\n') return null;

    const line4Start = line3End + 1;
    const line4End = findLineEnd(src, line4Start);
    if (src.slice(line4Start, line4End) !== '正文:' || src[line4End] !== '\n') return null;

    const line5Start = line4End + 1;
    const line5End = findLineEnd(src, line5Start);
    if (src.slice(line5Start, line5End) !== '"""' || src[line5End] !== '\n') return null;

    const quoteStart = line5End + 1;
    let searchFrom = quoteStart;
    while (searchFrom < src.length) {
      const sentinelIdx = src.indexOf(SELECTION_CLOSING_SENTINEL, searchFrom);
      if (sentinelIdx === -1) return null;
      const endPos = sentinelIdx + SELECTION_CLOSING_SENTINEL.length;
      if (isBlockBoundary(src, endPos)) {
        const quote = src.slice(quoteStart, sentinelIdx);
        const sourceType = sourceMatch[1] === '章节' ? 'chapter' : 'file';
        const sourceValue = sourceMatch[2];
        const from = Number(posMatch[1]);
        const to = Number(posMatch[2]);
        const ref: SelectionAttachment = {
          type: 'selection',
          id: `history-selection:${sourceType}:${sourceValue}:${from}-${to}:${blockIndex}`,
          label: selHeader[1],
          text: quote,
          sourceType,
          ...(sourceType === 'chapter' ? { chapterId: sourceValue } : { filePath: sourceValue }),
          anchor: {
            quote,
            prefix: '',
            suffix: '',
            rangeHint: { from, to },
          },
        };
        return { ref, endPos };
      }
      searchFrom = sentinelIdx + 1;
    }
    return null;
  }

  // 2. Chapter pointer (`[引用章节: ...] (chapterId: ...)`)
  const chapterMatch = CHAPTER_LINE_RE.exec(firstLine);
  if (chapterMatch && isBlockBoundary(src, firstEnd)) {
    return {
      ref: { type: 'chapter', id: chapterMatch[2], label: chapterMatch[1] },
      endPos: firstEnd,
    };
  }

  // 3. Structure pattern (`[结构 pattern: ...] (...)`)
  const patternMatch = PATTERN_LINE_RE.exec(firstLine);
  if (patternMatch && isBlockBoundary(src, firstEnd)) {
    const label = patternMatch[1];
    return {
      ref: { type: 'file', id: `pattern:${label}`, label },
      endPos: firstEnd,
    };
  }

  // 4. Material virtual ref (`[引用参考材料: ...] (materialId: ...)`)
  const materialMatch = MATERIAL_HEADER_RE.exec(firstLine);
  if (materialMatch) {
    const scanned = scanMultilineBlockWithClosing(src, firstEnd, (line) =>
      MATERIAL_CLOSING_RE.test(line),
    );
    if (!scanned) return null;
    const label = materialMatch[1];
    const rawId = materialMatch[2].trim();
    const id = rawId.startsWith('material:') ? rawId : `material:${rawId}`;
    const meta = parseMetaLines(scanned.middleLines);
    const ref: FileAttachment = { type: 'file', id, label, ...meta };
    return { ref, endPos: scanned.endPos };
  }

  // 5. Craft-KB guide virtual ref (`[引用手艺指南: ...] (craftKbDocId: ...)`)
  const craftKbMatch = CRAFT_KB_HEADER_RE.exec(firstLine);
  if (craftKbMatch) {
    const scanned = scanMultilineBlockWithClosing(src, firstEnd, (line) =>
      CRAFT_KB_CLOSING_RE.test(line),
    );
    if (!scanned) return null;
    const label = craftKbMatch[1];
    const rawId = craftKbMatch[2].trim();
    const id = rawId.startsWith('craft-kb:') ? rawId : `craft-kb:${rawId}`;
    const meta = parseMetaLines(scanned.middleLines);
    const ref: FileAttachment = { type: 'file', id, label, ...meta };
    return { ref, endPos: scanned.endPos };
  }

  // 6. Craft card virtual ref (`[引用手艺卡: ...] (craftCardId: ...)`)
  const craftCardMatch = CRAFT_CARD_HEADER_RE.exec(firstLine);
  if (craftCardMatch) {
    const scanned = scanMultilineBlockWithClosing(src, firstEnd, (line) =>
      CRAFT_CARD_CLOSING_RE.test(line),
    );
    if (!scanned) return null;
    const label = craftCardMatch[1];
    const rawId = craftCardMatch[2].trim();
    const id = rawId.startsWith('craft:') ? rawId : `craft:${rawId}`;
    const meta = parseMetaLines(scanned.middleLines);
    const ref: FileAttachment = { type: 'file', id, label, ...meta };
    return { ref, endPos: scanned.endPos };
  }

  // 7. File attachment (plain single-line or uploaded multi-line with description/preview)
  const fileMatch = FILE_HEADER_RE.exec(firstLine);
  if (fileMatch) {
    const label = fileMatch[1];
    const id = fileMatch[2];
    if (isBlockBoundary(src, firstEnd)) {
      return {
        ref: { type: 'file', id, label },
        endPos: firstEnd,
      };
    }
    const scanned = scanMultilineBlockWithClosing(
      src,
      firstEnd,
      (line) => line === UPLOADED_FILE_CLOSING_EXACT || UPLOADED_FILE_STALE_CLOSING_RE.test(line),
    );
    if (!scanned) return null;
    const meta = parseMetaLines(scanned.middleLines);
    const ref: FileAttachment = { type: 'file', id, label, ...meta };
    return { ref, endPos: scanned.endPos };
  }

  // 8. Image pointer line (`[图片引用 · ...] (path: ...)`)
  const imageMatch = IMAGE_LINE_RE.exec(firstLine);
  if (imageMatch && isBlockBoundary(src, firstEnd)) {
    const label = imageMatch[1];
    const imgPath = imageMatch[2];
    const ref: ImageAttachment = {
      type: 'image',
      id: imgPath,
      label,
      path: imgPath,
      b64hash: '',
    };
    return { ref, endPos: firstEnd };
  }

  return null;
}

function stripLeadingSteeringBlock(text: string): { content: string; stripped: boolean } {
  if (!text.startsWith(`${STEERING_HEADER}\n`)) {
    return { content: text, stripped: false };
  }
  let cursor = STEERING_HEADER.length + 1;
  let itemCount = 0;
  while (cursor <= text.length) {
    const lineEnd = findLineEnd(text, cursor);
    const line = text.slice(cursor, lineEnd);
    if (STEERING_ITEM_RE.test(line)) {
      itemCount += 1;
      if (lineEnd >= text.length) {
        return { content: text, stripped: false };
      }
      cursor = lineEnd + 1;
      continue;
    }
    if (itemCount > 0 && line === '' && lineEnd < text.length) {
      return { content: text.slice(lineEnd + 1), stripped: true };
    }
    return { content: text, stripped: false };
  }
  return { content: text, stripped: false };
}

/**
 * Parses and strips machine-baked `renderAttachmentsIntoContent` blocks (all 8 variants
 * emitted by `messagesAndAttachments.ts`) and optional leading mid-run steering directives
 * from a persisted user message's `content`, restoring structured `references` chips.
 *
 * Strictly fail-safe: if any leading block does not match the exact runtime grammar or
 * lacks the closing `\n---\n` separator, the original `content` is returned untouched.
 */
export function extractBakedUserAttachmentPrefix(
  rawContent: string,
): ExtractedUserAttachmentPrefix {
  if (!rawContent) {
    return { content: rawContent, references: [], stripped: false };
  }
  // Fast exit for ordinary author prose that cannot begin with an attachment or steering prefix.
  if (rawContent[0] !== '[' && !rawContent.startsWith(STEERING_HEADER)) {
    return { content: rawContent, references: [], stripped: false };
  }

  const normalized = rawContent.includes('\r\n') ? rawContent.replace(/\r\n/g, '\n') : rawContent;
  const extractedRefs: UserMessageReference[] = [];
  let strippedAttachments = false;
  let remaining = normalized;

  if (normalized[0] === '[') {
    let pos = 0;
    let blockIndex = 0;
    while (pos < normalized.length) {
      const parsed = parseOneAttachmentBlock(normalized, pos, blockIndex);
      if (!parsed) {
        extractedRefs.length = 0;
        break;
      }
      extractedRefs.push(parsed.ref);
      blockIndex += 1;
      const endPos = parsed.endPos;
      if (normalized.startsWith('\n---\n', endPos)) {
        remaining = normalized.slice(endPos + '\n---\n'.length);
        strippedAttachments = true;
        break;
      }
      if (normalized.slice(endPos) === '\n---') {
        remaining = '';
        strippedAttachments = true;
        break;
      }
      if (normalized.startsWith('\n\n', endPos)) {
        pos = endPos + 2;
        continue;
      }
      extractedRefs.length = 0;
      break;
    }
  }

  const steeringResult = stripLeadingSteeringBlock(remaining);
  if (!strippedAttachments && !steeringResult.stripped) {
    return { content: rawContent, references: [], stripped: false };
  }

  return {
    content: steeringResult.content,
    references: extractedRefs,
    stripped: true,
  };
}

function referenceDedupKey(ref: UserMessageReference): string {
  if (ref.type === 'image') return `image:${ref.path}`;
  if (ref.type === 'selection') {
    const sourceKey =
      ref.sourceType === 'chapter' ? (ref.chapterId ?? ref.label) : (ref.filePath ?? ref.label);
    return `selection:${ref.sourceType}:${sourceKey}:${ref.anchor.rangeHint.from}-${ref.anchor.rangeHint.to}:${ref.text}`;
  }
  return `${ref.type}:${ref.id}`;
}

/**
 * Merges extracted attachment references with existing structured references (e.g. from
 * `SessionMessage.images`, which carry authentic `b64hash` metadata), preserving display
 * order without creating duplicate chips or thumbnails.
 */
export function mergeUserMessageReferences(
  extracted: readonly UserMessageReference[],
  existing: readonly UserMessageReference[] | undefined,
): UserMessageReference[] {
  const existingList = existing ?? [];
  if (extracted.length === 0) return [...existingList];
  if (existingList.length === 0) return [...extracted];

  const existingByKey = new Map<string, UserMessageReference>();
  for (const ref of existingList) {
    const key = referenceDedupKey(ref);
    if (!existingByKey.has(key)) existingByKey.set(key, ref);
  }

  const merged: UserMessageReference[] = [];
  const seen = new Set<string>();

  for (const ref of extracted) {
    const key = referenceDedupKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    // Prefer existing structured entry when present (e.g. image reference with real b64hash/dataUrl).
    merged.push(existingByKey.get(key) ?? ref);
  }

  for (const ref of existingList) {
    const key = referenceDedupKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
  }

  return merged;
}
