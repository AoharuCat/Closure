import {
  extractEnhancedRuntimeControlErrorCode,
  formatEnhancedRuntimeError,
} from '../api/enhancedGenerationRuntime';
import { managedCodexErrorMessage } from '../model/managedCodexError';
import { stripInternalChainNodePrefix, tryFormatChainNodeError } from './chainErrorDisplay';
import { tryFormatModelTerminalError } from './modelRetryDisplay';

export interface ModelAdmissionErrorRule {
  readonly match: RegExp;
  readonly key: string;
  readonly fallback: string;
}

// Single-source classification for PiDurable runtime storage and model admission errors shared by
// agentErrorDisplay and toolMeta. Specific non-context denials (unconfirmed write effect,
// parent/conversation cancellation, persistent admission latch, closed runtime storage, stale
// compaction placement) are matched before context overflow and the neutral fallback.
export const MODEL_ADMISSION_ERROR_RULES: ReadonlyArray<ModelAdmissionErrorRule> = [
  {
    match:
      /\b(?:run-budget-)?(?:native-operation-tool-effect-unknown|native-chapter-source-occurrence-unsettled)\b/i,
    key: 'agent.errorWriteEffectUnknown',
    fallback:
      '上一步写入操作的状态尚未确认完成，系统已暂停本次请求以避免重复写入；请先核对设定或正文是否已保存，再继续对话。',
  },
  {
    match:
      /\b(?:turn-(?:parent|original)-cancel-generation-mismatch|native-session-parent-cancel-generation-mismatch|turn-(?:parent|conversation)-cancelled|(?:run-budget|turn-parent|authority|external-continuation|research-summary|native-compaction-preparation-authority|native-preparation)-conversation-cancelled)\b/i,
    key: 'agent.errorAdmissionTurnCancelled',
    fallback:
      '当前对话或关联主对话已取消或切换，本次模型请求已自动中止；如需继续，请重新发起请求。',
  },
  {
    match: /\badmission-latch(?:ed)?\b|\bcritical-save-failed\b/i,
    key: 'agent.errorAdmissionLatched',
    fallback:
      '本地运行数据在保存异常后已自动开启写保护锁，当前项目暂时暂停新的模型请求以防止数据损坏；请重启应用或查看诊断日志后处理。',
  },
  {
    match: /BetterSqliteAdapter is closed/i,
    key: 'agent.errorRuntimeStorageClosed',
    fallback: '本地运行状态库连接已关闭，当前操作未能完成；请稍后重试或重启应用。',
  },
  {
    match: /\bstale compaction placement\b/i,
    key: 'agent.errorStaleCompactionPlacement',
    fallback:
      '上一次后台对话整理记录已过期失效，系统已拒绝写入旧摘要。请重试发送消息，或重启软件后继续。',
  },
  {
    match:
      /lcm view overflow|model request admission denied[\s\S]*?(?:exceeds window|overflow|required baseline|context-budget-exceeded)|exceeds(?: model)? context window|\bcontext-budget-exceeded\b/i,
    key: 'agent.errorContextWindowOverflow',
    fallback: '当前会话上下文已超出模型窗口上限，请点击「压缩上下文」或开启「新建对话」后继续。',
  },
  {
    match: /model request admission denied|\bmodel-admission-denied(?::[a-z0-9-]+)?\b/i,
    key: 'agent.errorModelAdmissionDenied',
    fallback:
      '本次模型请求未通过运行准入校验，请稍后重试；若反复出现，可尝试重新发起对话或检查模型设置。',
  },
];

// Specific workbench checkpoint & host-closed rules shared by agentErrorDisplay and toolMeta.
const WORKBENCH_SPECIFIC_ERROR_RULES: ReadonlyArray<ModelAdmissionErrorRule> = [
  {
    match: /\bworkbench-checkpoint-post-failed\b/i,
    key: 'agent.errorWorkbenchCheckpointPostFailed',
    fallback:
      '本轮对话已中断或退出，收尾备份快照未能写入；作品数据未丢失，可点击「忽略」后直接发送下一条消息继续。',
  },
  {
    match:
      /\bworkbench-checkpoint-(?:pre-failed|binding-missing|binding-corrupt|operation-closed)\b/i,
    key: 'agent.errorWorkbenchCheckpointPreFailed',
    fallback: '任务开始前的自动快照准备未完成，本次修改未写入；请稍后重试或重启应用。',
  },
  {
    match:
      /\b(?:native-project-host-closed|pi-dialogue-host-(?:shutdown|closing)|native-project-restore-sealed)\b/i,
    key: 'agent.errorRuntimeStorageClosed',
    fallback: '本地运行状态库连接已关闭，当前操作未能完成；请稍后重试或重启应用。',
  },
];

const WORKBENCH_GENERIC_FALLBACK_RULE: ModelAdmissionErrorRule = {
  match: /^\s*workbench-[a-z0-9:-]+\s*$/i,
  key: 'agent.errorNativeDialogueInterrupted',
  fallback: '本轮对话执行中途异常中断，请点击「从断点继续」或「重试」恢复。',
};

export const SHARED_ERROR_RULES: ReadonlyArray<ModelAdmissionErrorRule> = [
  ...MODEL_ADMISSION_ERROR_RULES,
  ...WORKBENCH_SPECIFIC_ERROR_RULES,
];

export function matchWorkbenchFallback(line: string, t?: (key: string) => string): string | null {
  if (!WORKBENCH_GENERIC_FALLBACK_RULE.match.test(line)) return null;
  if (!t) return WORKBENCH_GENERIC_FALLBACK_RULE.fallback;
  const translated = t(WORKBENCH_GENERIC_FALLBACK_RULE.key);
  return translated && translated !== WORKBENCH_GENERIC_FALLBACK_RULE.key
    ? translated
    : WORKBENCH_GENERIC_FALLBACK_RULE.fallback;
}

// agentError / nativeOutcome.errorMessage holds either a raw backend message or an i18n key.
// Keys may carry a trailing detail as `agent.someKey: detail`; translate the key part and keep
// the detail. Known internal backend/ACP/transport codes map to 10-language localized copy so
// raw English slugs never leak into user-facing error banners.
export const BACKEND_ERROR_I18N: ReadonlyArray<{ match: RegExp; key: string; detail?: boolean }> = [
  { match: /^Model ref points to unknown key\s*/, key: 'agent.errorModelRefUnknown' },
  {
    match: /^native-enhanced-dialogue-goal-pending\b/i,
    key: 'enhancedRuntime.backendErrors.dialogueGoalPending',
    detail: false,
  },
  {
    match: /^native-enhanced-[a-z0-9:-]*selection-unavailable\b/i,
    key: 'enhancedRuntime.backendErrors.selectionUnavailable',
    detail: false,
  },
  {
    match: /\bnative-enhanced-chapter-original-mismatch\b/i,
    key: 'agent.errorNativeChapterOriginalMismatch',
    detail: false,
  },
  {
    match: /^(?:native-enhanced-[a-z0-9:-]+|enhanced-generation:[a-z0-9:-]+)/i,
    key: 'enhancedRuntime.backendErrors.generic',
    detail: false,
  },
  {
    match: /\bnative-one-shot-original-live-record-corrupt\b/i,
    key: 'agent.errorNativeLiveRecordCorrupt',
    detail: false,
  },
  {
    match: /\bnative-one-shot-original-[a-z0-9-]+\b/i,
    key: 'agent.errorNativeOriginal',
    detail: false,
  },
  {
    match: /\bnative-chapter-checkpoint-(?:current-unavailable|terminal)\b/i,
    key: 'agent.errorNativeCheckpointCurrentUnavailable',
    detail: false,
  },
  {
    match: /\b(?:unanswered:\s*domain-wait:\s*)?writer-tool-errors:three-consecutive-rounds\b/i,
    key: 'agent.errorWriterToolThreeConsecutiveRounds',
    detail: false,
  },
  {
    match: /\bchapter_chain_terminal_error\b|\bnative-chapter-checkpoint-[a-z0-9-]+\b/i,
    key: 'agent.errorChainResumeRefused',
    detail: false,
  },
  {
    match: /\bchapter chain resume refused\b/i,
    key: 'agent.errorChainResumeRefused',
    detail: false,
  },
  {
    match: /\badmission-authority\s*\(\s*policy-denied\s*\)/i,
    key: 'agent.errorAdmissionPolicyDenied',
    detail: false,
  },
  {
    match: /\badmission-authority\s*\(\s*conversation-cancelled\s*\)/i,
    key: 'agent.errorAuthorityRevoked',
    detail: false,
  },
  {
    match: /\badmission-authority\s*\(\s*[a-z0-9-]+\s*\)/i,
    key: 'agent.errorAdmissionPolicyDenied',
    detail: false,
  },
  {
    match: /\bnative child run aborted\b/i,
    key: 'agent.errorNativeChildRunAborted',
    detail: false,
  },
  {
    match: /\bpre-write consultation timed out\b/i,
    key: 'agent.errorPreWriteConsultationTimedOut',
    detail: false,
  },
  {
    match:
      /\bnative-(?:(?:chapter|setting|profile)-source|source(?:-update)?)-(?:project-document-drift|document-semantic-mismatch|(?:[a-z0-9-]+-)?drift)\b/i,
    key: 'agent.errorNativeDocumentDrift',
    detail: false,
  },
  {
    match: /\bnative-(?:chapter-)?source-(?!occurrence-unsettled\b)[a-z-]+/,
    key: 'agent.errorNativeSource',
    detail: false,
  },
  { match: /\bnative-operation-budget[a-z-]*/, key: 'agent.errorNativeBudget', detail: false },
  { match: /\bnative-chapter-operation[:-]/, key: 'agent.errorNativeChapter', detail: false },
  {
    match: /\bnative-operation(?!-tool-effect-unknown\b)[:-]/,
    key: 'agent.errorNativeOriginal',
    detail: false,
  },
  { match: /Harness is closed/i, key: 'agent.errorHarnessClosed', detail: false },
  {
    match:
      /native-original-request-live-owner-unavailable|workbench-ancestor-conversation-cancelled|workbench-legacy-resume-execution-authority-required/,
    key: 'agent.errorAuthorityRevoked',
    detail: false,
  },
  { match: /read-context-chapter-unresolved/, key: 'agent.errorChapterUnresolved', detail: false },
  {
    match: /\bread-context-invalid-selection\b/i,
    key: 'agent.errorReadContextInvalidSelection',
    detail: false,
  },
  {
    match: /\bread-context-character-subject-unstable\b/i,
    key: 'agent.errorReadContextCharacterUnstable',
    detail: false,
  },
  {
    match: /\bread-context-[a-z0-9-]+\b/i,
    key: 'agent.errorReadContextUnresolved',
    detail: false,
  },
  { match: /chatgpt-plan-nonretryable/, key: 'agent.errorChatgptPlanInterrupted', detail: false },
  { match: /\breauth-required\b/i, key: 'agent.errorChatgptReauthRequired', detail: false },
  { match: /\bplan-not-authorized\b/i, key: 'agent.errorChatgptPlanNotAuthorized', detail: false },
  {
    match: /Recommendation deadline exceeded/i,
    key: 'agent.errorRecommendationDeadline',
    detail: false,
  },
  { match: /stale-request/i, key: 'agent.errorChatgptStaleRequest', detail: false },
  {
    match: /(?:effect-intent-record-failed:)?\bresource-blocked-unknown(?::[^\s]+)?/i,
    key: 'agent.errorGatewayResourceBlocked',
    detail: false,
  },
  {
    match:
      /\bcli-acp-location-unsupported\b|FAILED_PRECONDITION[\s\S]*User location is not supported|User location is not supported for the API use/i,
    key: 'agent.errorAcpLocationUnsupported',
    detail: false,
  },
  {
    match: /\bcli-acp-failed-precondition\b|FAILED_PRECONDITION\s*\(\s*code\s+\d+\s*\)/i,
    key: 'agent.errorAcpFailedPrecondition',
    detail: false,
  },
  {
    match:
      /\bclaude-cli-(?:not-authenticated|authentication-[a-z0-9-]+|auth-[a-z0-9-]+|oauth-[a-z0-9-]+|cloud-credential-error|discovery-authentication-failed|account-on-hold|managed-policy-unqualified|catalog-not-entitlement-proof)\b/i,
    key: 'agent.errorClaudeCliAuth',
    detail: false,
  },
  {
    match: /\bclaude-cli-billing-error\b/i,
    key: 'agent.errorClaudeCliBilling',
    detail: false,
  },
  {
    match: /\bclaude-cli-image-[a-z0-9-]+\b/i,
    key: 'agent.errorClaudeCliImage',
    detail: false,
  },
  {
    match: /\bclaude-cli-[a-z0-9-]+\b/i,
    key: 'agent.errorClaudeCliInterrupted',
    detail: false,
  },
  {
    match: /cli-acp-input-transfer-unqualified/,
    key: 'agent.errorAcpInputTooLarge',
    detail: false,
  },
  {
    match: /cli-acp-native-compaction-required|native compaction required/i,
    key: 'agent.errorAcpCompactionRequired',
    detail: false,
  },
  ...SHARED_ERROR_RULES.map(({ match, key }) => ({
    match,
    key,
    detail: false as const,
  })),
  {
    match:
      /cli-acp-selected-model-unavailable|cli-acp-model-selection-mismatch|cli-acp-selected-model-changed/,
    key: 'agent.errorAcpModelUnavailable',
    detail: false,
  },
  {
    match: /cli-native-auth-[a-z0-9-]+|cli-tool-isolation-qualification-required/i,
    key: 'agent.errorAcpAuthOrIsolation',
    detail: false,
  },
  {
    match: /cli-native-deadline-exceeded|cli-native-visible-round-limit-exceeded/i,
    key: 'agent.errorAcpTurnBudgetExceeded',
    detail: false,
  },
  {
    match:
      /\bnative dialogue turn aborted\b|\bcli-observed-[a-z0-9-]+\b|\bcli-acp-rebuild-[a-z0-9-]+\b|\bcli-native-[a-z0-9-]+\b/i,
    key: 'agent.errorNativeDialogueInterrupted',
    detail: false,
  },
  {
    match: /\bnative-manual-compaction-session-unavailable\b/i,
    key: 'agent.compactSessionNotFound',
    detail: false,
  },
  {
    match: /\bnative-manual-compaction-source-stale\b/i,
    key: 'agent.compactSourceChanged',
    detail: false,
  },
  {
    match:
      /\b(?:manual-compaction-stopped|native-compaction-failed:(?:aborted|cancell?ed))\b|(?:this|the)\s+operation\s+was\s+aborted|\bsignal\s+is\s+aborted\b/i,
    key: 'agent.compactAborted',
    detail: false,
  },
  {
    match: /\b(?:manual-compaction-not-wired|invalid-compaction-outcome)\b/i,
    key: 'agent.compactServiceUnavailable',
    detail: false,
  },
  {
    match: /\bnative-compaction-failed(?::[^\s]+)?\b/i,
    key: 'agent.compactExecutionFailed',
    detail: false,
  },
  {
    match: WORKBENCH_GENERIC_FALLBACK_RULE.match,
    key: WORKBENCH_GENERIC_FALLBACK_RULE.key,
    detail: false,
  },
  { match: /^\s*(cancelled|canceled)\s*$/i, key: 'agent.nativeResponseAborted', detail: false },
];

export function renderAgentErrorMessage(error: string, t: (key: string) => string): string {
  const cleaned = stripInternalChainNodePrefix(error);
  const managed = managedCodexErrorMessage(cleaned, t);
  if (managed) return managed;
  const enhancedCode = extractEnhancedRuntimeControlErrorCode(cleaned);
  if (enhancedCode) return formatEnhancedRuntimeError(enhancedCode, t);
  const chainErr = tryFormatChainNodeError(cleaned, t);
  if (chainErr) return chainErr;
  const mapped = BACKEND_ERROR_I18N.find((m) => m.match.test(cleaned));
  if (mapped) {
    if (mapped.detail === false) return t(mapped.key);
    const detail = cleaned.replace(mapped.match, '').replace(/^['"]|['"]$/g, '');
    return detail ? `${t(mapped.key)}（${detail}）` : t(mapped.key);
  }
  const friendlyModelErr = tryFormatModelTerminalError(cleaned, t);
  if (friendlyModelErr) return friendlyModelErr;
  if (!cleaned.startsWith('agent.')) return cleaned;
  const sep = cleaned.indexOf(': ');
  if (sep === -1) return t(cleaned);
  const key = cleaned.slice(0, sep);
  const detail = cleaned.slice(sep + 2);
  return `${t(key)}: ${detail}`;
}

/**
 * Formats `message.nativeOutcome.errorMessage` for display inside `AgentMessageItem`.
 * Suppresses redundant `"cancelled"` / `"canceled"` bodies (already conveyed by the aborted title),
 * translates known internal backend/ACP/transport codes via `renderAgentErrorMessage`, and passes
 * ordinary non-internal text through verbatim as plain React text.
 */
export function renderNativeOutcomeErrorMessage(
  errorMessage: string | undefined,
  t: (key: string) => string,
): string | null {
  if (!errorMessage || !errorMessage.trim()) return null;
  if (/^\s*(cancelled|canceled)\s*$/i.test(errorMessage)) return null;
  return renderAgentErrorMessage(errorMessage, t);
}
