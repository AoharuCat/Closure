import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';
import { estimateLcmTokens, utf8ByteLength, type LcmEntryRef } from './identity';
import { projectEntry, readPartText, type EntryRow, type LcmEntryCoverage } from './partCoverage';
import { checkLcmRevocation } from './revocation';
import { ancestorClosure, edgesOfChild, nodeOf } from './summaryGraph';

// ── MR-4 LCM：有界 expand（AC-01/04）──
//
// 采纳自 lossless-claw `expandRecursive`（ed5b088）的展开语义，本地适配补齐上游
// 缺陷：①visited-set（环/共享祖先终止——上游无防护）②缺源 fail-closed（上游
// `if (!msg) continue` 静默跳过）③depth/item/token/byte/time/abort 全守卫 +
// 显式 omission 指示④UTF-8 码点安全截断（不切代理对）。摘要的「Expand for
// details about:」尾行（summarizerPrompt 产出）即本展开的回溯锚。
//
// 撤销感知：被撤销源只出 cited handle（含 revoked 标记），正文与 excerpt 都不
// 出——压制文本而非仅遮 provenance（L12）。

export interface LcmExpandLimits {
  readonly maxDepth: number;
  readonly maxItems: number;
  readonly maxTokens: number;
  readonly maxOutputBytes: number;
  readonly timeMs: number;
}

export interface LcmExpandOptions {
  readonly projectPath: string;
  readonly limits: LcmExpandLimits;
  readonly signal?: AbortSignal;
  /** 单 part excerpt 字符上界（缺省 2000；宿主预算钳制后传入）。 */
  readonly excerptMaxChars?: number;
}

export interface LcmExpandedPart {
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly role: string;
  readonly kind: string;
  readonly digest: string;
  readonly textExcerpt?: string;
  readonly revoked?: boolean;
  readonly truncated: boolean;
  readonly hasSignature: boolean;
}

export interface LcmExpandedEntry {
  readonly conversationId: string;
  readonly entryId: string;
  readonly kind: string;
  readonly depth: number;
  readonly revoked: boolean;
  readonly parts: readonly LcmExpandedPart[];
  readonly omission?: { readonly reason: LcmOmissionReason };
}

export type LcmOmissionReason = 'depth' | 'items' | 'tokens' | 'bytes' | 'time' | 'abort';

export interface LcmExpandResult {
  readonly root: LcmEntryRef;
  readonly entries: readonly LcmExpandedEntry[];
  readonly omissions: Readonly<Record<LcmOmissionReason, number>>;
  readonly truncated: boolean;
  readonly cycleDetected: boolean;
  readonly tokenEstimate: number;
  readonly byteLength: number;
  readonly elapsedMs: number;
}

/** 缺源/损坏源 fail-closed（typed；不静默跳过——上游缺陷的本地修复点）。 */
export class LcmExpandSourceMissingError extends Error {
  constructor(
    readonly conversationId: string,
    readonly missingEntryIds: readonly string[],
    readonly malformedEntryIds: readonly string[],
  ) {
    super(
      `lcm expand fail-closed: missing [${missingEntryIds.join(',')}] malformed [${malformedEntryIds.join(',')}] in conversation ${conversationId}`,
    );
    this.name = 'LcmExpandSourceMissingError';
  }
}

/** 码点安全截断（不切代理对——UTF-8 结果完整性，L09）。 */
export function truncateUtf8Safe(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (maxChars < 0) return { text: '', truncated: text.length > 0 };
  const chars = Array.from(text);
  if (chars.length <= maxChars) return { text, truncated: false };
  return { text: chars.slice(0, maxChars).join(''), truncated: true };
}

interface FrontierItem {
  readonly entryId: string;
  readonly depth: number;
}

/**
 * 有界展开：从 root（摘要 entry 或普通 entry）沿 DAG 边收集源 entry 的 part 级
 * 投影 + bounded excerpt。守卫全显式：任何 omission 都进 `omissions` 聚合计数
 * 并置 `truncated`；`entries` 中的 omission 占位项仅在未到 `maxItems` 帽时
 * 追加（**entries.length ≤ maxItems 恒成立**——占位项也受 item 帽约束），
 * 超帽部分只由聚合计数承载，绝不静默丢。
 */
export function expandLcmSummary(
  tx: BetterSqliteTransactionContext,
  root: LcmEntryRef,
  options: LcmExpandOptions,
): LcmExpandResult {
  const startedAt = Date.now();
  const deadline = startedAt + options.limits.timeMs;
  const excerptMaxChars = options.excerptMaxChars ?? 2000;
  const omissions: Record<LcmOmissionReason, number> = {
    depth: 0,
    items: 0,
    tokens: 0,
    bytes: 0,
    time: 0,
    abort: 0,
  };
  let truncated = false;

  // 收集阶段：BFS frontier（保每 child 的 ordinal 序），visited-set 去重 + 环检测。
  const visited = new Set<string>();
  const collected: { entryId: string; depth: number }[] = [];
  const cycleDetected = ancestorClosure(tx, root.entryId).cycleDetected;
  const queue: FrontierItem[] = [{ entryId: root.entryId, depth: 0 }];
  visited.add(root.entryId);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of edgesOfChild(tx, current.entryId)) {
      if (visited.has(edge.parent_entry_id)) continue;
      const parentDepth = current.depth + 1;
      visited.add(edge.parent_entry_id);
      if (parentDepth > options.limits.maxDepth) {
        omissions.depth += 1;
        truncated = true;
        continue;
      }
      collected.push({ entryId: edge.parent_entry_id, depth: parentDepth });
      if (edge.parent_kind === 'summary') {
        queue.push({ entryId: edge.parent_entry_id, depth: parentDepth });
      }
    }
  }

  // 输出阶段：投影 + excerpt + token/byte/item/time/abort 守卫。
  const entries: LcmExpandedEntry[] = [];
  let tokenTotal = 0;
  let byteTotal = 0;
  // 占位项只在 maxItems 帽内追加——保 entries.length ≤ maxItems 不变式。
  const pushPlaceholder = (
    item: { entryId: string; depth: number },
    reason: 'time' | 'abort',
  ): void => {
    if (entries.length >= options.limits.maxItems) return;
    entries.push({
      conversationId: root.conversationId,
      entryId: item.entryId,
      kind: 'unknown',
      depth: item.depth,
      revoked: false,
      parts: [],
      omission: { reason },
    });
  };
  for (const item of collected) {
    if (Date.now() > deadline) {
      omissions.time += 1;
      pushPlaceholder(item, 'time');
      truncated = true;
      continue;
    }
    if (options.signal?.aborted === true) {
      omissions.abort += 1;
      pushPlaceholder(item, 'abort');
      truncated = true;
      continue;
    }
    if (entries.length >= options.limits.maxItems) {
      omissions.items += 1;
      truncated = true;
      continue;
    }

    const row = tx.getSync<EntryRow>(
      'SELECT id, conversation_id, record FROM entries WHERE conversation_id = ? AND id = ?',
      Number(root.conversationId),
      Number(item.entryId),
    );
    if (row === undefined) {
      throw new LcmExpandSourceMissingError(root.conversationId, [item.entryId], []);
    }
    const coverage: LcmEntryCoverage | undefined = projectEntry(item.entryId, row.record);
    if (coverage === undefined) {
      throw new LcmExpandSourceMissingError(root.conversationId, [], [item.entryId]);
    }

    const revocation = checkLcmRevocation(tx, {
      projectPath: options.projectPath,
      conversationId: root.conversationId,
      entryId: item.entryId,
    });
    if (revocation.revoked) {
      // 撤销源：只出 handle（无正文/excerpt/digest 泄露不适用——digest 属内容
      // 寻址元数据，一并压制），显式 suppressed 标记。
      entries.push({
        conversationId: root.conversationId,
        entryId: item.entryId,
        kind: coverage.kind,
        depth: item.depth,
        revoked: true,
        parts: coverage.parts.map((part) => ({
          messageIndex: part.messageIndex,
          partIndex: part.partIndex,
          role: part.role,
          kind: part.kind,
          digest: '',
          truncated: false,
          hasSignature: part.hasSignature,
        })),
      });
      continue;
    }

    const parts: LcmExpandedPart[] = [];
    for (const part of coverage.parts) {
      if (Date.now() > deadline) {
        omissions.time += 1;
        truncated = true;
        break;
      }
      const partRevocation = checkLcmRevocation(tx, {
        projectPath: options.projectPath,
        conversationId: root.conversationId,
        entryId: item.entryId,
        messageIndex: part.messageIndex,
        partIndex: part.partIndex,
      });
      if (partRevocation.revoked) {
        parts.push({
          messageIndex: part.messageIndex,
          partIndex: part.partIndex,
          role: part.role,
          kind: part.kind,
          digest: '',
          revoked: true,
          truncated: false,
          hasSignature: part.hasSignature,
        });
        continue;
      }
      const fullText = readPartText(row.record, part.messageIndex, part.partIndex) ?? '';
      const { text, truncated: partTruncated } = truncateUtf8Safe(fullText, excerptMaxChars);
      const partTokens = estimateLcmTokens(text);
      const partBytes = utf8ByteLength(text);
      if (tokenTotal + partTokens > options.limits.maxTokens) {
        omissions.tokens += 1;
        truncated = true;
        parts.push({
          messageIndex: part.messageIndex,
          partIndex: part.partIndex,
          role: part.role,
          kind: part.kind,
          digest: part.digest,
          truncated: true,
          hasSignature: part.hasSignature,
        });
        continue;
      }
      if (byteTotal + partBytes > options.limits.maxOutputBytes) {
        omissions.bytes += 1;
        truncated = true;
        parts.push({
          messageIndex: part.messageIndex,
          partIndex: part.partIndex,
          role: part.role,
          kind: part.kind,
          digest: part.digest,
          truncated: true,
          hasSignature: part.hasSignature,
        });
        continue;
      }
      tokenTotal += partTokens;
      byteTotal += partBytes;
      parts.push({
        messageIndex: part.messageIndex,
        partIndex: part.partIndex,
        role: part.role,
        kind: part.kind,
        digest: part.digest,
        ...(text.length > 0 ? { textExcerpt: text } : {}),
        truncated: partTruncated,
        hasSignature: part.hasSignature,
      });
    }
    entries.push({
      conversationId: root.conversationId,
      entryId: item.entryId,
      kind: coverage.kind,
      depth: item.depth,
      revoked: false,
      parts,
    });
  }

  return {
    root,
    entries,
    omissions,
    truncated,
    cycleDetected,
    tokenEstimate: tokenTotal,
    byteLength: byteTotal,
    elapsedMs: Date.now() - startedAt,
  };
}

/** root 节点行（含 depth/gap 状态；缺省时 undefined = 未索引或非摘要 root）。 */
export function expandRootNode(
  tx: BetterSqliteTransactionContext,
  root: LcmEntryRef,
): ReturnType<typeof nodeOf> {
  return nodeOf(tx, root.entryId);
}
