import {
  sliceUtf8Head,
  sliceUtf8Tail,
  truncateUtf8HeadTail,
  utf8ByteLength,
} from '@closure/shared-contracts';
import type { SessionState } from '../types';

type ChildPinnedContextItem = NonNullable<SessionState['pinnedContext']>[number];

/** Maximum UTF-8 bytes of `sharedStoryContext` injected into subagent `pinnedContext`. */
export const CHILD_SHARED_STORY_CONTEXT_MAX_UTF8_BYTES = 48_000;

/**
 * Hard single-message UTF-8 byte cap for ACP model-facing `toolResult.output`.
 * Prevents a single oversized tool output (protected by `protectLastTool` in ACP history fit)
 * from blowing past Antigravity ACP's 160/180 KB single-turn transfer ceiling.
 */
export const TOOL_RESULT_HARD_MAX_UTF8_BYTES = 64_000;

export interface CapToolResultOutputResult {
  output: string;
  truncated: boolean;
  originalBytes: number;
  finalBytes: number;
}

function isValidJsonPayload(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const first = trimmed[0];
  if (first !== '{' && first !== '[') return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Truncate a valid JSON payload into a strictly valid JSON envelope so downstream JSON parsers
 * never break on mid-object text markers. Guaranteed `utf8ByteLength(output) <= safeMax`.
 */
function buildTruncatedJsonEnvelope(
  output: string,
  originalBytes: number,
  safeMax: number,
): CapToolResultOutputResult {
  const baseEnvelope = {
    _truncated: true,
    notice: '[tool output truncated]',
    originalUtf8Bytes: originalBytes,
    maxUtf8Bytes: safeMax,
    headPreview: '',
    tailPreview: '',
  };
  const emptyBytes = utf8ByteLength(JSON.stringify(baseEnvelope));
  if (emptyBytes > safeMax) {
    const minimal = JSON.stringify({ _truncated: true });
    if (utf8ByteLength(minimal) <= safeMax) {
      return {
        output: minimal,
        truncated: true,
        originalBytes,
        finalBytes: utf8ByteLength(minimal),
      };
    }
    const sliced = sliceUtf8Head(output, safeMax);
    return {
      output: sliced,
      truncated: true,
      originalBytes,
      finalBytes: utf8ByteLength(sliced),
    };
  }

  let available = safeMax - emptyBytes;
  let candidate = JSON.stringify(baseEnvelope);
  // Iteratively shrink raw preview slice budgets to absorb JSON escape expansion (e.g. quotes/newlines).
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const headBudget = Math.floor(available * (0.7 / 0.95));
    const tailBudget = Math.max(0, available - headBudget);
    const next = JSON.stringify({
      ...baseEnvelope,
      headPreview: sliceUtf8Head(output, headBudget),
      tailPreview: tailBudget > 0 ? sliceUtf8Tail(output, tailBudget) : '',
    });
    const nextBytes = utf8ByteLength(next);
    if (nextBytes <= safeMax) {
      candidate = next;
      break;
    }
    const overflow = nextBytes - safeMax;
    available = Math.max(0, available - Math.max(overflow, Math.ceil(available * 0.2)));
    if (available === 0) break;
  }

  return {
    output: candidate,
    truncated: true,
    originalBytes,
    finalBytes: utf8ByteLength(candidate),
  };
}

/**
 * Cap a single `toolResult` text payload to `<= maxBytes` UTF-8 bytes (default 64,000 B).
 * - Valid JSON payloads are wrapped in a strictly valid JSON truncation object (`_truncated: true`).
 * - Plain text / Markdown retains head 70% + tail 25% with an explicit `[tool output truncated]` marker.
 */
export function capToolResultOutputUtf8Bytes(
  output: string,
  maxBytes = TOOL_RESULT_HARD_MAX_UTF8_BYTES,
): CapToolResultOutputResult {
  const originalBytes = utf8ByteLength(output);
  const safeMax = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  if (originalBytes <= safeMax) {
    return { output, truncated: false, originalBytes, finalBytes: originalBytes };
  }
  if (safeMax === 0) {
    return { output: '', truncated: originalBytes > 0, originalBytes, finalBytes: 0 };
  }
  if (isValidJsonPayload(output)) {
    return buildTruncatedJsonEnvelope(output, originalBytes, safeMax);
  }
  const marker = `\n\n[tool output truncated: original ${originalBytes} UTF-8 bytes exceeded ${safeMax}-byte cap; showing head 70% + tail 25%]\n\n`;
  const trimmed = truncateUtf8HeadTail(output, safeMax, marker, 0.7, 0.25);
  return {
    output: trimmed.text,
    truncated: trimmed.truncated,
    originalBytes: trimmed.originalBytes,
    finalBytes: trimmed.finalBytes,
  };
}

export interface CapPinnedContextItemsResult<T extends { label: string; content: string }> {
  items: T[];
  totalBytesBefore: number;
  totalBytesAfter: number;
  truncated: boolean;
}

const PINNED_ITEM_OVERHEAD_BYTES = 4;

function itemUtf8Bytes(item: { label: string; content: string }): number {
  return utf8ByteLength(item.label) + utf8ByteLength(item.content) + PINNED_ITEM_OVERHEAD_BYTES;
}

/**
 * Deterministically cap subagent `sharedStoryContext` (`pinnedContext` items) to `<= maxBytes`
 * UTF-8 bytes (default 48,000 B) so subagent `systemPrompt` stays well below ACP's 160 KB cap.
 * Allocates budget by descending `priority` (preserving `l1-live-radar` at priority 90 over lower-priority
 * static entries) and restores original ordering on output. Strictly enforces `totalBytesAfter <= maxBytes`.
 */
export function capPinnedContextItemsUtf8Bytes<
  T extends { label: string; content: string; priority?: number },
>(
  items: readonly T[],
  maxBytes = CHILD_SHARED_STORY_CONTEXT_MAX_UTF8_BYTES,
): CapPinnedContextItemsResult<T> {
  const totalBytesBefore = items.reduce((sum, item) => sum + itemUtf8Bytes(item), 0);
  const safeMax = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  if (totalBytesBefore <= safeMax) {
    return {
      items: [...items],
      totalBytesBefore,
      totalBytesAfter: totalBytesBefore,
      truncated: false,
    };
  }
  if (safeMax === 0) {
    return {
      items: [],
      totalBytesBefore,
      totalBytesAfter: 0,
      truncated: items.length > 0,
    };
  }

  const ranked = items
    .map((item, index) => ({ item, index, priority: item.priority ?? 0 }))
    .sort((a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.index - b.index));

  const selected: Array<{ index: number; item: T }> = [];
  let usedBytes = 0;

  for (const entry of ranked) {
    const size = itemUtf8Bytes(entry.item);
    if (usedBytes + size <= safeMax) {
      selected.push({ index: entry.index, item: entry.item });
      usedBytes += size;
      continue;
    }

    const labelOverhead = utf8ByteLength(entry.item.label) + PINNED_ITEM_OVERHEAD_BYTES;
    const remainingForContent = safeMax - usedBytes - labelOverhead;
    if (remainingForContent >= 64) {
      const marker = `\n\n[shared story context truncated to fit ${safeMax}-byte subagent budget]\n\n`;
      const trimmed = truncateUtf8HeadTail(
        entry.item.content,
        remainingForContent,
        marker,
        0.7,
        0.25,
      );
      const cappedItem: T = { ...entry.item, content: trimmed.text };
      const cappedSize = itemUtf8Bytes(cappedItem);
      if (usedBytes + cappedSize <= safeMax) {
        selected.push({ index: entry.index, item: cappedItem });
        usedBytes += cappedSize;
      }
      continue;
    }

    // If even the single highest-priority item's label+overhead exceeds safeMax, fit label cleanly.
    if (selected.length === 0 && safeMax > PINNED_ITEM_OVERHEAD_BYTES) {
      const trimmedLabel = sliceUtf8Head(entry.item.label, safeMax - PINNED_ITEM_OVERHEAD_BYTES);
      const cappedItem: T = { ...entry.item, label: trimmedLabel, content: '' };
      const cappedSize = itemUtf8Bytes(cappedItem);
      if (cappedSize <= safeMax) {
        selected.push({ index: entry.index, item: cappedItem });
        usedBytes += cappedSize;
      }
    }
  }

  selected.sort((a, b) => a.index - b.index);
  return {
    items: selected.map((s) => s.item),
    totalBytesBefore,
    totalBytesAfter: usedBytes,
    truncated: true,
  };
}

/**
 * Hydrate L0/L1 `sharedStoryContext` onto a subagent session with the hard 48 KB UTF-8 byte cap.
 */
export async function hydrateCappedChildSharedStoryContext(input: {
  compile: () => Promise<{
    pinnedItems: readonly ChildPinnedContextItem[];
    formattedL1?: string;
    watermark: string;
  }>;
  maxBytes?: number;
}): Promise<CapPinnedContextItemsResult<ChildPinnedContextItem>> {
  const shared = await input.compile();
  const items: ChildPinnedContextItem[] = [...shared.pinnedItems];
  if (shared.formattedL1) {
    items.push({
      id: 'shared-story:l1-live-radar',
      type: 'worldbuilding',
      label: `实时全书态势雷达（${shared.watermark}）`,
      content: shared.formattedL1,
      priority: 90,
      createdAt: 0,
      source: 'auto',
    });
  }
  return capPinnedContextItemsUtf8Bytes(
    items,
    input.maxBytes ?? CHILD_SHARED_STORY_CONTEXT_MAX_UTF8_BYTES,
  );
}
