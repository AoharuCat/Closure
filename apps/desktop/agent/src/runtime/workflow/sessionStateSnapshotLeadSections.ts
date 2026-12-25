import { type SkillCatalog } from '../../skill/catalog';
import type { SettingCoverageGap } from '@closure/shared-contracts';
import { describeMentionSignal } from '@closure/shared-contracts';
import { type SessionState } from '../../types';
import { type MethodologyJudgeCandidate } from '../methodologyRecommendation';
import {
  clampProjectWorkStateSummary,
  renderBgPendingResultsBlock,
  renderInterruptedTasksBlock,
} from './projectWorkStateNote';
import { buildCreativePreferencesNoteLines } from './creativePreferenceGuidance';
import {
  buildColdStartGuidanceBlock,
  isProjectInColdStartPhase,
  resolveWorkingStylePreset,
} from './coldStartRouting';
import type {
  ArcCoverageLeaderInfo,
  BgPendingResultInfo,
  InterruptedTaskLeaderInfo,
  MentionSignalsSegment,
  PipelineStageLeaderInfo,
  SessionMethodologyRecommendation,
  SessionResearchRecommendation,
} from './types/runtimeOptionsAndLeaderTypes';

const METHODOLOGY_PROPOSAL_MAX = 3;

export function appendSessionStateLeadSections(
  lines: string[],
  input: {
    session: SessionState;
    projectWorkStateSummary?: string | null;
    settingCoverage?: readonly SettingCoverageGap[];
    settingCoverageTotal?: number;
    characterCardCount?: number;
    arcCoverage?: ArcCoverageLeaderInfo;
    pipelineStage?: PipelineStageLeaderInfo;
    authorProfile?: { content: string } | null;
    mentionSignals?: MentionSignalsSegment;
    bgPendingResults?: { top: readonly BgPendingResultInfo[]; total: number };
    interruptedTasks?: { top: readonly InterruptedTaskLeaderInfo[]; total: number };
    methodologyProposals?: readonly MethodologyJudgeCandidate[];
    methodologyRecommendation?: SessionMethodologyRecommendation;
    researchRecommendation?: SessionResearchRecommendation;
    hasEffectiveInspiration?: boolean;
    creativePhilosophyHintLine?: string;
    researchCooldownCompact?: boolean;
    skillCatalog?: SkillCatalog;
    chapterCount?: number;
    coldStartGuidanceCompact?: boolean;
  },
): void {
  const {
    session,
    projectWorkStateSummary,
    settingCoverage,
    settingCoverageTotal,
    characterCardCount,
    arcCoverage,
    pipelineStage,
    authorProfile,
    mentionSignals,
    bgPendingResults,
    interruptedTasks,
    methodologyProposals,
    methodologyRecommendation,
    researchRecommendation,
    hasEffectiveInspiration,
    creativePhilosophyHintLine,
    researchCooldownCompact,
    skillCatalog,
    chapterCount,
    coldStartGuidanceCompact,
  } = input;

  if (pipelineStage) {
    const facts = pipelineStage.facts;
    if (facts.coldStart) {
      lines.push(
        `创作旅程现状（纯代码盘点）：这是一个刚起步的项目——作者可能只有一个灵感，什么都还没搭。先接住作者想写什么（见「创作管线」段的「第一问」），不要急着让作者做选择；待作者抛出初步想法后，主动基于线索推演方向辅助思考。`,
      );
    } else {
      const have: string[] = [];
      if (facts.hasInspirationRecorded) have.push('灵感已记');
      if (facts.characterCardCount > 0) have.push(`角色 ${facts.characterCardCount}`);
      if (facts.worldEntryCount > 0) have.push(`世界条目 ${facts.worldEntryCount}`);
      if (facts.hasWorldSetting) have.push('世界设定');
      if (facts.outlinePhaseCount > 0) have.push(`大纲 ${facts.outlinePhaseCount} 卷`);
      if (facts.sceneNodeCount > 0) have.push(`场结构 ${facts.sceneNodeCount}`);
      if (facts.growthCurveCount > 0) have.push(`成长弧 ${facts.growthCurveCount}`);
      if (facts.episodeCount > 0) have.push(`集纲 ${facts.episodeCount} 集`);
      const missing: string[] = [];
      if (!facts.hasInspirationRecorded) missing.push('灵感');
      if (facts.characterCardCount === 0) missing.push('角色卡');
      if (!facts.hasWorldSetting && facts.worldEntryCount === 0) missing.push('世界');
      if (facts.outlinePhaseCount === 0 && facts.sceneNodeCount === 0) missing.push('大纲与场结构');
      else {
        if (facts.sceneNodeCount === 0) missing.push('场结构');
        if (facts.outlinePhaseCount === 0) missing.push('大纲');
      }
      if (facts.episodeCount === 0) missing.push('集纲');
      const haveText = have.length > 0 ? have.join(' · ') : '什么都还没有';
      const missingText = missing.length > 0 ? `还没有的站：${missing.join('、')}。` : '';
      const plannerDispatchHints: string[] = [];
      if (
        facts.characterCardCount === 0 ||
        (!facts.hasWorldSetting && facts.worldEntryCount === 0)
      ) {
        plannerDispatchHints.push(
          '成块建人物班底/世界设定/关系网/成长弧 → dispatch_asset_architect',
        );
      }
      if (facts.outlinePhaseCount === 0 || facts.sceneNodeCount === 0) {
        plannerDispatchHints.push('成块起草总纲/分卷/多线场骨架 → dispatch_story_planner');
      }
      if (facts.episodeCount === 0) {
        plannerDispatchHints.push('成块起草集纲/黄金三章细纲 → dispatch_episode_planner');
      }
      const plannerHintText =
        plannerDispatchHints.length > 0
          ? ` 达成方向共识后请派无头专职规划员写入（${plannerDispatchHints.join('；')}），主会话仅做单条微调。`
          : '';
      const readyText = facts.writeReadyLikely ? '看起来可以开写——写时仍会做逐章检查。' : '';
      lines.push(
        `创作旅程现状（每轮现查项目档案，纯代码计数）：${haveText}。${missingText}${plannerHintText}${readyText}`,
      );
    }
    lines.push(...buildCreativePreferencesNoteLines(pipelineStage, facts));
    const workingStylePreset = pipelineStage.preferencesParseFailed
      ? 'unset'
      : resolveWorkingStylePreset(pipelineStage.preferences);
    const isColdStartPhase = isProjectInColdStartPhase(pipelineStage, { chapterCount });
    if (isColdStartPhase) {
      const coldStartGuidance = buildColdStartGuidanceBlock({
        preset: workingStylePreset,
        pipelineStage,
        catalog: skillCatalog,
        creationMode: session.creationMode === true,
        chapterCount,
        compact: coldStartGuidanceCompact,
      });
      if (coldStartGuidance) lines.push(coldStartGuidance);
    }
    const thoroughColdStartCoordination =
      isColdStartPhase && workingStylePreset === 'thorough'
        ? '（深谋远虑档位协调：当前处于第一幕双轴主动推演阶段，围绕已有线索主动推演具体方向并可随时静默参考 screenwriting-craft 等无问卷戏剧智库；不急于用正式卡片、表单或问卷锁打断共创，大方向定好后再分层保存。）'
        : '';
    if (creativePhilosophyHintLine) lines.push(creativePhilosophyHintLine);
    if (isColdStartPhase && methodologyRecommendation?.kind === 'judged') {
      const rankedTexts = methodologyRecommendation.items.map(
        (item, index) => `${index + 1}.『${item.name}』：${item.reason}`,
      );
      lines.push(
        `方法论推荐（判定）：基于灵感、类型与故事当前状态，当前最值得参考的是——${rankedTexts.join('；')}。若作者本轮意图已与某条 skill 明确匹配，直接调用 \`skill({ name })\` 查阅指引并推进即可，无需先空停一轮等待批准；若作者尚未明确方向，找个自然时机把推荐与理由说给作者听（作者也能在面板的方法论选择区自己挑）。作者也可另选清单中任何一条——推荐是优先不是限制。你有补充视角可以一并说，但不说明理由不推翻推荐。分寸：提议一次就够，作者婉拒过就不再提（回顾对话自行判断）。${thoroughColdStartCoordination}`,
      );
    } else if (
      isColdStartPhase &&
      methodologyRecommendation?.kind === 'degraded' &&
      methodologyProposals &&
      methodologyProposals.length > 0
    ) {
      const prioritizedProposals = [...methodologyProposals].sort((a, b) => {
        const aScreen = a.name === 'screenwriting-craft' ? 0 : 1;
        const bScreen = b.name === 'screenwriting-craft' ? 0 : 1;
        return aScreen - bScreen;
      });
      const suggestionTexts = prioritizedProposals
        .slice(0, METHODOLOGY_PROPOSAL_MAX)
        .map(
          (proposal) =>
            `「${proposal.name}」${proposal.appliesTo ? `（适用：${proposal.appliesTo}）` : ''}`,
        );
      lines.push(
        `方法论提议信号：灵感已记下，当前没有方法论在跑——若作者本轮意图已与某条方法论匹配，直接调用 \`skill({ name })\` 查阅指引即可；若作者尚未明确方向，找个自然时机提议：用一条方法论 skill 把灵感深化成具体设计（可挑：${suggestionTexts.join('、')}；问法见方法论 skill 清单段）。作者也能在面板的方法论选择区自己挑一条启动。分寸：提议一次就够，作者婉拒过就不再提（回顾对话自行判断）。${thoroughColdStartCoordination}`,
      );
    }
    if (researchRecommendation?.kind === 'judged') {
      const kaoguFreshnessNote =
        researchRecommendation.kaoguCoverageAgeMs !== undefined
          ? `（考据覆盖快照 · ${Math.max(1, Math.round(researchRecommendation.kaoguCoverageAgeMs / 60_000))} 分钟前 · 新收藏即时计入）`
          : '';
      if (researchCooldownCompact) {
        const compactItems = researchRecommendation.items.map(
          (item) => `『${item.domain}』${item.point}(${item.covered ? '已覆盖' : '待补'})`,
        );
        lines.push(
          `查证建议（摘要 · 项目已有考据/推演记录）${kaoguFreshnessNote}：${compactItems.join('；')}。如作者需要再点头派 dispatch_researcher（勿单边偏科考据；说「刷新查证推荐」或「更新考据覆盖」可重查）。`,
        );
      } else {
        const suggestionTexts = researchRecommendation.items.map(
          (item, index) =>
            `${index + 1}.『${item.domain}』${item.point}（${item.covered ? '已有考据覆盖' : '还缺考据'}）：${item.reason}`,
        );
        lines.push(
          `查证建议（真实性预检判定）${kaoguFreshnessNote}：当前创作材料涉及以下值得查证的点——${suggestionTexts.join('；')}。找个自然时机呈报；涉外部原典且未摸排时可按 Research 单源规则轻问一次原典全量摸排（deep_inquiry_start，重要条目可 promote_research_cache 转正）；常规深查在作者点头才派研究员（dispatch_researcher），结论经确认后用 save_craft_doc（craft_type='kaogu' 带 sourceUrl）策展。建议是提醒不是门槛——作者不查也可以写。分寸：提议一次就够，作者婉拒过就不再提（回顾对话自行判断）；作者说「刷新查证推荐」或「更新考据覆盖」可立即重查更新。`,
        );
      }
    }
    const priorGenreTagList = pipelineStage.genreTags
      .map((t) => t.replace(/[\r\n\t]/g, ' ').trim())
      .filter((t) => t.length > 0);
    if (pipelineStage.briefParseFailed) {
      lines.push(
        `题材先验：数据异常，本轮不注入类型标签（修复 project.yaml 的 creative_brief 后恢复）。`,
      );
    } else if (priorGenreTagList.length > 0) {
      lines.push(
        `题材先验：本项目类型标签 = [${priorGenreTagList.join('、')}]。提问、候选与方法论建议可优先贴合这些类型的强调面（题材 playbook 可用 search_craft(mode="craft", craftType="题材playbook") 查）；类型是先验不是门禁——信息差等其他路线永不禁。`,
      );
    }
    const effectiveInspiration = hasEffectiveInspiration ?? facts.hasInspirationRecorded;
    if (!pipelineStage.briefParseFailed) {
      if (effectiveInspiration && priorGenreTagList.length === 0) {
        lines.push(
          `题材提议信号：灵感已记下，但项目还没定类型标签——找个自然时机提议作者定一下题材类型（总览页的类型选择器可以直接选，也可以在对话里聊定；先粗定即可，之后随时可改）。分寸：提议一次就够，作者婉拒过或已自己定了就不再提（回顾对话自行判断）。${thoroughColdStartCoordination}`,
        );
      } else if (priorGenreTagList.length > 0 && pipelineStage.commitments.length === 0) {
        lines.push(
          `承诺提议信号：类型标签已定，但还没定核心承诺——找个自然时机提议按 Genre 设定/承诺能力段流程查题材 playbook，给作者提议核心承诺与世界规则（确认后保存）。分寸：提议一次就够，作者婉拒过或已有承诺方向就不再提（回顾对话自行判断）。${thoroughColdStartCoordination}`,
        );
      }
    }
  } else {
    lines.push(`创作旅程现状：暂不可读（项目档案读不出），本轮不提供阶段信息。`);
  }

  if (authorProfile === null) {
    lines.push(`作者档案：暂不可读（档案文件读不出），本轮不注入档案。`);
  } else if (authorProfile && authorProfile.content.trim().length > 0) {
    lines.push(
      `作者档案摘录（跨项目沟通记忆，供你调整解释密度与问法；不得据此推断本项目的创作偏好）：`,
      authorProfile.content,
    );
  }
  lines.push(
    `Genre 设定/承诺能力：当作者要定/改题材承诺时（「帮我定仙侠题材的规矩」「这部小说的核心承诺是什么」），先看状态注记的题材先验行——按项目当前 genre_tags 路由 playbook 检索词（如标签含『悬疑』则拉悬疑 playbook），再用 search_craft({ mode: "craft", craftType: "题材playbook" }) 拉对应题材 playbook 原文，然后提议 commitments（核心承诺 type+content；type 须用与作品语言一致的简短自然语言类别，如「基调与节奏」「结局底线」「情感线」「爽点兑现」「时间线与正史」，禁英文 snake_case 或 *_contract 内部键名如 tone_pacing_contract）+ world_constitution（世界规则种子，impossible list「绝不X」）+ genre_tags（题材标签）。三层权威：作者已选的标签/显式设定是硬约束（服从），craft playbook 原文是半硬参考（落实有判断空间），你的解释/建议是软参考（标「LLM 建议，非用户决定」）。讨论态用 workbench_write_draft 保存候选；明确授权执行后用 genre_contract_update 直接更新范围内字段。`,
  );
  if (settingCoverage && settingCoverage.length > 0) {
    const gapLines = settingCoverage.map((g) => `  · [${g.severity}] ${g.message}`);
    const countLabel =
      settingCoverageTotal !== undefined && settingCoverageTotal > settingCoverage.length
        ? `（此处列前 ${settingCoverage.length} 条 / 共 ${settingCoverageTotal} 条；修了还会浮现剩余的，非新回归）`
        : '';
    lines.push(
      `设定覆盖（scene_graph.assetRefs × asset_cards 交叉检查，纯代码检测）：当前有以下设定覆盖缺口${countLabel}。若与作者本次指令相关，主动在回复里提出（指明缺口 + 提议方向），按「设定深化能力」段流程对话补齐——批量补建多张设定卡/关系网优先派 dispatch_asset_architect，单条微调或修正引用走 asset_cards_update；scene_no_refs（info）= 弱结构信号，补 assetRefs 归 scene_graph_update，不算设定债：`,
      gapLines.join('\n'),
    );
  } else if (settingCoverage && settingCoverage.length === 0) {
    lines.push(
      `设定覆盖（scene_graph.assetRefs × asset_cards 交叉检查，纯代码检测）：已检查过，无已知设定覆盖缺口。`,
    );
  } else if (settingCoverage === undefined) {
    lines.push(
      `设定覆盖（scene_graph.assetRefs × asset_cards 交叉检查）：设定覆盖检查暂不可用（project.yaml 不可读 / scene_graph 或 asset_cards 数据异常），本轮不提供设定缺口信息。`,
    );
  }
  if (
    settingCoverage !== undefined &&
    characterCardCount === 0 &&
    pipelineStage?.facts.coldStart !== true
  ) {
    lines.push(
      `角色卡现状（纯代码盘点）：项目还没有任何角色卡。写手对人物的把握将只能来自大纲与集纲的转述——开写前建议为出场人物建好基础卡（批量建班底优先派 dispatch_asset_architect，单张一句话基础卡可直调 asset_cards_update），这是生成质量的底线，不算「铺设定」。`,
    );
  }

  if (arcCoverage) {
    if (arcCoverage.skippedCurveCount > 0) {
      const readable =
        arcCoverage.totalCurves > 0
          ? `当前只能读出其中 ${arcCoverage.totalCurves} 个角色的成长弧。`
          : '当前一条成长弧都读不出来（不代表项目没有弧设计）。';
      lines.push(
        `弧覆盖（成长弧与集纲的对照检查）：growth_curve 有 ${arcCoverage.skippedCurveCount} 条坏形态数据被忽略（缺 character_id / start_state 等必需结构，需手修 project.yaml）。${readable}` +
          '修复数据前不提供「零弧/缺口」判断，也请勿据此提议重建弧；若作者问起，指向手修 project.yaml。',
      );
    } else {
      const zeroCurveGap = arcCoverage.totalCurves === 0 && arcCoverage.hasCharacterCards;
      const hasProgressionGaps = arcCoverage.gapTotal > 0;
      if (zeroCurveGap || hasProgressionGaps) {
        const bulletLines: string[] = [];
        if (zeroCurveGap) {
          bulletLines.push(
            `  · 项目已有角色卡，但成长弧一条都还没有——角色成长全靠随波逐流，无从设计、无从对照；角色卡落定正是提议建弧的自然时机。`,
          );
        }
        bulletLines.push(...arcCoverage.gapTop.map((g) => `  · ${g.message}`));
        const truncated = arcCoverage.gapTotal > arcCoverage.gapTop.length;
        const countLabel = truncated
          ? `（此处列前 ${arcCoverage.gapTop.length} 条 / 共 ${arcCoverage.gapTotal} 条；补了还会浮现剩余的，非新回归）`
          : '';
        lines.push(
          `弧覆盖（成长弧与集纲的对照检查；集纲＝每一集的规划）：当前有以下缺口${countLabel}。若与作者本次指令相关，主动在回复里提出（指明缺口 + 提议方向），按「角色弧设计能力」段流程与作者对话补齐：`,
        );
        lines.push(bulletLines.join('\n'));
      } else if (arcCoverage.totalCurves > 0) {
        const nameList =
          arcCoverage.characterIds.length > 5
            ? `${arcCoverage.characterIds.slice(0, 5).join('、')} 等 ${arcCoverage.characterIds.length} 位`
            : arcCoverage.characterIds.join('、');
        lines.push(
          `弧覆盖（成长弧与集纲的对照检查）：已检查过，共 ${arcCoverage.totalCurves} 条成长弧（角色：${nameList}），集纲里的角色成长走向引用目前全部有着落。`,
        );
      } else {
        lines.push(
          `弧覆盖（成长弧与集纲的对照检查）：已检查过，0 条成长弧（项目还没有角色卡——先落定角色，成长弧不急）。`,
        );
      }
    }
  } else {
    lines.push(
      `弧覆盖（成长弧与集纲的对照检查）：弧覆盖检查暂不可用（项目数据读不了或形态异常），本轮不提供弧覆盖信息。`,
    );
  }

  if (mentionSignals?.kind === 'info' && mentionSignals.info.total > 0) {
    const all = mentionSignals.info.episodes.flatMap((e) => e.signals);
    const shown = all.slice(0, 8);
    const countLabel =
      all.length > shown.length ? `（此处列前 ${shown.length} 条 / 共 ${all.length} 条）` : '';
    lines.push(
      `出场账对拍信号（近期章节的写手人物表申报与实际落笔对账，纯代码检测）：最近几章发现以下出入${countLabel}。若与作者本次指令相关，主动在回复里提出（指明条目 + 处置方向），由作者决定怎么处理：`,
      shown.map((s) => `  · ${describeMentionSignal(s)}`).join('\n'),
      `处置指向：漏报/软差异 → 提醒即可（该章下次重收自会修正）；计划没写成 → 与作者核对是改计划还是补写；新面孔 → 要不要建卡是创作决定，与作者商量后用 asset_cards_update 建（不自动建）；称呼别名 → 建议用 asset_cards_update 把称呼补进该卡别名（默认修改先呈作者确认，作者点头才生效）。`,
    );
  } else if (mentionSignals?.kind === 'info') {
    lines.push(
      `出场账对拍信号（近期章节的写手人物表申报与实际落笔对账，纯代码检测）：最近几章申报与实际全部对得上（或出场账尚未随写作建立——账随写章逐章生成）。`,
    );
  } else if (mentionSignals?.kind === 'degraded') {
    lines.push(`出场账对拍信号：暂不可用（出场账查询失败或工具未注册），本轮不提供对拍信号。`);
  }
  if (bgPendingResults) lines.push(...renderBgPendingResultsBlock(bgPendingResults));
  if (interruptedTasks?.top.length)
    lines.push(...renderInterruptedTasksBlock(session, interruptedTasks));
  const clampedWorkState = clampProjectWorkStateSummary(projectWorkStateSummary);
  if (clampedWorkState) lines.push(clampedWorkState);
}
