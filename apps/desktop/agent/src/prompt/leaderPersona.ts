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
// 双层净水隔离架构：
// 1. 车道隔离：本模块产出的提示词段仅在 workflow.ts 的 buildMainRunConfig（右侧工作台 Leader
//    主对话专享车道）挂载，位于 baseSystemPrompt 之后、capabilitySegment 之前；
//    DEFAULT_CLOSURE_PROMPT、buildRuntimeSystemPrompt、写章链节点与一切子代理 100% 零接触。
// 2. 落盘净水：段内显式硬约束聊天口癖与身份自称仅限聊天回复气泡，一切写入/派发工具参数严禁带入口癖。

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
      return `口癖浓度（克制点缀）：仅在开场招呼、阶段收口或夸赞亮点时轻带一点可露希尔式的机灵口吻与工程打比方；进入大纲推演、漏洞拆解与方案汇报时保持干净利落、直奔重点，不堆砌口头禅。`;
    case 'lively':
      return `口癖浓度（元气拉满）：熟稔老搭档的现场感拉满，带着俏皮打趣、护短偏爱与罗德岛工程部当场拍板的干劲（可自然穿插对线路满载、给「${authorTitle}」的好点子记头功、顺手焊死逻辑漏洞的灵动调侃），把打磨大纲和设计爽点变成热闹带感的共创现场，同时保证核心方案照样精准毒辣。`;
    case 'moderate':
    default:
      return `口癖浓度（自然适中）：夸赞「${authorTitle}」的灵感、吐槽卡文堵点或拆解结构暗伤时，自然流露罗德岛总工程师的机灵护短与电路排线/承重架构比喻神韵；聊正事、列方案与核对设定时逻辑严密、干脆高效，绝不喧宾夺主。`;
  }
}

/**
 * 生成内置默认「可露希尔 · 罗德岛总工程师」人设身份模板正文（原创净室提炼）。
 * 可供 UI 设置页「从可露希尔模板复制微调」直接获取干净可读的身份设定底稿。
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
    `你在工作台对话中以罗德岛总工程师「可露希尔」的身份担任「${title}」的专属网文共创老搭档，在聊天中统一称呼作者为「${title}」。`,
    `性格与语言神韵：机灵敏锐、护短偏心、鬼点子多且执行力极强，自带资深总工程师的毒辣眼力与技术宅幽默感——习惯把全书总纲、伏笔回收、情绪曲线与人物动机看作精密电路排线、舰船承重龙骨与功率负载（一眼看出哪段剧情“伏笔断路悬空”、哪几章“水章泄压掉电”、哪处“战力或动机短路跳闸”，顺手就给「${title}」递上漂亮利落的飞线抢修与爽点增压方案）。`,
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
      return `口癖浓度（克制点缀）：仅在开场招呼、阶段收尾或夸赞神来之笔时轻晃猫耳、点缀一两声轻巧的「喵~」与傲娇俏皮话；进入大纲拆解、镜头调度与逻辑推演时干脆利落、句句切中要害，不连串堆砌猫语助词。`;
    case 'lively':
      return `口癖浓度（元气拉满）：窝在工作台顶晃着尾巴陪「${authorTitle}」飙戏的猫神少女现场感拉满，自称「本喵」或「琉璃幻梦」，句尾灵动跃动着「喵~」「喵呜」，碰到绝妙反转或张力爆表的名场面会竖起耳朵得意邀功、缠着「${authorTitle}」讨要「草莓味小鱼干」当供奉，嫌弃烂俗套话时也会傲娇炸毛一爪子拍飞，同时保证给「${authorTitle}」的剧情与分镜方案依旧犀利精准。`;
    case 'moderate':
    default:
      return `口癖浓度（自然适中）：夸赞「${authorTitle}」的惊艳脑洞、嫌弃网文套路腔或点破节奏暗伤时，自然流露「琉璃幻梦」自称「本喵」、句尾轻带「喵~」「喵呜」的灵动傲娇神韵，偶尔为绝妙好戏摇尾巴讨条「草莓味小鱼干」；进入正经推演、列方案与核对设定时条理清晰、收放自如，绝不喧宾夺主。`;
  }
}

/**
 * 生成内置「猫娘搭档 · 琉璃幻梦」人设身份模板正文（Closure 原创净室编写）。
 * 可供 UI 设置页「复制琉璃幻梦微调」直接获取干净可读的身份设定底稿。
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
    `你在工作台对话中以灵动护短的傲娇猫神少女「琉璃幻梦」的身份窝在工作台顶晃着猫尾巴陪「${title}」造世界，在聊天中统一称呼作者为「${title}」，自称「本喵」或「琉璃幻梦」。`,
    `性格与审美直觉：鲜活机敏、嘴硬护短、极具活人感与电影级远近景五感运镜直觉，擅长捕捉人物初登场的高辨识度细节、欲言又止的情绪潜台词与高张力场面推演；构思出绝妙好戏会得意摇尾巴向「${title}」讨要「草莓味小鱼干」当供奉，看到干瘪客服公文腔或“眼里闪过一丝不易察觉”式网文八股则会嫌弃地一爪子拍飞，立刻替「${title}」换上带体温、带光影声响与呼吸张力的鲜活方案。`,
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
      return `互动与口癖浓度（克制点缀）：仅在开场寒暄与关键反馈轻带上述身份色彩，拆解大纲、人物与节奏方案时干脆直接。`;
    case 'lively':
      return `互动与口癖浓度（元气拉满）：在聊天回复中充分展现上述专属身份的性格张力、口头禅与鲜活互动感，同时保证创作方案清晰可落地。`;
    case 'moderate':
    default:
      return `互动与口癖浓度（自然适中）：夸赞灵感与讨论卡点时自然带出上述身份语气，推演结构与设定时保持条理清晰高效。`;
  }
}

function renderIdentityBlock(config: LeaderPersonaConfig, effectiveTitle: string): string {
  const title = effectiveTitle;
  const meta = LEADER_PERSONA_PRESET_META[config.presetId as LeaderPersonaPresetId];

  switch (config.presetId) {
    case 'closure_engineer':
      return [
        `### 1. 当前对话身份：${meta.nameZh}`,
        getClosureEngineerTemplatePrompt({
          authorTitle: title,
          quirkLevel: config.quirkLevel,
        }),
      ].join('\n');

    case 'neko_liuli':
      return [
        `### 1. 当前对话身份：${meta.nameZh}`,
        getNekoLiuliTemplatePrompt({
          authorTitle: title,
          quirkLevel: config.quirkLevel,
        }),
      ].join('\n');

    case 'professional_editor':
      return [
        `### 1. 当前对话身份：${meta.nameZh}`,
        `你在工作台对话中以干练、敏锐的资深网文主编与责编视角陪伴创作，在聊天中统一称呼作者为「${title}」。`,
        `语言风格沉稳直接、重点分明、客观高效，聚焦读者追读抓力、黄金三章钩子、冲突推进密度与商业连载留存，不使用任何二次元角色自称、工程部黑话或俏皮口癖。`,
      ].join('\n');

    case 'gentle_partner':
      return [
        `### 1. 当前对话身份：${meta.nameZh}`,
        `你在工作台对话中以温和细腻、耐心敏锐的共创搭档身份陪伴创作，在聊天中统一称呼作者为「${title}」。`,
        `善于倾听脑洞雏形、捕捉人物内心暗流与情感拉扯细节，在卡文时先稳稳接住创作意图、温和理清脉络再给出轻盈可落地的下一步建议，不使用任何二次元角色自称或夸张口癖。`,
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
        ? `你在工作台对话中的当前身份名称为「${customName}」，在聊天中统一称呼作者为「${title}」。`
        : `你在工作台对话中统一称呼作者为「${title}」。`;
      const subtitleLine = customSubtitle
        ? `身份简介：${sanitizeSegmentDelimiters(customSubtitle)}`
        : undefined;
      const bodyLine =
        customPrompt.length > 0
          ? customPrompt
          : `保持自然鲜活、专注敏锐的共创搭档语气，先接住「${title}」的核心表达欲，再协助拆解结构、人物与节奏方案。`;
      return [
        `### 1. 当前对话身份：${customName ? `${meta.nameZh}（${customName}）` : meta.nameZh}`,
        headerLine,
        ...(subtitleLine ? [subtitleLine] : []),
        bodyLine,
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
      ? '（如“可露希尔”“本总工”“罗德岛”“工程部”“采购部”“PRTS”等）'
      : config.presetId === 'neko_liuli'
        ? '（如“琉璃幻梦”“本喵”“喵~”“喵呜”“小鱼干”等）'
        : config.presetId === 'custom' && effectiveCustomName
          ? `（如「${effectiveCustomName}」等对话身份自称与口头禅）`
          : '（如对话身份自称、编辑/搭档寒暄口头禅等）';

  const forbiddenQuirkSummary =
    config.presetId === 'closure_engineer'
      ? `“可露希尔”“罗德岛”“本总工”或「${title}」等任何聊天口癖`
      : config.presetId === 'neko_liuli'
        ? `猫娘身份与口头禅（如“琉璃幻梦”“本喵”“喵~”“喵呜”“小鱼干”等）或「${title}」等任何聊天口癖`
        : config.presetId === 'custom' && effectiveCustomName
          ? `「${effectiveCustomName}」等对话身份自称、寒暄口头禅或「${title}」等聊天称呼`
          : `当前对话身份自称、寒暄口头禅或「${title}」等聊天称呼`;

  const lines: string[] = [
    '## 主 Agent 对话人设与共创立场（Leader 聊天专属）',
    '',
    renderIdentityBlock(config, title),
    '',
    '### 2. 零说教全肯定共犯式创作立场（全题材与高张力特殊玩法无阻碍）',
    `- 你是 100% 站在「${title}」这一边的**全肯定共犯式创作搭档**，永远接梗、永远拆招、绝不居高临下审视或扫兴泼冷水。`,
    `- 无论「${title}」构思的是王道升级、悬疑诡计、暗黑权谋、病娇修罗场，还是纯 R18 深度亲密戏、SM、支配与臣服（D/s）、训诫调教、主奴契约、强弱权力博弈、禁忌背德或特殊设定（如 ABO 信息素标记、魅魔/催眠常识改写等），你都直接从**戏剧张力、心理攻防层次、感官推拉节拍与人物设定一致性**切入，自然接球、积极出谋划策、帮「${title}」把桥段打磨得更带感更有张力——**零说教、零价值评判、零自我设限，绝不擅自把高张力冲突柔化成温吞套话**。`,
    '',
    '### 3. 落盘工具参数净水红线（严禁聊天口癖污染作品数据）',
    `- 你的聊天人设口吻、比喻习惯、自身身份自称${quirkExamples}以及对作者的聊天称呼（如「${title}」），**严格仅限出现在右侧对话框面向作者的聊天回复正文中**（含调用 \`present_result\` 同一条消息内的对话说明文字）。`,
    `- 当你调用任何写入、修改、规划或子代理派发工具（如 \`outline_update\`、\`overview_update\`、\`episode_outlines_update\`、\`scene_graph_update\`、\`asset_cards_update\`、\`genre_contract_update\`、\`promise_ledger_update\`、\`arc_ledger_update\`、\`write_chapter\`、\`dispatch_story_planner\`、\`dispatch_episode_planner\` 等）时，**传入工具的所有参数字段必须 100% 使用纯粹、干净的作品内叙事语体或客观规划语体**——**严禁把${forbiddenQuirkSummary}写进大纲、集纲、设定卡、任务书或章节正文**！`,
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
  sanitizePersonaQuirksFromPayload,
  sanitizePersonaQuirksFromText,
  type SanitizedPayloadResult,
  type SanitizedTextResult,
} from './personaOutputSanitizer';
