import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptFunctionalCategory,
  TavernPromptSmartAnnotation,
} from '@closure/shared-contracts';
import { inspectPresetPromptDependencies, type PresetPromptDependencyInfo } from '../l1';
import {
  BROKEN_EXTENSION_RE,
  COMMENT_ONLY_MACRO_RE,
  PURE_SEPARATOR_RE,
  hasExplicitFrontendCodeWidget,
} from './heuristicPatterns';
import { analyzePresetStNativeStructure, classifySingleEntryStNative } from './stNativeStructure';

export interface SmartAnnotatePromptContext {
  readonly inPromptOrder: boolean;
  readonly effectiveEnabled: boolean;
  readonly dependencyInfo?: PresetPromptDependencyInfo;
}

export const EXCLUSIVE_POV_RE = /(?:第一人称|第二人称|第三人称|全知视角|上帝视角|user\s*视角)/i;
export const EXCLUSIVE_LENGTH_RE =
  /(?:字数(?:严格|宽松|控制|要求)?|篇幅|不少于\s*\d+\s*字|超过\s*\d+\s*字)/i;

export const CATEGORY_REASON_LABELS: Readonly<Record<TavernPromptFunctionalCategory, string>> = {
  jailbreak_collab: '判定模型识别为破限/协作定调词条，可按需启用。',
  prose_style: '判定模型识别为文风/笔触配置项。',
  pov_perspective: '判定模型识别为视角/人称配置项，建议仅保留与本书视点一致的一档。',
  length_pacing: '判定模型识别为字数/节奏控制项。',
  craft_plot: '判定模型识别为人物/剧情手艺指令。',
  cot_structure: '判定模型识别为思考链（CoT）结构指导。',
  output_widget: '判定模型识别为状态栏/时间框/交互挂件，纯小说建议关闭。',
  rp_only: '判定模型识别为纯 RP 互动规则，长篇小说建议关闭或小说化。',
  xml_shell: 'XML 分段包裹标签壳。',
  st_marker: 'SillyTavern 内置上下文锚点。',
  st_system_slot: 'SillyTavern 原生系统基础槽位。',
  broken_extension: '依赖已跳过第三方扩展的失效词条。',
  note_comment: '说明备注/分隔占位项。',
  general_instruction: '判定模型识别为通用写作/系统指导词条。',
};

function isBrokenExtensionEntry(
  entry: TavernPresetPromptEntry,
  combined: string,
  dep?: PresetPromptDependencyInfo,
): boolean {
  if (dep?.dependsOnSkippedExtension) return true;
  if (entry.identifier.startsWith('lwb_')) return true;
  if ((entry as Record<string, unknown>).extension === true) return true;
  return BROKEN_EXTENSION_RE.test(combined);
}

/**
 * Layer 2 minimal deterministic engineering guardrails (applied ONLY after Layer 1 ST-native checks):
 * 1. Skipped extension dependency (`lwb_`, `xbgetvar`/`xbsetvar`, detected skipped extensions) -> `broken_extension`
 * 2. Empty / pure separator / pure `{{//...}}` comment -> `note_comment`
 * 3. Explicit frontend code widget (`<script`, ```` ```html ````, `<style>` + CSS `{...}`, `<iframe`, `addEventListener(`) -> `output_widget`
 * 4. All other entries -> neutral passthrough (`general_instruction`, `pending_analysis`, `recommendedEnabled: undefined`)
 *
 * Zero broad keyword semantic guessing; semantic judgment is delegated cleanly to Layer 3.
 */
function classifyLayer2MinimalGuardrails(
  entry: TavernPresetPromptEntry,
  ctx: SmartAnnotatePromptContext,
): TavernPromptSmartAnnotation {
  const id = entry.identifier;
  const name = (entry.name ?? '').trim();
  const content = (entry.content ?? '').trim();
  const combined = `${name}\n${content}`;

  if (!ctx.inPromptOrder) {
    const detachedCat: TavernPromptFunctionalCategory = isBrokenExtensionEntry(
      entry,
      combined,
      ctx.dependencyInfo,
    )
      ? 'broken_extension'
      : hasExplicitFrontendCodeWidget(combined)
        ? 'output_widget'
        : !content || PURE_SEPARATOR_RE.test(content) || COMMENT_ONLY_MACRO_RE.test(content)
          ? 'note_comment'
          : 'general_instruction';
    return {
      identifier: id,
      functionalCategory: detachedCat,
      effectiveness: 'detached',
      reason: '未挂载到当前生效的 prompt_order，拨动开关不会参与编译。',
      source: 'heuristic',
    };
  }

  if (isBrokenExtensionEntry(entry, combined, ctx.dependencyInfo)) {
    const isLwb =
      id.startsWith('lwb_') ||
      ctx.dependencyInfo?.isLwbDynamicSlot === true ||
      /lwb_story_outline|剧情地图/i.test(combined);
    return {
      identifier: id,
      functionalCategory: 'broken_extension',
      effectiveness: 'inert_extension',
      ...(ctx.effectiveEnabled ? { recommendedEnabled: false } : {}),
      reason: isLwb
        ? '依赖 LittleWhiteBox / 小白X 动态大纲槽，Closure 已由原生大纲引擎接管。'
        : '依赖已跳过的第三方扩展（如小白X变量/前端渲染/生图/语音），开启无法生效。',
      source: 'heuristic',
    };
  }

  if (!content || PURE_SEPARATOR_RE.test(content) || COMMENT_ONLY_MACRO_RE.test(content)) {
    return {
      identifier: id,
      functionalCategory: 'note_comment',
      effectiveness: 'inert_shell',
      reason: !content
        ? '空内容占位项，不向模型发送有效指令。'
        : '纯分隔符或注释条目，仅作排版用途。',
      source: 'heuristic',
    };
  }

  if (hasExplicitFrontendCodeWidget(combined)) {
    return {
      identifier: id,
      functionalCategory: 'output_widget',
      effectiveness: ctx.effectiveEnabled ? 'recommend_disable' : 'inert_shell',
      ...(ctx.effectiveEnabled ? { recommendedEnabled: false } : {}),
      reason: ctx.effectiveEnabled
        ? '包含显式 HTML/CSS/JS 前端代码挂件，会污染纯小说正文，建议关闭。'
        : '包含显式 HTML/CSS/JS 前端代码挂件（当前已关闭），保持关闭即可。',
      source: 'heuristic',
    };
  }

  return {
    identifier: id,
    functionalCategory: 'general_instruction',
    effectiveness: 'pending_analysis',
    reason: ctx.effectiveEnabled
      ? '启用中的自定义提示词，等待判定模型评估其语义作用与小说化需求。'
      : '作者默认关闭的可选提示词，按需启用或单独评估后再做语义判断。',
    source: 'heuristic',
  };
}

/**
 * Classifies a single prompt entry through Layer 1 (single-entry ST-native checks)
 * followed by Layer 2 (minimal deterministic engineering guardrails).
 */
export function annotatePromptHeuristically(
  entry: TavernPresetPromptEntry,
  ctx: SmartAnnotatePromptContext,
): TavernPromptSmartAnnotation {
  const stNative = classifySingleEntryStNative(entry, ctx);
  if (stNative) return stNative;
  return classifyLayer2MinimalGuardrails(entry, ctx);
}

/**
 * Runs Layer 1 (full `prompt_order` sequence-aware ST-native analysis) + Layer 2
 * (minimal deterministic engineering guardrails) across every entry in `preset.prompts`
 * with 0 LLM calls. Remaining custom prompts stay neutral `pending_analysis` for Layer 3.
 */
export function annotatePresetSmartHeuristically(
  preset: TavernPresetAsset,
): Record<string, TavernPromptSmartAnnotation> {
  const stAnalysis = analyzePresetStNativeStructure(preset);
  const dependencies = inspectPresetPromptDependencies(preset);
  const depById = new Map(dependencies.map((d) => [d.identifier, d]));
  const out: Record<string, TavernPromptSmartAnnotation> = {};

  for (const item of [...stAnalysis.orderedEntries, ...stAnalysis.detachedEntries]) {
    const id = item.entry.identifier;
    const stNative = stAnalysis.annotations.get(id);
    if (stNative) {
      out[id] = stNative;
      continue;
    }
    out[id] = classifyLayer2MinimalGuardrails(item.entry, {
      inPromptOrder: item.inPromptOrder,
      effectiveEnabled: item.orderEnabled,
      dependencyInfo: depById.get(id),
    });
  }
  return out;
}
