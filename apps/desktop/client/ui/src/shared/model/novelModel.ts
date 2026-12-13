import type {
  ApiKeyEntry,
  DiscoveredModel,
  ModelProtocol,
  ModelRef,
  NovelModelRuntime,
} from '@closure/shared-contracts';
import { isCliProtocol, resolveModelInfoWithDefaults } from '@closure/shared-contracts';

/** 一个已启用模型在下拉里的选项（值 = `${keyId}::${modelId}`，全仓指派 select 同形）。 */
export type CapabilityModelOption = {
  value: string;
  keyId: string;
  keyName: string;
  modelId: string;
  alias: string;
};

/** 按能力分组的已启用模型：匹配能力的按供应商分组在前，其余已启用模型一组在后。 */
export type CapabilityGroupedModels = {
  matching: Array<{ keyId: string; keyName: string; options: CapabilityModelOption[] }>;
  others: CapabilityModelOption[];
};

/** 能力判定：向量 / 重排看发现时的 capability；视觉看注册表的多模态输入标记。 */
export const isEmbeddingModel = (model: DiscoveredModel) => model.capability === 'embedding';
export const isRerankModel = (model: DiscoveredModel) => model.capability === 'rerank';
export const isVisionModel = (model: DiscoveredModel) =>
  resolveModelInfoWithDefaults(model.id, model.defaults).vision === true;

/**
 * 「模型分工」页向量 / 重排 / 视觉下拉的选项源（W9 design §14.3）：列出**全部**已启用
 * 模型（与旧页一致，不收窄——注册表不认识的自建模型照样可指派），只是把能力匹配的排在
 * 前面，其余放进「其他已启用模型」组。
 */
export function groupEnabledModelsByCapability(
  keys: ApiKeyEntry[],
  matches: (model: DiscoveredModel) => boolean,
): CapabilityGroupedModels {
  const matching: CapabilityGroupedModels['matching'] = [];
  const others: CapabilityModelOption[] = [];
  for (const key of keys) {
    if (key.protocol === 'codex-cli') continue;
    const group: CapabilityModelOption[] = [];
    for (const model of key.models) {
      if (model.enabled === false) continue;
      const option = {
        value: `${key.id}::${model.id}`,
        keyId: key.id,
        keyName: key.name,
        modelId: model.id,
        alias: model.alias,
      };
      if (matches(model)) group.push(option);
      else others.push(option);
    }
    if (group.length > 0) matching.push({ keyId: key.id, keyName: key.name, options: group });
  }
  return { matching, others };
}

export type NovelTextModelOption = {
  ref: ModelRef;
  label: string;
  /** 该模型所属 key 的协议形态——CLI 选项在指派面带「无工具调用」标识。 */
  protocol: ModelProtocol;
};

/**
 * 已启用 text 模型清单。三 CLI 键默认排除：本清单的历史消费者
 * （NovelModelSelector / resolveNovelModelRuntime）撑的是 NovelModelRuntime 的 HTTP
 * 运行时（baseUrl/apiKey 直连），CLI 形态不在那条路上。`includeCli` 供任务档指派面
 *（ModelAssignmentSections）开启——CLI 模型经 gateway resolveModel 分派到协议层 CLI
 * 驱动，不走 NovelModelRuntime。
 */
export function listNovelTextModelRefs(
  keys: ApiKeyEntry[],
  opts: { includeCli?: boolean } = {},
): NovelTextModelOption[] {
  const out: NovelTextModelOption[] = [];
  for (const key of keys) {
    if (key.protocol === 'codex-cli') continue;
    if (isCliProtocol(key.protocol) && opts.includeCli !== true) continue;
    for (const model of key.models) {
      if (!model.enabled || model.capability !== 'text') continue;
      out.push({
        ref: { keyId: key.id, modelId: model.id },
        label: `${key.name} - ${model.alias}`,
        protocol: key.protocol,
      });
    }
  }
  return out;
}

export function resolveNovelModelRuntime(
  keys: ApiKeyEntry[],
  preferredRef: ModelRef | null,
): NovelModelRuntime | null {
  const options = listNovelTextModelRefs(keys);
  const selected = preferredRef
    ? options.find(
        (opt) => opt.ref.keyId === preferredRef.keyId && opt.ref.modelId === preferredRef.modelId,
      )?.ref
    : options[0]?.ref;
  if (!selected) return null;

  const key = keys.find((entry) => entry.id === selected.keyId);
  const model = key?.models.find((entry) => entry.id === selected.modelId);
  if (!key || !model || !model.enabled || model.capability !== 'text') return null;
  // CLI 键无 HTTP 凭据（listNovelTextModelRefs 默认已滤，此处类型/运行时双守卫——
  // preferredRef 直指 CLI 模型时在此落 null，不构造残缺运行时）。
  if (isCliProtocol(key.protocol) || !key.baseUrl || !key.apiKey) return null;
  return {
    keyId: key.id,
    modelId: model.id,
    baseUrl: key.baseUrl,
    apiKey: key.apiKey,
  };
}
