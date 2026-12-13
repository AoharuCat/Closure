import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '@closure/desktop-agent';
import type { ToolEffectEvidence } from '@closure/desktop-agent';

/**
 * A2（MR-1 残余修复）——第一方 application-evidence 附着 helper。
 *
 * **唯一**给 mutating shell handler 用的真实效果点 receipt：在效果**确实发生后**
 * （原子写盘 / git oid / 字段落盘 onFieldEdited 返回 / 图像文件 savedPaths 落盘之后）
 * 把它 spread 进成功返回的顶层字段——
 *
 *   return { title, output, metadata, ...effectApplied('write_file') };
 *
 * 语义合同（dispatch.ts 结算侧按此采信，缺证 = 保守 unknown）：
 * - 只在真实效果完成点调用；早退分支（已是最新 / envelope-only 返回 / 拒绝）**不**附着；
 * - verifiedBy = 稳定的 handler 标识（工具名或效果点描述），供审计；
 * - adapter = SHELL_EFFECT_EVIDENCE_ADAPTER（宿主安装时登记进 gateway
 *   applicationEvidenceAdapters——未登记/别名不符 = 不采信，fail-closed）。
 * 非 mutating handler 不附着；本 helper 不改变 output/metadata 原样呈现。
 */
export function effectApplied(verifiedBy: string): { effectEvidence: ToolEffectEvidence } {
  return { effectEvidence: { adapter: SHELL_EFFECT_EVIDENCE_ADAPTER, applied: true, verifiedBy } };
}

/**
 * First-party signed proof that a mutating builtin handler deterministically exited
 * before performing any persistent side effect (e.g. validation refusal, locked field,
 * confirmation gate, abolished bypass shim, or idempotent no-op).
 */
export function effectNoOp(
  verifiedBy: string,
  reason: string,
): { effectEvidence: ToolEffectEvidence } {
  return {
    effectEvidence: {
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: false,
      noEffect: true,
      verifiedBy,
      reason,
    },
  };
}
