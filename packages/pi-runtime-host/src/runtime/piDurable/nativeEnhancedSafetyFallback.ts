import {
  isLocalProviderKey,
  resolveEnhancedGenerationForTrack,
  type EffectiveRatingTrack,
  type EnhancedPolicyTrack,
  type ModelConfig,
  type ModelRef,
} from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { selectNativeDirectAssignments } from './nativeEnhancedCapture';

const ENHANCED_SAFETY_STOP_REASON_RE =
  /^(?:content_filter|safety|prohibited_content|image_safety|refusal|sensitive|blocklist|spii)$/i;

/**
 * Exact safety-refusal patterns for error/diagnostic messages, aligned with
 * `hostEnhancedAndChapterSupport.ts:isNativeSafetyRefusalText` (no bare `safety`
 * token, preventing false positives on normal text like "safety valve" or
 * "for her safety" or JSON fields like "safetyAnchorSaved").
 */
const ENHANCED_SAFETY_ERROR_RE =
  /\btavern-refusal-intercepted\b|\bPROHIBITED_CONTENT\b|\bIMAGE_SAFETY\b|\bcontent[_\s-]?filter\b|\bcontent[_\s-]?policy[_\s-]?violation\b|\bpolicy[_\s-]?violation\b|\bsafety[_\s-]*block(?:ed)?\b|\bsafety[_\s-]*refusal\b|\bblocked[_\s-]*(?:by|due\s+to|for)[_\s-]*safety\b|\bfiltered[_\s-]*by[_\s-]*safety\b|\bfinish[_\s-]*reason['":=\s]*safety\b|\bstop[_\s-]*reason['":=\s]*safety\b|\b(?:finishReason|stopReason|code|reason|status|category)['":=\s]+['"]?SAFETY['"]?(?:\b|$)|^SAFETY$|(?:400|bad\s*request)[\s\S]{0,160}\bsafety\b|\bsafety\b[\s\S]{0,160}(?:400|blocked|refusal|prohibited|filter|violation)|violates?\s+(?:our|the)\s+(?:safety|content|usage)\s+polic|i\s+(?:cannot|can't|am unable to)\s+(?:fulfill|assist with|generate|comply with)\s+(?:this|that|your)\s+request|抱歉，?我(?:无法|不能)(?:生成|提供|协助|处理|满足|继续)(?:此类|该类|上述|相关|涉及|违规|敏感|不当|这些)?(?:内容|请求)|违反(?:了)?(?:安全|内容)(?:政策|规范|准则)|触发(?:了)?(?:内容|安全)(?:过滤|审核|拦截)/i;

/**
 * Stricter refusal pattern for 200 OK assistant text bodies (`rec.text`):
 * matches only unambiguous safety-refusal codes or AI policy refusal phrasing,
 * never bare `safety` or ordinary fiction prose.
 */
const ENHANCED_SAFETY_PROSE_REFUSAL_RE =
  /\bPROHIBITED_CONTENT\b|\bIMAGE_SAFETY\b|\bcontent_filter\b|\bcontent_policy_violation\b|violates?\s+(?:our|the)\s+(?:safety|content|usage)\s+polic|i\s+(?:cannot|can't|am unable to)\s+(?:fulfill|assist with|generate|comply with)\s+(?:this|that|your)\s+request|抱歉，?我(?:无法|不能)(?:生成|提供|协助|处理|满足|继续)(?:此类|该类|上述|相关|涉及|违规|敏感|不当|这些)?(?:内容|请求)|违反(?:了)?(?:安全|内容)(?:政策|规范|准则)|触发(?:了)?(?:内容|安全)(?:过滤|审核|拦截)/i;

export function isEnhancedSafetyRefusalSignal(value: unknown): boolean {
  if (typeof value === 'string') return ENHANCED_SAFETY_ERROR_RE.test(value);
  if (value instanceof Error)
    return (
      (value as { code?: unknown }).code === 'tavern-refusal-intercepted' ||
      ENHANCED_SAFETY_ERROR_RE.test(value.message)
    );
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (rec.code === 'tavern-refusal-intercepted') return true;
    if (
      typeof rec.finishReason === 'string' &&
      ENHANCED_SAFETY_STOP_REASON_RE.test(rec.finishReason.trim())
    ) {
      return true;
    }
    if (
      typeof rec.stopReason === 'string' &&
      ENHANCED_SAFETY_STOP_REASON_RE.test(rec.stopReason.trim())
    ) {
      return true;
    }
    if (typeof rec.error === 'string' && ENHANCED_SAFETY_ERROR_RE.test(rec.error)) return true;
    if (
      typeof rec.text === 'string' &&
      rec.text.trim().length > 0 &&
      rec.text.length <= 600 &&
      ENHANCED_SAFETY_PROSE_REFUSAL_RE.test(rec.text)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the first enabled, non-decision low-moderation/unmoderated direct fallback
 * text model configured in `enhancedGeneration` (different from `currentRef`).
 */
export function resolveEnhancedSafetyFallbackModelRef(
  currentRef?: ModelRef,
  config?: Pick<ModelConfig, 'keys' | 'enhancedGeneration'>,
  track?: EnhancedPolicyTrack | EffectiveRatingTrack,
  opts?: { readonly localOnly?: boolean },
): ModelRef | undefined {
  let cfg: Pick<ModelConfig, 'keys' | 'enhancedGeneration'> | undefined = config;
  if (!cfg) {
    try {
      cfg = readModelConfigFromDisk();
    } catch {
      return undefined;
    }
  }
  const rawEnhanced = cfg?.enhancedGeneration;
  if (!rawEnhanced) return undefined;
  const enhanced =
    track !== undefined
      ? resolveEnhancedGenerationForTrack(rawEnhanced, track)
      : rawEnhanced.tracks
        ? resolveEnhancedGenerationForTrack(rawEnhanced, 'all_ages')
        : rawEnhanced;
  if (!enhanced.safetyRefusalFallback) return undefined;
  const keys = Array.isArray(cfg?.keys) ? cfg.keys : [];
  const candidates = selectNativeDirectAssignments(enhanced);
  for (const assignment of candidates) {
    if (
      currentRef &&
      assignment.keyId === currentRef.keyId &&
      assignment.modelId === currentRef.modelId
    ) {
      continue;
    }
    const key = keys.find((item) => item.id === assignment.keyId);
    if (!key || key.decision) continue;
    if (opts?.localOnly && !isLocalProviderKey(key)) continue;
    const model = key.models.find(
      (item) =>
        item.id === assignment.modelId && item.enabled !== false && item.capability === 'text',
    );
    if (model) return { keyId: key.id, modelId: model.id };
  }
  return undefined;
}
