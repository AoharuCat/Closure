import type {
  DecisionBackend,
  ModelCapability,
  ModelProtocol,
  ProviderTag,
  SexContentLevel,
  UsagePriceComponent,
  ViolenceContentLevel,
} from '@closure/shared-contracts';
import type { FluentIconName } from '../../shared/components/fluent';

/**
 * 「模型」设置页的界面文案映射（09-29 UI 美化 W9，design §14.2）：能力 / 协议 / 字段名 →
 * i18n 键。界面不露原始字段名（timeoutSeconds、topP……），校验文案里的 `{field}` 一律换成
 * 与表单标签同一个键，用户在提示里看到的就是表单上那一栏的名字。
 */

export const CAPABILITY_LABEL_KEYS: Record<ModelCapability, string> = {
  text: 'settings.capabilityText',
  image: 'settings.capabilityImage',
  video: 'settings.capabilityVideo',
  embedding: 'settings.capabilityEmbedding',
  rerank: 'settings.capabilityRerank',
  decision: 'settings.capabilityDecision',
};

export const PROVIDER_TAG_LABEL_KEYS: Record<ProviderTag, string> = {
  'low-moderation': 'settings.providerTagLowModeration',
  unmoderated: 'settings.providerTagUnmoderated',
};

export const DECISION_BACKEND_LABEL_KEYS: Record<DecisionBackend, string> = {
  'google-decisions': 'settings.decisionBackendGoogle',
  'liquid-systemone': 'settings.decisionBackendLiquid',
  'typesafe-systemone': 'settings.decisionBackendTypesafe',
  'openrouter-decisions': 'settings.decisionBackendOpenRouter',
  'llama-systemone': 'settings.decisionBackendLlama',
  semif: 'settings.decisionBackendSemif',
};

export const PRICING_UNIT_LABEL_KEYS: Record<UsagePriceComponent['unit'], string> = {
  'input-tokens': 'settings.pricingUnitInputTokens',
  'output-tokens': 'settings.pricingUnitOutputTokens',
  'thinking-tokens': 'settings.pricingUnitThinkingTokens',
  'cached-input-tokens': 'settings.pricingUnitCachedInputTokens',
  requests: 'settings.pricingUnitRequests',
  decisions: 'settings.pricingUnitDecisions',
};

export const SEX_CONTENT_LEVEL_LABEL_KEYS: Record<SexContentLevel, string> = {
  S0: 'modelRoles.sexLevelS0',
  S1: 'modelRoles.sexLevelS1',
  S2: 'modelRoles.sexLevelS2',
  S3: 'modelRoles.sexLevelS3',
  S4: 'modelRoles.sexLevelS4',
};

export const VIOLENCE_CONTENT_LEVEL_LABEL_KEYS: Record<ViolenceContentLevel, string> = {
  V0: 'modelRoles.violenceLevelV0',
  V1: 'modelRoles.violenceLevelV1',
  V2: 'modelRoles.violenceLevelV2',
  V3: 'modelRoles.violenceLevelV3',
};

export const PROTOCOL_LABEL_KEYS: Record<ModelProtocol, string> = {
  'openai-compatible': 'settings.protocolOpenAICompatible',
  'anthropic-compatible': 'settings.protocolAnthropicCompatible',
  'openai-chatgpt': 'settings.chatgpt.title',
  'google-generative-ai': 'settings.googleDeveloper',
  'google-vertex': 'settings.googleVertex',
  'google-studio': 'settings.googleStudio',
  'antigravity-cli': 'settings.protocolAntigravityCli',
  'codex-cli': 'settings.codexImageProtocol',
  'claude-code-cli': 'settings.protocolClaudeCodeCli',
};

export const PROTOCOL_ICONS: Record<ModelProtocol, FluentIconName> = {
  'openai-compatible': 'cloud',
  'anthropic-compatible': 'chat',
  'openai-chatgpt': 'chat',
  'google-generative-ai': 'cloud',
  'google-vertex': 'cloud',
  'google-studio': 'cloud',
  'antigravity-cli': 'code',
  'codex-cli': 'code',
  'claude-code-cli': 'code',
};

/** 草稿字段名（`findKeyDraftIssue` 的 `field` 变量）→ 表单标签键。 */
export const DRAFT_FIELD_LABEL_KEYS: Record<string, string> = {
  temperature: 'settings.modelTemperature',
  topP: 'settings.modelTopP',
  frequencyPenalty: 'settings.modelFrequencyPenalty',
  presencePenalty: 'settings.modelPresencePenalty',
  contextWindow: 'settings.modelContextWindow',
  maxOutputTokens: 'settings.modelMaxOutputTokens',
  inputPerMillion: 'settings.pricingInput',
  outputPerMillion: 'settings.pricingOutput',
  cachedInputPerMillion: 'settings.pricingCachedInput',
  timeoutSeconds: 'settings.keyTimeoutSeconds',
};

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** 把校验变量里的原始字段名换成界面标签（未登记的字段原样保留）。 */
export function localizeIssueVars(
  vars: Record<string, string | number> | undefined,
  t: Translate,
): Record<string, string | number> | undefined {
  if (!vars || typeof vars.field !== 'string') return vars;
  const labelKey = DRAFT_FIELD_LABEL_KEYS[vars.field];
  return labelKey ? { ...vars, field: t(labelKey) } : vars;
}

const ENHANCED_GENERATION_ISSUE_KEYS: Record<string, string> = {
  'evaluator: required while enhanced generation is armed': 'modelRoles.issueEvaluatorRequired',
  'classifier: required while automatic rules are armed': 'modelRoles.issueClassifierRequired',
  'classifier: exact enabled decision model required': 'modelRoles.issueClassifierModelInvalid',
  'classifier: explicit decision backend required': 'modelRoles.issueClassifierBackendInvalid',
  'evaluator: exact enabled decision model required': 'modelRoles.issueEvaluatorModelInvalid',
  'evaluator: explicit decision backend required': 'modelRoles.issueEvaluatorBackendInvalid',
  'directModel: uncensored/direct text model or taggedRetry required in tagged-direct mode':
    'modelRoles.issueDirectModelRequired',
  'directModel: exact enabled text model required': 'modelRoles.issueDirectModelInvalid',
  'taggedRetry: exact enabled text model required': 'modelRoles.issueTaggedRetryModelInvalid',
  'taggedRetry: user-declared provider tag required': 'modelRoles.issueTaggedRetryTagRequired',
  'tvdModel: exact enabled text model required': 'modelRoles.issueTvdModelInvalid',
  'tvdModel: user-declared provider tag required': 'modelRoles.issueTvdTagRequired',
  'Each exact key/model may appear only once in an ordered candidate list':
    'modelRoles.issueDuplicateCandidate',
};

const DECISION_ROUTING_ROLE_LABEL_KEYS: Record<string, string> = {
  defaultModel: 'modelRoles.decisionDefaultModelTitle',
  lintClassify: 'modelRoles.decisionStage.lintClassify.title',
  retrievalTriage: 'modelRoles.decisionStage.retrievalTriage.title',
  worldGrounding: 'modelRoles.decisionStage.worldGrounding.title',
  visionTriage: 'modelRoles.decisionStage.visionTriage.title',
};

export function localizeDecisionRoutingIssue(
  issue: { path: readonly PropertyKey[]; message: string },
  t: Translate,
): string {
  const match = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(issue.message);
  if (match) {
    const roleKey = DECISION_ROUTING_ROLE_LABEL_KEYS[match[1]!];
    const roleLabel = roleKey ? t(roleKey) : match[1]!;
    if (match[2] === 'exact enabled decision model required') {
      return t('modelRoles.issueDecisionRoutingModelInvalid', { stage: roleLabel });
    }
    if (match[2] === 'explicit decision backend required') {
      return t('modelRoles.issueDecisionRoutingBackendInvalid', { stage: roleLabel });
    }
  }
  return t('modelRoles.decisionRoutingInvalid');
}

/** 将 `validateEnhancedGenerationDraft` 的契约校验消息映射为自然语言提示。 */
export function localizeEnhancedGenerationIssue(
  issue: { path: readonly PropertyKey[]; message: string },
  t: Translate,
): string {
  const directKey = ENHANCED_GENERATION_ISSUE_KEYS[issue.message];
  if (directKey) return t(directKey);
  const pathStr = issue.path.map(String).join('.');
  if (pathStr === 'taggedRetry.models' || pathStr.startsWith('taggedRetry.models.')) {
    return t('modelRoles.issueTaggedRetryEmpty');
  }
  if (pathStr === 'tvdModel.models' || pathStr.startsWith('tvdModel.models.')) {
    return t('modelRoles.issueTvdTaggedEmpty');
  }
  if (pathStr === 'tvdModel.model' || pathStr.startsWith('tvdModel.model.')) {
    return t('modelRoles.issueTvdSpecificRequired');
  }
  return issue.message;
}
