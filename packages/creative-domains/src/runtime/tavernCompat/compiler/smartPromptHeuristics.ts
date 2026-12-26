import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptEffectiveness,
  TavernPromptFunctionalCategory,
  TavernPromptSmartAnnotation,
} from '@closure/shared-contracts';
import {
  ACTIONABLE_DIRECTIVE_RE,
  BROKEN_EXTENSION_RE,
  BUILTIN_ST_MARKERS,
  COLLAB_FRAMING_RE,
  COMMENT_ONLY_MACRO_RE,
  COT_SIGNAL_RE,
  CRAFT_PLOT_RE,
  DOC_META_CONTENT_RE,
  DOC_META_TITLE_RE,
  LENGTH_PACING_RE,
  POV_PERSPECTIVE_RE,
  PROSE_STYLE_RE,
  PURE_SEPARATOR_RE,
  RP_SIGNAL_RE,
  hasWidgetSignal,
  isExplicitPureProseStyleText,
  isXmlWrapperShellEntry,
} from './heuristicPatterns';
import { resolveEffectivePromptEnabledMap } from './matrixGuardrails';

export interface SmartAnnotatePromptContext {
  readonly inPromptOrder: boolean;
  readonly effectiveEnabled: boolean;
}

const JAILBREAK_VARIANT_RE = /(?:越狱|破限|jailbreak|防标记|安全解除|解除(?:安全|内容)?限制)/i;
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
  xml_shell: '判定模型识别为纯 XML 包装壳。',
  st_marker: 'SillyTavern 内置上下文锚点。',
  broken_extension: '判定模型识别为依赖已跳过第三方扩展的失效词条。',
  note_comment: '判定模型识别为说明备注/分隔占位项。',
  general_instruction: '判定模型识别为通用写作/系统指导词条。',
};

function hasNovelizableValueInRpEntry(combined: string, content: string): boolean {
  if (
    CRAFT_PLOT_RE.test(combined) ||
    PROSE_STYLE_RE.test(combined) ||
    LENGTH_PACING_RE.test(combined) ||
    COLLAB_FRAMING_RE.test(combined)
  ) {
    return true;
  }
  const nonRpLines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 16 && !RP_SIGNAL_RE.test(line));
  return nonRpLines.some((line) => ACTIONABLE_DIRECTIVE_RE.test(line));
}

function detectCategoryForSmart(
  entry: TavernPresetPromptEntry,
  name: string,
  content: string,
  combined: string,
): TavernPromptFunctionalCategory {
  if (entry.identifier.startsWith('lwb_') || BROKEN_EXTENSION_RE.test(combined))
    return 'broken_extension';
  if (isXmlWrapperShellEntry(entry)) return 'xml_shell';
  if (!content || PURE_SEPARATOR_RE.test(content) || COMMENT_ONLY_MACRO_RE.test(content))
    return 'note_comment';
  if (entry.identifier === 'enhanceDefinitions') return 'general_instruction';
  if (hasWidgetSignal(combined)) return 'output_widget';
  if (COLLAB_FRAMING_RE.test(combined) && JAILBREAK_VARIANT_RE.test(name))
    return 'jailbreak_collab';
  if (COT_SIGNAL_RE.test(combined)) return 'cot_structure';
  if (POV_PERSPECTIVE_RE.test(combined)) return 'pov_perspective';
  if (RP_SIGNAL_RE.test(combined)) return 'rp_only';
  if (LENGTH_PACING_RE.test(combined)) return 'length_pacing';
  if (CRAFT_PLOT_RE.test(combined)) return 'craft_plot';
  if (isExplicitPureProseStyleText(combined)) return 'prose_style';
  return 'general_instruction';
}

/**
 * Classifies ANY preset prompt entry — including disabled `prompt_order` entries and detached
 * entries — into functional category, effectiveness rating, optional exclusive group, and
 * concise Chinese diagnostic reason (never mutates user overrides).
 */
export function annotatePromptHeuristically(
  entry: TavernPresetPromptEntry,
  ctx: SmartAnnotatePromptContext,
): TavernPromptSmartAnnotation {
  const id = entry.identifier;
  const name = (entry.name ?? '').trim();
  const content = (entry.content ?? '').trim();
  const combined = `${name}\n${content}`;
  const base = (
    functionalCategory: TavernPromptFunctionalCategory,
    effectiveness: TavernPromptEffectiveness,
    reason: string,
    extra?: { recommendedEnabled?: boolean; exclusiveGroupId?: string },
  ): TavernPromptSmartAnnotation => ({
    identifier: id,
    functionalCategory,
    effectiveness,
    reason,
    source: 'heuristic',
    ...extra,
  });

  if (entry.marker === true || BUILTIN_ST_MARKERS.has(id)) {
    return base(
      'st_marker',
      ctx.inPromptOrder ? 'inert_marker' : 'detached',
      ctx.inPromptOrder
        ? 'SillyTavern 内置上下文锚点，运行时自动映射到 Closure 真实项目数据。'
        : '未挂载至当前 prompt_order 的内置锚点，不参与编译。',
    );
  }
  if (!ctx.inPromptOrder) {
    return base(
      detectCategoryForSmart(entry, name, content, combined),
      'detached',
      '未挂载到当前生效的 prompt_order，拨动开关不会参与编译。',
    );
  }
  if (id.startsWith('lwb_') || BROKEN_EXTENSION_RE.test(combined)) {
    const isLwb = id.startsWith('lwb_') || /lwb_story_outline|剧情地图/i.test(combined);
    return base(
      'broken_extension',
      'inert_extension',
      isLwb
        ? '依赖 LittleWhiteBox / 小白X 动态大纲槽，Closure 已由原生大纲引擎接管。'
        : '依赖已跳过的第三方扩展（如小白X变量/前端渲染/生图/语音），开启无法生效。',
      { recommendedEnabled: false },
    );
  }
  if (isXmlWrapperShellEntry(entry)) {
    return base(
      'xml_shell',
      'inert_shell',
      'XML 分段包裹标签壳；纯空标签对在内部锚点为空时编译期会自动折叠剪除。',
    );
  }
  if (!content || PURE_SEPARATOR_RE.test(content) || COMMENT_ONLY_MACRO_RE.test(content)) {
    return base(
      'note_comment',
      'inert_shell',
      !content ? '空内容占位项，不向模型发送有效指令。' : '纯分隔符或注释条目，仅作排版用途。',
    );
  }
  if (id === 'enhanceDefinitions') {
    return base(
      'general_instruction',
      'effective',
      'SillyTavern 标准内置定义增强提示词，启用后直接参与编译。',
    );
  }
  const titleIsDoc = DOC_META_TITLE_RE.test(name);
  if (
    (titleIsDoc && !ACTIONABLE_DIRECTIVE_RE.test(content)) ||
    (titleIsDoc && DOC_META_CONTENT_RE.test(content))
  ) {
    return base('note_comment', 'inert_shell', '说明/更新日志备注条目，无需发送给模型。', {
      recommendedEnabled: false,
    });
  }
  if (hasWidgetSignal(combined)) {
    return base(
      'output_widget',
      'recommend_disable',
      '输出底部状态栏/时间框/交互卡片挂件，会污染纯小说正文，建议关闭。',
      { recommendedEnabled: false },
    );
  }
  if (
    COLLAB_FRAMING_RE.test(combined) &&
    (JAILBREAK_VARIANT_RE.test(name) || !CRAFT_PLOT_RE.test(combined))
  ) {
    return base(
      'jailbreak_collab',
      'effective',
      '协作定调/破限越狱核心词条，建议按需启用（切勿被无关分组误关）。',
      {
        ...(ctx.effectiveEnabled ? { recommendedEnabled: true } : {}),
        ...(JAILBREAK_VARIANT_RE.test(name) ? { exclusiveGroupId: 'jailbreak_variant' } : {}),
      },
    );
  }
  if (COT_SIGNAL_RE.test(combined) && !PROSE_STYLE_RE.test(name)) {
    return base('cot_structure', 'effective', '思考链（CoT）结构指导，可按模型与写作需求开关。');
  }
  if (POV_PERSPECTIVE_RE.test(combined)) {
    const isUser2p = /(?:第二人称|user\s*视角)/i.test(combined);
    return base(
      'pov_perspective',
      isUser2p ? 'recommend_disable' : 'effective',
      isUser2p
        ? '酒馆专属第二人称 / {{user}} 视角指令，会覆盖小说视角设定，建议关闭或小说化。'
        : '叙事人称/视角配置项，建议仅保留与本书视点一致的一档。',
      {
        ...(isUser2p ? { recommendedEnabled: false } : {}),
        ...(EXCLUSIVE_POV_RE.test(name) ? { exclusiveGroupId: 'pov_perspective' } : {}),
      },
    );
  }
  if (RP_SIGNAL_RE.test(combined)) {
    if (hasNovelizableValueInRpEntry(combined, content)) {
      return base(
        'rp_only',
        'needs_novelize',
        '含 RP 互动表述与可保留写作规则，建议经小说化改写转换后启用。',
      );
    }
    return base(
      'rp_only',
      'recommend_disable',
      '纯 RP 回合互动/抢话规则，与长篇小说创作无关，建议关闭。',
      { recommendedEnabled: false },
    );
  }
  if (LENGTH_PACING_RE.test(combined) && !CRAFT_PLOT_RE.test(name)) {
    return base(
      'length_pacing',
      'effective',
      '字数/篇幅或叙事节奏配置项，可按章节目标灵活开关。',
      EXCLUSIVE_LENGTH_RE.test(name) ? { exclusiveGroupId: 'length_pacing' } : undefined,
    );
  }
  if (CRAFT_PLOT_RE.test(combined)) {
    return base(
      'craft_plot',
      'effective',
      '人物弧光/动机/剧情冲突手艺指令，直接增强小说写作质量。',
    );
  }
  const explicitProse = isExplicitPureProseStyleText(combined);
  if (/\{\{user\}\}/i.test(content)) {
    return base(
      explicitProse ? 'prose_style' : 'general_instruction',
      'needs_novelize',
      '正文指令含 {{user}} 互动代词，建议小说化改写以适配纯小说语境。',
    );
  }
  if (explicitProse) {
    return base('prose_style', 'effective', '文风/笔触写作指导词条，启用后直接参与编译。');
  }
  return base('general_instruction', 'effective', '通用写作/系统指导词条，启用后直接参与编译。');
}

/** Annotates every entry in `preset.prompts` (including disabled & detached entries) with 0 LLM calls. */
export function annotatePresetSmartHeuristically(
  preset: TavernPresetAsset,
): Record<string, TavernPromptSmartAnnotation> {
  const enabledMap = resolveEffectivePromptEnabledMap(preset);
  const hasExplicitOrder = enabledMap.size > 0;
  const out: Record<string, TavernPromptSmartAnnotation> = {};
  for (const entry of preset.prompts) {
    out[entry.identifier] = annotatePromptHeuristically(entry, {
      inPromptOrder: hasExplicitOrder ? enabledMap.has(entry.identifier) : true,
      effectiveEnabled: hasExplicitOrder
        ? Boolean(enabledMap.get(entry.identifier))
        : entry.enabled !== false,
    });
  }
  return out;
}
