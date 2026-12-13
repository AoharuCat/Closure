import { loadProjectWritingRulesSync } from '../writing-rules/projectRulesLoader';
import { resolveAdultModelRoutingHint } from '../writing-rules/welfareAndIntimacyCompiler';

export interface BatchEnhancedSafetyFallbackHint {
  readonly enabled: boolean;
  readonly requiresLowRefusalModel: boolean;
  readonly tvdAutoLatchRecommended: boolean;
  readonly recommendedTags: readonly string[];
  readonly warningTag?: 'HIGH_REFUSAL_COMMERCIAL_MODEL_RISK';
  readonly guidanceSummary: string;
}

/** Resolves batch-chapter safety-refusal fallback metadata from writing-rules.json and project tags. */
export function resolveBatchEnhancedSafetyFallback(
  projectPath: string,
  rawProjectDoc?: Record<string, unknown>,
  explicitFallback?: boolean,
  currentModelId?: string | null,
): BatchEnhancedSafetyFallbackHint {
  const rules = loadProjectWritingRulesSync(projectPath);
  const meta =
    rawProjectDoc?.meta && typeof rawProjectDoc.meta === 'object'
      ? (rawProjectDoc.meta as Record<string, unknown>)
      : undefined;
  const rawTags = [
    ...(Array.isArray(meta?.tags) ? meta.tags : []),
    ...(Array.isArray(rawProjectDoc?.tags) ? rawProjectDoc.tags : []),
  ].filter((t): t is string => typeof t === 'string');
  const hasExplicitAdultTag = rawTags.some((t) =>
    /^(?:r18|18\+|nsfw|adult|成人向)$/i.test(t.trim()),
  );

  const routingHint = rules
    ? resolveAdultModelRoutingHint(rules, undefined, currentModelId)
    : hasExplicitAdultTag
      ? {
          requiresLowRefusalModel: true,
          tvdAutoLatchRecommended: true,
          recommendedTags: ['low_censorship', 'open_weight_creative', 'tvd_enhanced'],
          guidanceSummary:
            '检测到项目含成人/高尺度标签，批量写章遇商业模型安全拒答时自动透传低审查/增强兜底标记。',
        }
      : {
          requiresLowRefusalModel: false,
          tvdAutoLatchRecommended: false,
          recommendedTags: ['standard_creative'],
          guidanceSummary: '当前批量按常规创作通道推进；若单章触发安全拒答可按配置回退至增强兜底。',
        };

  const enabled =
    explicitFallback !== undefined ? explicitFallback : routingHint.requiresLowRefusalModel;
  return {
    enabled,
    requiresLowRefusalModel: routingHint.requiresLowRefusalModel,
    tvdAutoLatchRecommended: routingHint.tvdAutoLatchRecommended,
    recommendedTags: routingHint.recommendedTags,
    ...(routingHint.warningTag ? { warningTag: routingHint.warningTag } : {}),
    guidanceSummary: routingHint.guidanceSummary,
  };
}
