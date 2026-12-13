import { translateOr } from '../../shared/i18n/useI18n';
import type { NavPage } from '../../shared/store/types';

export type TourStepId =
  | 'overview-guardrails'
  | 'structure-cockpit'
  | 'setting-locks'
  | 'world-atlas'
  | 'writing-k1-drawer'
  | 'workbench-director';

export type TourPlacementSide = 'bottom' | 'top' | 'left' | 'right' | 'center';

export interface TourStepDefinition {
  id: TourStepId;
  index: number;
  activePage: NavPage;
  acceptedPages?: readonly NavPage[];
  agentPanelOpen: boolean;
  selectors: readonly string[];
  preferredSide: Exclude<TourPlacementSide, 'center'>;
  cutoutPadding?: number;
  supportsAtlasGraphToggle?: boolean;
  titleZh: string;
  titleEn: string;
  bodyZh: string;
  bodyEn: string;
  hintZh: string;
  hintEn: string;
}

export const TOUR_STEPS: readonly TourStepDefinition[] = [
  {
    id: 'overview-guardrails',
    index: 0,
    activePage: 'overview',
    agentPanelOpen: false,
    selectors: ['[data-tour-target="tour-overview-guardrails"]', '.overview-setup-deck'],
    preferredSide: 'bottom',
    cutoutPadding: 8,
    titleZh: '立项总览、流派联动与防写崩护栏',
    titleEn: 'Project Overview, Genre Presets & Guardrails',
    bodyZh:
      '查看《魔法少女米浴》的双轨连载配置与六大防写崩护栏（战力/经济上限、世界铁律、禁词表与分卷规划）；开新书时还可在此一键联动流派模板，并搭配左侧「手艺」全局知识与预设中心统一全书文风标尺。',
    bodyEn:
      'Inspect Magical Girl Rice Shower’s dual-track setup and six anti-collapse guardrails (power/economy ceilings, world laws, forbidden terms, and volume pacing). For your own books, apply one-click genre presets here alongside the global Knowledge & Presets Center in Craft.',
    hintZh: '点击下方高亮区即可查看定位卡、流派联动与分卷规划。',
    hintEn:
      'Click directly inside the spotlight to explore scale cards, genre presets, and volume bars.',
  },
  {
    id: 'structure-cockpit',
    index: 1,
    activePage: 'structure',
    agentPanelOpen: false,
    selectors: [
      '[data-tour-target="tour-structure-cockpit"]',
      '.structure-main',
      '.structure-page',
      '[data-tour-target="tour-structure-ch4-anchor"]',
      '[data-tour-target="tour-structure-ch04-node"]',
    ],
    preferredSide: 'left',
    cutoutPadding: 6,
    titleZh: '情节结构 V3 与同构驾驶舱',
    titleEn: 'Plot Structure V3 & Isomorphic Cockpit',
    bodyZh:
      '上方因果骨架与下方章节工作台共享同一条时间轨道，内置情节结构 V3 的情绪蓄水池、伏笔雷达与反转公平性检视——多条暗线如何在第 4 章《钟楼交汇》收束、伏笔何处埋设与回收，一屏锁步对照。',
    bodyEn:
      'The upper causal skeleton and lower chapter workbench share unified tracks—pairing Plot Structure V3’s tension reservoir, foreshadowing radar, and twist-fairness checks so you can trace storylines converging at Chapter 4’s Belltower node.',
    hintZh: '悬停第 4 章《钟楼交汇》节点或左侧故事线泳道，体验上下两区同构锁步高亮。',
    hintEn: 'Hover the Chapter 4 node or storyline lanes to trigger lockstep highlighting.',
  },
  {
    id: 'setting-locks',
    index: 2,
    activePage: 'setting',
    agentPanelOpen: false,
    selectors: ['[data-tour-target="tour-setting-workspace"]', '.setting-layout'],
    preferredSide: 'left',
    cutoutPadding: 8,
    titleZh: '设定集、S/A/B/C 梯级与写定锁',
    titleEn: 'Lore Codex, S/A/B/C Tiers & Author Locks',
    bodyZh:
      '设定卡支持 S/A/B/C 角色梯级、字段级写定锁（AuthorLock）与自定义境界/经济/势力系统表。这里聚焦米浴「守夜人·蓝蔷薇」双马甲知情白名单与按章演化轨迹，严防未揭秘章节说漏嘴或 AI 擅改核心人设。',
    bodyEn:
      'Lore cards support S/A/B/C character tiers, field-level AuthorLock protection, and custom power/economy/faction tables. Here you can inspect Rice Shower’s “Nightwatch · Blue Rose” dual-identity whitelist and chapter-bounded state evolution.',
    hintZh: '可直接在列表中点击切换角色或地点设定卡，查看知情边界与核心保护锁。',
    hintEn:
      'Click character or location cards directly inside the spotlight to inspect visibility boundaries and locks.',
  },
  {
    id: 'world-atlas',
    index: 3,
    activePage: 'world_map',
    acceptedPages: ['world_map', 'character_graph'],
    agentPanelOpen: false,
    selectors: [
      '[data-tour-target="tour-world-atlas"]',
      '[data-tour-target="tour-character-graph"]',
    ],
    preferredSide: 'bottom',
    cutoutPadding: 8,
    supportsAtlasGraphToggle: true,
    titleZh: '世界图册 Atlas、关系网与世界模拟',
    titleEn: 'World Atlas, Character Graph & World Sim',
    bodyZh:
      '圣翠特学园都市图册锚定钟楼、宿舍与阵营迷雾路线，杜绝跨区“瞬移”穿帮；切换按章过滤的角色关系网可追踪认知张力，长篇连载中还可配合左侧「世界」与「时间线」推进世界模拟暗流推演与平行分支对比。',
    bodyEn:
      'St. Strait Academy City’s Atlas anchors landmarks, travel routes, and faction fog to prevent spatial teleportation bugs; toggle to the chapter-scoped Character Graph for viewpoints, or pair with World & Timeline sidebars for World Simulation and What-if branches.',
    hintZh: '点击下方快捷切换钮，可即时对比「世界图册」与「角色关系网」。',
    hintEn: 'Use the quick toggle below to switch between World Atlas and Character Graph.',
  },
  {
    id: 'writing-k1-drawer',
    index: 4,
    activePage: 'writing',
    agentPanelOpen: false,
    selectors: ['[data-tour-target="tour-writing-stage"]', '.writing-preserved'],
    preferredSide: 'left',
    cutoutPadding: 8,
    titleZh: '执笔台、前文防剧透参考栏与视觉联动',
    titleEn: 'Writing Stage, Prior-Chapter Reference & Visual Studio',
    bodyZh:
      '执笔第 3 章《旧钟楼的停摆指针》时，系统自动锁定第 2 章末前文基线（防剧透掉马），隔离番外剧透并以 0 费用本地去 AI 味保护角色台词与口癖；完稿后自动回写五轴世界状态，左侧「生图」原生视觉工坊亦可随时同步角色与场景视觉锚点。',
    bodyEn:
      'Drafting Chapter 3 locks the prior-chapter baseline (end of Chapter 2) to prevent spoilers, shields interlude spoilers, and runs zero-cost local anti-cliché checks that protect character dialogue and voice. Completed chapters auto-extract world updates, and Visual Studio keeps character and scene visual anchors in sync.',
    hintZh: '可在稿件顶栏展开「参考抽屉」查看当前章事实边界，或在左侧导航探索「生图」视觉工坊。',
    hintEn:
      'Open the Reference Drawer in the toolbar to inspect prior-chapter facts, or explore Visual Studio in the left nav.',
  },
  {
    id: 'workbench-director',
    index: 5,
    activePage: 'writing',
    agentPanelOpen: true,
    selectors: ['[data-tour-target="tour-agent-replay"]', '.agent-panel'],
    preferredSide: 'left',
    cutoutPadding: 6,
    titleZh: '导演工作台、多维审校与起航收官',
    titleEn: 'Director Workbench, Cited Review & Launch',
    bodyZh:
      '在右侧导演工作台可自由切换陪伴搭档语气，检阅 11 维细纲体检、多维带引证审校与词级润色 Diff——聊天鲜活而落盘正文零串味；真实创作中还可随时召开多模型议会、运行真多开深度推演与共读工作台（多标签并行、独立影子分支合并、断点恢复）及拆书蒸馏，或从顶栏「帮助」随时重开全功能速览。',
    bodyEn:
      'Switch companion tones in the right-hand Director Workbench while inspecting 11-D outline checkups, cited multi-dimensional reviews, and word-level prose diffs—expressive chat with 100% pure prose. In real books, convene the Multi-Model Council, run multi-tab Deep Inquiry & Co-Reading sessions (parallel tabs, isolated shadow-branch merges, crash recovery) and book deconstruction, or reopen the Feature Overview anytime from Help.',
    hintZh: '体验完毕后可一键退出沙盒创建你的第一部作品，或留在示范书中自由翻阅。',
    hintEn: 'Exit the sandbox to create your first work, or stay to browse freely.',
  },
] as const;

export interface TourCopy {
  stepCounter: (current: number, total: number) => string;
  prev: string;
  next: string;
  skip: string;
  switchToCharacterGraph: string;
  switchToWorldAtlas: string;
  finishPrimaryCta: string;
  finishSecondaryCta: string;
  dialogAriaLabel: string;
  bannerTitle: string;
  bannerSubtitle: string;
  bannerRestartTour: string;
  bannerResetSandbox: string;
  bannerExitCreate: string;
  welcomeOpenShowcase: string;
  welcomeOpenWizard: string;
  welcomeResumeWizard: (step: number, total: number) => string;
  welcomeOpenWhatsNew: string;
  aboutReopenWizard: string;
  aboutOpenWhatsNew: string;
  aboutOpenShowcaseTour: string;
  topBarHelpOnboarding: string;
  topBarHelpWhatsNew: string;
  topBarHelpShowcase: string;
  paletteReopenWizard: string;
  paletteOpenWhatsNew: string;
  paletteOpenShowcaseTour: string;
  sandboxReadonlyIntercept: string;
}

const TOUR_FALLBACK_EN = {
  stepCounter: 'Stop {current} / {total}',
  prev: 'Previous',
  next: 'Next Stop',
  skip: 'Skip Tour',
  switchToCharacterGraph: 'View Character Graph',
  switchToWorldAtlas: 'Back to World Atlas',
  finishPrimaryCta: 'Exit Demo & Create My First Work',
  finishSecondaryCta: 'Stay & Browse Demo Freely',
  dialogAriaLabel: 'Magical Girl Rice Shower Live Spotlight Tour',
  bannerTitle: 'Virtual Demo Sandbox · Magical Girl Rice Shower',
  bannerSubtitle:
    'Sandbox exploration never enters your real bookshelf or consumes any model quota',
  bannerRestartTour: 'Restart 6-Stop Tour',
  bannerResetSandbox: 'Reset Sandbox',
  bannerExitCreate: 'Exit & Create My Work',
  welcomeOpenShowcase: 'Try Magical Girl Rice Shower Live Demo',
  welcomeOpenWizard: 'First-Run Setup Wizard',
  welcomeResumeWizard: 'Resume Onboarding (Step {step}/{total})',
  welcomeOpenWhatsNew: 'Feature Overview',
  aboutReopenWizard: 'Reopen First-Run Setup Wizard',
  aboutOpenWhatsNew: 'View Feature Overview',
  aboutOpenShowcaseTour: 'Open Magical Girl Rice Shower Live Tour',
  topBarHelpOnboarding: 'Onboarding Guide',
  topBarHelpWhatsNew: 'Feature Overview',
  topBarHelpShowcase: 'Try Demo Book: Magical Girl Rice Shower',
  paletteReopenWizard: 'Reopen First-Run Setup Wizard',
  paletteOpenWhatsNew: 'Open Feature Overview (What’s New)',
  paletteOpenShowcaseTour: 'Open Magical Girl Rice Shower Live Tour',
  sandboxReadonlyIntercept:
    'This is a read-only zero-billing showcase sandbox. Create your own work to connect models and chat freely.',
} as const;

export const TOUR_STEP_I18N_KEY_MAP: Readonly<Record<TourStepId, string>> = {
  'overview-guardrails': 'overviewGuardrails',
  'structure-cockpit': 'structureCockpit',
  'setting-locks': 'settingLocks',
  'world-atlas': 'worldAtlas',
  'writing-k1-drawer': 'writingK1Drawer',
  'workbench-director': 'workbenchDirector',
};

export function getTourCopy(locale?: string | null): TourCopy {
  const activeLocale = typeof locale === 'string' && locale.trim() ? locale : 'zh-CN';
  const pick = <K extends keyof typeof TOUR_FALLBACK_EN>(
    key: K,
    vars?: Record<string, string | number>,
  ): string => translateOr(activeLocale, `guide.tour.${key}`, TOUR_FALLBACK_EN[key], vars);

  return {
    stepCounter: (current, total) => pick('stepCounter', { current, total }),
    prev: pick('prev'),
    next: pick('next'),
    skip: pick('skip'),
    switchToCharacterGraph: pick('switchToCharacterGraph'),
    switchToWorldAtlas: pick('switchToWorldAtlas'),
    finishPrimaryCta: pick('finishPrimaryCta'),
    finishSecondaryCta: pick('finishSecondaryCta'),
    dialogAriaLabel: pick('dialogAriaLabel'),
    bannerTitle: pick('bannerTitle'),
    bannerSubtitle: pick('bannerSubtitle'),
    bannerRestartTour: pick('bannerRestartTour'),
    bannerResetSandbox: pick('bannerResetSandbox'),
    bannerExitCreate: pick('bannerExitCreate'),
    welcomeOpenShowcase: pick('welcomeOpenShowcase'),
    welcomeOpenWizard: pick('welcomeOpenWizard'),
    welcomeResumeWizard: (step, total) => pick('welcomeResumeWizard', { step, total }),
    welcomeOpenWhatsNew: pick('welcomeOpenWhatsNew'),
    aboutReopenWizard: pick('aboutReopenWizard'),
    aboutOpenWhatsNew: pick('aboutOpenWhatsNew'),
    aboutOpenShowcaseTour: pick('aboutOpenShowcaseTour'),
    topBarHelpOnboarding: pick('topBarHelpOnboarding'),
    topBarHelpWhatsNew: pick('topBarHelpWhatsNew'),
    topBarHelpShowcase: pick('topBarHelpShowcase'),
    paletteReopenWizard: pick('paletteReopenWizard'),
    paletteOpenWhatsNew: pick('paletteOpenWhatsNew'),
    paletteOpenShowcaseTour: pick('paletteOpenShowcaseTour'),
    sandboxReadonlyIntercept: pick('sandboxReadonlyIntercept'),
  };
}
