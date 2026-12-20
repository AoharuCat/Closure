import type { ApiKeyEntry, ModelConfig, ModelRef } from '@closure/shared-contracts';

export type ModelDisplayTranslate = (
  key: string,
  params?: Record<string, string | number>,
) => string;

/**
 * 09-12 子2 fallback chains：模型引用 → 人话显示名（「回退通知/当前模型 chip/终态徽标/
 * 链卡切换行」四处单源）。key 名 → 模型别名（缺别名回落 modelId）；查无（键删/跨项目
 * 配置）回落 `keyId / modelId` 原文——失效条目宁可难看不可误导（mirror 设置页 stale 先例）。
 */
export function modelDisplayName(
  modelConfig: ModelConfig | undefined,
  ref: ModelRef | undefined,
): string {
  if (!ref) return '';
  const route = (provider: string) =>
    [provider.trim(), ref.modelId.trim()].filter(Boolean).join(' / ');
  const key = modelConfig?.keys.find((k) => k.id === ref.keyId);
  if (!key) return route(ref.keyId);
  const model = key.models.find((m) => m.id === ref.modelId);
  return model?.alias && model.alias.length > 0 ? model.alias : route(key.name);
}

/**
 * 回退分类摘要 → 短标签 i18n key（classifyGenerationFailure 的 reason 形态 `kind: detail`，
 * 取 kind 前缀映射；未知 kind 原样回显——未来新增分类不炸 UI）。
 */
export function fallbackKindLabelKey(reason: string): string {
  const kind = reason.split(':')[0]?.trim() ?? '';
  switch (kind) {
    case 'auth':
      return 'agent.fallbackKindAuth';
    case 'quota':
      return 'agent.fallbackKindQuota';
    case 'timeout':
      return 'agent.fallbackKindTimeout';
    case 'server':
      return 'agent.fallbackKindServer';
    case 'network':
      return 'agent.fallbackKindNetwork';
    case 'config':
      return 'agent.fallbackKindConfig';
    // CR-10（c3-2 CR 批）：熔断跳家（trace/事件 reason 前缀 `circuit-open:`）与预算
    // 硬线（classifyGenerationFailure 新 kind）两回退 kind 补齐人话标签。
    case 'circuit-open':
      return 'agent.fallbackKindCircuitOpen';
    case 'budget':
      return 'agent.fallbackKindBudget';
    // 仅本地/证据安全回退（nativeOneShotRouting.safetyFb / enhanced safety fallback）。
    case 'safety':
      return 'agent.fallbackKindSafety';
    default:
      return '';
  }
}

/** keyId → 连接（供应商）人话名：始终 key.name，缺名回落 keyId（连接改名即显示新名）。 */
export function providerNameForKeyId(
  keys: readonly Pick<ApiKeyEntry, 'id' | 'name'>[] | undefined,
  keyId: string,
): string {
  const name = keys?.find((key) => key.id === keyId)?.name?.trim();
  return name ? name : keyId;
}

/** 运行记录供应商列单源：始终取连接名 key.name（缺省回退 keyId）；不改 modelDisplayName 语义。 */
export function modelProviderName(
  modelConfig: ModelConfig | undefined,
  ref: ModelRef | undefined,
): string {
  if (!ref) return '';
  return providerNameForKeyId(modelConfig?.keys, ref.keyId);
}

/** 实际供应商 / 模型标识（`连接名 / modelId`）：链卡环节、尝试行与回退 from→to 共用；空段不拼分隔符。 */
export function modelRouteLabel(
  modelConfig: ModelConfig | undefined,
  ref: ModelRef | undefined,
): string {
  if (!ref) return '';
  const provider = ref.keyId.trim() ? modelProviderName(modelConfig, ref).trim() : '';
  return [provider, ref.modelId.trim()].filter(Boolean).join(' / ');
}

/** 回退原因展示：已知 kind → 本地化短标签；未知/自定义 reason → 原文；空 → 空串。 */
export function fallbackReasonLabel(reason: string | undefined, t: ModelDisplayTranslate): string {
  const raw = reason?.trim() ?? '';
  if (!raw) return '';
  const key = fallbackKindLabelKey(raw);
  return key ? t(key) : raw;
}
