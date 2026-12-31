import {
  DOMAIN_PLOT_RULER_KEYS,
  GENRE_PLOT_RULER_PRESET_KEYS,
  type GenrePlotRulerPreset,
  type GenrePlotRulerPresetKey,
} from './fieldMetadata';
import { GENRE_PLOT_RULER_PRESETS_CORE } from './plotRulerPresetsCore';
import { GENRE_PLOT_RULER_PRESETS_WEB } from './plotRulerPresetsWebAndGenre';

export const GENRE_PLOT_RULER_PRESETS: Readonly<
  Record<GenrePlotRulerPresetKey, GenrePlotRulerPreset>
> = {
  ...GENRE_PLOT_RULER_PRESETS_CORE,
  ...GENRE_PLOT_RULER_PRESETS_WEB,

  // ── 新增 5 大主域标尺（奇幻 / 武侠 / 游戏 / 体育 / 军事）──
  fantasy: {
    presetKey: 'fantasy',
    source: 'genre_preset',
    sourceRef: 'domain-fantasy',
    label: '西幻奇幻/魔导冒险标尺',
    genreTags: ['奇幻', '西幻', '魔幻', '剑与魔法', '领主'],
    compressionToReboundRatioBand: {
      min: 0.4,
      p25: 0.6,
      p75: 1.35,
      max: 2.0,
      variance_note: '日常探索与法则铺垫可适度放缓，教会博弈或古神遗迹收束宜深压后强爆发',
    },
    unitChapterSpanBand: {
      min: 4,
      p25: 6,
      p75: 11,
      max: 16,
      variance_note: '单次委托 4–6 章收口，王国战役或序列晋升仪式可拉展至 10–16 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 5,
      p75: 8,
      max: 9,
      variance_note: '兼顾世界风土沉浸与神秘学异常征兆，每 2–3 章抛出一条暗流悬念',
    },
    sellingPointMaxStarvationChapters: 5,
    foreshadowDensityPer10kBand: {
      min: 1.5,
      p25: 2.2,
      p75: 3.8,
      max: 5.5,
      variance_note: '高魔代价、神明投影与多线阵营伏笔宜中长线穿插回收',
    },
    coreRhythmFormula:
      '异域委托/异常征兆切入 → 法则与代价试探 → 多势力格局挤压 → 仪式/战役破局并改写版图',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.24,
    goldenOpeningMaxNamedChars: 5,
  },
  wuxia: {
    presetKey: 'wuxia',
    source: 'genre_preset',
    sourceRef: 'domain-wuxia',
    label: '武侠江湖/恩怨快意标尺',
    genreTags: ['武侠', '江湖', '传统武侠', '国术'],
    compressionToReboundRatioBand: {
      min: 0.35,
      p25: 0.55,
      p75: 1.25,
      max: 1.85,
      variance_note: '侠义受辱与江湖旧怨蓄势要透，出手决生死须一剑封喉、干脆利落',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 4,
      p75: 8,
      max: 12,
      variance_note: '客栈遇袭与江湖缉凶 3–5 章见分晓，门派会盟与大仇得报 7–12 章收官',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '以身份揭晓、秘籍真伪与恩怨逼近驱动追读，大战后留半章余韵酒肆喘息',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.2,
      p25: 1.8,
      p75: 3.4,
      max: 5.0,
      variance_note: '旧年灭门线索、刀伤旧疤与门派暗号草蛇灰线贯穿全卷',
    },
    coreRhythmFormula:
      '江湖风波入局 → 恩怨试探与招式拆解 → 绝境悟势亮剑 → 快意恩仇落定与更深江湖旧账',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.22,
    goldenOpeningMaxNamedChars: 5,
  },
  game: {
    presetKey: 'game',
    source: 'genre_preset',
    sourceRef: 'domain-game',
    label: '游戏异界/网游电竞标尺',
    genreTags: ['游戏', '网游', '电竞', '虚拟网游', '游戏异界', 'LitRPG'],
    compressionToReboundRatioBand: {
      min: 0.25,
      p25: 0.45,
      p75: 1.05,
      max: 1.6,
      variance_note: '机制首杀与版本套利讲求高密度正反馈，团本攻坚/总决赛宜蓄压 2–4 章后翻盘',
    },
    unitChapterSpanBand: {
      min: 2,
      p25: 4,
      p75: 7,
      max: 11,
      variance_note: '单场副本/排位 2–4 章快结，大型公会战或季后赛 BO5 可拉至 7–11 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 6,
      p75: 9,
      max: 10,
      variance_note: '以隐藏机制触发、稀有掉落鉴定与版本更新倒计时维持高频期待',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 1.0,
      p25: 1.6,
      p75: 3.0,
      max: 4.5,
      variance_note: '装备词条伏笔、BOSS 机制阶段与对手战术习惯需提前 Fair-Play 埋设',
    },
    coreRhythmFormula:
      '版本/赛事劣势开局 → 发现机制盲区或奇兵套路 → 高频操作翻盘首杀 → 掉落/排名跃迁引新对手',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 3,
    minCompressionDip: -0.18,
    goldenOpeningMaxNamedChars: 5,
  },
  sports: {
    presetKey: 'sports',
    source: 'genre_preset',
    sourceRef: 'domain-sports',
    label: '体育竞技/赛场热血标尺',
    genreTags: ['体育', '竞技', '足球', '篮球', '赛车', '田径'],
    compressionToReboundRatioBand: {
      min: 0.4,
      p25: 0.65,
      p75: 1.4,
      max: 2.1,
      variance_note: '赛场落后、伤病低谷与体能极限压得越实，读秒绝杀与破纪录反超的情绪释放越燃',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 9,
      max: 14,
      variance_note: '常规赛/训练突破 3–5 章，关键淘汰赛或决赛单场可精细展开至 8–14 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '比分胶着、换人变阵与关键球出手悬念天然提供强追读钩子',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.0,
      p25: 1.5,
      p75: 2.8,
      max: 4.2,
      variance_note: '训练打磨的技术动作、老对手习惯与伤病隐患在赛场决胜回合回收',
    },
    coreRhythmFormula:
      '赛前轻视与技术短板暴露 → 针对性苦练与战术博弈 → 赛场逆风咬分逼近临界 → 读秒绝杀与荣誉晋阶',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.25,
    goldenOpeningMaxNamedChars: 5,
  },
  military: {
    presetKey: 'military',
    source: 'genre_preset',
    sourceRef: 'domain-military',
    label: '军事战争/战术推演标尺',
    genreTags: ['军事', '战争', '特种兵', '军旅', '谍战'],
    compressionToReboundRatioBand: {
      min: 0.45,
      p25: 0.7,
      p75: 1.5,
      max: 2.2,
      variance_note: '战前侦察、火力劣势与后勤危机需步步紧逼，反击合围或斩首行动须精准凌厉',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 10,
      max: 15,
      variance_note: '单次渗透/伏击任务 3–6 章收束，战役级多兵种协同推进可扩展至 10–15 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '电台失联、敌军增援倒计时与防线缺口维持高压战场紧迫感',
    },
    sellingPointMaxStarvationChapters: 5,
    foreshadowDensityPer10kBand: {
      min: 1.4,
      p25: 2.0,
      p75: 3.6,
      max: 5.2,
      variance_note: '地形高地、弹药基数、密码电报与叛徒暗线须前后严丝合缝',
    },
    coreRhythmFormula:
      '险局受命与情报缺失 → 侦察校准与奇兵穿插 → 火力极限对抗反转战局 → 战损结算与战略态势重塑',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.26,
    goldenOpeningMaxNamedChars: 5,
  },
  // ── 新增 2 套 R18 专项标尺（adultOnly: true，全年龄模式严禁返回）──
  'r18-high-tension-taboo-romance': {
    presetKey: 'r18-high-tension-taboo-romance',
    source: 'genre_preset',
    sourceRef: 'r18-high-tension-taboo-romance',
    label: 'R18 高张力禁忌拉扯/支配臣服标尺',
    genreTags: ['禁忌背德', '强取豪夺', '剧情肉', '支配臣服', 'BDSM', '斯文败类', '调教主奴'],
    adultOnly: true,
    compressionToReboundRatioBand: {
      min: 0.45,
      p25: 0.7,
      p75: 1.45,
      max: 2.1,
      variance_note: '核心爽感来自明面克制礼防与私密失守的落差张力，先压紧心理防线再逐拍溃决释放',
    },
    unitChapterSpanBand: {
      min: 2,
      p25: 4,
      p75: 7,
      max: 11,
      variance_note: '单轮权力拉锯与亲密越界 2–5 章完整走完试探—失守—余波，卷级关系质变 6–11 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 6,
      p75: 9,
      max: 10,
      variance_note: '以把柄收紧、越界指令与关系失衡临界点作为每章核心张力钩子',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 1.2,
      p25: 1.8,
      p75: 3.2,
      max: 4.8,
      variance_note: '心理软肋、契约条款与隐秘偏执线索在亲密对手戏中反复回调升级',
    },
    coreRhythmFormula:
      '权力错位与体面抗拒 → 私密试探防线松动 → 身体诚实与高张力失守 → 事后温存余韵与控制半径改写',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 3,
    minCompressionDip: -0.22,
    goldenOpeningMaxNamedChars: 4,
  },
  'r18-special-setting-abo-succubus': {
    presetKey: 'r18-special-setting-abo-succubus',
    source: 'genre_preset',
    sourceRef: 'r18-special-setting-abo-succubus',
    label: 'R18 特殊设定/ABO与魅魔感官直驱标尺',
    genreTags: [
      'ABO信息素',
      'ABO',
      '魅魔异种',
      '魅魔',
      '修真双修',
      '催眠改写',
      'GB女攻',
      '纯肉PWP',
    ],
    adultOnly: true,
    compressionToReboundRatioBand: {
      min: 0.2,
      p25: 0.35,
      p75: 0.85,
      max: 1.35,
      variance_note:
        '特殊生理/奇幻设定天然提供高热引信，短压快热、重多拍细腻感官展开与场景风味轮换',
    },
    unitChapterSpanBand: {
      min: 1,
      p25: 2,
      p75: 5,
      max: 8,
      variance_note: '单场设定玩法 1–3 章饱满展开五拍，多阶段开发或体质跃迁弧 4–8 章收束',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 7,
      p75: 9,
      max: 10,
      variance_note: '以信息素潮汐临界、契约印记异变与新场景玩法期待保持持续高热度',
    },
    sellingPointMaxStarvationChapters: 2,
    foreshadowDensityPer10kBand: {
      min: 0.8,
      p25: 1.4,
      p75: 2.6,
      max: 4.0,
      variance_note: '体质开发刻度、契约反噬条件与情感独占欲随亲密进展逐步显影',
    },
    coreRhythmFormula:
      '特殊设定本能触发 → 密闭氛围感官升温 → 五拍沉浸展开与设定收益兑现 → 余温腻歪与下阶段开发钩子',
    maxConsecutiveSuppressionChapters: 2,
    maxConsecutiveClimaxChapters: 4,
    minCompressionDip: -0.14,
    goldenOpeningMaxNamedChars: 4,
  },
};

export interface GenrePlotRulerResolveOptions {
  /** 是否允许返回 `adultOnly: true` 的 R18 标尺；全年龄模式须传 `false`。 */
  allowAdult?: boolean;
}

/**
 * 列出内置流派节奏标尺预设（按 `allowAdult` 执行双轨物理隔离）。
 */
export function listGenrePlotRulerPresets(
  options?: GenrePlotRulerResolveOptions,
): GenrePlotRulerPreset[] {
  const allowAdult = options?.allowAdult ?? true;
  return GENRE_PLOT_RULER_PRESET_KEYS.map((key) => GENRE_PLOT_RULER_PRESETS[key]).filter(
    (preset) => allowAdult || preset.adultOnly !== true,
  );
}

/**
 * 纯代码查找内置流派节奏标尺预设：支持按 `presetKey` / `sourceRef` 精确命中，
 * 或按 `genre_tags` 匹配（先匹配细分流派 trope，再匹配 11 大基础题材域 domain；
 * 绝不把奇幻/武侠/游戏/体育/军事静默回退到 `xianxia`）。
 * 当 `options?.allowAdult === false` 时，严格剥离 `adultOnly: true` 标尺。
 */
export function resolveGenrePlotRulerPreset(
  keyOrTags: string | readonly string[] | null | undefined,
  options?: GenrePlotRulerResolveOptions,
): GenrePlotRulerPreset | undefined {
  if (!keyOrTags) return undefined;
  const allowAdult = options?.allowAdult ?? true;
  const list = typeof keyOrTags === 'string' ? [keyOrTags] : keyOrTags;
  const normalized = list
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (normalized.length === 0) return undefined;

  const isEligible = (preset: GenrePlotRulerPreset | undefined): preset is GenrePlotRulerPreset =>
    Boolean(preset) && (allowAdult || preset!.adultOnly !== true);

  // 1. 精确 presetKey / sourceRef 命中
  for (const term of normalized) {
    const direct = (GENRE_PLOT_RULER_PRESETS as Record<string, GenrePlotRulerPreset | undefined>)[
      term
    ];
    if (isEligible(direct)) return direct;
    const byRef = Object.values(GENRE_PLOT_RULER_PRESETS).find(
      (p) => p.sourceRef.toLowerCase() === term && isEligible(p),
    );
    if (byRef) return byRef;
  }

  // 2. 按 genreTags 命中（优先细分流派预设，再回落 11 大基础题材域）
  const tropeKeys = GENRE_PLOT_RULER_PRESET_KEYS.filter((k) => !DOMAIN_PLOT_RULER_KEYS.has(k));
  const domainKeys = GENRE_PLOT_RULER_PRESET_KEYS.filter((k) => DOMAIN_PLOT_RULER_KEYS.has(k));
  const ordered = [...tropeKeys, ...domainKeys];
  for (const key of ordered) {
    const preset = GENRE_PLOT_RULER_PRESETS[key];
    if (!isEligible(preset)) continue;
    if (preset.genreTags.some((tag) => normalized.includes(tag.toLowerCase()))) {
      return preset;
    }
  }
  return undefined;
}
