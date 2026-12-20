import type { PreWriteCheckResult } from './pre-write-valve';

export interface TextModelConfiguredCheckInput {
  readonly hasConfiguredTextModel?: boolean;
  readonly configuredTextModelReason?: string;
}

/**
 * Evaluates `foundation.text_model_configured` as the first check in `book_foundation`.
 * - `hasConfiguredTextModel === false`: hard, unskippable Fail-Closed block.
 * - `hasConfiguredTextModel === true | undefined`: passes for backward compatibility with legacy callers/tests.
 */
export function evaluateTextModelConfiguredCheck(
  input: TextModelConfiguredCheckInput,
): PreWriteCheckResult {
  const configured = input.hasConfiguredTextModel !== false;
  if (configured) {
    return {
      domain: 'book_foundation',
      checkId: 'foundation.text_model_configured',
      passed: true,
      summaryZh: '文本生成模型已就绪，可进入写章链路。',
      suggestedTools: [],
    };
  }
  const reason = input.configuredTextModelReason?.trim() || 'no_configured_text_model';
  return {
    domain: 'book_foundation',
    checkId: 'foundation.text_model_configured',
    passed: false,
    remediationTrack: 'requires_author_input',
    authorQuestionHint:
      '当前尚未配置可用的文本生成模型，请先前往「设置 → 模型」完成配置或连通性验证后再开写。',
    summaryZh: '尚未配置可用的文本生成模型，无法启动写章链路（不可跳过）。',
    suggestedTools: ['open_model_settings'],
    details: {
      hardBlock: true,
      unskippable: true,
      reason,
    },
  };
}
