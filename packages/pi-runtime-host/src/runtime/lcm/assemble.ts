import {
  STEPPED_WINDOW_DEFAULT_HYSTERESIS_RATIO,
  STEPPED_WINDOW_DEFAULT_K,
  selectSteppedFoldPrefix,
} from '@closure/desktop-agent';
import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';
import { estimateLcmTokens, type LcmEntryRef } from './identity';
import { projectEntry, type EntryRow } from './partCoverage';
import { checkLcmRevocation, summarySuppressionState } from './revocation';
import { stripLcmSummaryEnvelope } from './summaryGraph';
import { toolResultPairingId } from './toolPairing';

// Current LCM projection view: resolves edits, latest compaction, revocations, tool pairing,
// required reasoning preservation, and optional stepped oversized tool-result folding.

export interface LcmViewLimits {
  /** 视图 token 上限（宿主窗口钳制后传入；必需基线超限 → 显式 overflow）。 */
  readonly maxTokens: number;
}

export interface LcmAssembleOptions {
  readonly projectPath: string;
  readonly limits: LcmViewLimits;
  readonly pinnedPrefix?: readonly { readonly label: string; readonly content: string }[];
  readonly reservedPrefixTokens?: number;
  readonly cutoffEntryId?: number | string;
  readonly protectedToolNames?: readonly string[];
  readonly overflowStrategy?: 'throw' | 'trim-tool-results';
}

export interface LcmViewMessage {
  readonly message: unknown;
}

export interface LcmViewEntryItem {
  readonly conversationId: string;
  readonly entryId: string;
  readonly kind: string;
  readonly messages: readonly LcmViewMessage[];
}

export interface LcmAssembleResult {
  readonly conversationId: string;
  /** 最近 compaction 点（无 → null = 未压缩全量视图）。 */
  readonly summary: {
    readonly entryId: string;
    /** 压制时 undefined（正文不出；suppressedReason 留痕）。 */
    readonly text: string | undefined;
    readonly suppressedReason: string | undefined;
    readonly firstKept: string;
    readonly depth: number | undefined;
  } | null;
  /** summary 之后的保尾 entry（edits 解析后；撤销项剔除；配对闭包后）。 */
  readonly tail: readonly LcmViewEntryItem[];
  readonly pinnedPrefixTokens: number;
  readonly tokenEstimate: number;
  readonly pairingAdjusted: readonly string[];
  readonly requiredPreserved: readonly string[];
  readonly revokedOmitted: readonly string[];
  /** `overflowStrategy: 'trim-tool-results'` 下在视图层被折叠的历史超大工具输出 entryId（原 entry 不可变）。 */
  readonly toolResultsFolded?: readonly string[];
}

/** 必需基线超窗的显式失败（不删内容、不改原文、不假成功）。 */
export class LcmViewOverflowError extends Error {
  constructor(
    readonly conversationId: string,
    readonly requiredBaselineTokens: number,
    readonly maxTokens: number,
  ) {
    super(
      `lcm view overflow: conversation ${conversationId} required baseline ${requiredBaselineTokens} tokens exceeds window ${maxTokens}; refusing to drop required content`,
    );
    this.name = 'LcmViewOverflowError';
  }
}

interface EditOverlay {
  readonly target: string;
  readonly action: 'omit' | 'replace';
  readonly messages?: readonly unknown[];
}

interface ParsedEntryRecord {
  readonly entryId: string;
  readonly kind: string;
  readonly model: readonly unknown[];
  readonly edits: readonly EditOverlay[];
}

function parseEntryRecord(entryId: string, recordJson: string): ParsedEntryRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(recordJson);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object') return undefined;
  const record = parsed as { kind?: unknown; model?: unknown; edits?: unknown };
  if (typeof record.kind !== 'string') return undefined;
  const model = Array.isArray(record.model) ? record.model : [];
  const edits: EditOverlay[] = Array.isArray(record.edits)
    ? record.edits.filter((edit): edit is EditOverlay => {
        if (edit === null || typeof edit !== 'object') return false;
        const shaped = edit as { target?: unknown; action?: unknown; messages?: unknown };
        return (
          (typeof shaped.target === 'number' || typeof shaped.target === 'string') &&
          (shaped.action === 'omit' || shaped.action === 'replace') &&
          (shaped.action === 'omit' || Array.isArray(shaped.messages))
        );
      })
    : [];
  return { entryId, kind: record.kind, model, edits };
}

function messageHasRequiredReasoning(message: unknown): boolean {
  if (message === null || typeof message !== 'object') return false;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) =>
      part !== null &&
      typeof part === 'object' &&
      (part as { type?: unknown }).type === 'thinking' &&
      (part as { thinkingSignature?: unknown; signature?: unknown }).thinkingSignature !==
        undefined,
  );
}

function toolCallIdsOf(message: unknown): string[] {
  if (message === null || typeof message !== 'object') return [];
  const role = (message as { role?: unknown }).role;
  if (role !== 'assistant') return [];
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (part) =>
        part !== null &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'toolCall' &&
        typeof (part as { id?: unknown }).id === 'string',
    )
    .map((part) => (part as { id: string }).id);
}

function filterRevokedPartsFromMessages(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  conversationId: string,
  entryId: string,
  messages: readonly unknown[],
): { messages: LcmViewMessage[]; revokedPartRefs: string[] } {
  const keptMessages: LcmViewMessage[] = [];
  const revokedPartRefs: string[] = [];

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    if (message === null || typeof message !== 'object') {
      keptMessages.push({ message });
      continue;
    }
    const shaped = message as { content?: unknown };
    if (typeof shaped.content === 'string') {
      const partRev = checkLcmRevocation(tx, {
        projectPath,
        conversationId,
        entryId,
        messageIndex,
        partIndex: 0,
      });
      if (partRev.revoked) {
        revokedPartRefs.push(`${entryId}:${messageIndex}:0`);
        continue;
      }
      keptMessages.push({ message });
      continue;
    }
    if (Array.isArray(shaped.content)) {
      const keptParts: unknown[] = [];
      for (let partIndex = 0; partIndex < shaped.content.length; partIndex += 1) {
        const partRev = checkLcmRevocation(tx, {
          projectPath,
          conversationId,
          entryId,
          messageIndex,
          partIndex,
        });
        if (partRev.revoked) {
          revokedPartRefs.push(`${entryId}:${messageIndex}:${partIndex}`);
          continue;
        }
        keptParts.push(shaped.content[partIndex]);
      }
      if (shaped.content.length > 0 && keptParts.length === 0) continue;
      keptMessages.push({
        message:
          keptParts.length === shaped.content.length ? message : { ...shaped, content: keptParts },
      });
      continue;
    }
    keptMessages.push({ message });
  }

  return { messages: keptMessages, revokedPartRefs };
}

/**
 * 组装当前视图。视图 = [pinned 前缀（token 计量）] + [最近 summary（撤销压制
 * 判定）] + [保尾 entry（edits 解析 + 撤销剔除 + 配对闭包 + reasoning 保底）]。
 * 原始 entries 永不被修改。
 */
export function assembleLcmView(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  options: LcmAssembleOptions,
): LcmAssembleResult {
  const conversationRevocation = checkLcmRevocation(tx, {
    projectPath: options.projectPath,
    conversationId,
  });
  if (conversationRevocation.revoked) {
    return {
      conversationId,
      summary: null,
      tail: [],
      pinnedPrefixTokens: 0,
      tokenEstimate: 0,
      pairingAdjusted: [],
      requiredPreserved: [],
      revokedOmitted: ['conversation'],
    };
  }

  const cutoffNumeric =
    options.cutoffEntryId !== undefined ? Number(options.cutoffEntryId) : Number.NaN;
  const hasValidCutoff = Number.isSafeInteger(cutoffNumeric) && cutoffNumeric > 0;
  const rows = hasValidCutoff
    ? tx.allSync<EntryRow>(
        'SELECT id, conversation_id, record FROM entries WHERE conversation_id = ? AND id <= ? ORDER BY id ASC',
        Number(conversationId),
        cutoffNumeric,
      )
    : tx.allSync<EntryRow>(
        'SELECT id, conversation_id, record FROM entries WHERE conversation_id = ? ORDER BY id ASC',
        Number(conversationId),
      );

  // ① 解析 + edits 叠加（后写胜；ASC 折叠出当前可见集）。
  const parsed = new Map<string, ParsedEntryRecord>();
  const overlayByTarget = new Map<string, EditOverlay>();
  let lastCompaction: { entryId: string; firstKept: string } | null = null;
  for (const row of rows) {
    const entryId = String(row.id);
    const record = parseEntryRecord(entryId, row.record);
    if (record === undefined) continue; // malformed：非权威行不进视图（投影层显式跳过；coverage 层另有 gap 留痕）。
    parsed.set(entryId, record);
    for (const edit of record.edits) {
      overlayByTarget.set(String(edit.target), edit);
    }
    if (record.kind === 'pi.compaction') {
      const firstKept = firstKeptOf(row.record);
      if (firstKept !== undefined) lastCompaction = { entryId, firstKept };
    }
  }

  // ② 保留集：最近 compaction 的 first_kept 之后（不含 summary entry 自身）。
  const firstKeptNumeric = lastCompaction === null ? 0 : Number(lastCompaction.firstKept);
  const tail: LcmViewEntryItem[] = [];
  const pairingAdjusted: string[] = [];
  const requiredPreserved: string[] = [];
  const revokedOmitted: string[] = [];

  for (const row of rows) {
    const entryId = String(row.id);
    if (lastCompaction !== null && entryId === lastCompaction.entryId) continue;
    if (lastCompaction !== null && row.id < firstKeptNumeric) continue;
    const record = parsed.get(entryId);
    if (record === undefined) continue;

    const overlay = overlayByTarget.get(entryId);
    if (overlay?.action === 'omit') {
      // required reasoning 保底：omit 目标含带 signature 的 thinking → 视图层
      // 保留并留痕（native 原文不动；叠改意图显式可见）。
      if (record.model.some(messageHasRequiredReasoning)) {
        requiredPreserved.push(entryId);
      } else {
        continue;
      }
    }

    const revocation = checkLcmRevocation(tx, {
      projectPath: options.projectPath,
      conversationId,
      entryId,
    });
    if (revocation.revoked) {
      revokedOmitted.push(entryId);
      continue;
    }

    const messages =
      overlay?.action === 'replace' && overlay.messages !== undefined
        ? overlay.messages
        : record.model;
    const filtered = filterRevokedPartsFromMessages(
      tx,
      options.projectPath,
      conversationId,
      entryId,
      messages,
    );
    if (filtered.revokedPartRefs.length > 0) {
      if (messages.length > 0 && filtered.messages.length === 0) {
        revokedOmitted.push(entryId);
        continue;
      }
      revokedOmitted.push(...filtered.revokedPartRefs);
    }
    tail.push({ conversationId, entryId, kind: record.kind, messages: filtered.messages });
  }

  // ③ 配对闭包：孤儿 toolResult（配对 assistant 不在视图内）剔除并留痕。
  const visibleCallIds = new Set<string>();
  for (const item of tail) {
    for (const wrapped of item.messages) {
      for (const callId of toolCallIdsOf(wrapped.message)) visibleCallIds.add(callId);
    }
  }
  const closedTail: LcmViewEntryItem[] = [];
  let closedTailTokens = 0;
  for (const item of tail) {
    const kept = item.messages.filter((wrapped) => {
      const pairingId = toolResultPairingId(wrapped.message as never);
      if (pairingId === undefined) return true;
      if (visibleCallIds.has(pairingId)) return true;
      pairingAdjusted.push(`${item.entryId}:${pairingId}`);
      return false;
    });
    if (kept.length === 0 && item.messages.length > 0) {
      pairingAdjusted.push(`${item.entryId}:*`);
      continue; // 整 entry 只剩孤儿 tool 结果 → 不进视图（留痕）。
    }
    closedTail.push({ ...item, messages: kept });
    for (const wrapped of kept) {
      closedTailTokens += estimateTokensOfMessage(wrapped.message);
    }
  }

  // ④ pinned 前缀 + summary + 溢出判定（可选折叠历史超大工具输出后仍超窗则显式报错）。
  const explicitPinnedTokens = (options.pinnedPrefix ?? []).reduce(
    (total, item) => total + estimateLcmTokens(`${item.label}\n${item.content}`),
    0,
  );
  const reservedPrefixTokens =
    typeof options.reservedPrefixTokens === 'number' &&
    Number.isFinite(options.reservedPrefixTokens) &&
    options.reservedPrefixTokens > 0
      ? Math.ceil(options.reservedPrefixTokens)
      : 0;
  const pinnedPrefixTokens = explicitPinnedTokens + reservedPrefixTokens;
  let summary: LcmAssembleResult['summary'] = null;
  let summaryTokens = 0;
  if (lastCompaction !== null) {
    const suppression = summarySuppressionState(
      tx,
      conversationId,
      lastCompaction.entryId,
      options.projectPath,
    );
    if (suppression.suppressed) {
      summary = {
        entryId: lastCompaction.entryId,
        text: undefined,
        suppressedReason: suppression.match?.reason ?? 'revoked-source',
        firstKept: lastCompaction.firstKept,
        depth: undefined,
      };
    } else {
      const summaryText = summaryTextOf(tx, conversationId, lastCompaction.entryId);
      const inner = summaryText === undefined ? undefined : stripLcmSummaryEnvelope(summaryText);
      if (inner !== undefined) summaryTokens = estimateLcmTokens(inner);
      summary = {
        entryId: lastCompaction.entryId,
        text: inner,
        suppressedReason: undefined,
        firstKept: lastCompaction.firstKept,
        depth: nodeDepthOf(tx, lastCompaction.entryId),
      };
    }
  }

  let effectiveTail = closedTail;
  let total = pinnedPrefixTokens + summaryTokens + closedTailTokens;
  let toolResultsFolded: string[] = [];
  const watermarkKey = `${options.projectPath}:${conversationId}:${lastCompaction?.firstKept ?? 'none'}:${options.limits.maxTokens}`;
  if (total <= options.limits.maxTokens) {
    lcmSteppedFoldWatermarks.delete(watermarkKey);
  } else if (options.overflowStrategy === 'trim-tool-results') {
    const folded = foldOversizedToolResultsToFit(
      closedTail,
      pinnedPrefixTokens + summaryTokens,
      options.limits.maxTokens,
      options.protectedToolNames,
      watermarkKey,
    );
    effectiveTail = folded.tail;
    total = folded.total;
    toolResultsFolded = folded.foldedIds;
  }
  if (total > options.limits.maxTokens) {
    throw new LcmViewOverflowError(conversationId, total, options.limits.maxTokens);
  }

  return {
    conversationId,
    summary,
    tail: effectiveTail,
    pinnedPrefixTokens,
    tokenEstimate: total,
    pairingAdjusted,
    requiredPreserved,
    revokedOmitted,
    ...(toolResultsFolded.length > 0 ? { toolResultsFolded } : {}),
  };
}

const FOLD_TOOL_RESULT_MIN_CHARS = 2_400;
const FOLD_TOOL_RESULT_HEAD_CHARS = 900;
const FOLD_TOOL_RESULT_TAIL_CHARS = 350;

const DEFAULT_PROTECTED_TOOL_NAMES: ReadonlySet<string> = new Set([
  'skill',
  'skill_resource_read',
  'discover_tools',
  'workbench_read_draft',
  'workbench_write_draft',
  'workbench_list_drafts',
  'workbench_plan_discussion',
  'workbench_request_execution',
]);

const WRITING_RULES_PAYLOAD_RE =
  /(?:writing[_-]rules|world_constitution|写作规则|硬性规则|style_profile|hard_rules)/i;

function extractToolResultName(message: unknown): string | undefined {
  if (message === null || typeof message !== 'object') return undefined;
  const shaped = message as { toolName?: unknown; name?: unknown };
  if (typeof shaped.toolName === 'string' && shaped.toolName.trim().length > 0)
    return shaped.toolName.trim();
  if (typeof shaped.name === 'string' && shaped.name.trim().length > 0) return shaped.name.trim();
  return undefined;
}

function extractMessageTextForInspection(message: unknown): string {
  if (message === null || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part !== null &&
      typeof part === 'object' &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : '',
    )
    .join('\n');
}

function isProtectedToolResult(
  message: unknown,
  entryIndex: number,
  lastEndMethodologyIndex: number,
  protectedToolNames: ReadonlySet<string>,
): boolean {
  const toolName = extractToolResultName(message);
  if (!toolName) return false;
  if (toolName === 'skill') return entryIndex > lastEndMethodologyIndex;
  if (protectedToolNames.has(toolName) || toolName.startsWith('workbench_')) return true;
  if (toolName === 'inspect_world') {
    return WRITING_RULES_PAYLOAD_RE.test(extractMessageTextForInspection(message));
  }
  return false;
}

function foldToolResultText(text: string, protectedToolName?: string): string | undefined {
  if (text.length < FOLD_TOOL_RESULT_MIN_CHARS) return undefined;
  const head = text.slice(0, FOLD_TOOL_RESULT_HEAD_CHARS).trimEnd();
  const tail = text.slice(-FOLD_TOOL_RESULT_TAIL_CHARS).trimStart();
  const notice = protectedToolName
    ? `[活跃工具载荷（${protectedToolName}）因窗口紧张已降级折叠：原文共 ${text.length} 字符，完整原文保留在会话归档中，首尾锚点已保留；如需精确核对完整规则，请传 forceFullRead: true 重读]`
    : `[历史工具输出已自动折叠：原文共 ${text.length} 字符，完整原文保留在会话归档中；如需精确核对被折叠内容，请传 forceFullRead: true（或用 focus 定向）重读]`;
  return `${head}\n\n${notice}\n\n${tail}`;
}

function foldToolResultMessage(
  message: unknown,
  protectedToolName?: string,
): { message: unknown; changed: boolean } {
  if (message === null || typeof message !== 'object') return { message, changed: false };
  const shaped = message as { role?: unknown; content?: unknown };
  if (shaped.role !== 'toolResult' && shaped.role !== 'tool') return { message, changed: false };
  if (typeof shaped.content === 'string') {
    const folded = foldToolResultText(shaped.content, protectedToolName);
    if (folded === undefined) return { message, changed: false };
    return { message: { ...shaped, content: folded }, changed: true };
  }
  if (!Array.isArray(shaped.content)) return { message, changed: false };
  let changed = false;
  const nextParts = shaped.content.map((part) => {
    if (
      part !== null &&
      typeof part === 'object' &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string'
    ) {
      const folded = foldToolResultText((part as { text: string }).text, protectedToolName);
      if (folded !== undefined) {
        changed = true;
        return { ...(part as Record<string, unknown>), text: folded };
      }
    }
    return part;
  });
  return changed
    ? { message: { ...shaped, content: nextParts }, changed: true }
    : { message, changed: false };
}

const lcmSteppedFoldWatermarks = new Map<string, number>();

function recordFoldWatermark(key: string | undefined, endExclusive: number): void {
  if (!key) return;
  lcmSteppedFoldWatermarks.delete(key);
  lcmSteppedFoldWatermarks.set(key, endExclusive);
  if (lcmSteppedFoldWatermarks.size > 64) {
    const oldest = lcmSteppedFoldWatermarks.keys().next().value;
    if (oldest !== undefined) lcmSteppedFoldWatermarks.delete(oldest);
  }
}

function foldOversizedToolResultsToFit(
  tail: readonly LcmViewEntryItem[],
  baseTokens: number,
  maxTokens: number,
  extraProtectedToolNames?: readonly string[],
  watermarkKey?: string,
): { tail: LcmViewEntryItem[]; total: number; foldedIds: string[] } {
  const nextTail = tail.map((item) => ({ ...item, messages: [...item.messages] }));
  let total = baseTokens;
  let lastEndMethodologyIndex = -1;
  for (let i = 0; i < nextTail.length; i += 1) {
    for (const wrapped of nextTail[i]!.messages) {
      total += estimateTokensOfMessage(wrapped.message);
      if (extractToolResultName(wrapped.message) === 'end_methodology') lastEndMethodologyIndex = i;
    }
  }
  if (total <= maxTokens) return { tail: nextTail, total, foldedIds: [] };

  const protectedSet =
    extraProtectedToolNames && extraProtectedToolNames.length > 0
      ? new Set<string>([...DEFAULT_PROTECTED_TOOL_NAMES, ...extraProtectedToolNames])
      : DEFAULT_PROTECTED_TOOL_NAMES;
  const foldedIdSet = new Set<string>();
  const priorWatermark = watermarkKey ? (lcmSteppedFoldWatermarks.get(watermarkKey) ?? 0) : 0;

  const runSteppedFoldPass = (allowProtected: boolean): void => {
    if (total <= maxTokens) return;
    const prepared = new Map<
      number,
      { updates: Array<{ j: number; message: unknown }>; savedTokens: number }
    >();
    const candidates: Array<{ index: number; reducibleTokens: number }> = [];
    for (let i = 0; i < nextTail.length; i += 1) {
      const updates: Array<{ j: number; message: unknown }> = [];
      let savedTokens = 0;
      for (let j = 0; j < nextTail[i]!.messages.length; j += 1) {
        const before = nextTail[i]!.messages[j]!.message;
        if (messageHasRequiredReasoning(before)) continue;
        const isProtected = isProtectedToolResult(before, i, lastEndMethodologyIndex, protectedSet);
        if (allowProtected !== isProtected) continue;
        const beforeTokens = estimateTokensOfMessage(before);
        const folded = foldToolResultMessage(
          before,
          isProtected ? extractToolResultName(before) : undefined,
        );
        if (!folded.changed) continue;
        const afterTokens = estimateTokensOfMessage(folded.message);
        if (afterTokens >= beforeTokens) continue;
        updates.push({ j, message: folded.message });
        savedTokens += beforeTokens - afterTokens;
      }
      if (savedTokens > 0) {
        prepared.set(i, { updates, savedTokens });
        candidates.push({ index: i, reducibleTokens: savedTokens });
      }
    }
    const applyIndex = (idx: number): void => {
      const entryPlan = prepared.get(idx);
      if (!entryPlan) return;
      for (const upd of entryPlan.updates)
        nextTail[idx]!.messages[upd.j] = { message: upd.message };
      total -= entryPlan.savedTokens;
      foldedIdSet.add(nextTail[idx]!.entryId);
      prepared.delete(idx);
    };
    if (!allowProtected && priorWatermark > 0) {
      for (const c of candidates) if (c.index < priorWatermark) applyIndex(c.index);
      if (total <= maxTokens) return;
    }
    const remaining = candidates.filter((c) => prepared.has(c.index));
    const plan = selectSteppedFoldPrefix({
      totalItems: nextTail.length,
      currentTokens: total,
      maxTokens,
      candidates: remaining,
      stepSize: STEPPED_WINDOW_DEFAULT_K,
      hysteresisRatio: STEPPED_WINDOW_DEFAULT_HYSTERESIS_RATIO,
    });
    for (const idx of plan.selectedIndices) applyIndex(idx);
    if (!allowProtected && plan.foldEndExclusive > priorWatermark) {
      recordFoldWatermark(watermarkKey, plan.foldEndExclusive);
    }
  };
  runSteppedFoldPass(false);
  if (total > maxTokens) runSteppedFoldPass(true);
  return { tail: nextTail, total, foldedIds: [...foldedIdSet] };
}

function estimateTokensOfMessage(message: unknown): number {
  if (message === null || typeof message !== 'object') return 4;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return estimateLcmTokens(content) + 4;
  if (!Array.isArray(content)) return 4;
  let total = 4;
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue;
    const shaped = part as { text?: unknown; thinking?: unknown; data?: unknown };
    const text =
      typeof shaped.text === 'string'
        ? shaped.text
        : typeof shaped.thinking === 'string'
          ? shaped.thinking
          : typeof shaped.data === 'string'
            ? shaped.data
            : '';
    total += estimateLcmTokens(text);
  }
  return total;
}

function firstKeptOf(recordJson: string): string | undefined {
  try {
    const h = (JSON.parse(recordJson) as { head?: unknown }).head;
    return typeof h === 'number' ? String(h) : typeof h === 'string' ? h : undefined;
  } catch {
    return undefined;
  }
}

function summaryTextOf(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  summaryEntryId: string,
): string | undefined {
  const row = tx.getSync<{ record: string }>(
    'SELECT record FROM entries WHERE conversation_id = ? AND id = ?',
    Number(conversationId),
    Number(summaryEntryId),
  );
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.record) as { model?: Array<{ content?: unknown }> };
    const content = Array.isArray(parsed.model) ? parsed.model[0]?.content : undefined;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const text = (content[0] as { text?: unknown } | undefined)?.text;
      return typeof text === 'string' ? text : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function nodeDepthOf(
  tx: BetterSqliteTransactionContext,
  summaryEntryId: string,
): number | undefined {
  return tx.getSync<{ depth: number }>(
    'SELECT depth FROM closure_lcm_summary_nodes WHERE summary_entry_id = ?',
    summaryEntryId,
  )?.depth;
}

export function entryRefsOfView(result: LcmAssembleResult): LcmEntryRef[] {
  return result.tail.map(({ conversationId, entryId }) => ({ conversationId, entryId }));
}

export function projectViewCoverage(
  tx: BetterSqliteTransactionContext,
  result: LcmAssembleResult,
): { missing: string[]; malformed: string[] } {
  const missing: string[] = [];
  const malformed: string[] = [];
  for (const item of result.tail) {
    const row = tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE conversation_id = ? AND id = ?',
      Number(item.conversationId),
      Number(item.entryId),
    );
    if (!row) missing.push(item.entryId);
    else if (projectEntry(item.entryId, row.record) === undefined) malformed.push(item.entryId);
  }
  return { missing, malformed };
}
