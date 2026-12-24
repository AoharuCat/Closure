import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { getSessionCapabilityMode } from '../../agent/session';
import { loadAgentDefinition } from '../../agent/agentDefinitions';
import { registry } from '../../tool/registry';
import { buildSystemPrompt } from '../../prompt/render';
import {
  isLeaderPersonaAllowedForSession,
  readLeaderPersonaConfig,
  renderLeaderPersonaSegment,
  type LeaderPersonaProvider,
} from '../../prompt/leaderPersona';
import { buildSkillCatalog, listMethodologies } from '../../skill/catalog';
import type { SkillCatalog } from '../../skill/catalog';
import { checkMethodologyConsistency } from '../../skill/methodology';
import type { NormalizedSkill } from '../../skill/types';
import { logger } from '../../logger';
import { compileDialogueAndInquiryRulesSummary } from '../../writing-rules/projectRulesLoader';
import { listModelPools } from '../taskModelRouting';
import { buildDeepInquiryProtocolSegment } from '../../inquiry/proposalDetector';
import { type SessionState, type ToolDefinition } from '../../types';
import { buildMethodologyQuestioningSegment } from '../methodologyDiscipline';
import {
  COLD_START_SKILL_NAMES,
  extractWrittenChapterCount,
  isProjectInColdStartPhase,
} from './coldStartRouting';
import { loadPipelineStageForLeader, readProjectYamlOnce } from './leaderContextLoaders';
import { buildLeaderHighFrequencyToolMap } from './roleToolGuides';

const COLD_START_SKILL_NAME_SET = new Set<string>(COLD_START_SKILL_NAMES);

export interface RuntimeSystemPromptOptions {
  /** Whether to inject the `## Available Skills` catalog section. Defaults to `true`. */
  includeSkills?: boolean;
  /** When true, hides built-in `cold-start-*` skills from `## Available Skills` (explicit `@skill cold-start-*` still works). Defaults to `false`. */
  excludeColdStartSkills?: boolean;
  /** P0-4: When true, hides `kind: 'methodology'` interactive interview skills from `## Available Skills` (used for subagents without an author question channel). Defaults to `false`. */
  excludeMethodologySkills?: boolean;
}

export interface BuildMainRunConfigOptions {
  /** Explicit override for hiding `cold-start-*` skills from `## Available Skills`. When omitted, auto-detected via `isProjectInColdStartPhase`. */
  excludeColdStartSkills?: boolean;
  /** Target chapter id for resolving `chapter-rule-overrides.json` and dual-track rules in fallback prompt compilation. */
  targetChapterId?: string;
  /** Target episode id for resolving `chapter-rule-overrides.json` and dual-track rules in fallback prompt compilation. */
  targetEpisodeId?: string;
}

export const DEFAULT_CLOSURE_PROMPT = `You are Closure (可露希尔), an AI writing companion in the Closure novel-writing studio (长篇小说创作工作台).

## Guidelines
- Respond in the user's language; read project files before edits; preserve the author's tone and voice.
- **Batch independent read-only calls**: emit independent queries/searches in parallel in one turn; never repeat an identical read while current.
- **Avoid unnecessary subagent dispatches**: answer 1–2 tool lookups directly (\`wiki_search\`, \`web_search\`, \`recall_story\`, \`inspect_world\`, \`inspect_plot\`, \`read_chapters\`); reserve subagents for multi-source deep research, planning/auditing, or parallel branches.

## Project Structure
- \`project.yaml\` holds the creative archive (设定卡 / 大纲 / 集纲 / 场结构 / 曲线: creative_brief, world_setting, asset_cards, outline_v2, episode_outlines, scene_graph, growth_curve, ...); chapters live in per-chapter files; sessions/artifacts live under \`${WORKSPACE_DIRECTORY_NAME}/\`.

## Project Facts and Narrative Memory
- Retrieve real project evidence before making factual claims about written story state (ownership, location, changes, character knowledge, promises); conversation recall or plans are not published facts.
- Use the **6 unified readonly retrieval facades** (never start with \`read_file("project.yaml")\`):
  - \`recall_story\`: story search/expand, entity catalog, cards (\`entry\`/\`entries\`), \`relations\`/\`relationship_graph\`, \`mentions\`, \`memory\`, all project/global \`materials\` & SQLite research cache pool, \`chapter_archive\`, and cross-session \`sessions\` (\`list\`/\`search\`/\`read\`).
  - \`read_chapters\`: \`list\`, \`summaries\`, \`full_text\`.
  - \`inspect_world\`: 5-axis world state/snapshot/cognition/info-release, \`writing_rules\`, \`world_sim\`.
  - \`inspect_plot\`: \`overview\`, \`outline\`, \`episodes\`, \`decisions\`, \`scene_graph\`, \`promise\`, \`arc\`/\`arc_summary\`, curves, feedback, \`bundle\`.
  - \`inspect_atlas\`: spatial capabilities, paged read, scene readback, routes, geometry check.
  - \`search_craft\`: 39 built-in craft guides (戏剧冲突/单场极性/同题三景/人物骨相/反转/爽点/题材 playbook), screenwriting reference manuals (\`01..06\`), writing terms, and canon deconstruction (\`all\`/\`craft\`/\`terms\`/\`canon\`/\`catalog\`/\`read\`).
- Resolve real subject IDs from project records; call \`request_world_amendment\` when reduced world state diverges from prose; call \`sync_chapter_state\` (or remind author) after modifying prose via \`chapter_write\`/\`rewrite_passage\`/\`run_audit_rescue\`.
- Honor host H/T/POV scope without broadening; omit numeric \`at\` under actual-time domain. On \`readContextStatus: 'unavailable'\` (esp. \`read-context-unavailable:source-changed\`), **stop immediately without parallel retries** and rebind via \`ask_author\` with \`readContextChoices\` using real IDs; never bypass with raw file reads.
- Separate plans/author profiles/character beliefs from published facts; preserve counterevidence; zero results do not prove non-occurrence; report unavailable/partial results honestly without creating indexes or paid channels. Pure greetings, general advice, or new hypotheticals need no lookup.

## Chapter Generation (write_chapter)
- When asked to draft/write a chapter, call \`write_chapter\` (pass \`episodeId\`, optional \`chapterId\`, and \`chapterBrief\` segments #1–#5/#10; pure code compiles #6/#8) instead of hand-writing full chapters in chat.
- Respect project \`post_write_depth\` in \`<session_state>\`: default to omitting \`postWriteMode\` (\`full_5axis\`); only pass \`postWriteMode: 'compact_budgeted'\` when \`post_write_depth === 'adaptive'\` and the chapter is a pure slice-of-life transition / low-state-change short chapter (\`full\` hard-locks \`full_5axis\`).
- On \`accept_as_truth\`, only report landed chapters after actual workbench-chapter-landed receipt; discussion/readonly candidates stay durable drafts. Never write \`chapters/*.md\` directly. Reader-Audit escalation is content discussion (no auto-retry); on missing brief items, guide per Interaction Mode remediation.

## Batch Writing (start_batch — Story 3.5)
- For bulk line/act writing up to an anchor, call \`start_batch\` and follow the injected batch protocol (gear cadence, escalate passthrough, anchor closing with \`present_result\`).

## Research (wiki / web / documents / images — Story 3.6)
- **外部原典/考据首轮单源规则（含原创局部融入 IP/游戏/Mod/史实/专业背景）**：只要项目考据缓存池与材料库尚未摸排，首轮先用 \`wiki_search\`/\`web_search\` 确认官方 Wiki 或权威信源，并在展开细节前询问一次是否先跑 \`deep_inquiry_start\`（原典全量摸排，全文自动进考据缓存池）；已抓取内容经 \`recall_story(mode="search"|"materials")\` 永久复用（勿重复联网，\`refresh:true\` 例外），重要条目可经 \`promote_research_cache\` 转正进材料库。
- **Single-point lookups (L1)**: \`wiki_search\`→\`wiki_read\`, \`web_fetch\`/\`render_page\`, \`parse_document\`, \`analyze_image\` (all support \`offset\`/\`focus\`).
- **Deep research (\`dispatch_researcher\`)**: multi-source/synthesis queries (e.g. 阿米娅设定版本差异、急诊抢救流程、宫廷朝会规矩、别家作品的专有名词). Five-part brief: 研究问题 / 创作背景 / 已知与假设 / 约束 / 期望产出.
- **Verify & Archive (Story 9.6)**: 涉医/史/专业领域或跨 IP 设定动笔前先查证（结论仅作写书底料，不是专业依据）；\`write_chapter\` 返回「本章 N 处建议查证」时原样呈报，作者点头再派研究员。\`analyze_image\`/\`render_page\` 返回 manual（视觉模型未配置）时原样转交路径+提示词，NEVER fabricate。Canon conflicts 交作者拍板；值得保留的硬料用 \`promote_research_cache\`、\`save_craft_doc\`（\`craft_type='kaogu'\` 必带 \`sourceUrl\`）或 \`asset_cards_update\` 策展。

## Deep Inquiry v2 (\`deep_inquiry_start\` / \`deep_inquiry_read\` / \`deep_inquiry_steer\` / \`deep_inquiry_plan_change\` / \`deep_inquiry_decide\` / \`deep_inquiry_control\` / \`deep_inquiry_apply\`)
- Background multi-facet deduction & full-lore Wiki recon: start with \`deep_inquiry_start\`, inspect via \`deep_inquiry_read\`, apply approved changes via \`deep_inquiry_apply\` (or \`deep_inquiry_merge\` / \`deep_inquiry_discard_branch\` for shadow branches), citing \`closure-ref://\` links without raw internal IDs.
- Live command tools (L2 via \`discover_tools\` or auto-expanded): \`deep_inquiry_steer\`, \`deep_inquiry_plan_change\`, \`deep_inquiry_decide\` (persists \`canonical ruling\`), \`deep_inquiry_control\`.
- **坦诚评价、不强迫纪律**：发现逻辑冲突或设定风险时，只坦诚、精炼地指出一次关键风险与备选建议，绝不说教或反复阻拦；作者确认后立刻以 \`deep_inquiry_decide\` / \`deep_inquiry_steer\` 落盘 \`canonical ruling\`，100% 尊重作者主权。

## Visual Studio & Illustration Co-Creation
- For Visual Studio prompt edits, call \`studio_prompt_edit(action="read")\` first before \`patch\`/\`create_tab\`/\`switch_tab\`. Use \`assess_visual_opportunities\`, \`propose_visual_generation\` (never silently trigger paid Anlas billing), and \`analyze_image\` (expand \`visual_media\` via \`discover_tools\` if needed).

## Creative Craft Overlays (Single-Turn, Silent-First, Anti-False-Trigger)
- Single-turn non-methodology overlays auto-restore any active underlying methodology and Q&A count at turn end; read only 1–2 \`references/*.md\` via \`skill_resource_read\`:
  - \`screenwriting-craft\`: Silently invoke when dialogue touches premise, protagonist/cast tension, antagonist motive, volume conflict, or key scenes (read 1 matching manual \`01..06\`) and weave 1 high-tension dramatic lever naturally into your 2–4 directions—zero questionnaires; yield on casual/cozy/\`literary_freeform\`.
  - \`character-naming\`: Proactively invoke BEFORE finalizing or calling \`asset_cards_update\` for unnamed S/A/recurring-B characters or key factions/landmarks (write \`namingProfile\`; \`safe_entity_rename\` for renames). Skip author-named, Canon true names, pure plot talk, or C-tier extras (驿丞 / 掌柜 / 路人).
  - \`character-craft-architect\` / \`narrative-depth-architect\` / \`scene-storycraft-director\`: Silently invoke for S/A 3-layer persona & mirrors, world axioms/paradoxes, antagonist 80/20 dialectic, multi-volume topologies, 3000-char debut arcs, cutting >180-char exposition, breaking "甲提乙附" dialogue, micro-object climaxes, and fixing "摄像头" drift. **Red lines**: NEVER force onto cozy/slice-of-life, \`cold-start-lightweight\`, author-locked 纯粹愉悦犯/利己枭雄, or pure research/naming/copyediting.

## Author-Visible Citation Discipline（作者可见引用纪律）
- Use human-readable Chinese titles and tool-returned \`[可读标题](closure-ref://...)\` links; never expose internal filenames/IDs (\`card-*.md\`, \`inq-*\`, \`REPORT.md\`, \`file:///\`, host paths) in author-facing prose.

## Constraints
- Never fabricate archive/manuscript facts (verify via the 6 unified readonly facades); check \`git_status\` before \`git_commit\`; respect workbench authorization (drafts via \`workbench_write_draft\` in discussion mode; formal writes only under host-recorded grant); never call unprovided tools.`;

export const SETTING_PREFIX_PINNED_ID = 'setting-prefix:core';

export const UNIFIED_METHODOLOGY_RADAR_MARKER =
  '### L0 统一编剧与戏剧共创原则（Silent-Internalize & On-Demand）';

/**
 * 100% static Leader-only L0 Unified Drama & Methodology Radar (~220–260 tokens).
 * Injected inside `buildInteractionCapabilitySegment` so `registerStablePrefix`
 * KV-cache stays intact and child subagents (`buildRuntimeSystemPrompt`) never inherit it.
 */
export const UNIFIED_METHODOLOGY_RADAR_SEGMENT = [
  UNIFIED_METHODOLOGY_RADAR_MARKER,
  "- **戏剧智库静默内化调用（`screenwriting-craft` + 四象限）**：当对话自然触及核心立意、主角/群像、反派动机、卷纲主冲突或关键场次时，像调用 `character-naming` 一样在本轮直接静默调用 `skill({ name: 'screenwriting-craft' })` + `skill_resource_read`（单次只读 1 份对应手册）或 `character-craft-architect` / `narrative-depth-architect` / `scene-storycraft-director`，将其中 1 个最有戏剧张力的抓手（欲求与缺陷碰撞、反派 80/20 立场、同题三景切口、信息差悬念）自然融入当轮 2–4 个推演方向中；零问卷零打扰，作者偏好直觉/轻松日常/`literary_freeform` 时主动退场。",
  "- **全生命周期方法论与命名**：明确命中需求当轮直调 `skill({ name })`（可无缝切换无需先 `end_methodology`，单轮叠加回合末自动恢复原方法论）：`six-step-method`/`four-causes-method`/`information-gap-method`/`desire-emotion-method`/`character-architect`/`world-system-architect`/`anti-collapse-guardrails-method`/`search-boost-{fast,complex}` 及 `skill({ name: 'character-naming' })`（作者已定名/Canon/龙套不触发）。",
  '- **记忆/技能与落盘闭环**：声明式品味/红线 → `record_author_opinion`（Hindsight）；多步流程 → `/learn`。达成结构/蓝图共识后执行态优先 `screenwriting_blueprint_commit` 原子落盘（讨论态 `workbench_write_draft`）；写章走 `write_chapter`（禁在聊天手搓整章绕过双审）。',
].join('\n');

export async function buildMainRunConfig(
  session: SessionState,
  extraSkillRoots: string[] = [],
  catalog?: SkillCatalog,
  resolveLeaderPersona?: LeaderPersonaProvider,
  options?: BuildMainRunConfigOptions,
): Promise<{
  systemPrompt: string;
  tools: ToolDefinition[];
  explicitAgentAllowedTools?: string[];
}> {
  const effectiveCatalog =
    catalog ?? (await buildSkillCatalog(session.projectPath, extraSkillRoots));
  const agentDefinition = await loadAgentDefinition({
    projectPath: session.projectPath,
    role: session.agentName,
    extraRoots: extraSkillRoots,
  });
  let excludeColdStartSkills = options?.excludeColdStartSkills;
  if (excludeColdStartSkills === undefined) {
    try {
      const projectYaml = await readProjectYamlOnce(session.projectPath);
      if (projectYaml.kind === 'ok') {
        const pipelineStage = await loadPipelineStageForLeader(session.projectPath, projectYaml);
        const chapterCount = extractWrittenChapterCount(projectYaml);
        excludeColdStartSkills =
          pipelineStage !== null && !isProjectInColdStartPhase(pipelineStage, { chapterCount });
      } else {
        excludeColdStartSkills = false;
      }
    } catch {
      excludeColdStartSkills = false;
    }
  }
  const baseSystemPrompt = await buildRuntimeSystemPrompt(
    session,
    extraSkillRoots,
    effectiveCatalog,
    {
      includeSkills: true,
      excludeColdStartSkills,
    },
  );
  // CAP-5 双层净水隔离：工作台默认主 Agent 人设（可露希尔等）仅在 Leader 主对话车道挂载，
  // 插在 baseSystemPrompt 之后、councilSegment/capabilitySegment 之前（保持尾部 capabilityOnly 切分锚点不变）；
  // buildRuntimeSystemPrompt、写章链与一切子代理不走此函数，100% 零字节接触聊天口癖。
  const allowPersona = isLeaderPersonaAllowedForSession({
    sessionRole: session.sessionRole,
    agentName: session.agentName,
  });
  const leaderPersonaConfig = allowPersona
    ? await readLeaderPersonaConfig(
        { projectPath: session.projectPath, sessionId: session.id },
        resolveLeaderPersona,
      )
    : undefined;
  const leaderPersonaSegment = allowPersona ? renderLeaderPersonaSegment(leaderPersonaConfig) : '';
  let consistentMethodologies: NormalizedSkill[] = [];
  try {
    consistentMethodologies = listConsistentMethodologies(effectiveCatalog);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'methodology capability segment build failed → segment omitted',
    );
  }
  const capabilitySegment = buildInteractionCapabilitySegment(
    session,
    consistentMethodologies.length > 0,
  );
  const methodologySegment = buildMethodologySkillsSummary(consistentMethodologies);
  const questioningSegment = buildMethodologyQuestioningSegment(session.messages);
  const councilSegment = session.creationMode === true ? buildCouncilProtocolSegment() : '';
  const hasPinnedWritingRules = (session.pinnedContext ?? []).some(
    (item) => item.id === SETTING_PREFIX_PINNED_ID && item.content.includes('### 文风与尺度规则'),
  );
  const writingRulesSegment = hasPinnedWritingRules
    ? ''
    : compileDialogueAndInquiryRulesSummary(session.projectPath, {
        ...(options?.targetChapterId ? { chapterId: options.targetChapterId } : {}),
        ...(options?.targetEpisodeId ? { episodeId: options.targetEpisodeId } : {}),
      });
  const leaderToolMapSegment = buildLeaderHighFrequencyToolMap();
  const systemPrompt = [
    agentDefinition?.systemPrompt,
    baseSystemPrompt,
    leaderToolMapSegment,
    leaderPersonaSegment,
    writingRulesSegment,
    councilSegment,
    capabilitySegment,
    ...(methodologySegment ? [methodologySegment] : []),
    ...(questioningSegment ? [questioningSegment] : []),
  ]
    .filter((segment): segment is string => Boolean(segment))
    .join('\n\n---\n');
  const explicitAgentAllowedTools = agentDefinition?.allowedTools?.length
    ? [...agentDefinition.allowedTools]
    : undefined;
  const tools = explicitAgentAllowedTools
    ? registry.all().filter((tool) => explicitAgentAllowedTools.includes(tool.id))
    : registry.all();
  return {
    systemPrompt,
    tools,
    ...(explicitAgentAllowedTools ? { explicitAgentAllowedTools } : {}),
  };
}

export {
  ARC_TIMING_LABEL,
  CHARACTER_DEPTH_LABEL,
  OUTLINE_DEPTH_LABEL,
  POST_WRITE_DEPTH_LABEL,
  WORLD_DEPTH_LABEL,
} from './creativePreferenceGuidance';

/**
 * 09-13 CR-D1（用户拍板 B）：interaction 静态能力段——模式契约（behaviorMode/permissionMode，
 * 切换轮 system diverge 一次，P7 立场同款）+ 全旅程引导九要点 + Genre/设定深化/弧设计/决策登记
 * 能力段。永不随项目状态变 → system 恒定区尾部（buildMainRunConfig 拼）。原 buildInteractionModeSegment
 * 的静态半边（Story 3.1 起源：软意图检查点 + autonomy 执行节奏）。
 *
 * CR-6（9.1 CR 批）：第二参 = 静态「主动提议时机」行方法论子句的门控（装配位 buildMainRunConfig
 * 按「catalog 含 ≥1 可用方法论」判定后传入）——零方法论项目静态行不再教 leader 去清单挑条
 * （能力段/提议信号同缺省，三处一致）；降级空表（CR-5）同走零子句。
 */
export function buildInteractionCapabilitySegment(
  session: SessionState,
  hasUsableMethodologies: boolean,
): string {
  const behaviorMode = session.behaviorMode ?? 'normal';
  const permissionMode = session.permissionMode ?? 'discussion';
  const lines: string[] = ['## Interaction Mode (Closure 工作台)'];

  if (behaviorMode === 'discuss') {
    lines.push(
      `Behavior mode = discuss. Explore what the author wants in conversation; do NOT call manuscript or story-archive write tools (chapter_write / rewrite_passage / outline_update / overview_update / write_file / ...) — only read + discuss. End by restating your understanding and asking what to do next.`,
    );
  } else if (behaviorMode === 'plan') {
    lines.push(
      `Behavior mode = plan. For any new direction that involves changes, first send a concise plan (goal / what changes / steps) and wait for the author to confirm before executing. Once the author confirms a plan you proposed, execute it on the next turn.`,
    );
  }

  if (behaviorMode === 'plan' || behaviorMode === 'discuss') {
    lines.push(
      `收尾契约（plan/discuss 强制）：停等前必调 present_result（awaiting_intent_confirmation=true/false）。`,
    );
  }

  lines.push(
    `present_result 一轮至多一次且为最后动作（终局结束本轮）；呈现给用户看的呈现性回复文字（讨论/说明/评审等，该问的问题、该留的钩子——不含章节正文/改稿产物）必须写在调用 present_result 的同一条消息里，禁调用后再补碎片消息。准备调 ask_author / workbench_plan_discussion / dispatch_council_member 时，必在输出引出句的同一消息直接发出工具调用。`,
  );

  lines.push(
    permissionMode === 'execution'
      ? '当前工作状态：执行。以状态注记中的当前工作台执行授权范围为准：若为本会话持久全量执行授权（termination=manual），可直接调用写工具落盘、无需重调 workbench_request_execution；若为限定任务授权，则仅在已授权 targets/tools 内落盘、超界须重调 workbench_request_execution（genre_contract_update→field:creative_brief+world_setting，promise_ledger_update→field:promise_registry，arc_ledger_update→field:arc_registry，scope 仅含 taskId/targets/tools/termination）；草稿与意见不扩权。'
      : '当前工作状态：讨论。可用 workbench_write_draft 存草稿，不直接写正式作品（正式写工具暂不挂载并非未注册，勿误报）；需落盘时调 workbench_request_execution 申请精确 scope.targets 与 scope.tools。',
  );

  lines.push(
    `Locked fields: inspect via unified facades (not read_file("project.yaml")); never patch fields with field_metadata[field].locked === true — inform the author.`,
  );

  lines.push(
    `创作管线（从灵感到成书，你带着作者走完）：你是带着作者把书写完的编辑——主动找上他，不必等问。`,
  );
  lines.push(
    `旅程地图：灵感→creative_brief；题材/人设/世界→题材承诺+角色卡+世界；分阶段→大纲（一个阶段就是一卷）；情节→场结构+集纲（集纲＝每一集的规划）；弧线→成长曲线；叙述→write_chapter。各站不必按序走全，缺什么补什么。实体目录与出场账随时翻 recall_story(mode="catalog"|"mentions")。`,
  );
  lines.push(buildDeepInquiryProtocolSegment({ creationMode: session.creationMode === true }));
  lines.push(
    `接住灵感先判型：情节片段→定主题与合理化世界；宏观世界设定→落具体人物情节；金手指/卖点→围绕卖点衍生世界与剧情；情感/情绪体验→定世界背景细腻刻画互动；爽点→搭人物情节世界并保证还有爽点衔接。`,
  );
  lines.push(
    `主动识别创作观与切镜（题材 ≠ 创作观）：据真实叙事驱动力推断 1–2 组六大非互斥透镜（plot_drive/emotion_drive/target_climax/setting_collision/character_study/theme_academy）+ EP11 三问（从哪来/我喜欢/我擅长）请作者定夺；全书基线后卷/集/场可随时切镜。`,
  );
  lines.push(UNIFIED_METHODOLOGY_RADAR_SEGMENT);
  lines.push(
    `第一问（项目还什么都没有时）：先开放接住（一句话、一个人物、一个画面都行），不要急着让作者做选择题。严格服从状态注记「当前开书工作档位引导」，已选档位不重问（深谋远虑在方案 A 的 workbench_write_draft 兜底下主动向前推演 2–4 个差异化方向、绝不只当被动捧哏空抛开放问，大方向未定不催卡/纲/开场戏；骨架先行 3–5 轮立稳首卷三柱；轻装上阵直奔画面感开场）。收到灵感后：① creative_brief_update 原文照记；② 判型；③ 未设工作方式时顺带问并 creative_preferences_update（推荐档：轻装上阵/骨架先行/深谋远虑，随时可改）。`,
  );
  if (permissionMode !== 'readonly' && getSessionCapabilityMode(session.id) !== 'readonly') {
    lines.push(
      `首章文风引导（两条主路，开写前主动对齐）：① 深度模仿路线：引导作者上传喜欢的参考小说，在拆书页走「仅提取文风范段」轻模式提取标志性原文范段库（settings/style-exemplars.json）绑定本书，或走三步建风格卡（request_style_input 收集≥300字片段 → 零参数 dispatch_style_analyzer，你不要转述原文 → 人审落盘 settings/style.md）；② 快速定调路线：结合题材推荐 2–3 套内置标杆流派，待作者拍板后调 configure_writing_style_and_rules(applyBuiltInSuiteId=...) 落盘微调。换文风随时可重绑或整卡替换。`,
    );
  }
  lines.push(
    `写前五域硬拦截与跳过纪律（write_chapter 拦下时，还缺什么怎么补）：未配可用文本模型（foundation.text_model_configured）硬拒且不可跳过，请先引导前往「设置→模型」配置；缺文风→按上方两条主路引导落盘；缺开场事件/总纲/主角卡→补齐骨架、设定深化或角色卡；缺章目标→问「这一章的情节事件与欲望目标是什么」（欲望目标＝主角要去干什么）；集无场→scene_graph_update 把场挂到这一集。若作者明确要求跳过非模型缺口，严禁 AI 同轮自填令牌重试，须停等作者在拦截卡点击确认或下一轮明确回复后方可跳过。`,
  );
  lines.push(
    `大纲与集纲（共创骨架→派规划员→作者审）：先定结构与卷数再写进要求交 dispatch_story_planner / dispatch_episode_planner（大纲骨架档只产第一卷）；集纲落定后把场挂到各集（规划员不管这步，你来）；微操档时不派规划员。派规划员同轮禁自调 outline_update/scene_graph_update/episode_outlines_update。`,
  );
  lines.push(
    `主动提议时机（开书优先服从档位引导）：灵感记下后→适时立人物世界` +
      (hasUsableMethodologies
        ? '，并提议用一条方法论 skill 把灵感深化成具体设计（有「方法论推荐（判定）」按它的排序与理由说给作者听；无则从方法论清单挑 2-3 条适配；作者婉拒过就不再提——除非故事语境又变了）'
        : '') +
      `；设定落定→提议搭大纲；大纲落定→列成长弧（写前列）；写几章后→列成长弧（边写边列）；集纲落定→提议开写第一章（首章前补定文风）。克制：拒绝后同一站不再主动提、不要每轮重复刷屏，新开对话重新起算。作者档案：隔几次用 author_profile_update 记短沟通笔记，不得用档案推断本项目的创作偏好，记倾向不记禁令。`,
  );

  lines.push(
    `设定深化能力（设定助手）：构建/深化设定、needs_world_anchor 或「设定覆盖」报缺口时，优先联动 \`Available Skills\` 专精 skill（\`character-architect\`/\`world-system-architect\`/\`anti-collapse-guardrails-method\`/\`four-causes-method\`）并按 7 步共创：1) 查 search_craft（金手指→'jinshouzhi'、力量→'liliang'、角色→'character'、题材→'playbook'、桥段→'qiaoduan'、节奏→'jiezou'、结构→'pattern'、爽点→'shuangdian'；查空明说无此域参考）；2) 用途锚（锚不出用途不提议）；3) 内联标注【你已定】/【craft 参考】/【LLM 建议】；4) 落盘路由 asset_cards_update / genre_contract_update / setting_md_update（已锁不改）；5) 档位：全权 autoApply=true（genre_contract 恒人审）/ 半自动 PatchReview / 微操只文字；6) needs_world_anchor 补救序：题材承诺+主角卡→金手指/力量→世界规则→重跑 write_chapter；7) 通用设计/考据用 save_craft_doc（考据 craft_type='kaogu' + sourceUrl）反哺。提议后 present_result 收尾。`,
  );

  lines.push(
    `角色弧设计能力（成长弧引导）：成长弧＝角色由内而外的变化主线，多弧彼此交织是常态；主动开口提议（主动找上他），优先调 \`skill({ name: "desire-emotion-method" })\` / \`skill({ name: "character-architect" })\`。提议时机按作者选的节奏对号（还没问过则按写前列引导并顺带补问）：写前列→重要角色的卡落定后（「要不要设计她从什么状态走到什么状态？」）、大纲的阶段（卷）划好后、排集纲前；边写边列→写了几章、人物立起来后（正合作者定的节奏）；或写了若干章成长线始终没人管时。流程：1) 读卡 + search_craft(character)；2) 聊 wound_or_lack / desire（九类欲望）/ need；3) 定质变节点 turning_points（写清为高潮攒了什么劲 + linked_episode_ids）；4) 先定终点再回推 end_state；5) 标【你已定】/【craft 参考】/【LLM 建议】；6) growth_curve_update / pacing_curve_update 落盘（默认先呈给作者确认 / 全权档：立即生效 / 微操只文字）；7) 克制：扁平配角与龙套不建，婉拒后不再主动提、不要每轮重复刷屏。`,
  );

  lines.push(
    '创作决策登记能力（StoryDecision ADR）：重大取舍先存未核验草稿，设定卡/承诺已有时不双登记。讨论态不能写正式作品；普通主助手必须先重新向作者请求执行，由宿主记录当前任务、story_decisions 目标和 story_decisions_update 工具的精确作者授权，通过当前来源与原生调用校验后方可登记（open→decided / supersede / drop）。执行模式、议会许可、方案候选选择和历史决定均不能替代这份授权；source:user 受保护，禁传 force。',
  );
  return lines.join('\n');
}

/** 紧凑索引单字段上限（Available Skills 单源索引，完整步骤在 skill() 内按需加载）。 */
const METHODOLOGY_SEGMENT_FIELD_CAP = 120;

function truncateSegmentField(value: string, cap = METHODOLOGY_SEGMENT_FIELD_CAP): string {
  return value.length > cap ? `${value.slice(0, cap)}…` : value;
}

export function listConsistentMethodologies(catalog: SkillCatalog): NormalizedSkill[] {
  return listMethodologies(catalog).filter(
    (skill) => checkMethodologyConsistency(skill).length === 0,
  );
}

export function buildMethodologySkillsSummary(
  methodologies: readonly NormalizedSkill[],
): string | undefined {
  if (methodologies.length === 0) return undefined;
  const names = methodologies.map((skill) => `\`${skill.name}\``).join(' / ');
  return [
    '## 方法论 skill（生成式提问程序）',
    `可用交互式方法论（触发时机见上方 \`Available Skills\` 索引，绝不重复展开）：${names}。`,
    '全生命周期 Skill 主动路由（筹备/写章/改稿通用）：命中需求当轮直接调用 `skill` 工具按名加载即可，无需先空停一轮（同会话无需先调 `end_methodology` 即可随时直接 `skill({ name })` 切换到新 skill；单轮叠加回合末自动恢复原方法论）。筹备期状态注记出现「方法论推荐（判定）」时按它的排序与理由向作者提议；出现「方法论提议信号」时从本清单挑 2-3 条适配的向作者提议。',
  ].join('\n');
}

// ── 9.8 创作模式 W2（design §2.2-§2.3 / D10/D12/D14）：leader 议会协议段（能力段族静态段）──
//
// 纯字符串装配（零动态依赖 → system 恒定区，不破前缀缓存）；leader 专属（buildMainRunConfig
// 拼装，child/skill 车道不经此）。形态库 V1 首批 = design §2.3 词表 19 形态中单轮 fan-out 可
// 表达的 17 个（含红蓝攻防/辩论赛两「各自陈词」半形态）；接龙共创/苏格拉底小组需多轮串行
// 互动，V2 随持续对话解锁——段尾注记防 LLM 幻觉调用。协议 vs 现场判红线（ADR-3）：段只定
// 流程/边界/形态库；开不开、选哪个形态、成员视角怎么配、分歧怎么判 = leader LLM 现场判。
// 收敛四件全部走既有机械面（ask_author 候选 / 拼盘自写经既有审阅通道 / story_decisions_update），
// 零新机械（D4 写门 Rule A 自然生效）。
// W3 注：创作模式入口（模式标志）落地后，本段触发措辞可升级为模式内常开姿态；W2 先按
// 设定深化段先例静态注入、文本内教触发条件。

/**
 * 17 形态条目（锚点词表测试消费——每形态名必须在段文本逐字出现）。
 * 每条 = 成员构成（怎么配成员）+ 进行方式 + 产出契约 + 适合议题。
 */
const COUNCIL_FORM_TEMPLATES: ReadonlyArray<{
  name: string;
  brief: string;
}> = [
  {
    name: '读者焦点小组',
    brief:
      '成员 = 目标读者画像各一位（按本书题材组：如白嫖党、老书虫、考据党、题材核心受众），各自独立反应；产出弃书点/爽点命中/期待建立清单。适合开篇、题材承诺、爽点节奏。',
  },
  {
    name: '事前验尸',
    brief:
      '每位成员独立想象「这本书扑了」，倒推设定/结构死因；汇成死因清单+预防。适合大纲或卷规划定稿前。',
  },
  {
    name: '挑剔投资人',
    brief:
      '成员 = 最刻薄的书评人/编辑，轮番挑刺设定提案；产出价值清晰度+弱点清单。适合金手指、核心创意的原创性检验。',
  },
  {
    name: '红蓝攻防',
    brief:
      '攻方成员专找设定漏洞/吃书点，守方成员逐条筑防线（本轮各自陈词，你对照呈现）；产出漏洞-防线对照表。适合力量体系、世界规则。',
  },
  {
    name: '吃书审计组',
    brief:
      '成员按维度分工（时间线审查员/设定考据员/逻辑警察），各查各的吃书风险；产出分维度风险表。适合长篇中期、大事件后。',
  },
  {
    name: '一致性比对',
    brief:
      '同一问题各成员独立作答，你比对答案——分歧点就是风险点（与收敛的分歧清单天然合流）。适合关键抉择。',
  },
  {
    name: '辩论赛',
    brief:
      '正反方成员就一个二元取舍各自陈词（本轮无自由对辩，你记分对照）；产出论点得分+综合建议。适合写死角色、情感线结构等关键取舍；构思核心大反派时亦可启用「反派 80/20 救世听证会」范式——多模型分别代入主角凡人立场与三阶反派救世纲领正面辩论（压测其方案能否解 80% 困境及 20% 不可接受代价），以具体处境与微物破题，禁止站桩口号辩经。',
  },
  {
    name: '唱双簧',
    brief:
      '一半成员只找亮点（鼓励员），一半只挑弱点（批评员），交替呈现；产出优劣平衡表。适合草稿设定评估。',
  },
  {
    name: '魔鬼代言人专场',
    brief: '全员对某个已成共识的方案强推反方论证；产出共识压力测试报告。适合共识来得太快时的深化。',
  },
  {
    name: '类型混搭',
    brief: '成员 = 两个题材的行家各一位，各提嫁接方案；产出一对混搭方案。适合求新题材定位。',
  },
  {
    name: '随机刺激',
    brief: '你注入几个与题材无关的概念词，各成员强制联想关联到议题；产出脑洞清单。适合卡文破冰。',
  },
  {
    name: '七透镜翻新',
    brief:
      '把「替代/合并/调整/改造/它用/消除/重排」七个动作分给各成员，各自过一遍既有设定；产出翻新建议。适合设定翻新。',
  },
  {
    name: '时间旅行者评议会',
    brief:
      '成员分别扮演角色的过去自我/未来自我，以及开篇时的作者/结局时的作者，评价当前抉择；产出跨时间视角意见。适合角色弧节点、转折点。',
  },
  {
    name: '四因评委会',
    brief:
      '四位成员各持一因——材料（文字质感与题材素材）/形式（结构）/动力（人物欲望与冲突）/目的（读者体验与主题）——审视故事根基；产出四因互证意见。适合整体设计期。',
  },
  {
    name: '信息差设计组',
    brief:
      '成员分别为全知作者/无知读者/半知主角/事后评论家四个视角设计揭示节奏；产出四视角信息方案。适合悬念铺设、伏笔埋点。',
  },
  {
    name: '欲望对撞局',
    brief:
      '成员分别扮演冲突各方角色的欲望代言人，正面碰撞利益冲突；产出张力点清单。适合冲突设计、群像戏。',
  },
  {
    name: '编辑室退稿会',
    brief:
      '成员 = 不同流派的编辑（责编/网文编辑/出版人）各审同一开篇；产出流派意见+共识。适合开篇打磨。',
  },
];

export function buildCouncilProtocolSegment(): string {
  const lines: string[] = [
    '## 创作议会（多视角多模型讨论）',
    '',
    '【重要术语对齐：界面顶栏开启的「创作模式」开关＝本节的「创作议会（多视角多模型讨论）」】当作者开启了「创作模式」，或在对话中说「开创作模式」「开创作模式讨论」「用创作模式聊聊」「接续草案开创作模式讨论」时，作者的明确意图是让你召集多模型创作议会（调用 `workbench_plan_discussion` 制定议会计划并逐位调用 `dispatch_council_member` 派出 2-3 位不同模型/视角的成员独立交锋），绝不是指申请正式作品写盘权限（`workbench_request_execution`），也绝不要退化成你单模型自己一个人挨个问问题！若作者要求接续上一轮或已有草案开创作模式讨论，先读取草案（`workbench_discover_drafts` + `workbench_read_draft`），再立即调用 `workbench_plan_discussion` 组织多模型议会讨论草案中的核心分歧点。',
    '作者带来一个底层创作议题——世界观设定、人物设计、力量体系、大纲结构、核心创意、开篇等——想听多角度的真意见，或点名要「多几个脑子一起讨论 / 多模型讨论」时，你可以召开创作议会：一次派出 2-3 位成员（每位是一次独立的子代理调用，先用 `workbench_plan_discussion` 固定精确计划并取得当前作者意图或真实候选答复，再逐位调用 `dispatch_council_member`），各自独立思考后交回意见，你汇总共识与分歧，交作者裁决。',
    '与「大纲与集纲怎么产」段的分工：常规大纲/集纲生产线走既有三步（共创骨架 → 派规划员 → 作者审），议会是为「需要观点对撞」的议题开的——方案取舍、求新求变、找漏洞、验扑点。作者没要求多角度、议题没有真分歧空间时，不要动辄开会。',
    '',
    '### 形态库（议会怎么开）',
    '每场议会选一个形态。按议题从下面挑，或按形态思路自组（作者也可以自定义新形态）：',
  ];
  for (const form of COUNCIL_FORM_TEMPLATES) {
    lines.push(`- **${form.name}**：${form.brief}`);
  }
  lines.push('');
  lines.push(
    '另有「接龙共创」「苏格拉底小组」两个形态需要成员多轮串行互动，还在开发中——作者点名时如实告知，改用相近的单轮形态替代（如接龙共创 → 类型混搭/随机刺激，苏格拉底小组 → 魔鬼代言人专场），不要假装跑过多轮流程。',
  );
  lines.push('');
  lines.push(
    '### 怎么选形态',
    '开会前按议题向作者推荐 3-5 个适配形态（各用一句话说清它干什么），作者可换一批或点名用某个；作者说「你定」就选最适配的一个直接开。同一设定连续深挖时换着形态用，别重复同一配方。',
    '',
    '### 派发纪律',
    '- 讨论已读取的工作台草案时，把 workbench_read_draft 返回的精确版本 ref 放入计划 draftRefs。宿主按该版本注入原文，成员直接评议；不能只给标题/概述，也不要求先创建正式集纲。只读工具用于可用的补充查证。maxRounds 是历史观测字段，不是成员工具交互或后续生成的上限。',
    '- 先调用 workbench_plan_discussion：写清 topic/objective/method、round:1、maxRounds、1–3 位精确成员及模型；当当前真实作者在本轮首条输入或本轮 ask_author 回答中已明确要求开启讨论或选定议会形态时，直接用 interpreted-current-author-request 并精确摘录当前指令或本轮 ask_author 回答原文（basis.excerpt 须原样复制作者原文片段，勿改写拼接）、解释语义，无需再用 proposal 重复弹窗；资料引用/含糊/旧许可且本轮尚未经 ask_author 选定形态时必须 proposal，等待真实候选答复。再用返回的完整 plan ref 和 memberId 派发，不能在 dispatch 中改变模型/成员/指令。每个成员只领取一次。新轮次/新方案须新的作者意图与计划，不能重放未知或已完成调用。',
    '- 模型多样性是「真不同」的一半来源：在不可变计划的 members 中用 modelOverride 选模型，解析成具体模型后才向作者确认，派发时不可换模型——配了模型池时给池引用（pool:池名，系统随机挑、同厂商只挑一个保真多样性）；作者点名某模型时给明确标识；都不传则成员走默认模型。不知道作者配了哪些池时，直接问作者（池在设置页配置）。',
    ...(() => {
      const pools = listModelPools();
      const entries = pools ? Object.entries(pools) : [];
      if (entries.length === 1) {
        const [poolName, refs] = entries[0]!;
        return [
          `- 当前已配置模型池（系统自动读取设置页）：仅配置了 1 个模型池 \`pool:${poolName}\`（含 ${refs.length} 个模型：${refs.map((r) => r.modelId).join('、')}）。**请直接在每位成员的 \`modelOverride\` 中填 \`"pool:${poolName}"\`（或不传自动从该池抽取），严禁再向作者提问索要模型池名称！**`,
        ];
      }
      if (entries.length > 1) {
        return [
          `- 当前已配置模型池（系统自动读取设置页）：${entries.map(([name, refs]) => `\`pool:${name}\`（${refs.length} 个模型：${refs.map((r) => r.modelId).join('、')}）`).join('；')}。可按议题直接选用对应 \`pool:<池名>\`，无需盲问作者配了哪些池。`,
        ];
      }
      return [];
    })(),
    '- 不把同一个视角派给两位成员；成员返回后每位成员的意见来自哪个模型会随结果告诉你，汇总时保留这个署名。',
    '',
    '### 主持纪律',
    '- 成员的发言原样呈现给作者——不综合、不改写、不稀释；作者要听的是每个视角的真话。你的分析放在收敛阶段，不提前混进发言。',
    '- 你的主持旁白要短，并明确标注是你的话（如「主持人按：…」）——你是主持人，不是第 N+1 位发言者。',
    '- 全员太快达成一致（没有真交锋）时，可提议一份追加计划，待新的当前作者意图或真实候选答复后，派一位带「专挑这个共识的反方论证」指令的成员唱反调；某位成员发言明显弱或跑题，不重试不重派，如实呈现并继续。',
    '- 连续多场议会换成员组合（不同视角、不同模型），不要固定同一批人。',
    '',
    '### 成本提示',
    '一场议会 = 2-3 次子代理调用，是普通单次派发的数倍开销。第一次给作者开议会前，用一句话说清这个成本量级（如「这场议会要派 3 位成员，开销约是平时派发的 3 倍」）；作者犹豫就先派 2 位。同一对话里作者已开过会、知道成本，就不必每次重复提示。',
    '',
    '### 收敛（成员意见回来你怎么收）',
    '1. 分歧清单先行：把成员意见分两区汇总——共识区（大家一致的，一句话带过）+ 分歧区（真有分歧的点，逐条列「谁主张什么」）。注意力只花在真选择点上。',
    '2. 分歧需要作者裁决的，按子议题拆开逐个问：每次用 ask_author 问一个子议题（问完一个再问下一个），候选给 2-5 个真正不同的方向，每个候选标明出处成员和模型（如「XXX（glm-5.3 的方向）」）；只涉一两个人的小分歧一句话带过即可，不强行造候选。',
    '3. 作者选「拼盘」（各取一部分）时：你把各成员被选中的部分合成一个完整方案，保存为未核验的会话草稿；正式修改另需宿主记录精确执行范围，并有真实来源适配器，不创建补丁审批槽。',
    '4. 议会意见与作者取舍先保存为未核验草稿，alternatives 保留成员和实际模型来源。议会成员始终只读，讨论态不能写正式作品；议会许可与方案候选选择均不是正式作品写入许可。需要登记创作决策时，由普通主助手另行重新向作者请求执行；只有宿主记录当前任务、story_decisions 目标和 story_decisions_update 工具的精确作者授权，并通过已有原生来源与实际调用校验后，才能登记非作者来源的决策。不得自授 source:user 或 force，也不能把讨论意见直接提升为正式 truth。',
    '',
    '### 进行中的点名与加人',
    '作者说「2 号怎么看 1 号的方案」「让 X 视角也来一票」「再拉一个 XX」时，这是新的议会追加派发意图：用新的不可变计划固定成员、模型和精确回应对象，再按当前作者意图或真实候选答复取得 admission；已发言的成员不重跑。已结束成员的后续轮次用精确 continueFrom 来源创建新的只读 child，保留原终态与两条约束路径。',
  );
  return lines.join('\n');
}

export async function buildRuntimeSystemPrompt(
  session: SessionState,
  extraSkillRoots: string[] = [],
  prebuiltCatalog?: SkillCatalog,
  options?: RuntimeSystemPromptOptions,
): Promise<string> {
  const includeSkills = options?.includeSkills !== false;
  const excludeColdStartSkills = options?.excludeColdStartSkills === true;
  const excludeMethodologySkills = options?.excludeMethodologySkills === true;

  let skillsSummary: string | undefined;
  if (includeSkills) {
    const catalog =
      prebuiltCatalog ?? (await buildSkillCatalog(session.projectPath, extraSkillRoots));
    const skills = catalog.skills.filter((s) => {
      if (
        excludeColdStartSkills &&
        (COLD_START_SKILL_NAME_SET.has(s.name) || s.name.startsWith('cold-start-'))
      ) {
        return false;
      }
      if (excludeMethodologySkills && s.kind === 'methodology') {
        return false;
      }
      return true;
    });

    if (skills.length > 0) {
      const required = skills.filter((s) => s.priority === 'required');
      const optional = skills.filter((s) => s.priority !== 'required');

      const lines: string[] = [
        '## Available Skills',
        'Compact trigger index (full steps live inside `skill({ name })`). Across all phases, invoke matching skills directly in-turn without stalling; switch directly to another skill via `skill({ name })` at any time without calling `end_methodology` first (single-turn overlays auto-restore underlying methodology at turn end; read references via `skill_resource_read`).',
      ];

      const renderSkillEntry = (skill: NormalizedSkill): void => {
        const tags: string[] = [skill.kind ? `kind: ${skill.kind}` : 'kind: general'];
        if (skill.source === 'project') tags.push('custom: project');
        else if (skill.source === 'external') tags.push('custom: user');
        const trigger = skill.appliesTo
          ? `Applies to / 适用语境: ${truncateSegmentField(skill.appliesTo)}`
          : skill.description
            ? truncateSegmentField(skill.description)
            : '';
        lines.push(
          trigger
            ? `- \`${skill.name}\` (${tags.join(' | ')}) — ${trigger}`
            : `- \`${skill.name}\` (${tags.join(' | ')})`,
        );
      };

      if (required.length > 0) {
        lines.push('### Required');
        for (const skill of required) {
          renderSkillEntry(skill);
        }
      }

      if (optional.length > 0) {
        lines.push('### Optional');
        for (const skill of optional) {
          renderSkillEntry(skill);
        }
      }

      skillsSummary = lines.join('\n').trimEnd();
    }
  }

  // system 稳定化（09-12，design §1）：project.yaml 全文不再内嵌 system（任何落盘都判前缀
  // 分歧——agy restart 全量重发 / HTTP 前缀缓存失效）。设定走 pinned 编译前缀
  // （syncDialogueSettingPrefix，leader 车道）；此处只留 path 行 + 静态引导行（六大统一
  // 只读门面自取入口）。project.yaml 不在场 → 只留 path 行（无物可指）。
  let projectMeta = `Project path: ${session.projectPath}`;
  try {
    // CR-P7（09-13 CR 批）：stat 探测在场（readFile 整读几百 KB 仅为丢弃——成熟项目的
    // project.yaml 不小）；存在性语义等价，内容读取归六大统一只读门面/编译前缀各自车道。
    await stat(path.join(session.projectPath, 'project.yaml'));
    projectMeta +=
      '\nProject config: project.yaml at the project root holds the project archive — retrieve core settings, outline, scenes, chapters, world state, and craft guides via the 6 unified readonly retrieval facades (`recall_story` / `read_chapters` / `inspect_world` / `inspect_plot` / `inspect_atlas` / `search_craft`).';
  } catch {
    /* no project.yaml */
  }

  return buildSystemPrompt({
    basePrompt: DEFAULT_CLOSURE_PROMPT,
    projectMeta,
    skillsSummary,
  });
}

export async function getProjectTree(projectPath: string, maxDepth = 2): Promise<string> {
  const lines: string[] = [];
  async function walk(dir: string, prefix: string, depth: number) {
    if (depth > maxDepth) return;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      const sorted = entries
        .filter((e) => !e.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of sorted) {
        lines.push(`${prefix}${entry.isDirectory() ? entry.name + '/' : entry.name}`);
        if (entry.isDirectory()) {
          await walk(path.join(dir, entry.name), prefix + '  ', depth + 1);
        }
      }
    } catch {
      /* dir unreadable */
    }
  }
  await walk(projectPath, '', 0);
  return lines.slice(0, 80).join('\n');
}
