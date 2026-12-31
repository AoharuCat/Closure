// ── MR-5 M5_CODEMODE：稳定嵌套 operation 身份（MR-5-AC-02）──
//
// 嵌套 leaf 的 occurrence 身份由**宿主**分配并绑定 outer 事实：outer 调用键、
// 脚本/目录/store 预算指纹（bindingDigest）与宿主单调 ordinal。绝不使用
// provider callId、脚本自报 key、VM 内计数或可重置进程计数——同 identity 不同
// args/script/binding 由既有 gateway 判 args-mismatch/manifest 冲突。

import { createHash } from 'node:crypto';

export interface CodeModeBindingInput {
  /** outer 脚本内容 sha256 hex。 */
  readonly scriptDigest: string;
  /** 许可工具目录指纹（local+MCP+store 清单与 revision 的 canonical hash）。 */
  readonly toolCatalogDigest: string;
  /** store schema/预算线指纹（同脚本不同预算线 = 不同 binding）。 */
  readonly budgetsDigest: string;
}

/** outer binding 指纹（截 16 hex 进 occurrence 键；全量 hex 存 run 记录）。 */
export function codeModeBindingDigest(input: CodeModeBindingInput): string {
  return createHash('sha256')
    .update(`${input.scriptDigest}\n${input.toolCatalogDigest}\n${input.budgetsDigest}`, 'utf8')
    .digest('hex');
}

export interface CodeModeOccurrenceInput {
  /** outer 宿主键（native conversation/call 派生，见 runner 的 runKey）。 */
  readonly outerKey: string;
  readonly bindingDigest: string;
  /** 宿主分配的单调序号（每 run 从 1 起，仅宿主递增）。 */
  readonly ordinal: number;
}

/** `codemode|<outerKey>|<binding8>|<ordinal>`（leaf 唯一 stable identity）。 */
export function codeModeOccurrenceKey(input: CodeModeOccurrenceInput): string {
  return `codemode|${input.outerKey}|${input.bindingDigest.slice(0, 8)}|${input.ordinal}`;
}

/**
 * outer run 键：宿主从 native 事实派生（conversation + call 身份），同一
 * native 调用重投递同键（幂等/冲突判定），新作者重试 = 新 callId = 新键。
 */
export function codeModeRunKey(conversationId: string, callId: string): string {
  return `cm|${conversationId}|${callId}`;
}
