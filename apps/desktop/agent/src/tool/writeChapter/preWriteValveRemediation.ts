import {
  buildCharacterSchoolRemediationQuestion,
  type PreWriteFailedCheck,
  type PreWriteValveResult,
} from '@closure/shared-contracts';

export interface PreWriteAutoRemediationStep {
  checkId: string;
  domain: string;
  summaryZh: string;
  suggestedTools: string[];
  actionInstruction: string;
}

export interface PreWriteAskAuthorOption {
  id: string;
  label: string;
  description: string;
}

export interface PreWriteAskAuthorQuestion {
  checkId: string;
  question: string;
  context: string;
  options: PreWriteAskAuthorOption[];
}

export interface PreWriteValveRemediationPlan {
  autoRemediationSteps: PreWriteAutoRemediationStep[];
  askAuthorQuestions: PreWriteAskAuthorQuestion[];
}

function buildActionInstructionForAutoCheck(check: PreWriteFailedCheck): string {
  switch (check.checkId) {
    case 'foundation.writing_rules_initialized':
      return '调用 configure_writing_style_and_rules 按本书题材与发行尺度初始化默认写作规则，完成后自动重调开写。';
    case 'plot.episode_scenes':
      return '根据当前集实质节拍调用 scene_graph_update 拆排本章场节点（add_scene 须传 id 与 episodeId 绑定本集 ID，并附 title、summary、storyTime、role 与出场 assetRefs；若同时 add_line 须同时传 id 与 name），完成后自动重调 write_chapter。';
    case 'plot.chapter_brief_goal':
      return '根据当前集 core_event / summary / purpose 拟定清晰的 chapterBrief.goal（本章核心目标与落点），直接随 write_chapter({ episodeId, chapterBrief: { goal } }) 参数传入并重调开写（无需寻找独立 write_chapter_brief 工具）。';
    case 'plot.outline_mirror_fresh':
      return '调用 outline_update / episode_outlines_update 同步刷新大纲镜鉴状态，消除 stale 标记后重调开写。';
    case 'entity.scene_dangling_refs':
      return '核对本章场节点 assetRefs 中的悬空引用：调用 asset_cards_update 补建缺失设定卡，或用 scene_graph_update 修正错误引用 ID 后重试。';
    case 'entity.atlas_spatial_anchor':
    case 'entity.atlas_spatial_anchors':
      return '调用 atlas_operation / atlas_edit（bootstrap_workspace 或绑定当前场地点）补齐本章空间锚点后重试。';
    case 'world.system_table_schema':
      return '本书包含系统面板/数值金手指：先调用 world_table_define 定义本书专属系统表结构与初始行，再重调开写。';
    case 'world.prior_chapter_derivations':
    case 'world.prior_chapters_derived_fresh':
      return '调用 materialize_chapter_summary / write_world_events（或触发前序章节重提取）补齐前序已完稿章节的摘要与世界状态提取后重试。';
    default:
      return check.suggestedTools.length > 0
        ? `依次调用 ${check.suggestedTools.join(' / ')} 自动补齐「${check.summaryZh}」，随后重试。`
        : `由 Leader 自动补齐「${check.summaryZh}」后重试。`;
  }
}

function buildStructuredAskAuthorQuestion(check: PreWriteFailedCheck): PreWriteAskAuthorQuestion {
  const baseContext = check.authorQuestionHint ?? check.summaryZh;
  const opt = (id: string, label: string, description: string) => ({ id, label, description });
  const ask = (question: string, options: PreWriteAskAuthorOption[]) => ({
    checkId: check.checkId,
    question,
    context: baseContext,
    options,
  });
  switch (check.checkId) {
    case 'foundation.character_design_school_established':
      return buildCharacterSchoolRemediationQuestion({
        checkId: check.checkId,
        context: baseContext,
        details: check.details,
      });
    case 'foundation.writing_style_established':
      return ask('首章开写前尚未确立本书文风，您希望如何敲定文风基调？', [
        opt(
          'recommend_style_suites',
          '结合题材与大纲推荐 2–3 套标杆流派供我选择（推荐）',
          '从内置标杆流派中挑选最贴合本书的 2–3 套方案，确认后调用 configure_writing_style_and_rules(applyBuiltInSuiteId=...) 保存后再开写。',
        ),
        opt(
          'decon_style_exemplars',
          '上传喜欢的小说去「拆书」提取原文范段学习文风（推荐模仿特定作者）',
          '引导作者导入喜欢的参考小说，走拆书「仅提取文风范段」轻量模式提取 12–20 段标志性原文范段绑定本书深度模仿（仅学文风，与本书剧情无关）。',
        ),
        opt(
          'author_custom_style',
          '我直接口述文风偏好或提供参考样段',
          '根据作者的文风描述或风格卡提炼结果，调用 configure_writing_style_and_rules 确认保存（将 styleConfirmed 置为 true）后开写。',
        ),
      ]);
    case 'foundation.creative_brief_core':
      return ask('正式动笔前，我们需要先敲定本书的核心基础设定，您希望采用哪种方式补齐？', [
        opt(
          'co_create_brief',
          '由你引导我快速敲定核心卖点、题材与基调（推荐）',
          '通过 1–2 轮简短问答补齐核心前提、题材标签与故事基调，保存 creative_brief 后开写。',
        ),
        opt(
          'author_dictate_brief',
          '我直接口述一句话梗概与核心卖点',
          '由作者直接给出故事前提与风格偏好，整理写入 creative_brief。',
        ),
      ]);
    case 'foundation.protagonist_card':
    case 'entity.sa_character_completeness':
      return ask('本章关键人物（主角或 S/A 级核心角色）立体设定尚未齐全，希望如何补建？', [
        opt(
          'launch_character_architect',
          '启用角色建筑师（character-architect）共创核心立体锚点（推荐）',
          '按核心欲望/恐惧、表里反差、声纹口癖与底线锚点快速立住 S/A 级角色卡。',
        ),
        opt(
          'author_custom_character',
          '我直接提供人物核心设定与性格要点',
          '根据作者口述整理并调用 asset_cards_update 保存人物卡。',
        ),
      ]);
    case 'plot.outline_core':
      return ask(
        '总纲尚未明确全书核心冲突（central_conflict）与主线目标（main_goal），请确认方向：',
        [
          opt(
            'propose_three_conflicts',
            '结合现有设定给我 3 套主线冲突与终极目标方案挑选（推荐）',
            '生成差异化的主线矛盾与总目标供选择，确认后更新 outline_v2。',
          ),
          opt(
            'skeleton_quick_anchor',
            '采用骨架大纲模式，只定核心冲突与首章破局目标快速开写',
            '锁定核心矛盾与主线大目标，豁免多分卷细化，直接推进当前集。',
          ),
        ],
      );
    case 'plot.volume_phase_goal':
      return ask('当前总纲缺少分卷阶段目标（phase.goal），您希望先细化分卷还是切换骨架模式？', [
        opt(
          'plan_volume_phases',
          '先规划当前分卷的目标、阻力与卷末高潮（推荐）',
          '补齐 phases[].goal 与阶段冲突，稳固长篇分卷节奏后再动笔。',
        ),
        opt(
          'switch_to_skeleton_outline',
          '切换为骨架大纲模式（skeleton），豁免分卷直接推进单集',
          '保留总纲核心冲突与单集实质节拍要求，跳过多分卷细化检查。',
        ),
      ]);
    case 'plot.current_episode_substantive':
      return ask('当前集仅有标题或空壳占位，尚未确定实质剧情节拍，您希望本章怎么走？', [
        opt(
          'propose_episode_beats',
          '结合上下文拟定 2–3 个本章核心冲突与章末钩子方案供我选（推荐）',
          '围绕主线推进生成可落地的 core_event、爽点/转折与 hook，选定后更新集纲。',
        ),
        opt(
          'author_specify_beat',
          '我直接指定本章要发生的核心事件',
          '按作者给定事件补齐当前集纲 core_event 与场景节点后开写。',
        ),
      ]);
    case 'decisions.open_story_decisions':
      return ask('存在影响本章走向的未决创作分歧（open story_decisions），请先确认方案：', [
        opt(
          'review_and_decide_now',
          '逐条展示未决分歧选项，我现在确认方案（推荐）',
          '调用 story_decisions_update 将已确认方向转为 decided 后进入写作。',
        ),
        opt(
          'drop_obsolete_decisions',
          '这些旧分歧已过时，标记放弃（dropped）后按现行大纲开写',
          '清理不再适用的阻塞分歧并记录原因。',
        ),
      ]);
    case 'decisions.pending_workbench_drafts':
      return ask('工作台尚有针对本集的待确认方案草稿，动笔前请确认如何处置：', [
        opt(
          'apply_pending_draft',
          '采纳并应用该工作台方案草稿后再写本章（推荐）',
          '将待确认草案正式合入项目设定/大纲，确保正文与最新方案一致。',
        ),
        opt(
          'discard_pending_draft',
          '忽略/废弃该草稿，直接按当前已生效设定与大纲开写',
          '将挂起草稿标记为 abandoned，解除写前阻塞。',
        ),
      ]);
    default:
      return ask(`动笔前需请您确认：${check.summaryZh}`, [
        opt(
          'guided_resolution',
          '给我 2–3 个具体候选方案，我选定后补齐开写（推荐）',
          '由 Leader 整理针对性选项并通过 ask_author 确认落地。',
        ),
        opt('manual_input', '我直接口述决定', '按作者直接指示更新对应设定或大纲字段。'),
      ]);
  }
}

function normalizeValveSuggestedTools(tools: readonly string[]): string[] {
  const out: string[] = [];
  for (const tool of tools) {
    const mapped =
      tool === 'write_chapter_brief'
        ? 'write_chapter'
        : tool === 'backfill_world_state'
          ? 'write_world_events'
          : tool;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

export function buildPreWriteValveRemediationPlan(
  valve: PreWriteValveResult,
): PreWriteValveRemediationPlan {
  return {
    autoRemediationSteps: valve.autoRemediableChecks.map((check) => ({
      checkId: check.checkId,
      domain: check.domain,
      summaryZh: check.summaryZh,
      suggestedTools: normalizeValveSuggestedTools(check.suggestedTools),
      actionInstruction: buildActionInstructionForAutoCheck(check),
    })),
    askAuthorQuestions: valve.authorInputChecks.map((check) =>
      buildStructuredAskAuthorQuestion(check),
    ),
  };
}

export function formatPreWriteValveFailureOutput(
  headerPrefix: string,
  valve: PreWriteValveResult,
  plan: PreWriteValveRemediationPlan,
): string {
  const lines: string[] = [`${headerPrefix}——${valve.summaryZh}（路由动作：${valve.nextAction}）`];
  if (plan.autoRemediationSteps.length > 0) {
    lines.push(
      '',
      `【A 轨：Leader 可自动补齐项（auto_remediable_by_leader，共 ${plan.autoRemediationSteps.length} 项——请直接调用工具补齐，无需打扰作者）】`,
    );
    plan.autoRemediationSteps.forEach((step, idx) => {
      const toolsNote =
        step.suggestedTools.length > 0 ? ` [建议工具: ${step.suggestedTools.join(', ')}]` : '';
      lines.push(
        `  ${idx + 1}. (${step.checkId}) ${step.summaryZh}${toolsNote}`,
        `     → 执行动作：${step.actionInstruction}`,
      );
    });
  }
  if (plan.askAuthorQuestions.length > 0) {
    lines.push(
      '',
      `【B 轨：需要你确认的事项（requires_author_input，共 ${plan.askAuthorQuestions.length} 项——请调用 ask_author 提供以下结构化选项，不要擅自代填）】`,
    );
    plan.askAuthorQuestions.forEach((q, idx) => {
      lines.push(`  ${idx + 1}. (${q.checkId}) 问题：${q.question}`, `     背景：${q.context}`);
      for (const opt of q.options) {
        lines.push(`     - [${opt.id}] ${opt.label}：${opt.description}`);
      }
    });
  }
  return lines.join('\n');
}

export function resolvePreWriteChapterNumber(
  gateEpisode: { readonly index?: number } | undefined,
  episodeOutlines: ReadonlyArray<{ readonly id?: string }> | undefined,
  episodeId: string,
): number {
  if (
    typeof gateEpisode?.index === 'number' &&
    Number.isInteger(gateEpisode.index) &&
    gateEpisode.index >= 0
  ) {
    return gateEpisode.index + 1;
  }
  const outlineIdx = episodeOutlines?.findIndex((ep) => ep.id === episodeId) ?? -1;
  if (outlineIdx >= 0) return outlineIdx + 1;
  const match = /(\d+)$/.exec(episodeId.trim());
  if (match) {
    const parsed = Number.parseInt(match[1]!, 10);
    if (Number.isFinite(parsed) && parsed >= 1) return parsed;
  }
  return 1;
}

export const MISSING_SCENE_GUIDANCE =
  '\n建议先调用 scene_graph_update 为本集保存真实分场后再写章；若作者明确要求跳过分场按骨架直接开写，请显式传入 outlineDepth="skeleton" 或 skipReadinessValve=true。';

export function buildPreWriteBlockedToolResult(input: {
  episodeId: string;
  chapterNumber: number;
  output: string;
  readiness?: string;
  valveResult: PreWriteValveResult;
  remediationPlan: PreWriteValveRemediationPlan;
}) {
  return {
    title: `write_chapter: ${input.episodeId}`,
    output: input.output,
    metadata: {
      type: 'prewrite-readiness-blocked',
      episodeId: input.episodeId,
      chapterNumber: input.chapterNumber,
      ...(input.readiness ? { readiness: input.readiness } : {}),
      nextAction: input.valveResult.nextAction,
      readinessValve: {
        ...input.valveResult,
        ...input.remediationPlan,
        chapterNumber: input.chapterNumber,
      },
    },
  };
}
