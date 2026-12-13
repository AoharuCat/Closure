import {
  GENRE_PLOT_RULER_PRESETS,
  PERFORMANCE_MOTIVATION_LABELS,
  PHILOSOPHY_OPERATIONAL_RULES,
  PHILOSOPHY_SHORT_LABELS,
  resolveAllowAdultFromContentMode,
  resolveEffectivePhilosophyLens,
  resolveGenrePresetBundle,
  type BoxScriptBudget,
  type CreativePhilosophy,
  type EffectivePhilosophyLensResolution,
  type EpisodeDramaticBudget,
  type GenreBundleContentMode,
  type OpeningMode,
  type ResolvedGenrePresetBundle,
  type SceneCraftBlueprint,
  type StructureStrictness,
} from '@closure/shared-contracts';

// ── Wave 10.1B：写前主动注入编译器（Playbook 紧凑法则 <= 400 字 + 分章型 wave7-*.md 精华指引）──
// L0 StaticBookBone & Brief Compiler 共享确定性 Playbook 法则块（全龄隔离）+ 分章型 wave7 理论指针与执行提醒。

export const PLAYBOOK_PREWRITE_MAX_CHARS = 400;
export const WAVE7_GUIDANCE_MAX_CHARS = 450;

interface CompactPlaybookDoctrineEntry {
  readonly playbookId: string;
  readonly adultOnly: boolean;
  readonly coreEngine: string;
  readonly fatalPitfalls: string;
}

const PLAYBOOK_COMPACT_DOCTRINES: Readonly<Record<string, CompactPlaybookDoctrineEntry>> =
  Object.freeze({
    'playbook-xianxia': {
      playbookId: 'playbook-xianxia',
      adultOnly: false,
      coreEngine: '受限蓄压→前提机缘破境→当众越级显圣→因果四重结算；活棋手对手各有私利与认知盲区。',
      fatalPitfalls: '禁开篇境界百科、禁纨绔降智循环挑衅、禁换地图删档重置与越阶零损耗。',
    },
    'playbook-urban': {
      playbookId: 'playbook-urban',
      adultOnly: false,
      coreEngine:
        '真实社会规则与行业颗粒度内靠认知差、专业手腕与合规杠杆翻盘；财富与权责皆有实账。',
      fatalPitfalls: '禁财富凭空暴涨、禁对手降智送脸、禁伪金融黑话悬浮与无蝴蝶效应全知开挂。',
    },
    'playbook-history': {
      playbookId: 'playbook-history',
      adultOnly: false,
      coreEngine:
        '钱粮兵马实据与制度礼法框架内以小步微调撬动大势；权谋靠账册缺口、利益站位与阳谋。',
      fatalPitfalls: '禁无视后勤万里瞬移、禁脱离生产力搓现代工业品、禁现代职场黑话与反派自爆。',
    },
    'playbook-mystery': {
      playbookId: 'playbook-mystery',
      adultOnly: false,
      coreEngine: '反常物证与时间死结切入，以公平线索链、多重误导与行为黑箱逐环击穿防线。',
      fatalPitfalls: '禁恶意藏线索靠直觉破案、禁凶手落网万字自白、禁时间线与物理常识穿帮。',
    },
    'playbook-scifi': {
      playbookId: 'playbook-scifi',
      adultOnly: false,
      coreEngine: '核心技术或环境变量重写制度与伦理，在能量/物资/时延硬约束下展开理性生存博弈。',
      fatalPitfalls: '禁空壳科技术语换皮玄幻、禁物理尺度随剧情横跳、禁日常看不出灾变损耗。',
    },
    'playbook-romance': {
      playbookId: 'playbook-romance',
      adultOnly: false,
      coreEngine: '吸引力与立场阻碍双向拉扯，按萌芽→试探→动摇→确认阶梯推进，细节藏糖与事业并行。',
      fatalPitfalls: '禁工业糖精一见钟情、禁不长嘴人工误会、禁侵犯边界包装深情与女主事业掉线。',
    },
    'rule-horror-time-loop': {
      playbookId: 'rule-horror-time-loop',
      adultOnly: false,
      coreEngine: '日常异化×矛盾守则陷阱×试错磨损账本×权限盲区逻辑反杀；每次轮回换取硬坐标。',
      fatalPitfalls: '禁一次抛20条冗长守则、禁后期战力硬拆怪谈、禁轮回原样复读已知路径水字数。',
    },
    'infinite-stream-god-squad': {
      playbookId: 'infinite-stream-god-squad',
      adultOnly: false,
      coreEngine: '高概念短副本密斗与小队RPG养成双螺旋咬合，靠代价型机制BD在信息不对称中破局。',
      fatalPitfalls: '禁照抄原著走过场、禁技能道具堆垃圾写后即忘、禁降智发便当与中后期队友掉线。',
    },
    'system-panel-life-sim': {
      playbookId: 'system-panel-life-sim',
      adultOnly: false,
      coreEngine: '确定性肝帝正反馈与模拟信息差破局，绑定稀缺燃料闭环与破限质变词条。',
      fatalPitfalls: '禁每章贴完整属性大表水字数、禁手握模拟器仍降智踩坑、禁模拟写成流水账。',
    },
    'clan-cultivation-kingdom-building': {
      playbookId: 'clan-cultivation-kingdom-building',
      adultOnly: false,
      coreEngine: '资产复利可视化与家族代际群像，钉死汇率产线与三方地缘博弈，七分经营三分战火。',
      fatalPitfalls: '禁族人全成吸血包袱、禁字辈人名爆炸脸盲、禁科技无试错跃迁与外挂跳过经营期。',
    },
    'behind-scenes-masquerade-fourth-crisis': {
      playbookId: 'behind-scenes-masquerade-fourth-crisis',
      adultOnly: false,
      coreEngine: '戏剧反讽与多视角信息差驱动幕后造神/第四天灾，马甲语态符号阵营三隔离。',
      fatalPitfalls: '禁本体过早掉马沦为打怪文、禁论坛水帖震惊占比超半、禁左右互搏无世界改变。',
    },
    'apocalypse-hoarding-cyber-evo': {
      playbookId: 'apocalypse-hoarding-cyber-evo',
      adultOnly: false,
      coreEngine: '灾变倒计时或义体断供死线下建立能源/负荷硬账，等价交易并从守家转向远征博弈。',
      fatalPitfalls: '禁囤货报菜名水十章、禁手握空间仍装穷受气、禁赛博只堆霓虹术语不写生存痛感。',
    },
    'crematorium-broken-mirror': {
      playbookId: 'crematorium-broken-mirror',
      adultOnly: false,
      coreEngine: '心死临界切割引发权力反转与尊严清算，火葬场篇幅须达前期委屈2-3倍且独立立身。',
      fatalPitfalls: '禁虐十万字两章原谅、禁离开后靠另人拯救、禁把错全甩女配下药洗白。',
    },
    'transmigration-mind-reading-melon': {
      playbookId: 'transmigration-mind-reading-melon',
      adultOnly: false,
      coreEngine: '双声道口语心声反差喜剧与密集吃瓜爆梗，严守读心范围与消音禁制防全盘剧透。',
      fatalPitfalls: '禁心声背百科设定、禁虐后包饺子原谅、禁全靠私生活单一黑料审美疲劳。',
    },
    'ancient-household-intrigue-marriage': {
      playbookId: 'ancient-household-intrigue-marriage',
      adultOnly: false,
      coreEngine: '礼法框架下严分公账私产与四柱清册，以商道实业和阳谋机锋破局独立立身。',
      fatalPitfalls: '禁春药落水巫蛊三板斧、禁礼法前后双标、禁全靠王爷天降摆平与现代网梗出戏。',
    },
    'quick-transmigration-villain-redemption': {
      playbookId: 'quick-transmigration-villain-redemption',
      adultOnly: false,
      coreEngine: '多世界高概念变奏与反派切片救赎，首章落修罗场、18章内完成破冰拔刺掀桌收官。',
      fatalPitfalls: '禁各世界套路复读、禁系统电击强迫降智任务、禁无故抹黑原著人物或全员BE。',
    },
    'acg-fanfic-canon-redemption': {
      playbookId: 'acg-fanfic-canon-redemption',
      adultOnly: false,
      coreEngine:
        '名场面坐标切入、三层灵魂锚点守神韵，用实动作撬动蝴蝶效应改命并给救活角色新戏份。',
      fatalPitfalls: '禁角色OOC变舔狗、禁二设当一设、禁救活后变背景板、禁照抄原著台词与黑话堆砌。',
    },
    'light-novel-shuraba-misunderstanding-comedy': {
      playbookId: 'light-novel-shuraba-misunderstanding-comedy',
      adultOnly: false,
      coreEngine:
        '信息错位与表里反差驱动轻喜剧，迪化脑补依托专业逻辑巧合，日常七分幽默配卷末真挚。',
      fatalPitfalls: '禁修罗场写成恶毒宅斗、禁尬脚日系翻译腔、禁迪化原地复读三十章不推关系。',
    },
    'r18-high-tension-taboo-romance': {
      playbookId: 'r18-high-tension-taboo-romance',
      adultOnly: true,
      coreEngine: '体面假面逐寸剥落与权力位阶拉锯，以60%情绪视线博弈+40%五感氛围递进推动关系质变。',
      fatalPitfalls:
        '禁油腻霸总套话与机械动作流水账、禁无拉扯仓促直奔主题、禁违背作品性别代词与骨相。',
    },
    'r18-special-setting-abo-succubus': {
      playbookId: 'r18-special-setting-abo-succubus',
      adultOnly: true,
      coreEngine:
        '抑制剂失效/共生契约等特殊体质直驱，现实触感与气味/精神图景双通道共振且守角色骨相。',
      fatalPitfalls:
        '禁冰冷解剖学报告腔、禁角色进亲密戏突然OOC、禁设定规则前后打架与缺少真心验证。',
    },
  });

export interface CompilePlaybookDoctrineInput {
  genreTags?: readonly string[] | null;
  contentMode?: GenreBundleContentMode;
  /** 显式覆盖是否解锁成人向（传入时优先于 contentMode；未传时从 contentMode Fail-Closed 解析）。 */
  allowAdult?: boolean;
  /** 无标签命中时是否回落默认都市包（默认 false：Omission over Stub，避免污染无标签测试/冷启项目）。 */
  allowFallback?: boolean;
}

export interface CompiledPlaybookDoctrine {
  readonly bundle: ResolvedGenrePresetBundle;
  readonly playbookId: string;
  readonly allowAdult: boolean;
  readonly text: string;
  readonly charLength: number;
}

function clampCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return chars.join('');
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

/**
 * 确定性编译紧凑题材写前法则块（严格 `<= 400` 字、零易变计数、KV-Cache 稳定）：
 * - 经 `resolveGenrePresetBundle` 按 `genre_tags` + `contentMode` 路由；
 * - 全年龄模式（`allowAdult === false`）物理剥离所有 `adult_only` Playbook 与 R18 标尺；
 * - 包含「核心引擎 / 节奏标尺锚点 / 暴雷死穴」三要素。
 */
export function compileCompactGenrePlaybookDoctrine(
  input: CompilePlaybookDoctrineInput,
): CompiledPlaybookDoctrine | null {
  const rawTags = Array.isArray(input.genreTags)
    ? input.genreTags
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim())
    : [];
  if (rawTags.length === 0 && !input.allowFallback) {
    return null;
  }

  const allowAdult =
    input.allowAdult !== undefined
      ? Boolean(input.allowAdult)
      : resolveAllowAdultFromContentMode(input.contentMode);

  const bundle = resolveGenrePresetBundle(rawTags, { allowAdult });

  const hasDirectKnownPlaybookTag = rawTags.some((tag) => {
    const entry = PLAYBOOK_COMPACT_DOCTRINES[tag];
    return Boolean(entry && (allowAdult || !entry.adultOnly));
  });

  if (bundle.isFallback && !hasDirectKnownPlaybookTag && !input.allowFallback) {
    return null;
  }

  const candidatePlaybookIds = [
    ...bundle.playbookIds,
    ...rawTags.filter((t) => Boolean(PLAYBOOK_COMPACT_DOCTRINES[t])),
  ];

  const selectedDoctrine = candidatePlaybookIds
    .map((id) => PLAYBOOK_COMPACT_DOCTRINES[id])
    .find((entry): entry is CompactPlaybookDoctrineEntry =>
      Boolean(entry && (allowAdult || !entry.adultOnly)),
    );

  if (!selectedDoctrine) {
    return null;
  }

  const ruler = GENRE_PLOT_RULER_PRESETS[bundle.plotRulerKey];
  const safeRuler = ruler && (allowAdult || ruler.adultOnly !== true) ? ruler : undefined;
  const rulerAnchor = safeRuler
    ? `单元${safeRuler.unitChapterSpanBand.p25}-${safeRuler.unitChapterSpanBand.p75}章，卖点断粮≤${safeRuler.sellingPointMaxStarvationChapters}章；${safeRuler.coreRhythmFormula}`
    : '单章有位移、3-10章闭环兑现，高潮后留半章呼吸。';

  const headerLabel =
    bundle.isFallback && hasDirectKnownPlaybookTag
      ? selectedDoctrine.playbookId
      : bundle.primary.label;

  const rawText = [
    `【写前题材法则｜${headerLabel} (${selectedDoctrine.playbookId})】`,
    `- 核心引擎：${selectedDoctrine.coreEngine}`,
    `- 节奏标尺：${rulerAnchor}`,
    `- 暴雷死穴：${selectedDoctrine.fatalPitfalls}`,
  ].join('\n');

  const clamped = clampCodePoints(rawText, PLAYBOOK_PREWRITE_MAX_CHARS);
  return {
    bundle,
    playbookId: selectedDoctrine.playbookId,
    allowAdult,
    text: clamped,
    charLength: Array.from(clamped).length,
  };
}

// ── 分章型 wave7-*.md 核心理论指针与精炼执行提醒 ──

export type Wave7TheoryId =
  | 'wave7-plotlines-expectations-golden-opening'
  | 'wave7-climax-twists-fourfold-settlement'
  | 'wave7-sabc-character-tiers'
  | 'wave7-dialogue-subtext-and-cast-budget'
  | 'wave7-perspectives-infogap-channels'
  | 'wave7-scene-narration-dialogue-and-hud';

export type ChapterGuidanceCategory =
  | 'golden_opening'
  | 'climax_settlement'
  | 'dialogue_ensemble'
  | 'pov_infogap'
  | 'scene_camera_hud';

export type OpeningGenreCrisisBranch =
  | 'daily_character_hook'
  | 'composite_dual_beat'
  | 'urgent_small_crisis';

const DAILY_SLICE_GENRE_RE =
  /都市|文娱|日常|种田|甜宠|言情|恋爱|校园|美食|治愈|生活|轻喜剧|职场|轻小说|轻百|百合|双女主|萌宠|温情|烟火|urban|romance|daily|slice|entertainment|light.?novel/i;
const CRISIS_ACTION_GENRE_RE =
  /玄幻|仙侠|奇幻|历史|军事|科幻|悬疑|末世|无限流|规则怪谈|武侠|修仙|高武|西幻|xianxia|fantasy|history|military|scifi|mystery|wuxia|apocalypse/i;

/** 自动题材开篇分流：日常×危机并存走双拍复合，纯日常免硬危机，其余走即时小危机。 */
export function resolveOpeningGenreCrisisBranch(
  genreTags?: readonly string[] | null,
  genre?: string | null,
): OpeningGenreCrisisBranch {
  const combined = [
    ...(Array.isArray(genreTags) ? genreTags : []),
    ...(typeof genre === 'string' ? [genre] : []),
  ].join(' ');
  if (!combined.trim()) return 'urgent_small_crisis';
  const hasDaily = DAILY_SLICE_GENRE_RE.test(combined);
  const hasCrisis = CRISIS_ACTION_GENRE_RE.test(combined);
  if (hasDaily && hasCrisis) return 'composite_dual_beat';
  if (hasDaily) return 'daily_character_hook';
  return 'urgent_small_crisis';
}

/** 根据 `openingMode` + 题材危机分流 + 章节序位动态编译开篇三章执行提醒。 */
export function buildGoldenOpeningReminder(input: {
  readonly openingMode?: OpeningMode | null;
  readonly structureStrictness?: StructureStrictness | null;
  readonly genreTags?: readonly string[] | null;
  readonly genre?: string | null;
  readonly targetOrdinal?: number;
}): string | null {
  if (
    input.openingMode === 'literary_freeform' ||
    input.structureStrictness === 'literary_freeform'
  ) {
    return null;
  }
  const mode: OpeningMode = input.openingMode ?? 'commercial_general';
  const branch = resolveOpeningGenreCrisisBranch(input.genreTags, input.genre);
  const chStep =
    input.targetOrdinal === 0
      ? 'Ch1'
      : input.targetOrdinal === 1
        ? 'Ch2'
        : input.targetOrdinal === 2
          ? 'Ch3'
          : 'Ch1-3';

  const branchClause =
    branch === 'daily_character_hook'
      ? '都市/日常/言情免外部硬危机，以人设反差、行业痛点或关系拉扯开局'
      : branch === 'composite_dual_beat'
        ? '双拍复合：表层以生活烟火与核心关系磁极立活人感，暗线轻触世界异常或大局前兆，Ch3顺势接轨主线（严禁硬塞生死打脸压扁情感主轴）'
        : 'Ch1即时小危机切入→Ch2干脆化解兑首回报→Ch3随动作精简世界观并立主线';

  if (mode === 'newbie_contract') {
    return `新人签约黄金开篇(${chStep})：前300字抛强抓手/卖点(旁白≤150字、零百科)、同场有名≤5人；${branchClause}；章末留强翻页钩。`;
  }
  return `黄金开篇(${chStep})：前300字冲突带设定(旁白≤180字、零百科)、同场有名≤5人、3章末兑首批回报；${branchClause}。`;
}

export interface ChapterWave7SignalInput {
  /** 0-based 章节序（0=第1章，1=第2章，2=第3章）；undefined 表示未知。 */
  targetOrdinal?: number;
  /** 开篇模式（`creative_brief.creative_philosophy?.openingMode`）。 */
  openingMode?: OpeningMode | null;
  /** 结构松紧度（`literary_freeform` 自动豁免商业黄金开篇强推）。 */
  structureStrictness?: StructureStrictness | null;
  /** 题材标签（用于都市/日常免硬危机 vs 玄幻/历史/科幻小危机分流）。 */
  genreTags?: readonly string[] | null;
  /** 主题材名（兜底分流）。 */
  genre?: string | null;
  /** 单元相位（setup / escalate / climax / harvest）。 */
  unitPhase?: string;
  /** 是否存在高潮/反转规划或 climax_stakes_card。 */
  hasClimaxPlan?: boolean;
  /** 本章是否存在 payoff 类型的 Promise 节拍。 */
  hasPayoffPromise?: boolean;
  /** 本章在场角色数（用于判定多角色对话/博弈章）。 */
  presentCharacterCount?: number;
  /** 本章在场 S/A 活棋手潜台词卡数量。 */
  agendaSubtextCount?: number;
  /** 写作规则配置的对白比重档位。 */
  dialogueRatioTier?: string;
  /** 本章生效的 info_release_map 操控指令数。 */
  manipulationDirectiveCount?: number;
  /** 本章是否有显式 mustHide / hintOnly 信息控制或马甲认知隔离。 */
  hasInfoControlOrMasquerade?: boolean;
  /** 本章是否挂载自定义系统表（HUD 纪律触发）。 */
  hasCustomSystemTables?: boolean;
  /** 本章切分的场景数。 */
  sceneCount?: number;
  /** 章节目标/标题/本集目的/场景概要合并检索文本（用于关键词信号识别）。 */
  chapterSignalText?: string;
  /**
   * 是否允许仅凭裸冷启动 `targetOrdinal === 0`（无其他项目设定/规则/剧情信号时）触发黄金开篇注入。
   * brief-compiler-node 在冷启动零衍生数据时传 `false` 以保持既有 Omission-over-Stub 契约。
   */
  allowBareColdStartOpening?: boolean;
  /** Wave 21A: Multi-scale non-exclusive philosophy lens inputs (`scene > episode > phase > book`). */
  creativePhilosophy?: CreativePhilosophy | null;
  phaseBudget?: BoxScriptBudget | null;
  episodeBudget?: EpisodeDramaticBudget | null;
  sceneBlueprint?: SceneCraftBlueprint | null;
}

export interface CompiledWave7Guidance {
  readonly categories: readonly ChapterGuidanceCategory[];
  readonly theoryPointers: readonly Wave7TheoryId[];
  readonly text: string;
  readonly charLength: number;
  readonly effectivePhilosophyLens?: EffectivePhilosophyLensResolution;
}

export const PHILOSOPHY_LENS_PREWRITE_MAX_CHARS = 420;

export interface CompiledPhilosophyCraftInjection {
  readonly effectivePhilosophyLens: EffectivePhilosophyLensResolution;
  readonly text: string;
  readonly charLength: number;
}

/**
 * Wave 21A: Non-exclusive multi-scale philosophy lens pre-write craft injection (`scene > episode > phase > book`).
 * Injects ONLY the active segment's operational rules + optional EP19 `performanceMotivation`,
 * and explicitly guards `plot_drive` / `setting_collision` / `theme_academy` against `emotion_drive`-only assumptions.
 */
export function compileEffectivePhilosophyCraftInjection(input: {
  book?: CreativePhilosophy | null;
  phaseBudget?: BoxScriptBudget | null;
  episodeBudget?: EpisodeDramaticBudget | null;
  scene?: SceneCraftBlueprint | null;
  maxChars?: number;
}): CompiledPhilosophyCraftInjection | null {
  const effectivePhilosophyLens = resolveEffectivePhilosophyLens({
    book: input.book,
    phaseBudget: input.phaseBudget,
    episodeBudget: input.episodeBudget,
    scene: input.scene,
  });
  const pm = input.scene?.staging?.performanceMotivation;
  if (effectivePhilosophyLens.effectiveArchetypes.length === 0 && !pm?.beatHook?.trim()) {
    return null;
  }

  const lines: string[] = [];
  if (effectivePhilosophyLens.effectiveArchetypes.length > 0) {
    const activeLabels = effectivePhilosophyLens.effectiveArchetypes
      .map((a) => `${PHILOSOPHY_SHORT_LABELS[a]}(${a})`)
      .join(' + ');
    const scopeTag = effectivePhilosophyLens.inherited
      ? `${effectivePhilosophyLens.source}`
      : `${effectivePhilosophyLens.source} 局部切换，基线=${effectivePhilosophyLens.bookBaseline.join('+') || '未设'}`;
    lines.push(`【写前创作观透镜｜${activeLabels}｜${scopeTag}】`);
    for (const arch of effectivePhilosophyLens.effectiveArchetypes) {
      lines.push(
        `- ${PHILOSOPHY_SHORT_LABELS[arch]}：${PHILOSOPHY_OPERATIONAL_RULES[arch].slice(0, 2).join('；')}。`,
      );
    }
    const hasEmotion = effectivePhilosophyLens.effectiveArchetypes.includes('emotion_drive');
    if (
      !hasEmotion &&
      effectivePhilosophyLens.effectiveArchetypes.some(
        (a) => a === 'plot_drive' || a === 'setting_collision' || a === 'theme_academy',
      )
    ) {
      lines.push('- 防偏斜边界：非情绪流段位不强行灌入高燃独白或廉价煽情，按本段位引擎推进。');
    }
  }
  if (pm && pm.beatHook.trim()) {
    const motiveTag =
      pm.respectsStoryMotive === false ? '（须校准以服从故事动机）' : '（服从故事动机）';
    lines.push(
      `- EP19 表演动机（${PERFORMANCE_MOTIVATION_LABELS[pm.source]}）：${pm.beatHook.trim()}${motiveTag}`,
    );
  }

  const text = clampCodePoints(
    lines.join('\n'),
    input.maxChars ?? PHILOSOPHY_LENS_PREWRITE_MAX_CHARS,
  );
  return {
    effectivePhilosophyLens,
    text,
    charLength: Array.from(text).length,
  };
}

const CLIMAX_SIGNAL_RE = /高潮|结算|收官|决战|反转|爆发|打脸|收割|清算|掀桌|终局/u;
const DIALOGUE_ENSEMBLE_RE = /对话|谈判|群像|博弈|审讯|议事|宴会|辩论|对峙|唇枪舌剑|朝堂|圆桌/u;
const POV_INFOGAP_RE = /悬念|信息差|卧底|潜伏|伪装|密谋|推理|探案|谜团|误导|掉马|隐瞒|盲区|视点/u;
const SCENE_CAMERA_HUD_RE =
  /战斗|打斗|交锋|追逐|潜入|逃生|面板|系统|属性|副本|破局|镜头|动作|升级|突破/u;

interface Wave7CategorySpec {
  readonly category: ChapterGuidanceCategory;
  readonly pointers: readonly Wave7TheoryId[];
  readonly reminder: string;
}

const WAVE7_CATEGORY_SPECS: Readonly<Record<ChapterGuidanceCategory, Wave7CategorySpec>> =
  Object.freeze({
    golden_opening: {
      category: 'golden_opening',
      pointers: ['wave7-plotlines-expectations-golden-opening'],
      reminder:
        '黄金开篇(Ch1-3)：前300字冲突带设定(旁白≤180字、零百科)、同场有名≤5人、3章末兑首批回报，跨场承转物衔接。',
    },
    climax_settlement: {
      category: 'climax_settlement',
      pointers: ['wave7-climax-twists-fourfold-settlement'],
      reminder:
        '高潮结算：蓄压藏微光底牌、前埋≥2伏笔；决战以微物/称谓变化击穿说辞(禁站桩口号辩经)；收官精选1-2项结算写透(禁四选全满，尊重惨胜/留白)。',
    },
    dialogue_ensemble: {
      category: 'dialogue_ensemble',
      pointers: ['wave7-sabc-character-tiers', 'wave7-dialogue-subtext-and-cast-budget'],
      reminder:
        '多角博弈：同场2-4人(上限5人)，S/A守私利盲区、C级三行封顶；破“甲提乙附”，借偏见造微转折与潜台词，防主角沦为旁观摄像头(禁互背设定)。',
    },
    pov_infogap: {
      category: 'pov_infogap',
      pointers: ['wave7-perspectives-infogap-channels'],
      reminder:
        '视角信息差：守主视点与六模式知情边界(禁偷看剧本)；短切配角仅限露杀机或分层反应(150-300字)；未知须标定利害禁谜语人。',
    },
    scene_camera_hud: {
      category: 'scene_camera_hud',
      pointers: ['wave7-scene-narration-dialogue-and-hud'],
      reminder:
        '场景镜头与HUD：单场必用≥2样实体道具入戏、五感与直觉同步、情绪外化到器物、单段≤250字；系统表非大节点限1-2行紧凑增量。',
    },
  });

/**
 * 依据当前章节类型信号确定性编译分章型 `wave7-*.md` 核心理论指针与精炼执行提醒（`<= 450` 字）。
 */
export function compileChapterTypedWave7Guidance(
  input: ChapterWave7SignalInput,
): CompiledWave7Guidance | null {
  const signalText = (input.chapterSignalText ?? '').trim();
  const matchedCategories: ChapterGuidanceCategory[] = [];

  const isClimaxOrSettlement =
    input.unitPhase === 'climax' ||
    input.unitPhase === 'harvest' ||
    input.hasClimaxPlan === true ||
    input.hasPayoffPromise === true ||
    (signalText.length > 0 && CLIMAX_SIGNAL_RE.test(signalText));

  const isDialogueEnsemble =
    (input.presentCharacterCount ?? 0) >= 3 ||
    (input.agendaSubtextCount ?? 0) >= 2 ||
    input.dialogueRatioTier === 'dialogue_driven' ||
    input.dialogueRatioTier === 'pure_dialogue_stage' ||
    (signalText.length > 0 && DIALOGUE_ENSEMBLE_RE.test(signalText));

  const isPovOrInfoGap =
    (input.manipulationDirectiveCount ?? 0) > 0 ||
    input.hasInfoControlOrMasquerade === true ||
    (signalText.length > 0 && POV_INFOGAP_RE.test(signalText));

  const isSceneCameraOrHud =
    input.hasCustomSystemTables === true ||
    (input.sceneCount ?? 0) >= 2 ||
    (signalText.length > 0 && SCENE_CAMERA_HUD_RE.test(signalText));

  const isFirstThreeChapters =
    typeof input.targetOrdinal === 'number' &&
    Number.isFinite(input.targetOrdinal) &&
    input.targetOrdinal >= 0 &&
    input.targetOrdinal <= 2;

  const hasNonOpeningSignal =
    isClimaxOrSettlement || isDialogueEnsemble || isPovOrInfoGap || isSceneCameraOrHud;

  const openingReminder = buildGoldenOpeningReminder({
    openingMode: input.openingMode,
    structureStrictness: input.structureStrictness,
    genreTags: input.genreTags,
    genre: input.genre,
    targetOrdinal: input.targetOrdinal,
  });

  if (
    isFirstThreeChapters &&
    openingReminder !== null &&
    (input.allowBareColdStartOpening !== false || hasNonOpeningSignal)
  ) {
    matchedCategories.push('golden_opening');
  }
  if (isClimaxOrSettlement) matchedCategories.push('climax_settlement');
  if (isDialogueEnsemble) matchedCategories.push('dialogue_ensemble');
  if (isPovOrInfoGap) matchedCategories.push('pov_infogap');
  if (isSceneCameraOrHud) matchedCategories.push('scene_camera_hud');

  const hasPhilosophyInputs = Boolean(
    input.creativePhilosophy || input.phaseBudget || input.episodeBudget || input.sceneBlueprint,
  );
  const philosophyInjection = hasPhilosophyInputs
    ? compileEffectivePhilosophyCraftInjection({
        book: input.creativePhilosophy,
        phaseBudget: input.phaseBudget,
        episodeBudget: input.episodeBudget,
        scene: input.sceneBlueprint,
        maxChars: 180,
      })
    : null;

  if (matchedCategories.length === 0 && !philosophyInjection) {
    return null;
  }

  const pointerSet = new Set<Wave7TheoryId>();
  const reminderLines: string[] = [];
  for (const cat of matchedCategories) {
    const spec = WAVE7_CATEGORY_SPECS[cat];
    for (const p of spec.pointers) {
      pointerSet.add(p);
    }
    const text = cat === 'golden_opening' && openingReminder ? openingReminder : spec.reminder;
    reminderLines.push(`- ${text}`);
  }
  if (philosophyInjection) {
    const lensLine = philosophyInjection.text.replace(/\n+/g, ' ');
    reminderLines.push(`- ${lensLine}`);
  }

  const theoryPointers = [...pointerSet];
  const header =
    theoryPointers.length > 0
      ? `【本章技法指针（wave7）：${theoryPointers.join('、')}】`
      : '【本章创作观透镜指引】';
  // 优先保留完整指针头行与前 3 条最高优先级执行提醒，总长度严格控在 WAVE7_GUIDANCE_MAX_CHARS 内
  const selectedLines: string[] = [];
  let runningLen = Array.from(header).length;
  for (const line of reminderLines.slice(0, 4)) {
    const lineLen = Array.from(line).length + 1;
    if (runningLen + lineLen <= WAVE7_GUIDANCE_MAX_CHARS) {
      selectedLines.push(line);
      runningLen += lineLen;
    } else {
      const remaining = WAVE7_GUIDANCE_MAX_CHARS - runningLen - 1;
      if (selectedLines.length === 0 || remaining >= 36) {
        const clamped = clampCodePoints(line, Math.max(24, remaining));
        selectedLines.push(clamped);
        runningLen += Array.from(clamped).length + 1;
      }
      break;
    }
  }

  const text = clampCodePoints([header, ...selectedLines].join('\n'), WAVE7_GUIDANCE_MAX_CHARS);
  return {
    categories: matchedCategories,
    theoryPointers,
    text,
    charLength: Array.from(text).length,
    ...(philosophyInjection
      ? { effectivePhilosophyLens: philosophyInjection.effectivePhilosophyLens }
      : {}),
  };
}
