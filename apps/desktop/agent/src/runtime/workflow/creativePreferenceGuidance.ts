import type {
  ArcTimingAxis,
  CharacterDepthAxis,
  CreativePreferences,
  OutlineDepthAxis,
  PostWriteDepthAxis,
  WorldDepthAxis,
} from '@closure/shared-contracts';
import type { ChapterChainPostWriteMode } from '../../nodes/chapter-chain';
import type { PostWriteBudgetPolicy } from '../../nodes/compactChapterChain';

export const OUTLINE_DEPTH_LABEL: Record<OutlineDepthAxis, string> = {
  skeleton: '大纲骨架',
  volume: '大纲分卷',
  chapter: '大纲逐章',
};

export const ARC_TIMING_LABEL: Record<ArcTimingAxis, string> = {
  upfront: '弧写前列',
  as_you_go: '弧边写边列',
};

export const WORLD_DEPTH_LABEL: Record<WorldDepthAxis, string> = {
  shell: '世界空壳后填',
  upfront: '世界先铺',
};

export const CHARACTER_DEPTH_LABEL: Record<CharacterDepthAxis, string> = {
  framework: '人物骨架',
  full: '人物全填',
};

export const POST_WRITE_DEPTH_LABEL: Record<PostWriteDepthAxis, string> = {
  full: '写后全量五轴（锁定）',
  adaptive: '写后智能分档',
};

export interface ChapterChainPostWriteRunOptions {
  /** 可选：写后提取档位（'full_5axis' 默认 | 'compact_budgeted' <=2 LLM 预算档）。 */
  postWriteMode?: ChapterChainPostWriteMode;
  /** 可选：项目偏好写后同步深度（'full' 硬锁定 'full_5axis' | 'adaptive' 默认 full_5axis 且允许显式降档）。 */
  projectPostWriteDepth?: PostWriteDepthAxis;
  /** 可选：写后动态三档预算闸（仅 'compact_budgeted' 生效）。 */
  postWriteBudgetPolicy?: PostWriteBudgetPolicy;
  /** 可选：原生章操作与会诊上下文已绑定后、首个 DAG 节点启动前执行的钩子。 */
  beforeDagStart?: (ctx: {
    artifacts: Record<string, unknown>;
    emitPhase?: (
      phaseLabel: import('../../tool/chainConsultationGuards').PrewriteConsultationPhaseLabel,
    ) => void;
  }) => Promise<void>;
}

export function buildCreativePreferencesNoteLines(
  pipelineStage: {
    preferencesParseFailed?: boolean;
    preferences?: CreativePreferences;
  },
  facts: {
    preferencesSet: boolean;
    coldStart: boolean;
  },
): string[] {
  const lines: string[] = [];
  const postWriteDepth = pipelineStage.preferencesParseFailed
    ? undefined
    : pipelineStage.preferences?.post_write_depth;
  if (pipelineStage.preferencesParseFailed) {
    lines.push(
      '作者工作方式：数据异常，本轮按标准档处理（修复 project.yaml 的 creative_preferences 后恢复）。',
    );
  } else if (facts.preferencesSet && pipelineStage.preferences) {
    const prefs = pipelineStage.preferences;
    const axisTexts: string[] = [];
    if (prefs.outline_depth) axisTexts.push(OUTLINE_DEPTH_LABEL[prefs.outline_depth]);
    if (prefs.arc_timing) axisTexts.push(ARC_TIMING_LABEL[prefs.arc_timing]);
    if (prefs.world_depth) axisTexts.push(WORLD_DEPTH_LABEL[prefs.world_depth]);
    if (prefs.character_depth) axisTexts.push(CHARACTER_DEPTH_LABEL[prefs.character_depth]);
    if (prefs.post_write_depth) axisTexts.push(POST_WRITE_DEPTH_LABEL[prefs.post_write_depth]);
    if (axisTexts.length > 0) {
      lines.push(
        `作者工作方式（作者自己选的）：${axisTexts.join(' · ')}——引导按此节奏，勿催作者未选档位的细度（如作者选了大纲骨架就不催逐章细纲），除非作者本人改选别的档位。`,
      );
    } else {
      lines.push('作者工作方式：已问过，作者没有选具体档位（引导按标准节奏即可，不必再问一遍）。');
    }
  } else if (!facts.preferencesSet && !facts.coldStart) {
    lines.push(
      '作者工作方式：还没问过——找个自然时机（如作者要开始搭大纲前）顺带问一次（问法见「第一问」段），不必马上追问。',
    );
  }
  if (postWriteDepth === 'full') {
    lines.push(
      `写后同步策略（${POST_WRITE_DEPTH_LABEL.full}）：本项目已硬锁定全量五轴写后同步（full_5axis），调用 write_chapter 时保持默认全量五轴、不要降级传 compact_budgeted（即使传入也会被运行时强制锁回 full_5axis）。`,
    );
  } else if (postWriteDepth === 'adaptive') {
    lines.push(
      `写后同步策略（${POST_WRITE_DEPTH_LABEL.adaptive}）：默认仍走全量五轴（full_5axis）；仅当本章确定为纯日常过渡或低状态变动短章（无关键伏笔揭晓、无新阵营或高危认知剧变）时，调用 write_chapter 才可显式传 postWriteMode="compact_budgeted"（15 项落盘目标与完整链 100% 一致）。`,
    );
  }
  return lines;
}
