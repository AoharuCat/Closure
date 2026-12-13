/** Display names only; invocation always uses the original skill identifier. */
export const BUILTIN_SKILL_NAME_KEYS: Readonly<Record<string, string>> = {
  // Built-in methodologies (7)
  'desire-emotion-method': 'agent.methodDesireEmotion',
  'four-causes-method': 'agent.methodFourCauses',
  'information-gap-method': 'agent.methodInformationGap',
  'six-step-method': 'agent.methodSixStep',
  'character-architect': 'agent.methodCharacterArchitect',
  'world-system-architect': 'agent.methodWorldSystemArchitect',
  'anti-collapse-guardrails-method': 'agent.methodAntiCollapseGuardrails',
  // Built-in workflow & research skills (6)
  'cold-start-thorough': 'agent.skillColdStartThorough',
  'cold-start-backbone': 'agent.skillColdStartBackbone',
  'cold-start-lightweight': 'agent.skillColdStartLightweight',
  'search-boost-fast': 'agent.skillSearchBoostFast',
  'search-boost-complex': 'agent.skillSearchBoostComplex',
  'character-naming': 'agent.skillCharacterNaming',
  // Built-in narrative architecture, scene storycraft & character craft skills (3)
  'narrative-depth-architect': 'agent.skillNarrativeDepthArchitect',
  'scene-storycraft-director': 'agent.skillSceneStorycraftDirector',
  'character-craft-architect': 'agent.skillCharacterCraftArchitect',
};

/**
 * Search-only bilingual aliases for built-in skills (never rendered as UI text;
 * display always resolves through `t(key)` in the active locale).
 */
const BUILTIN_SKILL_SEARCH_ALIASES: Readonly<Record<string, string>> = {
  'desire-emotion-method': '角色欲望与情绪 Character desire and emotion',
  'four-causes-method': '故事整体设计 Story foundations',
  'information-gap-method': '信息差与伏笔 Information gaps and foreshadowing',
  'six-step-method': '六步法场景设计 Six-step scene design',
  'character-architect': '角色架构师 Character Architect',
  'world-system-architect': '世界系统架构师 World System Architect',
  'anti-collapse-guardrails-method': '防写崩护栏法 Anti-Collapse Guardrails',
  'cold-start-thorough': '冷启动·深谋远虑 Cold Start · Thorough',
  'cold-start-backbone': '冷启动·骨架先行 Cold Start · Backbone',
  'cold-start-lightweight': '冷启动·轻装上阵 Cold Start · Lightweight',
  'search-boost-fast': '快速并行考据 Fast Parallel Research',
  'search-boost-complex': '深度多波考据 Deep Multi-Wave Research',
  'character-naming':
    '起名 命名 取名 改名 角色名 撞名 二游命名 考据 称谓 角色与世界命名师 Character Naming Character & World Namer',
  'narrative-depth-architect':
    '宏大叙事 深层母题 世界观 创世公理 同源悖论 能源即绝症 反派 救世 80/20 宿敌 剧情拓扑 多卷结构 悬疑反转 哲学隐喻 界面劫持 二游 原神 明日方舟 星铁 鸣潮 少前 1999 Narrative Depth Architect Worldbuilding Paradox Antagonist Dialectic',
  'scene-storycraft-director':
    '叙事演出 群像调度 导演 去摄像头化 主角存在感 三重义务 单章立人设 复调对白 微转折 去AI味 五维残卷 卷首语 微光蓄水 微物高潮 萨赫蛋糕 冲突带设定 Scene Storycraft Director Protagonist Gravity Polyphonic Dialogue',
  'character-craft-architect':
    '角色魂骨 角色设计 人物塑造 剥洋葱 三层人格 社交假面 白描 三锚点 反讽私物 待机微动作 异能同构 创伤即异能 剥壳弧 主角镜像 对照组 二次元角色 二游角色 破脸谱 角色魂骨与白描架构师 Character Craft Architect Character Soul Visual Prose Onion Persona Idle Micro-Actions Ironic Prop Foil Pairs',
};

export function methodologyDisplayName(name: string, t: (key: string) => string): string {
  const key = Object.prototype.hasOwnProperty.call(BUILTIN_SKILL_NAME_KEYS, name)
    ? BUILTIN_SKILL_NAME_KEYS[name]
    : undefined;
  return key ? t(key) : name;
}

export function methodologySearchAliases(name: string): string {
  return Object.prototype.hasOwnProperty.call(BUILTIN_SKILL_SEARCH_ALIASES, name)
    ? BUILTIN_SKILL_SEARCH_ALIASES[name]
    : '';
}
