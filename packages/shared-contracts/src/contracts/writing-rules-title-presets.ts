// ── 章节标题默认禁用模式与 9 套内置章名预设单一事实源（零反向依赖，避免循环引用） ──

export const DEFAULT_BANNED_TITLE_PATTERNS = [
  '暗流涌动',
  '命运的齿轮',
  '暴风雨前',
  '新的开始',
  '新的征程',
  '未知的挑战',
  '宿命的对决',
  '悄然改变',
  '山雨欲来',
  '迷雾重重',
  '余波未平',
  '初露锋芒',
  '一触即发',
  '风暴前夕',
  '觉醒之时',
  // 新一代高频 AI 味与冷僻物账单拼盘黑名单
  '半盏冷茶',
  '失温临界',
  '雾银刻度',
  '违约金',
  '停表',
  '借寿红账',
  '命运交响',
  '停摆的指针',
  '未寄出的信',
  '潮湿的秘密',
] as const;

export interface BuiltInTitlePreset {
  /** UI 主键（与 `presetCardId` 同值） */
  readonly presetId: string;
  /** Agent / Outline QuickCard 主键（与 `presetId` 同值） */
  readonly presetCardId: string;
  readonly label: string;
  readonly labelEn: string;
  readonly patternHint: string;
  readonly promptDirective: string;
  /** 统一规范样题（与 `sampleTitles` / `defaultSamples` 保持完全一致，消除双源漂移） */
  readonly examples: readonly string[];
  readonly sampleTitles: readonly string[];
  readonly defaultSamples: readonly string[];
  readonly isAdultR18Only: boolean;
  readonly adultOnly: boolean;
}

function defineTitlePreset(input: {
  presetId: string;
  label: string;
  labelEn: string;
  patternHint: string;
  promptDirective: string;
  examples: readonly string[];
  isAdultR18Only?: boolean;
}): BuiltInTitlePreset {
  const frozenSamples = Object.freeze([...input.examples]);
  const isAdult = Boolean(input.isAdultR18Only);
  return Object.freeze({
    presetId: input.presetId,
    presetCardId: input.presetId,
    label: input.label,
    labelEn: input.labelEn,
    patternHint: input.patternHint,
    promptDirective: input.promptDirective,
    examples: frozenSamples,
    sampleTitles: frozenSamples,
    defaultSamples: frozenSamples,
    isAdultR18Only: isAdult,
    adultOnly: isAdult,
  });
}

export const BUILTIN_TITLE_PRESETS: readonly BuiltInTitlePreset[] = Object.freeze([
  defineTitlePreset({
    presetId: 'minimal_punch',
    label: '极简点题（两到四字）',
    labelEn: 'Minimal Punch (2–5 chars)',
    patternHint: '2–5 字极简单核 / 人名 / 动作 / 异常',
    promptDirective:
      '只拎本章最核心的 1 个人物、动作、身份或异常状态，两到五字利落落锤，绝不加多余定语修饰。',
    examples: ['转生猫娘', '敲门', '不对劲'],
  }),
  defineTitlePreset({
    presetId: 'reversal_slap',
    label: '爽点直给 / 冲突爆点',
    labelEn: 'Direct Hook & Conflict',
    patternHint: '反问打脸 / 利益反转 / 直给局面',
    promptDirective:
      '直接亮出本章的核心反转、打脸冲突或急迫局面，口语带劲，允许问号/感叹号，一眼看到看点，不绕弯不写账单。',
    examples: ['你管这叫新人？', '钱我收了，人你带走', '不好意思，我不装了！'],
  }),
  defineTitlePreset({
    presetId: 'light_novel_quip',
    label: '日轻 / 吐槽反差流',
    labelEn: 'Light-Novel Quip & Contrast',
    patternHint: '主角吐槽 / 括号补刀 / 反差长短句',
    promptDirective:
      '像主角本人在吐槽或晒反差一样起题，支持「关于我……这档事」、括号补刀与惊叹反问，活人感与萌点/笑点优先。',
    examples: ['猫娘很不高兴为您服务', '开局被关，这不对吧？！', '说好的龙傲天剧本呢？'],
  }),
  defineTitlePreset({
    presetId: 'rule_taboo',
    label: '怪谈悬疑 / 日常违和',
    labelEn: 'Eerie Everyday & Rules',
    patternHint: '日常反常 / 简短警告 / 直觉寒意',
    promptDirective:
      '用一句平常却让人心里发毛的话、反常细节或简短规则漏洞入题，靠直觉寒意抓人，不套档案室编号模板。',
    examples: ['门外不是你室友', '规则里没写这一条', '别回头看'],
  }),
  defineTitlePreset({
    presetId: 'ancient_fate',
    label: '仙侠玄幻 / 古风利落',
    labelEn: 'Xianxia & Classical Crisp',
    patternHint: '2–10 字江湖动作 / 宗门事件 / 顺口古意',
    promptDirective:
      '用顺口利落的古风短语、江湖动作或修炼事件点题，有劲不拗口，绝不生造矫情伪古风。',
    examples: ['入山门', '借剑一用', '这一剑，我接了'],
  }),
  defineTitlePreset({
    presetId: 'folklore_eerie',
    label: '民俗志怪 / 诡异俗闻',
    labelEn: 'Folklore & Rural Uncanny',
    patternHint: '民间行当 / 乡土忌讳 / 直白怪事',
    promptDirective:
      '用接地气的民间行当、乡土忌讳或直白怪事入题，土得真实、邪得顺口，不堆生僻字和假民俗词。',
    examples: ['扎纸匠', '夜里别答应', '谁在唱戏'],
  }),
  defineTitlePreset({
    presetId: 'suspense_paradox',
    label: '悬疑刑侦 / 智斗疑点',
    labelEn: 'Mystery & Mind-Game Hook',
    patternHint: '撒谎破绽 / 异常疑点 / 不剧透反问',
    promptDirective:
      '揪出本章最让人心里打鼓的撒谎、异常或破绽，一句挑起好奇心，不搞机械证物清单，也不剧透真凶。',
    examples: ['他在说谎', '多出来的那个人', '谁动了监控？'],
  }),
  defineTitlePreset({
    presetId: 'bittersweet_halfline',
    label: '都市言情 / 情绪拉扯',
    labelEn: 'Romance & Everyday Spark',
    patternHint: '亲密称呼 / 心动瞬间 / 清爽口语',
    promptDirective:
      '用当代人真会说的话、亲密称呼或心动拉扯瞬间入题，清爽有网感，拒绝古早文青腔和端着写景。',
    examples: ['越界', '放学别走', '你脸红什么'],
  }),
  defineTitlePreset({
    presetId: 'r18_undercurrent',
    label: '暧昧越界 / 强张力直给',
    labelEn: 'R18 Tension & Bold Pull',
    patternHint: '短促命令 / 密闭拉扯 / 鲜活张力',
    promptDirective:
      '直扣私密空间压迫感、关系失控或鲜活人设情趣，自然带感，禁用冷硬道具或医学翻译腔。',
    examples: ['锁上门再说', '别躲', '今晚不准走'],
    isAdultR18Only: true,
  }),
]);

export function getBuiltInTitlePresets(options?: { allowAdult?: boolean }): BuiltInTitlePreset[] {
  const allowAdult = options?.allowAdult ?? true;
  if (allowAdult) {
    return [...BUILTIN_TITLE_PRESETS];
  }
  return BUILTIN_TITLE_PRESETS.filter((preset) => !preset.isAdultR18Only);
}

export function getBuiltInTitlePresetById(
  presetId: string,
  options?: { allowAdult?: boolean },
): BuiltInTitlePreset | undefined {
  const trimmed = presetId.trim();
  if (!trimmed) return undefined;
  const preset = BUILTIN_TITLE_PRESETS.find(
    (item) => item.presetId === trimmed || item.presetCardId === trimmed,
  );
  if (!preset) return undefined;
  if (preset.isAdultR18Only && options?.allowAdult === false) {
    return undefined;
  }
  return preset;
}
