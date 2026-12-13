import {
  AGY_FOLD_OLD_ASSISTANT_MIN_BYTES,
  AGY_FOLD_OLD_TOOL_HEAD_BYTES,
  AGY_FOLD_OLD_TOOL_MIN_BYTES,
  AGY_FOLD_OLD_TOOL_RECENT_TURNS,
  AGY_FOLD_OLD_TOOL_TAIL_BYTES,
  AGY_FOLD_TOOL_MIN_BYTES,
  AGY_TIER5_PROTECT_RECENT_TURNS,
  foldAgyAssistantProseText,
  foldAgyToolOutputText,
  foldOversizedAssistantToolCalls,
  stripStaleAgySessionStates,
} from './historyBudget';

/** Compact placeholder replacing superseded older `<summary>` blocks in Tier 5. */
export const AGY_SUPERSEDED_SUMMARY_PLACEHOLDER =
  '[earlier compaction summary omitted; see latest summary]';

const AGY_COMPACTION_SUMMARY_TEST_RE = /<summary>[\s\S]*?<\/summary>/;
const AGY_COMPACTION_SUMMARY_GLOBAL_RE = /<summary>[\s\S]*?<\/summary>/g;

const AGY_FOLDED_TOOL_PRESERVED_METADATA_KEYS: ReadonlySet<string> = new Set([
  'authorDecision',
  'reason',
  'actionRequired',
  'qualityGateIssues',
  'acpDegradedToolImages',
]);

function collectTextParts(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  let joined = '';
  for (const part of value) {
    if (
      part &&
      typeof part === 'object' &&
      !Array.isArray(part) &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string'
    ) {
      joined += (part as { text: string }).text;
    }
  }
  return joined;
}

export function hasAgyCompactionSummaryBlock(message: unknown): boolean {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  const rec = message as Record<string, unknown>;
  if (rec.role !== 'user') return false;
  return (
    AGY_COMPACTION_SUMMARY_TEST_RE.test(collectTextParts(rec.content)) ||
    AGY_COMPACTION_SUMMARY_TEST_RE.test(collectTextParts(rec.parts))
  );
}

function foldSupersededSummaryInText(text: string): string {
  if (!AGY_COMPACTION_SUMMARY_TEST_RE.test(text)) return text;
  const next = text.replace(AGY_COMPACTION_SUMMARY_GLOBAL_RE, AGY_SUPERSEDED_SUMMARY_PLACEHOLDER);
  return Buffer.byteLength(next, 'utf8') < Buffer.byteLength(text, 'utf8') ? next : text;
}

function foldSupersededSummaryInParts(parts: readonly unknown[]): {
  readonly parts: unknown[];
  readonly changed: boolean;
} {
  let changed = false;
  const next = parts.map((part) => {
    if (
      part &&
      typeof part === 'object' &&
      !Array.isArray(part) &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string'
    ) {
      const orig = (part as { text: string }).text;
      const folded = foldSupersededSummaryInText(orig);
      if (folded !== orig) {
        changed = true;
        return { ...(part as Record<string, unknown>), text: folded };
      }
    }
    return part;
  });
  return { parts: changed ? next : (parts as unknown[]), changed };
}

/**
 * Replaces superseded earlier `<summary>...</summary>` blocks inside a historical
 * `user` message with a compact placeholder without touching `<session_state>` or
 * `<cold_start_guide>` blocks. Strictly monotonic.
 */
export function foldSupersededSummaryFromUserMessage(
  rec: Record<string, unknown>,
): Record<string, unknown> {
  let changed = false;
  let nextContent = rec.content;
  if (typeof rec.content === 'string') {
    const folded = foldSupersededSummaryInText(rec.content);
    if (folded !== rec.content) {
      nextContent = folded;
      changed = true;
    }
  } else if (Array.isArray(rec.content)) {
    const res = foldSupersededSummaryInParts(rec.content);
    if (res.changed) {
      nextContent = res.parts;
      changed = true;
    }
  }

  let nextParts = rec.parts;
  if (Array.isArray(rec.parts)) {
    const res = foldSupersededSummaryInParts(rec.parts);
    if (res.changed) {
      nextParts = res.parts;
      changed = true;
    }
  }

  if (!changed) return rec;
  const out: Record<string, unknown> = { ...rec };
  if ('content' in rec) out.content = nextContent;
  if ('parts' in rec) out.parts = nextParts;
  return out;
}

function slimFoldedToolMetadata(metadata: unknown): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
    if (!AGY_FOLDED_TOOL_PRESERVED_METADATA_KEYS.has(key)) continue;
    try {
      const candidate = { ...kept, [key]: value };
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= 512) kept[key] = value;
    } catch {
      // Ignore unserializable metadata fields.
    }
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/**
 * Deterministically shrinks older historical turns (oldest-to-newest) until
 * `fixedOverheadBytes + utf8Bytes(JSON.stringify(history)) <= budgetBytes`:
 * - Tier 0: strips obsolete `<session_state>` blocks from earlier `user` messages.
 * - Tier 1/2: folds large historical `tool` outputs (older >2 turns use compact ~280 B stubs;
 *   recent 2 turns use detailed 400+200 B stubs, with compact Pass 2b tightening if still over budget;
 *   respects `protectLastTool`).
 * - Tier 3: strips `reasoning_content` (and legacy `reasoning`) from completed earlier-turn and
 *   completed earlier multi-tool-step `assistant` messages (protecting `lastAssistantIdx`).
 * - Tier 4: folds oversized `assistant` `toolCalls[].arguments` (>2 KB) into compact JSON summaries.
 * - Tier 5: emergency conservative fallback — folds superseded non-latest `<summary>` blocks and
 *   oversized earliest-turn `assistant` prose (>2 KB, strictly protecting the latest `<summary>`,
 *   `current`, latest `<session_state>`, valid `<cold_start_guide>`, `lastAssistantIdx`, and the
 *   most recent 4 user turns).
 */
export function fitAgyHistoryToBudget(
  projectedHistory: readonly unknown[],
  budgetBytes: number,
  fixedOverheadBytes: number,
  options?: {
    readonly protectLastTool?: boolean;
    readonly tier5ProtectRecentTurns?: number;
  },
): { readonly history: unknown[]; readonly foldedCount: number } {
  const measure = (items: readonly unknown[]): number =>
    fixedOverheadBytes + Buffer.byteLength(JSON.stringify(items), 'utf8');
  if (measure(projectedHistory) <= budgetBytes) {
    return { history: projectedHistory as unknown[], foldedCount: 0 };
  }

  let foldedCount = 0;
  const stripped = stripStaleAgySessionStates(projectedHistory);
  const working =
    stripped.history === projectedHistory ? projectedHistory.slice() : stripped.history;
  foldedCount += stripped.strippedCount;
  if (measure(working) <= budgetBytes) return { history: working, foldedCount };

  const userIndices: number[] = [];
  let lastUserIdx = -1;
  let lastToolIdx = -1;
  for (let i = 0; i < working.length; i++) {
    const item = working[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const role = (item as { role?: unknown }).role;
    if (role === 'user') {
      userIndices.push(i);
      lastUserIdx = i;
    }
    if (role === 'tool') lastToolIdx = i;
  }

  const recentToolBoundaryIdx =
    userIndices.length >= AGY_FOLD_OLD_TOOL_RECENT_TURNS
      ? userIndices[userIndices.length - AGY_FOLD_OLD_TOOL_RECENT_TURNS]!
      : 0;

  const candidateIndices: number[] = [];
  if (options?.protectLastTool) {
    for (let i = 0; i < lastUserIdx; i++) {
      const item = working[i] as { role?: unknown } | null | undefined;
      if (item && typeof item === 'object' && item.role === 'tool') candidateIndices.push(i);
    }
    const startAfterUser = lastUserIdx >= 0 ? lastUserIdx + 1 : 0;
    for (let i = startAfterUser; i < working.length; i++) {
      if (i === lastToolIdx) continue;
      const item = working[i] as { role?: unknown } | null | undefined;
      if (item && typeof item === 'object' && item.role === 'tool') candidateIndices.push(i);
    }
  } else {
    for (let i = 0; i < working.length; i++) {
      const item = working[i] as { role?: unknown } | null | undefined;
      if (item && typeof item === 'object' && item.role === 'tool') candidateIndices.push(i);
    }
  }

  const origToolContentByIdx = new Map<number, string>();
  const applyToolFold = (idx: number, compact: boolean): boolean => {
    const raw = working[idx] as Record<string, unknown>;
    const beforeBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
    const origContent =
      origToolContentByIdx.get(idx) ?? (typeof raw.content === 'string' ? raw.content : undefined);
    if (origContent !== undefined && !origToolContentByIdx.has(idx)) {
      origToolContentByIdx.set(idx, origContent);
    }
    const minBytes = compact ? AGY_FOLD_OLD_TOOL_MIN_BYTES : AGY_FOLD_TOOL_MIN_BYTES;
    const foldedContent =
      origContent !== undefined && Buffer.byteLength(origContent, 'utf8') > minBytes
        ? compact
          ? foldAgyToolOutputText(
              origContent,
              AGY_FOLD_OLD_TOOL_HEAD_BYTES,
              AGY_FOLD_OLD_TOOL_TAIL_BYTES,
              { compact: true, minBytes: AGY_FOLD_OLD_TOOL_MIN_BYTES },
            )
          : foldAgyToolOutputText(origContent)
        : origContent;
    const contentFolded = foldedContent !== origContent;
    const slimMeta = contentFolded ? slimFoldedToolMetadata(raw.metadata) : raw.metadata;
    if (!contentFolded && slimMeta === raw.metadata) return false;
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key === 'content' && foldedContent !== undefined) next.content = foldedContent;
      else if (key === 'metadata') {
        if (slimMeta !== undefined) next.metadata = slimMeta;
      } else next[key] = value;
    }
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') >= beforeBytes) return false;
    working[idx] = next;
    foldedCount++;
    return true;
  };

  for (const idx of candidateIndices) {
    const isOlderTool = idx < recentToolBoundaryIdx;
    if (applyToolFold(idx, isOlderTool) && measure(working) <= budgetBytes) break;
  }

  if (measure(working) > budgetBytes) {
    for (const idx of candidateIndices) {
      if (idx < recentToolBoundaryIdx) continue;
      if (applyToolFold(idx, true) && measure(working) <= budgetBytes) break;
    }
  }

  let lastAssistantIdx = -1;
  for (let i = working.length - 1; i >= 0; i--) {
    const item = working[i];
    if (
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      (item as { role?: unknown }).role === 'assistant'
    ) {
      lastAssistantIdx = i;
      break;
    }
  }

  if (measure(working) > budgetBytes) {
    const stripReasoningRange = (start: number, end: number): boolean => {
      for (let i = start; i < end; i++) {
        const raw = working[i];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const rec = raw as Record<string, unknown>;
        if (rec.role !== 'assistant') continue;
        const hasReasoningContent =
          'reasoning_content' in rec && rec.reasoning_content !== undefined;
        const hasLegacyReasoning = 'reasoning' in rec && rec.reasoning !== undefined;
        if (!hasReasoningContent && !hasLegacyReasoning) continue;
        const next: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(rec)) {
          if (key !== 'reasoning_content' && key !== 'reasoning') next[key] = value;
        }
        if (
          Buffer.byteLength(JSON.stringify(next), 'utf8') >=
          Buffer.byteLength(JSON.stringify(rec), 'utf8')
        ) {
          continue;
        }
        working[i] = next;
        foldedCount++;
        if (measure(working) <= budgetBytes) return true;
      }
      return false;
    };
    if (options?.protectLastTool) {
      const priorEnd = lastUserIdx >= 0 ? lastUserIdx : 0;
      if (!stripReasoningRange(0, priorEnd)) {
        const activeStart = lastUserIdx >= 0 ? lastUserIdx + 1 : 0;
        const activeProtectedEnd = lastAssistantIdx >= activeStart ? lastAssistantIdx : activeStart;
        stripReasoningRange(activeStart, activeProtectedEnd);
      }
    } else {
      stripReasoningRange(0, working.length);
    }
  }

  if (measure(working) > budgetBytes) {
    const protectedToolCallId =
      options?.protectLastTool && lastToolIdx >= 0
        ? typeof (working[lastToolIdx] as { toolCallId?: unknown } | undefined)?.toolCallId ===
          'string'
          ? (working[lastToolIdx] as { toolCallId: string }).toolCallId
          : undefined
        : undefined;
    const foldRange = (start: number, end: number, guardId?: string): boolean => {
      for (let i = start; i < end; i++) {
        const raw = working[i];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const rec = raw as Record<string, unknown>;
        const next = foldOversizedAssistantToolCalls(rec, guardId);
        if (!next) continue;
        if (
          Buffer.byteLength(JSON.stringify(next), 'utf8') >=
          Buffer.byteLength(JSON.stringify(rec), 'utf8')
        ) {
          continue;
        }
        working[i] = next;
        foldedCount++;
        if (measure(working) <= budgetBytes) return true;
      }
      return false;
    };
    if (options?.protectLastTool) {
      if (!foldRange(0, Math.max(0, lastUserIdx))) {
        foldRange(lastUserIdx >= 0 ? lastUserIdx + 1 : 0, working.length, protectedToolCallId);
      }
    } else {
      foldRange(0, working.length);
    }
  }

  if (measure(working) > budgetBytes) {
    let latestSummaryIdx = -1;
    for (let i = working.length - 1; i >= 0; i--) {
      if (hasAgyCompactionSummaryBlock(working[i])) {
        latestSummaryIdx = i;
        break;
      }
    }
    for (let i = 0; i < latestSummaryIdx; i++) {
      if (!hasAgyCompactionSummaryBlock(working[i])) continue;
      const raw = working[i] as Record<string, unknown>;
      const next = foldSupersededSummaryFromUserMessage(raw);
      if (next === raw) continue;
      if (
        Buffer.byteLength(JSON.stringify(next), 'utf8') >=
        Buffer.byteLength(JSON.stringify(raw), 'utf8')
      ) {
        continue;
      }
      working[i] = next;
      foldedCount++;
      if (measure(working) <= budgetBytes) break;
    }
  }

  if (measure(working) > budgetBytes) {
    const protectRecentTurns = options?.tier5ProtectRecentTurns ?? AGY_TIER5_PROTECT_RECENT_TURNS;
    const tier5EndIdx =
      userIndices.length > protectRecentTurns
        ? userIndices[userIndices.length - protectRecentTurns]!
        : 0;
    for (let i = 0; i < tier5EndIdx; i++) {
      if (i === lastAssistantIdx) continue;
      const raw = working[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      if (rec.role !== 'assistant' || typeof rec.content !== 'string') continue;
      if (Buffer.byteLength(rec.content, 'utf8') <= AGY_FOLD_OLD_ASSISTANT_MIN_BYTES) continue;
      const foldedContent = foldAgyAssistantProseText(rec.content);
      if (foldedContent === rec.content) continue;
      const next: Record<string, unknown> = { ...rec, content: foldedContent };
      if (
        Buffer.byteLength(JSON.stringify(next), 'utf8') >=
        Buffer.byteLength(JSON.stringify(rec), 'utf8')
      ) {
        continue;
      }
      working[i] = next;
      foldedCount++;
      if (measure(working) <= budgetBytes) break;
    }
  }

  return { history: working, foldedCount };
}
