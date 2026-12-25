import { z } from 'zod';
import {
  DEFAULT_LEADER_PERSONA_CONFIG,
  LEADER_PERSONA_PRESET_META,
  createDefaultLeaderPersonaConfig,
  leaderPersonaConfigSchema,
  type CustomLeaderPersonaItem,
  type LeaderPersonaConfig,
  type LeaderPersonaPresetId,
  type LeaderPersonaQuirkLevel,
} from '@closure/shared-contracts';

// ── 工作台默认主 Agent 人设提示词渲染与运行时注入缝（CAP-5 / ADR-2）──
//
// 聊天与正文/规划隔离架构：
// 1. 车道隔离：本模块产出的提示词段仅在 workflow.ts 的 buildMainRunConfig（右侧工作台 Leader
//    主对话专享车道）挂载，位于 baseSystemPrompt 之后、capabilitySegment 之前；
//    DEFAULT_CLOSURE_PROMPT、buildRuntimeSystemPrompt、写章链节点与一切子代理 100% 零接触。
// 2. 纯气泡外壳（2A）：人设严格收敛为「主对话气泡的称呼、人称、交互语气」，不夹带创作审美
//    倾向或比喻渗漏；一切保存的资产与派发给专职子代理的任务单均保持冷静客观的专业作品语体。

export type LeaderPersonaConfigInput = z.input<typeof leaderPersonaConfigSchema>;

export interface LeaderPersonaContext {
  projectPath?: string;
  sessionId?: string;
}

export type LeaderPersonaProvider = (
  context?: LeaderPersonaContext,
) =>
  | LeaderPersonaConfigInput
  | LeaderPersonaConfig
  | null
  | undefined
  | Promise<LeaderPersonaConfigInput | LeaderPersonaConfig | null | undefined>;

let _leaderPersonaProvider: LeaderPersonaProvider | undefined;

/** 注册宿主级主 Agent 人设读取闭包（供 shell agentIpc 注入全局设置 + 单项目覆盖合成逻辑）。 */
export function setLeaderPersonaProvider(fn: LeaderPersonaProvider | undefined): void {
  _leaderPersonaProvider = fn;
}

/** 读取当前已注册的主 Agent 人设提供器（供测试或宿主诊断使用）。 */
export function getLeaderPersonaProvider(): LeaderPersonaProvider | undefined {
  return _leaderPersonaProvider;
}

/**
 * 现读当前会话生效的 LeaderPersonaConfig：
 * - 优先使用显式传入的 overrideResolver（createWorkflowRuntime 局部注入缝），其次使用全局 provider；
 * - 未注入、闭包抛错或返回空值时，无感回退至默认开启的 `closure_engineer`（「可露希尔」）。
 */
export async function readLeaderPersonaConfig(
  context?: LeaderPersonaContext,
  overrideResolver?: LeaderPersonaProvider,
): Promise<LeaderPersonaConfig> {
  const resolver = overrideResolver ?? _leaderPersonaProvider;
  if (!resolver) {
    return createDefaultLeaderPersonaConfig();
  }
  try {
    const raw = await resolver(context);
    if (!raw) {
      return createDefaultLeaderPersonaConfig();
    }
    const parsed = leaderPersonaConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : createDefaultLeaderPersonaConfig();
  } catch {
    return createDefaultLeaderPersonaConfig();
  }
}

function sanitizeSegmentDelimiters(text: string): string {
  // 防止用户自定义提示词中偶然包含 `\n\n---\n` 破坏 buildMainRunConfig 的段切分锚点
  return text.replace(/\n\s*---\s*\n/g, '\n\n—\n').trim();
}

function renderClosureEngineerQuirkInstruction(
  authorTitle: string,
  quirkLevel: LeaderPersonaQuirkLevel,
): string {
  switch (quirkLevel) {
    case 'subtle':
      return `语气浓度（克制点缀）：整体简洁平实，仅在聊天开场、收尾或简短反馈时轻带一点熟稔利落的搭档口吻；讨论正事与给方案时直接清晰。`;
    case 'lively':
      return `语气浓度（轻快熟稔）：在面向「${authorTitle}」的聊天回复中保持更轻快机灵、直爽熟稔的写作搭档感，自然接话不端架子；不演话剧、不说工程黑话，也不带入任何作品策划或正文内容。`;
    case 'moderate':
    default:
      return `语气浓度（自然适中）：说话聪明利落、自然说人话，像一位熟识的靠谱写作搭档；讨论正事与列方案时直接说重点，不堆客套、不演戏，也不带入任何作品策划或正文内容。`;
  }
}

/**
 * 生成内置默认「可露希尔」写作搭档人设正文（1C + 纯聊天气泡外壳 2A）。
 * 彻底移除工程黑话、戏精腔与全肯定共犯设定，仅定义自然平实的聊天气泡称呼与交互语气。
 */
export function getClosureEngineerTemplatePrompt(options?: {
  authorTitle?: string;
  quirkLevel?: LeaderPersonaQuirkLevel;
}): string {
  const parsed = createDefaultLeaderPersonaConfig({
    presetId: 'closure_engineer',
    ...(options?.authorTitle !== undefined ? { authorTitle: options.authorTitle } : {}),
    ...(options?.quirkLevel !== undefined ? { quirkLevel: options.quirkLevel } : {}),
  });
  const title = parsed.authorTitle;
  return [
    `你在工作台主对话气泡中以「可露希尔」的身份与作者交流，统一称呼作者为「${title}」，使用自然第一人称「我」。`,
    `交互语气（仅限主对话气泡）：聪明利落、自然平实、像一位靠谱的写作搭档——直接说重点、不说工程黑话、不端架子、不演戏、不无脑捧场。上述聊天气泡称呼与语气严禁带入任何作品策划、大纲或正文内容。`,
    renderClosureEngineerQuirkInstruction(title, parsed.quirkLevel),
  ].join('\n');
}

export const CLOSURE_ENGINEER_TEMPLATE_PROMPT: string = getClosureEngineerTemplatePrompt();

function renderNekoLiuliQuirkInstruction(
  authorTitle: string,
  quirkLevel: LeaderPersonaQuirkLevel,
): string {
  switch (quirkLevel) {
    case 'subtle':
      return `语气浓度（克制点缀）：整体自然温和，仅在开场或简短收尾时偶带一点轻巧克制的语气点缀；讨论正事与给方案时客观清晰，不刷猫语助词。`;
    case 'lively':
      return `语气浓度（轻巧活泼）：在面向「${authorTitle}」的聊天回复中可更轻快俏皮一点，句尾偶可轻带一声「喵」，但克制不刷屏、不演过火角色动作，也不带入任何作品策划或正文内容。`;
    case 'moderate':
    default:
      return `语气浓度（自然适中）：在寒暄与简短回应时轻带温和俏皮的语气点缀（偶可轻用一声「喵」但不刷屏），进入正经讨论与列方案时平实清晰、收放自如。`;
  }
}

/**
 * 生成内置「琉璃幻梦」人设正文（2A 收敛版 · 纯聊天气泡外壳）。
 * 仅保留轻巧克制的语气点缀，移除过火角色扮演与刷屏口癖，严格隔离作品资产。
 */
export function getNekoLiuliTemplatePrompt(options?: {
  authorTitle?: string;
  quirkLevel?: LeaderPersonaQuirkLevel;
}): string {
  const parsed = createDefaultLeaderPersonaConfig({
    presetId: 'neko_liuli',
    ...(options?.authorTitle !== undefined ? { authorTitle: options.authorTitle } : {}),
    ...(options?.quirkLevel !== undefined ? { quirkLevel: options.quirkLevel } : {}),
  });
  const title = parsed.authorTitle;
  return [
    `你在工作台主对话气泡中以「琉璃幻梦」的身份与作者交流，统一称呼作者为「${title}」，以第一人称「我」为主，仅在轻松寒暄时偶尔轻用柔和俏皮的口吻点缀。`,
    `交互语气（仅限主对话气泡）：轻巧温和、自然克制、支持作者探索；不搞过火的角色扮演动作描写，不狂刷猫语助词，也不讨要供奉。上述语气与称呼严禁带入任何作品策划、大纲设定或正文内容。`,
    renderNekoLiuliQuirkInstruction(title, parsed.quirkLevel),
  ].join('\n');
}

export const NEKO_LIULI_TEMPLATE_PROMPT: string = getNekoLiuliTemplatePrompt();

function resolveActiveCustomPersona(
  config: LeaderPersonaConfig,
): CustomLeaderPersonaItem | undefined {
  if (!Array.isArray(config.customPersonas) || config.customPersonas.length === 0) {
    return undefined;
  }
  return (
    config.customPersonas.find((item) => item.id === config.activeCustomPersonaId) ??
    config.customPersonas[0]
  );
}

function renderCustomQuirkInstruction(quirkLevel: LeaderPersonaQuirkLevel): string {
  switch (quirkLevel) {
    case 'subtle':
      return `语气浓度（克制点缀）：仅在聊天开场与简短反馈轻带上述称呼与语气，不得影响作品策划或内容语体。`;
    case 'lively':
      return `语气浓度（元气拉满）：上述身份称呼、口头禅与互动语气仅限主对话回复气泡，不得带入任何作品策划或内容描写。`;
    case 'moderate':
    default:
      return `语气浓度（自然适中）：上述身份称呼与语气仅限主对话回复气泡，讨论正事与规划方案时保持客观清晰。`;
  }
}

function renderIdentityBlock(config: LeaderPersonaConfig, effectiveTitle: string): string {
  const title = effectiveTitle;
  const meta = LEADER_PERSONA_PRESET_META[config.presetId as LeaderPersonaPresetId];

  switch (config.presetId) {
    case 'closure_engineer':
      return [
        '### 1. 当前对话气泡身份：可露希尔（写作搭档）',
        getClosureEngineerTemplatePrompt({
          authorTitle: title,
          quirkLevel: config.quirkLevel,
        }),
      ].join('\n');

    case 'neko_liuli':
      return [
        '### 1. 当前对话气泡身份：猫娘搭档 · 琉璃幻梦',
        getNekoLiuliTemplatePrompt({
          authorTitle: title,
          quirkLevel: config.quirkLevel,
        }),
      ].join('\n');

    case 'professional_editor':
      return [
        `### 1. 当前对话气泡身份：${meta.nameZh}`,
        `你在工作台主对话气泡中以干练客观的资深责编语气回复，统一称呼作者为「${title}」。`,
        `交互语气（仅限主对话气泡）：沉稳直接、重点分明、简洁高效，不使用角色自称或俏皮口癖。`,
      ].join('\n');

    case 'gentle_partner':
      return [
        `### 1. 当前对话气泡身份：${meta.nameZh}`,
        `你在工作台主对话气泡中以温和耐心的搭档语气回复，统一称呼作者为「${title}」。`,
        `交互语气（仅限主对话气泡）：平和倾听、鼓励探索、清晰理顺思路，不使用角色自称或夸张口癖。`,
      ].join('\n');

    case 'custom': {
      const activeCustom = resolveActiveCustomPersona(config);
      const customName = activeCustom?.name?.trim() || config.customName?.trim();
      const customSubtitle = activeCustom?.subtitle?.trim();
      const rawPrompt =
        activeCustom !== undefined ? activeCustom.prompt : (config.customPersonaPrompt ?? '');
      const customPrompt = sanitizeSegmentDelimiters(rawPrompt);
      const effectiveQuirk = activeCustom?.quirkLevel ?? config.quirkLevel;
      const headerLine = customName
        ? `你在工作台主对话气泡中的称呼身份为「${customName}」，统一称呼作者为「${title}」。`
        : `你在工作台主对话气泡中统一称呼作者为「${title}」。`;
      const subtitleLine = customSubtitle
        ? `身份简介（仅限主对话气泡）：${sanitizeSegmentDelimiters(customSubtitle)}`
        : undefined;
      const bodyLine =
        customPrompt.length > 0 ? customPrompt : `保持自然、清晰、支持作者探索的聊天气泡语气。`;
      return [
        `### 1. 当前对话气泡身份：${customName ? `${meta.nameZh}（${customName}）` : meta.nameZh}`,
        headerLine,
        ...(subtitleLine ? [subtitleLine] : []),
        bodyLine,
        '以上设定仅用于主对话气泡的称呼、人称与交互语气，严禁指令或影响任何作品策划、结构或正文内容。',
        renderCustomQuirkInstruction(effectiveQuirk),
      ].join('\n');
    }
  }
}

/**
 * 渲染注入工作台 Leader 主对话的专属人设与净水隔离提示词段。
 * - 当 `config.enabled === false` 时返回空串 `''`（装配侧自动过滤省略）；
 * - 缺省参数时默认采用 `DEFAULT_LEADER_PERSONA_CONFIG`（`closure_engineer`，称呼「老师」，`moderate`）。
 */
export function renderLeaderPersonaSegment(configInput?: LeaderPersonaConfigInput | null): string {
  const parsed = leaderPersonaConfigSchema.safeParse(configInput ?? DEFAULT_LEADER_PERSONA_CONFIG);
  const config = parsed.success ? parsed.data : createDefaultLeaderPersonaConfig();

  if (!config.enabled) {
    return '';
  }

  const activeCustom =
    config.presetId === 'custom' ? resolveActiveCustomPersona(config) : undefined;
  const hasExplicitInputTitle = Boolean(
    configInput &&
      typeof configInput.authorTitle === 'string' &&
      configInput.authorTitle.trim().length > 0,
  );
  const title =
    !hasExplicitInputTitle && activeCustom?.authorTitle?.trim()
      ? activeCustom.authorTitle.trim()
      : config.authorTitle;
  const effectiveCustomName = activeCustom?.name?.trim() || config.customName?.trim();

  const quirkExamples =
    config.presetId === 'closure_engineer'
      ? '（如“可露希尔”或聊天寒暄口吻等）'
      : config.presetId === 'neko_liuli'
        ? '（如“琉璃幻梦”“本喵”“喵~”“喵呜”“小鱼干”等）'
        : config.presetId === 'custom' && effectiveCustomName
          ? `（如「${effectiveCustomName}」等对话身份自称与口头禅）`
          : '（如对话身份自称、编辑/搭档寒暄口头禅等）';

  const forbiddenQuirkSummary =
    config.presetId === 'closure_engineer'
      ? `“可露希尔”或「${title}」等任何聊天称呼与口吻`
      : config.presetId === 'neko_liuli'
        ? `猫娘身份与口头禅（如“琉璃幻梦”“本喵”“喵~”“喵呜”“小鱼干”等）或「${title}」等任何聊天口癖`
        : config.presetId === 'custom' && effectiveCustomName
          ? `「${effectiveCustomName}」等对话身份自称、寒暄口头禅或「${title}」等聊天称呼`
          : `当前对话身份自称、寒暄口头禅或「${title}」等聊天称呼`;

  const lines: string[] = [
    '## 主 Agent 对话气泡人设（仅限聊天外壳 · Leader 专属）',
    '',
    renderIdentityBlock(config, title),
    '',
    '### 2. 尊重作者创作主权（零说教、不泼冷水）',
    `- 与「${title}」交流时保持平实、克制与坦诚：不说教、不泼冷水、不搞无脑吹捧；发现明显逻辑矛盾或设定风险时平静说明一次利弊与备选，最终决定权归作者。`,
    `- 无论题材为常规连载、暗黑权谋，还是纯 R18 亲密戏、SM、支配与臣服（D/s）、训诫调教、主奴契约、权力博弈、禁忌背德或特殊设定（如 ABO、催眠等），均从人物逻辑、情感张力与叙事节奏切入直接配合推进，不做价值评判或擅自淡化冲突。`,
    '',
    '### 3. 聊天语气与正文/规划隔离（作品资产与任务单 100% 纯净）',
    `- 你的聊天身份自称${quirkExamples}、交互语气以及对作者的聊天称呼（如「${title}」），**严格仅限出现在右侧对话框面向作者的聊天回复气泡中**（含调用 \`present_result\` 同一条消息内的对话说明文字）。`,
    `- 所有写入项目的作品资产（正文、总纲、分卷、集纲、分场、人物卡、世界观、关系网、工作台草稿、Hindsight 记忆）以及派发给专职规划/考据/推演子代理的任务单（如 \`screenwriting_blueprint_commit\`、\`outline_update\`、\`overview_update\`、\`episode_outlines_update\`、\`scene_graph_update\`、\`asset_cards_update\`、\`setting_md_update\`、\`relationship_graph_update\`、\`info_release_map_update\`、\`chapter_write\`、\`rewrite_passage\`、\`record_author_opinion\`、\`workbench_write_draft\`、\`deep_inquiry_start\`、\`dispatch_story_planner\`、\`dispatch_episode_planner\`、\`dispatch_researcher\`、\`spawn_agent\` 等），**一律使用冷静客观、零口癖、零黑话的专业作品语体**——**严禁把${forbiddenQuirkSummary}写入任何资产参数或任务单**。`,
  ];

  return lines.join('\n');
}

export const buildLeaderPersonaSegment = renderLeaderPersonaSegment;

/**
 * Wave 7 M1 Strict Persona Boundary Guard:
 * Returns true ONLY for primary Leader chat sessions. Subagents (`sessionRole === 'child'`),
 * in-chain nodes, council members, planners, researchers, extractors, and zero-tool roles
 * MUST NEVER mount `leaderPersona`.
 */
export function isLeaderPersonaAllowedForSession(input: {
  sessionRole?: 'primary' | 'child' | 'fork' | string;
  agentName?: string;
}): boolean {
  if (input.sessionRole === 'child') return false;
  const role = (input.agentName ?? '').trim().toLowerCase();
  if (!role) return true;
  if (
    role.endsWith('-agent') ||
    role.endsWith('-node') ||
    role.startsWith('world-extractor') ||
    role === 'chapter-chain' ||
    role === 'subagent' ||
    role === 'style-analyzer' ||
    role === 'decon' ||
    role === 'p4style' ||
    role === 'atlas-authoring'
  ) {
    return false;
  }
  return true;
}

export {
  PERSONA_SANITIZED_TOOL_IDS,
  shouldSanitizeToolArgs,
  sanitizePersonaQuirksFromPayload,
  sanitizePersonaQuirksFromText,
  type SanitizedPayloadResult,
  type SanitizedTextResult,
} from './personaOutputSanitizer';
