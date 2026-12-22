import {
  parseJsonLoose,
  type DeconCost,
  type DeconModelOverrides,
  type GenerationFinishReason,
} from '@closure/shared-contracts';
import { ProtocolNotImplementedError } from '@closure/model-protocols';
import { createNativePipelineOperation } from '../ipc/toolHandlers/nativePipelineOperation';

/** 拆解 LLM 任务档（C3.2 六档成员；温度随档见装配半 TEMPERATURE_BY_SLOT 注释）。 */
export type DeconGenerateSlot = 'extraction' | 'review-judge' | 'writer-draft';

/**
 * 拆解单次文本生成 seam（never-throws 由调用方兜——失败 → pass failed / job 挂起）。
 * `finishReason` 透传 provider 停因（E10.2a CR-2——截断判定权威信号）；`usage` 透传 provider
 * 计量（CR-13——cost 记账真值优先，缺失回退字符近似并标 estimated）；`maxTokens` 由调用方
 * 按缝的输出量独立核算传入（缺省 = 装配侧常量 belt）。
 */
export type DeconGenerateText = (input: {
  slot: DeconGenerateSlot;
  jsonCompletionAllowance?: import('@closure/shared-contracts').PiNativeJsonCompletionAllowance;
  markdownOutputAllocation?: import('@closure/shared-contracts').PiNativeMarkdownOutputAllocation;
  system?: string;
  user: string;
  maxTokens?: number;
  /** Stable pass/unit call key within the original author operation. */
  requestKey?: string;
  /**
   * MR-3 D5（interface-contract §4.3/§5）：消费面身份——project 车道拆解生成经
   * generateDecon 的 native one-shot 路由按 (projectPath, subjectKey) 归档。
   * 生产装配缺少项目或主体时，在 provider I/O 前明确拒绝。
   */
  projectPath?: string;
  subjectKey?: string;
  /**
   * MR-3 D5 Closure review CR-41：native attempt 计数（1 基）。缺省 = 1（同载荷重跑 =
   * durable replay）。runDeconLlmCall 脚手架的升帽重试传 2——requestId 含 `#attempt`
   * （D-PORT-02），升帽重试 = 新物理准入带新帽，不撞同 requestId 异上限的
   * turn-assignment-conflict。
   */
  attempt?: number;
}) => Promise<{
  text: string;
  finishReason?: GenerationFinishReason;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  /** Complete native family projection; replaces the derived cost row, including cold replay. */
  nativeCost?: DeconCost;
}>;

export type DeconNativeOperationOptions =
  import('../ipc/toolHandlers/nativePipelineOperation').NativePipelineOperationOptions & {
    modelOverrides?: DeconModelOverrides;
  };

export interface DeconLlmCore {
  createOperation?: (
    options: DeconNativeOperationOptions,
  ) => import('../ipc/toolHandlers/nativePipelineOperation').NativePipelineOperation;
  generateText: DeconGenerateText;
}

let llmCore: DeconLlmCore | null = null;

/** 生产装配点（main/index.ts whenReady 调用；未装配时管线 fail 面 'llm-unavailable' 挂起）。 */
export function installDeconLlmCore(next: DeconLlmCore): void {
  llmCore = next;
}

/** seam 取用（W3+ 管线经此取内核——null = 未装配，诚实挂起不静默）。 */
export function getDeconLlmCore(): DeconLlmCore | null {
  return llmCore;
}

/** 测试缝：清装配内核（用例间隔离）。 */
export function __clearDeconLlmCoreForTest(): void {
  llmCore = null;
}

export const DECON_DEFAULT_MAX_TOKENS = 8192;

const generateDecon: DeconGenerateText = async () => {
  throw new ProtocolNotImplementedError('pi operation: decon-author-intake-required');
};

const PRODUCTION_CORE: DeconLlmCore = {
  generateText: generateDecon,
  createOperation: (options) => {
    const extractionOverride = options.modelOverrides?.extraction;
    return createNativePipelineOperation(
      options,
      {
        extraction: {
          slot: 'extraction',
          ...(extractionOverride !== undefined ? { explicitModelRef: extractionOverride } : {}),
          apiDefaults: { maxOutputTokens: 20480, generation: { temperature: 0 } },
        },
        'review-judge': {
          slot: 'review-judge',
          apiDefaults: { maxOutputTokens: 20480, generation: { temperature: 0.2 } },
        },
        'writer-draft': {
          slot: 'writer-draft',
          apiDefaults: { maxOutputTokens: 32768, generation: { temperature: 0.3 } },
        },
      },
      DECON_DEFAULT_MAX_TOKENS,
    );
  },
};

export function installDeconLlmCoreProduction(): void {
  installDeconLlmCore(PRODUCTION_CORE);
}

/**
 * Extract and parse a JSON object from an LLM response (masks reasoning blocks, fences, and trailing commas).
 * Returns `null` on missing braces, invalid JSON, or non-object root.
 */
export function parseJsonObjectSlice(raw: string): Record<string, unknown> | null {
  return parseJsonLoose<Record<string, unknown>>(raw, { root: 'object' }) ?? null;
}

/**
 * Extract and parse a JSON array from an LLM response (masks reasoning blocks, fences, and trailing commas).
 * Returns `null` on missing brackets, invalid JSON, or non-array root.
 */
export function parseJsonArraySlice(raw: string): unknown[] | null {
  return parseJsonLoose<unknown[]>(raw, { root: 'array' }) ?? null;
}

export {
  DECON_SUBROLE_STATIC_PREFIXES,
  anonymizeDeconCraftText,
  buildDeconStaticPrefixPrompt,
  estimateDeconMessagesTokens,
  findSentenceBoundaryMidpoint,
  isDeconContextRejection,
  runAdaptiveDeconRequests,
  verifyDeconExampleQuotes,
  type DeconAdaptiveCompletedAnswer,
  type DeconAdaptiveObservedAnswer,
  type DeconAdaptiveRequestInput,
  type DeconAdaptiveSelection,
  type DeconAnonymizeResult,
  type DeconNamedEntityKind,
  type DeconNamedEntityRef,
  type DeconPrefixCachePrompt,
  type DeconSubRoleId,
  type VerifiedDeconQuote,
  type VerifyDeconQuotesResult,
} from './adaptiveDeconSplit';
