// Genre taxonomy - 网文类型分类五轴策展词表（Story 9.4 / FR-523 + Wave 1B 双轴手册与成人分级扩展）。
//
// 结构定谳（2026-09-24 用户拍板）：多轴正交（题材域 × 取向 × 创作性质 × 流派 × 风格
// 强调）——平台调研实证主流平台全是多轴正交标签（晋江四段式 / 起点两级 / 独立流派层），
// 无一家扁平单层 enum。轴只是组织层：存储仍是 creative_brief.genre_tags 自由 string[]，
// 轴不进 schema、不迁移。
//
// 设计红线（conclusions.md:187，用户 2026-07-25 亲自纠正「类型锁方法论」错误）：
// 类型 = 强调先验非门禁——本词表只喂三样东西：quick-pick 分组 / radar 先验行 / 9.5
// 推荐语境；任何按 genre_tags 过滤/禁用方法论面的逻辑都是红线违反（mirror
// methodology-skills spec「appliesTo 禁作机械过滤键」同款哲学）。
//
// Wave 1B（2026-11-15）：
// 1. 解除仅 domain 轴挂载 playbookRef 的限制，支持 domain + trope 双轴挂载（共 6 + 14 = 20 本唯一手册）；
// 2. 新增可选分级标记 `adultOnly?: boolean`，配合 `filterGenreTaxonomyForContentMode({ allowAdult })`
//    与 `resolveActivePlaybookRefs(selection, { allowAdult })` 在全年龄模式下 100% 物理剥离 R18 专属标签与手册。

// ── 轴上单值形态 ──
export interface GenreAxisValue {
  /** 写入 genre_tags 的中文术语（与自由值同形，非 i18n 键）。 */
  value: string;
  /** 常见异称（平台叫法/旧复合值）——仅归位展示用，禁作机械过滤键。 */
  aliases?: string[];
  /** craft KB 引用键（playbook id，支持 domain 与 trope 双轴挂载）。 */
  playbookRef?: string;
  /** 是否仅在成人向模式（R18 整书或 12.5 临时解限章）下可见与激活召回。 */
  adultOnly?: boolean;
}

// ── 轴形态 ──
export interface GenreAxis {
  key: 'domain' | 'orientation' | 'creation' | 'trope' | 'style';
  /** 中文轴名（数据侧 canonical；UI 展示走 i18n，勿在 UI 直接消费本字段）。 */
  label: string;
  /** 多选/单选语义提示（UI 排布用；不是硬约束——存储恒自由 string[]）。 */
  pickHint: 'many' | 'few';
  values: readonly GenreAxisValue[];
}

// ── 五轴策展值（先验非门禁，词表外自由值合法；全库共 20 个唯一 playbookRef）──
export const GENRE_TAXONOMY: readonly GenreAxis[] = [
  {
    key: 'domain',
    label: '题材域',
    pickHint: 'many',
    values: [
      { value: '玄幻', aliases: ['玄幻仙侠'], playbookRef: 'playbook-xianxia' },
      { value: '仙侠', aliases: ['玄幻仙侠'], playbookRef: 'playbook-xianxia' },
      { value: '奇幻' },
      { value: '武侠' },
      { value: '都市', aliases: ['都市职场'], playbookRef: 'playbook-urban' },
      { value: '历史', aliases: ['历史穿越'], playbookRef: 'playbook-history' },
      { value: '悬疑', aliases: ['悬疑推理'], playbookRef: 'playbook-mystery' },
      { value: '科幻', aliases: ['科幻末世'], playbookRef: 'playbook-scifi' },
      { value: '言情', playbookRef: 'playbook-romance' },
      { value: '游戏' },
      { value: '现实' },
      { value: '体育' },
      { value: '军事' },
      { value: '轻小说' },
    ],
  },
  {
    key: 'orientation',
    label: '取向',
    pickHint: 'few',
    values: [
      { value: '言情BG', aliases: ['BG'] },
      { value: '纯爱', aliases: ['耽美'] },
      { value: '百合', aliases: ['GL'] },
      { value: '无CP' },
    ],
  },
  {
    key: 'creation',
    label: '创作性质',
    pickHint: 'few',
    values: [{ value: '原创' }, { value: '同人', aliases: ['衍生'] }],
  },
  {
    key: 'trope',
    label: '流派',
    pickHint: 'many',
    values: [
      // 男频与高概念设定流（6 本）
      {
        value: '规则怪谈',
        aliases: ['怪谈规则', '灵异怪谈', '死亡轮回'],
        playbookRef: 'rule-horror-time-loop',
      },
      {
        value: '无限流',
        aliases: ['诸天无限', '诸天流', '副本流', '神明代行', '斩神小队'],
        playbookRef: 'infinite-stream-god-squad',
      },
      {
        value: '系统流',
        aliases: ['面板加点', '人生模拟器', '签到流'],
        playbookRef: 'system-panel-life-sim',
      },
      {
        value: '种田',
        aliases: ['种田流', '家族修仙', '种田基建', '基建流'],
        playbookRef: 'clan-cultivation-kingdom-building',
      },
      {
        value: '幕后马甲',
        aliases: ['幕后黑手', '马甲造神', '序列扮演', '第四天灾'],
        playbookRef: 'behind-scenes-masquerade-fourth-crisis',
      },
      {
        value: '末世囤货',
        aliases: ['天灾求生', '赛博废土', '义体进化'],
        playbookRef: 'apocalypse-hoarding-cyber-evo',
      },
      // 女频与高情绪拉扯流（4 本）
      {
        value: '追妻火葬场',
        aliases: ['破镜重圆', '替身白月光'],
        playbookRef: 'crematorium-broken-mirror',
      },
      {
        value: '穿书吃瓜',
        aliases: ['穿书逆袭', '读心吃瓜', '真假千金', '马甲打脸'],
        playbookRef: 'transmigration-mind-reading-melon',
      },
      {
        value: '宅斗权谋',
        aliases: ['古言宅斗', '宫斗权谋', '先婚后爱', '大女主经商'],
        playbookRef: 'ancient-household-intrigue-marriage',
      },
      {
        value: '快穿',
        aliases: ['快穿攻略', '救赎反派', '疯批病娇'],
        playbookRef: 'quick-transmigration-villain-redemption',
      },
      // 二次元轻小说与同人衍生流（2 本）
      {
        value: '综漫救赎',
        aliases: ['综漫同人', '二游同人', '意难平救赎'],
        playbookRef: 'acg-fanfic-canon-redemption',
      },
      {
        value: '恋爱修罗场',
        aliases: ['党争轻喜剧', '迪化流', '脑补迪化'],
        playbookRef: 'light-novel-shuraba-misunderstanding-comedy',
      },
      // R18 专属成人向流派（2 本，标记 adultOnly: true）
      {
        value: '禁忌背德',
        aliases: ['剧情肉', '强取豪夺', '斯文败类', '支配臣服', 'BDSM', '调教主奴'],
        playbookRef: 'r18-high-tension-taboo-romance',
        adultOnly: true,
      },
      {
        value: 'ABO信息素',
        aliases: ['ABO', '魅魔异种', '魅魔', '修真双修', '催眠改写', 'GB女攻', '纯肉PWP'],
        playbookRef: 'r18-special-setting-abo-succubus',
        adultOnly: true,
      },
      // 保留既有通用流派标签
      { value: '克苏鲁' },
      { value: '重生' },
      { value: '穿越' },
      { value: '无敌流' },
    ],
  },
  {
    key: 'style',
    label: '风格强调',
    pickHint: 'many',
    values: [
      { value: '爽文' },
      { value: '慢热' },
      { value: '群像' },
      { value: '轻松搞笑' },
      { value: '黑深残' },
      { value: '烧脑智斗' },
      { value: '治愈' },
      { value: '甜宠' },
      { value: '正剧' },
      { value: '纯欲高张力', adultOnly: true },
    ],
  },
];

/** 富查询产物：命中值的轴 + 轴 label + 值本体 + playbook 引用（CR-5 单源出口——消费方一次拿到全部语境字段）。 */
export interface GenreValueLookup {
  axis: GenreAxis['key'];
  axisLabel: string;
  value: string;
  /** craft KB playbook id（domain 或 trope 轴挂载时存在；无则键缺席）。 */
  playbookRef?: string;
  /** 仅当命中项为成人向专属词条（adultOnly === true）时存在且为 true。 */
  adultOnly?: boolean;
}

/**
 * 富查询（E9.5 CR 批 CR-5 单源化）：tag → 命中值全语境（轴 key + 轴 label + value + playbookRef + adultOnly）。
 * 匹配实现与 `findGenreAxisOfValue` **同一份**（本函数是匹配本体，轴查询是它的窄投影）——禁止任何
 * 消费方平行复刻匹配算法。匹配语义同款：trim + 双侧 toLowerCase，value 与 aliases 同规则；
 * miss（词表外自由值）返 undefined 合法非报错。
 */
export function findGenreValueOfTag(tag: string): GenreValueLookup | undefined {
  const trimmed = tag.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  for (const axis of GENRE_TAXONOMY) {
    for (const entry of axis.values) {
      const hit =
        entry.value.toLowerCase() === lower ||
        (entry.aliases?.some((alias) => alias.toLowerCase() === lower) ?? false);
      if (hit) {
        return {
          axis: axis.key,
          axisLabel: axis.label,
          value: entry.value,
          ...(entry.playbookRef !== undefined ? { playbookRef: entry.playbookRef } : {}),
          ...(entry.adultOnly === true ? { adultOnly: true } : {}),
        };
      }
    }
  }
  return undefined;
}

/**
 * 判定一个 genre_tag 归属哪条轴：trim 后对 value 与 aliases 匹配（CR-9：toLowerCase 双侧大小写不敏感）。
 * miss（词表外自由值）返 undefined——合法非报错（先验非门禁：自由值无轴照常存储与展示）。
 */
export function findGenreAxisOfValue(tag: string): GenreAxis['key'] | undefined {
  return findGenreValueOfTag(tag)?.axis;
}

export interface GenreContentModeFilterOptions {
  allowAdult: boolean;
}

/**
 * 按当前项目/章节尺度模式过滤五轴题材分类表：
 * - `allowAdult: true`（R18 整书或 `12.5` 内部解限章）：完整返回含 `adultOnly` 的全部词条；
 * - `allowAdult: false`（全年龄常规连载）：100% 物理剥离所有 `adultOnly === true` 的词条。
 */
export function filterGenreTaxonomyForContentMode(
  options: GenreContentModeFilterOptions,
): readonly GenreAxis[] {
  if (options.allowAdult) {
    return GENRE_TAXONOMY;
  }
  return GENRE_TAXONOMY.map((axis) => ({
    ...axis,
    values: axis.values.filter((entry) => entry.adultOnly !== true),
  }));
}

export type GenrePlaybookSelectionInput =
  | readonly string[]
  | {
      genreTags?: readonly string[] | null;
      tags?: readonly string[] | null;
      domain?: readonly string[] | null;
      trope?: readonly string[] | null;
    }
  | null
  | undefined;

const ADULT_ONLY_PLAYBOOK_REFS: ReadonlySet<string> = new Set(
  GENRE_TAXONOMY.flatMap((axis) =>
    axis.values
      .filter((entry) => entry.adultOnly === true && Boolean(entry.playbookRef))
      .map((entry) => entry.playbookRef as string),
  ),
);

const ALL_KNOWN_PLAYBOOK_REFS: ReadonlySet<string> = new Set(
  GENRE_TAXONOMY.flatMap((axis) =>
    axis.values
      .filter((entry) => Boolean(entry.playbookRef))
      .map((entry) => entry.playbookRef as string),
  ),
);

function normalizeSelectionTerms(selection: GenrePlaybookSelectionInput): string[] {
  if (!selection) return [];
  if (Array.isArray(selection)) {
    return selection.filter((item): item is string => typeof item === 'string');
  }
  const obj = selection as {
    genreTags?: readonly string[] | null;
    tags?: readonly string[] | null;
    domain?: readonly string[] | null;
    trope?: readonly string[] | null;
  };
  const combined: string[] = [];
  for (const list of [obj.genreTags, obj.tags, obj.domain, obj.trope]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string') combined.push(item);
      }
    }
  }
  return combined;
}

/**
 * 解析当前题材标签选择对应的激活 `playbookRef` 列表（去重保序）：
 * - 支持 `domain` + `trope` 双轴标签及异称（`aliases`）命中，亦支持直接传入已知 `playbookRef`；
 * - 当 `allowAdult === false` 时，100% 物理剥离所有 `adultOnly` 流派手册引用（零污染保证）。
 */
export function resolveActivePlaybookRefs(
  selection: GenrePlaybookSelectionInput,
  options: GenreContentModeFilterOptions,
): string[] {
  const terms = normalizeSelectionTerms(selection);
  const refs: string[] = [];
  const seen = new Set<string>();

  for (const rawTerm of terms) {
    const trimmed = rawTerm.trim();
    if (!trimmed) continue;

    const lookup = findGenreValueOfTag(trimmed);
    if (lookup?.playbookRef) {
      if (
        !options.allowAdult &&
        (lookup.adultOnly === true || ADULT_ONLY_PLAYBOOK_REFS.has(lookup.playbookRef))
      ) {
        continue;
      }
      if (!seen.has(lookup.playbookRef)) {
        seen.add(lookup.playbookRef);
        refs.push(lookup.playbookRef);
      }
      continue;
    }

    if (ALL_KNOWN_PLAYBOOK_REFS.has(trimmed)) {
      if (!options.allowAdult && ADULT_ONLY_PLAYBOOK_REFS.has(trimmed)) {
        continue;
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        refs.push(trimmed);
      }
    }
  }

  return refs;
}
