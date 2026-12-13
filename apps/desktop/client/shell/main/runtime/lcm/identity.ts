import { createHash } from 'node:crypto';
import type { Message } from '@earendil-works/pi-ai';

// ── MR-4 LCM：source identity 纪律（project/conversation/entry/part/revision）──
//
// 身份**永不**落在 body 相等上：相同正文、不同 entry id 是两个不同的源（L01）。
// digest（sha256）只作完整性校验与 blob 内容寻址，不是身份判据。native entries
// 不可变（append-only + ContextEdit overlay 不改原 record），故 entry 的 revision
// 即其 id；「当前修订」= 该 entry 在活跃上下文中的最新非 omit 表示（assemble 时
// 由 edits 链解析）。
//
// fact status 纪律：fact / inference / hypothesis / fiction / author-decision 各自
// 保持身份，摘要/索引/检索**永不**把 hypothesis 或 fiction 提升为 fact 或 canon
// （AC-04；摘要文本不改变源事实的 status，检索项继承源 status 或 unclassified）。

/** 检索三作用域（AC-04 scope separation；同词跨作用域各自独立命中）。 */
export type LcmRetrievalScope = 'project-kb' | 'research-evidence' | 'conversation-archive';

/**
 * 事实状态。native 侧无分类载荷时为 `unclassified`——**缺省不是 fact**。
 * 只有源的显式 status 传播；摘要文本不产生新的更高级 status。
 */
export type LcmFactStatus =
  | 'fact'
  | 'inference'
  | 'hypothesis'
  | 'fiction'
  | 'author-decision'
  | 'unclassified';

export const LCM_FACT_STATUSES: readonly LcmFactStatus[] = [
  'fact',
  'inference',
  'hypothesis',
  'fiction',
  'author-decision',
  'unclassified',
];

/** entry 级源引用（存储形态：`<conversationId>:<entryId>`）。 */
export interface LcmEntryRef {
  readonly conversationId: string;
  readonly entryId: string;
}

/** part 级源引用：entry record 内 `model[messageIndex].content[partIndex]`。 */
export interface LcmPartRef extends LcmEntryRef {
  readonly messageIndex: number;
  readonly partIndex: number;
}

/** blob 级引用：内容寻址（sha256）+ 源 part 定位；字节仍在不可变 native entry 内。 */
export interface LcmBlobRef {
  readonly blobId: string;
  readonly conversationId: string;
  readonly entryId: string;
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly role: string;
  readonly mediaKind: string;
  readonly byteLength: number;
}

export function entryRefKey(ref: LcmEntryRef): string {
  return `${ref.conversationId}:${ref.entryId}`;
}

export function parseEntryRefKey(key: string): LcmEntryRef | undefined {
  const separator = key.indexOf(':');
  if (separator <= 0 || separator >= key.length - 1) return undefined;
  return { conversationId: key.slice(0, separator), entryId: key.slice(separator + 1) };
}

export function partRefKey(ref: LcmPartRef): string {
  return `${ref.conversationId}:${ref.entryId}:${ref.messageIndex}:${ref.partIndex}`;
}

/**
 * part digest：role + part kind + 规范化内容文本的 sha256。
 * 采纳自 lossless-claw `message-identity`（ed5b088）的角色前缀思路，本地适配为
 * pi-ai part 形态；**digest 只用于完整性/blob 寻址**，身份判定仍走 id（见文件头）。
 */
export function partDigest(role: string, kind: string, content: string): string {
  const hash = createHash('sha256');
  hash.update(role);
  hash.update('\u0000');
  hash.update(kind);
  hash.update('\u0000');
  hash.update(content);
  return hash.digest('hex');
}

/** blob id：part digest 的同源内容寻址（与 partDigest 一致，便于对账）。 */
export function blobIdOf(role: string, kind: string, content: string): string {
  return partDigest(role, kind, content);
}

/** 稳定 entry 修订描述：不可变 entry 的修订即其 id + 当前 edit overlay 指针。 */
export interface LcmEntryRevision {
  readonly entryId: string;
  /** 覆盖该 entry 的最新 ContextEdit（omit/replace）所在 entry id；无覆盖 = 自身。 */
  readonly editOverlayEntryId: string;
  readonly action: 'none' | 'omit' | 'replace';
}

/** agent 上下文管理器的字符启发式镜像（~1 token / 3.5 字符，CJK/Latin 混合均值）。 */
export function estimateLcmTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** pi-ai Message role 判别（窄化辅助；不引入运行时依赖）。 */
export function messageRoleOf(message: Message | undefined): string {
  if (message === undefined) return 'unknown';
  switch (message.role) {
    case 'system':
    case 'user':
    case 'assistant':
    case 'toolResult':
      return message.role;
    default:
      return 'unknown';
  }
}
