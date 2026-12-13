import { extractJsonCandidate, maskReasoningBlocks } from '@closure/shared-contracts';
import { logger } from '../logger';
import {
  normalizeCreativeJsonEnvelope,
  repairSafeJsonSyntax,
  type SafeJsonContract,
  type SafeJsonEnvelopeResult,
  type SafeJsonNormalizationStep,
} from './safeJsonRepair';

export type { SafeJsonContract, SafeJsonEnvelopeResult, SafeJsonNormalizationStep };

/**
 * 从 LLM 输出中抽取最可能合法的 JSON 子串（委托共享单源 `extractJsonCandidate` + StoryForge 无损修复）。
 * 若全部候选均失败，返回首个 `{..}` 片段（或剥离思考块后的原文），让调用方 `JSON.parse` 抛出真实错误。
 */
export function extractJson(content: string): string {
  const candidate = extractJsonCandidate(content, {
    root: 'any',
    customRepair: (text) => repairSafeJsonSyntax(text)?.text ?? null,
  });
  if (candidate !== null) return candidate;

  const maskedResult = maskReasoningBlocks(content);
  const firstBrace = maskedResult.masked.indexOf('{');
  const lastBrace = maskedResult.masked.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace < firstBrace) {
    return maskedResult.strippedText.trim();
  }
  const candidate1 = maskedResult.original.slice(firstBrace, lastBrace + 1);
  logger.warn(
    { hasFence: maskedResult.masked.includes('```'), firstBrace, lastBrace },
    'extractJson: no candidate parsed cleanly → returning first candidate (caller JSON.parse will error)',
  );
  return candidate1;
}

/**
 * 带完整步骤审计的 StoryForge MIT 无损 JSON 提取与修复入口。
 * 不修截断、不造字段、不改变原始语义，仅做确定性外壳剥离与严格可证的局部转义/补逗号。
 */
export function extractAndRepairJson<T = Record<string, unknown>>(
  content: string,
  contract?: SafeJsonContract,
): SafeJsonEnvelopeResult<T> {
  return normalizeCreativeJsonEnvelope<T>(content, contract);
}
