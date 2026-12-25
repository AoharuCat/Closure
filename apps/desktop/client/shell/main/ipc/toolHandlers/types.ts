import type { NativeTurnReference, ToolEffectEvidence } from '@closure/desktop-agent';

export interface ToolExecuteResponse {
  title: string;
  output: string;
  /** First-party captured pixels for the current native tool, independent of UI metadata. */
  modelImages?: import('@closure/shared-contracts').PiNativeToolImageSet;
  metadata?: Record<string, unknown>;
  /**
   * A2（MR-1 残余修复）：第一方 application-evidence——mutating handler 在真实效果点
   * 经 effectApplied() 附着的 applied receipt（agent 侧 ToolResult.effectEvidence 同形，
   * 经 handleToolExecute → executeRemoteTool 原样投影）。缺省（读类/envelope-only/早退
   * 分支）不携带：durable 结算按无证据 = 应用不可证明 → 保守 unknown。
   */
  effectEvidence?: ToolEffectEvidence;
}

export interface ToolHandlerContext {
  params: Record<string, unknown>;
  projectDir: string;
  sessionId: string;
  abort: AbortSignal;
  nativeTurnReference?: NativeTurnReference;
  /** Host-qualified immutable scope; a missing qualifier makes narrative evidence unavailable. */
  readContext?: import('@closure/shared-contracts').NativeReadContext;
  /** Host-owned requalification of the exact native input/answer/ancestry/source tuple. */
  validateReadContext?: () => Promise<void>;
  /** First-party captured source-occurrence witnesses; synchronous assertion at final delivery. */
  assertSourceOccurrenceDelivery?: () => void;
  retrievalQuerySession?: import('@closure/storage-engine/db/retrievalQuerySession').RetrievalQuerySession;
}

export type ToolHandler = (ctx: ToolHandlerContext) => Promise<ToolExecuteResponse>;
