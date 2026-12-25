import { createHash } from 'node:crypto';
import type { CreativePreferences } from '@closure/shared-contracts';
import type { SkillCatalog } from '../../skill/catalog';
import type { SessionState } from '../../types';
import type {
  PipelineStageLeaderInfo,
  ProjectYamlReadResult,
} from './types/runtimeOptionsAndLeaderTypes';

export type WorkingStylePreset = 'thorough' | 'backbone' | 'lightweight' | 'unset';

export type ColdStartSkillName =
  'cold-start-thorough' | 'cold-start-backbone' | 'cold-start-lightweight';

export const COLD_START_SKILL_NAMES = [
  'cold-start-thorough',
  'cold-start-backbone',
  'cold-start-lightweight',
] as const;

export const COLD_START_SKILL_BODY_MAX_CHARS = 4_500;

export const COLD_START_BASE_TOOLS = [
  'creative_brief_update',
  'creative_preferences_update',
  'workbench_write_draft',
  'workbench_read_draft',
  'workbench_discover_drafts',
  'skill',
] as const;

export const COLD_START_LIGHTWEIGHT_EXTRA_TOOLS = ['asset_cards_update'] as const;

export const COLD_START_DEEP_INQUIRY_AND_BOARD_TOOLS = [
  'deep_inquiry_start',
  'deep_inquiry_read',
  'deep_inquiry_apply',
  'card_board_dispatch',
  'card_board_consult',
] as const;

export const COLD_START_RESEARCH_TOOLS = [
  'dispatch_researcher',
  'request_deep_research',
  'wiki_search',
  'web_search',
] as const;

export const COLD_START_COUNCIL_TOOLS = [
  'workbench_plan_discussion',
  'dispatch_council_member',
] as const;

export const COLD_START_PLANNER_TOOLS = [
  'dispatch_story_planner',
  'dispatch_episode_planner',
  'dispatch_asset_architect',
] as const;

const DEEP_INQUIRY_OR_BRAINSTORM_INTENT_RE =
  /(?:深度推演|推演|议会|多模型|头脑风暴|开书|灵感|世界观|设定推演|路线分叉|\b(?:deep\s*inquiry|council|brainstorm)\b)/iu;

const RESEARCH_INTENT_RE = /(?:查证|考据|查资料|原典|原作设定|史实|百科|\b(?:wiki|research)\b)/iu;

const PRESET_DISPLAY_LABEL: Readonly<Record<Exclude<WorkingStylePreset, 'unset'>, string>> = {
  thorough: '深谋远虑',
  backbone: '骨架先行',
  lightweight: '轻装上阵',
};

const FALLBACK_GUIDANCE_BY_PRESET: Readonly<Record<Exclude<WorkingStylePreset, 'unset'>, string>> =
  {
    thorough: [
      '1. 第一幕（方案 A 主动推演式发散共创 + 外部考据）：接住作者的灵感线索（含短答确认），绝不只当被动捧哏空抛开放问——每轮围绕 1 个核心推进轴，基于已有设定/原典主动向前推演 2–4 个沿不同轴分叉的具体方向（写清玩法、潜力与代价边界 + 1 句混搭/切入建议）供作者挑选、混搭或反驳；首次收到核心种子时用 creative_brief_update 记一笔原文初始摘要，发散碎片与考据备忘仅静默存入 workbench_write_draft（涉及 IP/历史/专业背景主动调 dispatch_researcher / request_deep_research / wiki_search / web_search），绝不拿正式角色卡或大纲表格打断思路。',
      '2. 第二幕（宏观推演与多视角碰撞）：除作者表示灵感倒透外，只要对话积累足够要素自然触及宏观路线/阵营/引擎分叉或设定盲区，即可主动输出 <DEEP_INQUIRY_PROPOSAL>（每轮至多 1 张）或经作者确认启动 deep_inquiry_start / deep_inquiry_read / deep_inquiry_apply；面对核心立意与路线分叉，创作模式下调用 workbench_plan_discussion + dispatch_council_member 召开多模型议会，未开创作模式时先用 card_board_dispatch 并行拆卡并自然提示开启顶部「创作模式」。',
      '3. 第三幕（确认方向后自上而下分层保存）：仅在作者明确确认大方向已聊透后，才按「世界规则/系统表 → 群像角色卡与成长弧 → 防写崩护栏 → 卷纲/集纲 → 文风 → 第一章」顺序成批保存。大方向未定前严禁催开场戏、硬塞正式卡片/大纲或催促 write_chapter。',
    ].join('\n'),
    backbone: [
      '1. 3–5 轮主动推演立稳三个核心基础（绝不空问拍脑袋）：每项先由 AI 基于已有线索主动推演 2–3 个具体差异化方向（含潜力与取舍）供作者速选混搭——一句话钩子与题材承诺（creative_brief_update）→ 第一卷主冲突与阶段高潮骨架 → 主角 + 1–2 个核心对手/搭档骨架卡 + 够撑起第一卷的最小世界规则。',
      '2. 非首卷百科与远景脑洞一律暂存 workbench_write_draft 后置；遇钩子或高潮路线纠结时，创作模式下可拉轻量 2 席议会，未开创作模式时用 card_board_dispatch 快速对照 2–3 条方向（除非作者要求，不拉全书级重型深度推演）。',
      '3. 三个核心基础立稳后直接递出 2–3 个第一章开场切口并确立文风定位，快速衔接第一章。',
    ].join('\n'),
    lightweight: [
      '1. 保护并助燃开写冲动：首轮直奔作者脑海里最有画面感的那一幕/台词/死局；若作者只带粗糙一句话冲动，绝不空问「想从哪一幕写起」把热情问凉，直接勾勒 2–3 个画面感截然不同的短开场切口供秒选即写。',
      '2. 最小质量底线：用 creative_brief_update 记一句话灵感 + 为第一章真正出场的 1–3 个角色各建一句话种子卡（人设模糊时轻给 2 个一句话草案供速选，并说明这是给写手认人用的质量底线，不是铺设定）+ 一句话开场处境与文风 → 立即进入第一章开写；写完 2–3 章人物活起来后再反推大纲与成长弧。',
      '3. 注意事项：严禁空泛反问把灵感问凉；第一章开写前不要逼问多卷大纲、完整人物成长弧、厚重世界百科，未经作者要求不要拉起全书级深度推演或重型多轮议会。',
    ].join('\n'),
  };

/** Resolves 4-axis `creative_preferences` into one of 4 working-style presets (mirrors NewProjectDialog). */
export function resolveWorkingStylePreset(
  preferences?: CreativePreferences | null,
): WorkingStylePreset {
  if (!preferences) return 'unset';

  const { outline_depth, arc_timing, world_depth, character_depth } = preferences;
  const hasAnyAxis = Boolean(outline_depth || arc_timing || world_depth || character_depth);
  if (!hasAnyAxis) return 'unset';

  // Exact matches with NewProjectDialog.tsx presets first
  if (
    outline_depth === 'chapter' &&
    arc_timing === 'upfront' &&
    world_depth === 'upfront' &&
    character_depth === 'full'
  ) {
    return 'thorough';
  }
  if (
    outline_depth === 'volume' &&
    arc_timing === 'upfront' &&
    world_depth === 'shell' &&
    character_depth === 'framework'
  ) {
    return 'backbone';
  }
  if (
    outline_depth === 'skeleton' &&
    arc_timing === 'as_you_go' &&
    world_depth === 'shell' &&
    character_depth === 'framework'
  ) {
    return 'lightweight';
  }

  // Deterministic weight scoring for custom / partial axis combinations
  let score = 0;
  if (outline_depth === 'chapter') score += 2;
  else if (outline_depth === 'skeleton') score -= 2;

  if (world_depth === 'upfront') score += 2;
  if (character_depth === 'full') score += 2;

  if (arc_timing === 'upfront') score += 1;
  else if (arc_timing === 'as_you_go') score -= 2;

  if (score >= 4) return 'thorough';
  if (score <= -2) return 'lightweight';
  return 'backbone';
}

/**
 * Safely reads the number of registered chapters from an already-parsed project.yaml result.
 */
export function extractWrittenChapterCount(projectYaml?: ProjectYamlReadResult | null): number {
  if (!projectYaml || projectYaml.kind !== 'ok') return 0;
  const novel = projectYaml.doc.novel;
  if (!novel || typeof novel !== 'object' || Array.isArray(novel)) return 0;
  const chapters = (novel as Record<string, unknown>).chapters;
  return Array.isArray(chapters) ? chapters.length : 0;
}

/** True when project has no chapters, outline phases, scene nodes, or episodes yet. */
export function isProjectInColdStartPhase(
  pipelineStage?: PipelineStageLeaderInfo | null,
  options?: { readonly chapterCount?: number },
): boolean {
  if (!pipelineStage) return false;
  if ((options?.chapterCount ?? 0) > 0) return false;
  const { facts } = pipelineStage;
  if (facts.coldStart) return true;
  return facts.outlinePhaseCount === 0 && facts.sceneNodeCount === 0 && facts.episodeCount === 0;
}

export function resolveColdStartSkillName(preset: WorkingStylePreset): ColdStartSkillName | null {
  switch (preset) {
    case 'thorough':
      return 'cold-start-thorough';
    case 'backbone':
      return 'cold-start-backbone';
    case 'lightweight':
      return 'cold-start-lightweight';
    case 'unset':
      return null;
  }
}

export function stripSkillFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n[\s\S]*?\n---\n([\s\S]*)$/);
  return (match ? match[1] : normalized).trim();
}

function truncateColdStartSkillBody(
  body: string,
  maxChars = COLD_START_SKILL_BODY_MAX_CHARS,
): string {
  if (body.length <= maxChars) return body;
  const slice = body.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf('\n');
  const cut = lastNewline > Math.floor(maxChars * 0.6) ? slice.slice(0, lastNewline) : slice;
  return `${cut.trimEnd()}\n（……指南内容较长已节选，完整内容可按 skill 名读取）`;
}

function buildCreationModeToolAvailabilityLine(creationMode: boolean): string {
  if (creationMode) {
    return '多模型议会与深度推演当前可用态：已开启「创作模式」——可直接调用 workbench_plan_discussion + dispatch_council_member 召开多模型议会，并可直接输出 <DEEP_INQUIRY_PROPOSAL> 或调用 deep_inquiry_start / deep_inquiry_read / deep_inquiry_apply 启动深度推演；日常多视角拆卡走 card_board_dispatch / card_board_consult，外部考据走 dispatch_researcher / request_deep_research / wiki_search / web_search。';
  }
  return '多模型议会与深度推演当前可用态：当前未开启「创作模式」——workbench_plan_discussion 与 dispatch_council_member 受工具策略门禁暂未挂载，严禁盲调；请先用深度推演（<DEEP_INQUIRY_PROPOSAL> / deep_inquiry_start / deep_inquiry_read / deep_inquiry_apply）、并行看板多视角拆卡（card_board_dispatch / card_board_consult）与外部考据（dispatch_researcher / request_deep_research / wiki_search / web_search），需要多模型创意议会时自然提示作者打开顶部「创作模式」开关即可启用。';
}

export interface ColdStartGuidanceInput {
  readonly preset: WorkingStylePreset;
  readonly pipelineStage?: PipelineStageLeaderInfo | null;
  readonly catalog?: SkillCatalog | null;
  readonly creationMode?: boolean;
  readonly chapterCount?: number;
  /** When true, emit only the 1-line reference + dynamic availability line for already-injected SKILL.md guides. */
  readonly compact?: boolean;
}

export interface ResolvedColdStartGuidance {
  readonly skillName: ColdStartSkillName | null;
  readonly staticBodyHash: string | null;
  readonly fullBlock: string;
  readonly compactBlock: string;
}

export function resolveColdStartGuidance(
  input: Omit<ColdStartGuidanceInput, 'compact'>,
): ResolvedColdStartGuidance | null {
  if (!isProjectInColdStartPhase(input.pipelineStage, { chapterCount: input.chapterCount })) {
    return null;
  }

  const availabilityLine = buildCreationModeToolAvailabilityLine(input.creationMode === true);

  if (input.preset === 'unset') {
    const block = [
      '【当前开书工作档位引导 · 稍后再定（自然承接）】',
      '作者暂未预先锁定具体开书档位——首轮严禁甩档位问卷，先开放接住作者抛出的第一段灵感，用 creative_brief_update 原文记录初衷，零散碎片用 workbench_write_draft 静默承接；一旦作者给出具体线索或短答确认，绝不只当被动捧哏空抛开放问，必须先基于已有线索主动推演 2–3 个具体差异化方向（含玩法/潜力与取舍）供作者挑选、混搭或反驳。',
      '根据作者首段灵感的体量与写作冲动自然顺势承接并择机建议档位：若灵感偏宏大世界/多势力/跨卷伏笔或涉原典考据，按「深谋远虑」围绕线索主动推演方向、补齐考据与宏观碰撞；若已有清晰题材钩子但想稳扎稳打，按「骨架先行」3–5 轮以主动推演立稳第一卷三个核心基础；若带着画面感或写作冲动急着开写，按「轻装上阵」磨亮开场一幕（或直给 2–3 个短开场切口助燃）、补齐首章 1–3 张一句话种子卡即进第一章。聊顺后再在自然节点用 creative_preferences_update 记下作者选定的档位。',
      availabilityLine,
    ].join('\n');
    return { skillName: null, staticBodyHash: null, fullBlock: block, compactBlock: block };
  }

  const skillName = resolveColdStartSkillName(input.preset)!;
  const label = PRESET_DISPLAY_LABEL[input.preset];
  const skill = input.catalog?.byName.get(skillName);

  if (skill && skill.prompt.trim().length > 0) {
    const safeBody = truncateColdStartSkillBody(stripSkillFrontmatter(skill.prompt)).replace(
      /<\/?cold_start_guide[^>]*>/g,
      '[filtered-tag]',
    );
    const staticBodyHash = createHash('sha256')
      .update(`${skillName}\n${safeBody}`, 'utf8')
      .digest('hex');
    const fullBlock = [
      `【当前开书工作档位引导 · ${label}（skill: ${skillName}）】`,
      `本指南已完整预加载，严禁再次调用 \`skill(name="${skillName}")\` 重复加载（避免触发无谓工具面重建与会话重启）。`,
      `作者创建项目时已选定「${label}」档位，绝不重复盘问工作方式档位，严格按以下内置开书指南执行：`,
      `<cold_start_guide skill="${skillName}" readonly="true">`,
      safeBody,
      '</cold_start_guide>',
      availabilityLine,
    ].join('\n');
    const compactBlock = [
      `【当前开书工作档位引导 · ${label}（skill: ${skillName}）】本指南静态全文已于本会话前文完整注入，沿用既定档位节奏与规则执行，严禁再次调用 \`skill(name="${skillName}")\` 重复加载。`,
      availabilityLine,
    ].join('\n');
    return { skillName, staticBodyHash, fullBlock, compactBlock };
  }

  const fallbackBlock = [
    `【当前开书工作档位引导 · ${label}（skill: ${skillName}，内置摘要）】`,
    `作者创建项目时已选定「${label}」档位，绝不重复盘问工作方式档位，严格按以下节奏执行：`,
    FALLBACK_GUIDANCE_BY_PRESET[input.preset],
    availabilityLine,
  ].join('\n');
  return {
    skillName,
    staticBodyHash: null,
    fullBlock: fallbackBlock,
    compactBlock: fallbackBlock,
  };
}

/**
 * Checks whether the current session already holds this exact static cold-start guide
 * (hash matches `contextState.lastInjectedColdStartSkillHash` and the injected note is
 * still present in `session.messages`). Returns `false` on new sessions, guide updates,
 * or after compaction resets the hash / evicts the prior guide message.
 */
export function hasInjectedColdStartGuideInSession(
  session: Pick<SessionState, 'contextState' | 'messages'>,
  resolved: ResolvedColdStartGuidance | null,
): boolean {
  if (!resolved?.staticBodyHash || !resolved.skillName) return false;
  if (session.contextState?.lastInjectedColdStartSkillHash !== resolved.staticBodyHash) {
    return false;
  }
  const marker = `<cold_start_guide skill="${resolved.skillName}"`;
  return session.messages.some(
    (msg) => msg.kind === 'session_state_note' && msg.content.includes(marker),
  );
}

/** Resets cached cold-start skill dedup hash after compaction so the guide re-injects once. */
export function clearColdStartSkillDedupOnCompaction(
  session: Pick<SessionState, 'contextState'>,
): boolean {
  if (!session.contextState?.lastInjectedColdStartSkillHash) return false;
  session.contextState.lastInjectedColdStartSkillHash = undefined;
  return true;
}

export interface SessionColdStartNotePlan {
  readonly compact: boolean;
  readonly injectingFull: boolean;
  readonly staticBodyHash: string | null;
  readonly canonicalSnapshotForHash: (guardedSnapshot: string) => string;
  readonly isDuplicateNote: (input: {
    readonly lastNoteContent: string | undefined;
    readonly nextNoteContent: string;
    readonly hashMatches: boolean;
  }) => boolean;
}

export function planSessionColdStartNote(input: {
  readonly session: Pick<SessionState, 'contextState' | 'messages' | 'creationMode'>;
  readonly pipelineStage?: PipelineStageLeaderInfo | null;
  readonly catalog?: SkillCatalog | null;
  readonly chapterCount?: number;
}): SessionColdStartNotePlan {
  const preset =
    input.pipelineStage && !input.pipelineStage.preferencesParseFailed
      ? resolveWorkingStylePreset(input.pipelineStage.preferences)
      : 'unset';
  const resolved = resolveColdStartGuidance({
    preset,
    pipelineStage: input.pipelineStage,
    catalog: input.catalog,
    creationMode: input.session.creationMode === true,
    chapterCount: input.chapterCount,
  });
  const compact = hasInjectedColdStartGuideInSession(input.session, resolved);
  const injectingFull = !compact && resolved?.staticBodyHash != null;
  return {
    compact,
    injectingFull,
    staticBodyHash: resolved?.staticBodyHash ?? null,
    canonicalSnapshotForHash: (guardedSnapshot) =>
      injectingFull && resolved
        ? guardedSnapshot.replace(resolved.fullBlock, resolved.compactBlock)
        : guardedSnapshot,
    isDuplicateNote: ({ lastNoteContent, nextNoteContent, hashMatches }) =>
      !injectingFull &&
      hashMatches &&
      lastNoteContent !== undefined &&
      (lastNoteContent === nextNoteContent ||
        (compact && lastNoteContent.includes('<cold_start_guide '))),
  };
}

/**
 * Builds the `<session_state>` cold-start working-style guidance block when the project is
 * in its cold-start / pre-outline phase. Returns `null` once the project has an outline,
 * scenes, episodes, or written chapters.
 */
export function buildColdStartGuidanceBlock(input: ColdStartGuidanceInput): string | null {
  const resolved = resolveColdStartGuidance(input);
  if (!resolved) return null;
  return input.compact === true && resolved.staticBodyHash !== null
    ? resolved.compactBlock
    : resolved.fullBlock;
}

/** Non-questionnaire drama craft overlays eligible for cold-start recommendation (kind stays undefined). */
export const DRAMA_CRAFT_RECOMMENDABLE_SKILL_NAMES = [
  'screenwriting-craft',
  'character-craft-architect',
  'narrative-depth-architect',
  'scene-storycraft-director',
] as const;

export interface SessionDraftSignals {
  readonly hasValidDraft: boolean;
  readonly latestDraftSummary?: string;
}

export function extractSessionDraftSignals(
  messages: SessionState['messages'],
): SessionDraftSignals {
  const failedIds = new Set<string>();
  let hasSuccessfulResult = false;
  for (const msg of messages) {
    for (const tr of msg.toolResults ?? []) {
      if (tr.toolName !== 'workbench_write_draft') continue;
      if (tr.metadata?.ok === false || tr.metadata?.error) {
        if (tr.toolCallId) failedIds.add(tr.toolCallId);
      } else hasSuccessfulResult = true;
    }
  }
  let hasValidCall = false;
  let latestDraftSummary: string | undefined;
  for (const msg of messages) {
    for (const tc of msg.toolCalls ?? []) {
      if (tc.name !== 'workbench_write_draft' || (tc.id && failedIds.has(tc.id))) continue;
      hasValidCall = true;
      try {
        const args =
          typeof tc.arguments === 'string'
            ? (JSON.parse(tc.arguments) as Record<string, unknown>)
            : (tc.arguments as Record<string, unknown> | undefined);
        const title = typeof args?.title === 'string' ? args.title.trim() : '';
        const summary =
          typeof args?.summary === 'string'
            ? args.summary.trim()
            : typeof args?.content === 'string'
              ? args.content.replace(/\s+/g, ' ').trim().slice(0, 220)
              : '';
        const combined = [title, summary].filter(Boolean).join('：');
        if (combined) latestDraftSummary = combined.slice(0, 280);
      } catch {
        /* ignore malformed args */
      }
    }
  }
  return { hasValidDraft: hasValidCall || hasSuccessfulResult, latestDraftSummary };
}

/** Auto-expands Level-2 tools for cold-start / explicit inquiry (council tools strictly require creationMode). */
export function inferColdStartAutoExpandedTools(input: {
  readonly isColdStart: boolean;
  readonly preset: WorkingStylePreset;
  readonly creationMode?: boolean;
  readonly userText?: string;
}): string[] {
  const expanded = new Set<string>();
  const text = input.userText?.trim() ?? '';
  const hasDeepOrCouncilIntent = text.length > 0 && DEEP_INQUIRY_OR_BRAINSTORM_INTENT_RE.test(text);
  const hasResearchIntent = text.length > 0 && RESEARCH_INTENT_RE.test(text);
  const creationMode = input.creationMode === true;

  if (input.isColdStart) {
    for (const id of COLD_START_BASE_TOOLS) expanded.add(id);
    for (const id of COLD_START_PLANNER_TOOLS) expanded.add(id);

    if (input.preset === 'lightweight') {
      for (const id of COLD_START_LIGHTWEIGHT_EXTRA_TOOLS) expanded.add(id);
      if (hasDeepOrCouncilIntent) {
        for (const id of COLD_START_DEEP_INQUIRY_AND_BOARD_TOOLS) expanded.add(id);
        if (creationMode) {
          for (const id of COLD_START_COUNCIL_TOOLS) expanded.add(id);
        }
      }
      if (hasResearchIntent) {
        for (const id of COLD_START_RESEARCH_TOOLS) expanded.add(id);
      }
    } else {
      // thorough / backbone / unset: full cold-start brainstorming, deep inquiry, board & research surface
      for (const id of COLD_START_DEEP_INQUIRY_AND_BOARD_TOOLS) expanded.add(id);
      for (const id of COLD_START_RESEARCH_TOOLS) expanded.add(id);
      if (creationMode) {
        for (const id of COLD_START_COUNCIL_TOOLS) expanded.add(id);
      }
    }
    return Array.from(expanded);
  }

  // Non-cold-start turns: only expand on explicit deep-inquiry / council / brainstorm / research signals
  if (hasDeepOrCouncilIntent) {
    expanded.add('workbench_write_draft');
    expanded.add('workbench_read_draft');
    for (const id of COLD_START_DEEP_INQUIRY_AND_BOARD_TOOLS) expanded.add(id);
    if (creationMode) {
      for (const id of COLD_START_COUNCIL_TOOLS) expanded.add(id);
    }
  }
  if (hasResearchIntent) {
    for (const id of COLD_START_RESEARCH_TOOLS) expanded.add(id);
  }

  return Array.from(expanded);
}
