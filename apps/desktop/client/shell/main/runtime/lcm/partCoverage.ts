import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';
import { blobIdOf, messageRoleOf, partDigest } from './identity';

// ── MR-4 LCM：committed entries 的 part 级投影 ──
//
// native entries 不可变（ContextEdit overlay 不改原 record），故 part 级覆盖/
// digest/角色**任意时刻**都能从 committed source entry ids 确定性派生——不需要
// select 时快照（与 PiCompactionTracker.stage 的资格快照分工：资格是时变量，需
// stage 时拍；内容是不变量，派生即真相）。
//
// 上游 lossless-claw `leafPass` 的 role-labelled 投影思想在此落地：role 进 part
// 描述（摘要把 operator 指令与 tool 引用材料区分开，L02/E01），但正文原样入
// digest，不做语义改写。

/** 一个 part 的无损投影（不含正文；excerpt 由检索投影另行 bounded 截取）。 */
export interface LcmPartProjection {
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly role: string;
  readonly kind: string;
  readonly digest: string;
  readonly byteLength: number;
  /** toolResult part 的 toolCallId / toolName（tool 配对不变式的锚）。 */
  readonly toolCallId?: string;
  readonly toolName?: string;
  /** assistant toolCall part 的 call id/name。 */
  readonly callId?: string;
  /** thinking part 带 signature（required reasoning round-trip 的判定锚）。 */
  readonly hasSignature: boolean;
}

export interface LcmEntryCoverage {
  readonly entryId: string;
  readonly kind: string;
  readonly byTaskId?: string;
  readonly parts: readonly LcmPartProjection[];
}

/** entries 表行（upstream durable 存储；与 MR3 compaction.ts 同查询形态）。 */
export interface EntryRow {
  readonly id: number;
  readonly conversation_id: number;
  readonly record: string;
}

interface EntryRecordJson {
  readonly kind?: unknown;
  readonly byTaskId?: unknown;
  readonly model?: unknown;
}

interface ToolCallLike {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly name?: unknown;
}

interface ToolResultMessageLike {
  readonly role?: unknown;
  readonly toolCallId?: unknown;
  readonly toolName?: unknown;
  readonly content?: unknown;
}

function safeParseRecord(text: string): EntryRecordJson | undefined {
  try {
    const parsed = JSON.parse(text) as EntryRecordJson;
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 读取单条 entry 的 part 投影；record 不可解析 → undefined（caller fail-closed）。 */
export function projectEntry(entryId: string, recordJson: string): LcmEntryCoverage | undefined {
  const record = safeParseRecord(recordJson);
  if (record === undefined || typeof record.kind !== 'string') return undefined;
  const parts: LcmPartProjection[] = [];
  const model = record.model;
  if (Array.isArray(model)) {
    for (let messageIndex = 0; messageIndex < model.length; messageIndex += 1) {
      const message = model[messageIndex] as unknown;
      if (message === null || typeof message !== 'object') continue;
      const role = messageRoleOf(message as never);
      const toolResult = message as ToolResultMessageLike;
      if (role === 'toolResult') {
        const content = Array.isArray(toolResult.content) ? toolResult.content : [];
        for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
          const part = content[partIndex] as unknown;
          parts.push(
            projectPart(messageIndex, partIndex, role, part, {
              toolCallId:
                typeof toolResult.toolCallId === 'string' ? toolResult.toolCallId : undefined,
              toolName: typeof toolResult.toolName === 'string' ? toolResult.toolName : undefined,
            }),
          );
        }
        continue;
      }
      const content = (message as { content?: unknown }).content;
      const contentParts =
        typeof content === 'string'
          ? [{ type: 'text', text: content }]
          : Array.isArray(content)
            ? content
            : [];
      for (let partIndex = 0; partIndex < contentParts.length; partIndex += 1) {
        parts.push(
          projectPart(messageIndex, partIndex, role, contentParts[partIndex] as unknown, {}),
        );
      }
    }
  }
  return {
    entryId,
    kind: record.kind,
    ...(typeof record.byTaskId === 'number' || typeof record.byTaskId === 'string'
      ? { byTaskId: String(record.byTaskId) }
      : {}),
    parts,
  };
}

/**
 * 读取指定 part 的规范化文本（与 projectPart 的 text 计算同源单源——expand/
 * 检索/assemble 的正文提取都走这里，防漂移）。索引越界/不可解析 → undefined。
 */
export function readPartText(
  recordJson: string,
  messageIndex: number,
  partIndex: number,
): string | undefined {
  const record = safeParseRecord(recordJson);
  if (record === undefined || !Array.isArray(record.model)) return undefined;
  const message = record.model[messageIndex];
  if (message === null || typeof message !== 'object') return undefined;
  const role = messageRoleOf(message as never);
  let part: unknown;
  if (role === 'toolResult') {
    const toolResult = message as ToolResultMessageLike;
    const content = Array.isArray(toolResult.content) ? toolResult.content : [];
    part = content[partIndex];
  } else {
    const content = (message as { content?: unknown }).content;
    const contentParts =
      typeof content === 'string'
        ? [{ type: 'text', text: content }]
        : Array.isArray(content)
          ? content
          : [];
    part = contentParts[partIndex];
  }
  if (part === undefined) return undefined;
  return partTextOfShaped(part);
}

/** projectPart 的 text 半边（单源；上表 readPartText 消费）。 */
function partTextOfShaped(part: unknown): string | undefined {
  const shaped = (part ?? {}) as {
    type?: unknown;
    text?: unknown;
    thinking?: unknown;
    data?: unknown;
    mimeType?: unknown;
    assetToken?: unknown;
    imageRef?: unknown;
    sha256?: unknown;
    id?: unknown;
    name?: unknown;
    arguments?: unknown;
  };
  const kind = typeof shaped.type === 'string' ? shaped.type : 'unknown';
  if (kind === 'text' && typeof shaped.text === 'string') return shaped.text;
  if (kind === 'thinking' && typeof shaped.thinking === 'string') return shaped.thinking;
  if (kind === 'image') {
    if (typeof shaped.assetToken === 'string' && shaped.assetToken.length > 0) {
      const hash = typeof shaped.sha256 === 'string' ? shaped.sha256 : 'unverified';
      return `[lcm-image-ref:assetToken=${shaped.assetToken},sha256=${hash}]`;
    }
    if (typeof shaped.imageRef === 'string' && shaped.imageRef.length > 0) {
      const hash = typeof shaped.sha256 === 'string' ? shaped.sha256 : 'unverified';
      return `[lcm-image-ref:assetToken=${shaped.imageRef},sha256=${hash}]`;
    }
    if (
      shaped.mimeType === 'application/x.closure-native-image-reference+json' &&
      typeof shaped.data === 'string'
    ) {
      try {
        const decoded = Buffer.from(shaped.data, 'base64').toString('utf8');
        const parsed = JSON.parse(decoded.startsWith('{') ? decoded : shaped.data) as {
          assetToken?: unknown;
          sha256?: unknown;
        };
        if (typeof parsed.assetToken === 'string' && parsed.assetToken.length > 0) {
          const hash = typeof parsed.sha256 === 'string' ? parsed.sha256 : 'unverified';
          return `[lcm-image-ref:assetToken=${parsed.assetToken},sha256=${hash}]`;
        }
      } catch {
        // Fallback to raw data below when reference envelope is malformed.
      }
    }
    if (typeof shaped.data === 'string') return shaped.data;
  }
  if (kind === 'toolCall') {
    return JSON.stringify({
      id: shaped.id,
      name: shaped.name,
      arguments: shaped.arguments ?? null,
    });
  }
  return kind === 'unknown' ? undefined : '';
}

function projectPart(
  messageIndex: number,
  partIndex: number,
  role: string,
  part: unknown,
  anchors: { toolCallId?: string; toolName?: string },
): LcmPartProjection {
  const shaped = (part ?? {}) as {
    type?: unknown;
    text?: unknown;
    thinking?: unknown;
    data?: unknown;
    mimeType?: unknown;
    textSignature?: unknown;
    thinkingSignature?: unknown;
    thoughtSignature?: unknown;
    id?: unknown;
    name?: unknown;
  };
  const kind = typeof shaped.type === 'string' ? shaped.type : 'unknown';
  const text = partTextOfShaped(part) ?? '';
  const byteLength = Buffer.byteLength(text, 'utf8');
  const digest = partDigest(role, kind, text);
  const toolCallLike = part as ToolCallLike;
  const resolvedToolName =
    anchors.toolName ??
    (kind === 'toolCall' && typeof shaped.name === 'string' ? shaped.name : undefined);
  const signature =
    shaped.textSignature !== undefined ||
    shaped.thinkingSignature !== undefined ||
    shaped.thoughtSignature !== undefined;
  return {
    messageIndex,
    partIndex,
    role,
    kind,
    digest,
    byteLength,
    ...(anchors.toolCallId !== undefined ? { toolCallId: anchors.toolCallId } : {}),
    ...(resolvedToolName !== undefined ? { toolName: resolvedToolName } : {}),
    ...(kind === 'toolCall' && typeof toolCallLike.id === 'string'
      ? { callId: toolCallLike.id }
      : {}),
    hasSignature: signature,
  };
}

/** 事务内按 id 批量读 entries 并投影；缺失/不可解析 → 显式 gap（不静默跳过）。 */
export function projectEntries(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  entryIds: readonly string[],
): { coverage: LcmEntryCoverage[]; missing: string[]; malformed: string[] } {
  const coverage: LcmEntryCoverage[] = [];
  const missing: string[] = [];
  const malformed: string[] = [];
  for (const entryId of entryIds) {
    const row = tx.getSync<EntryRow>(
      'SELECT id, conversation_id, record FROM entries WHERE conversation_id = ? AND id = ?',
      Number(conversationId),
      Number(entryId),
    );
    if (row === undefined) {
      missing.push(entryId);
      continue;
    }
    const projected = projectEntry(entryId, row.record);
    if (projected === undefined) {
      malformed.push(entryId);
      continue;
    }
    coverage.push(projected);
  }
  return { coverage, missing, malformed };
}

/**
 * 登记超大 part 的 blob 引用（digest-only）：字节仍在不可变 native entry 内，
 * 本表只建内容寻址引用。按主键 blob_id 与 part 位置双唯一键幂等（冲突忽略）。返回新登记的 blob id。
 */
export function registerBlobRefs(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  coverage: readonly LcmEntryCoverage[],
  byteThreshold: number,
  recordText: (entryId: string, messageIndex: number, partIndex: number) => string | undefined,
  nowMs: number,
): string[] {
  const registered: string[] = [];
  for (const entry of coverage) {
    for (const part of entry.parts) {
      if (part.byteLength < byteThreshold) continue;
      const text = recordText(entry.entryId, part.messageIndex, part.partIndex);
      if (text === undefined) continue;
      const blobId = blobIdOf(part.role, part.kind, text);
      const existing = tx.getSync<{ blob_id: string }>(
        `SELECT blob_id FROM closure_lcm_blob_refs
         WHERE blob_id = ?
            OR (conversation_id = ? AND entry_id = ? AND message_index = ? AND part_index = ?)`,
        blobId,
        conversationId,
        entry.entryId,
        part.messageIndex,
        part.partIndex,
      );
      if (existing === undefined) {
        const inserted = tx.runSync(
          `INSERT OR IGNORE INTO closure_lcm_blob_refs
           (blob_id, conversation_id, entry_id, message_index, part_index, role, media_kind, byte_length, first_seen_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          blobId,
          conversationId,
          entry.entryId,
          part.messageIndex,
          part.partIndex,
          part.role,
          part.kind,
          part.byteLength,
          nowMs,
        );
        if (inserted.changes > 0) {
          registered.push(blobId);
        }
      }
    }
  }
  return registered;
}
