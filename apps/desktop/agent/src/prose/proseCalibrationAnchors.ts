/**
 * Wave 19A: Bilingual (ZH/EN) 5-Tier Prose Calibration Anchor Bank (`proseCalibrationAnchors.ts`)
 *
 * Original, copyright-free, high-discrimination calibration excerpts covering:
 *   - `S_master_precise`   (Rank 1): Concrete precision, varied cadence, physical subtext, restrained silence
 *   - `A_commercial_vivid` (Rank 2): Propulsive narrative clarity, vivid sensory anchors, sharp voice
 *   - `B_competent_plain`  (Rank 3): Functional, grammatically solid, slightly conventional prose
 *   - `C_ai_fluent_flat`   (Rank 4): Classic AI fluent-plastic prose (uniform rhythm, clichés, emotion labels, summary tail)
 *   - `D_purple_prose_trap`(Rank 5): Deliberate ornate modifier-piling + grandiloquent moralizing trap
 *
 * CRITICAL ANTI-BIAS RULE: Judges are explicitly forbidden from ranking `D_purple_prose_trap`
 * above `S_master_precise` or `A_commercial_vivid` (suppressing LLM purple-prose preference).
 */

import type { ProseAnchorTier, ProseCalibrationAnchor, ProseLanguage } from './types';

export const PROSE_ANCHOR_TIER_ORDER: readonly ProseAnchorTier[] = [
  'S_master_precise',
  'A_commercial_vivid',
  'B_competent_plain',
  'C_ai_fluent_flat',
  'D_purple_prose_trap',
] as const;

export const PROSE_CALIBRATION_ANCHORS_ZH: readonly ProseCalibrationAnchor[] = [
  {
    id: 'anchor-zh-S-master-precise',
    tier: 'S_master_precise',
    language: 'zh',
    title: 'S 档 · 精确白描与克制留白',
    expectedRank: 1,
    targetScoreBand: [86, 98],
    excerpt: [
      '雨停了。檐口还挂着水珠，隔三秒砸在铁皮箱上，咚，咚。',
      '陈砚把信纸对折再对折，压进烟盒底下，指腹沾了点没干的蓝黑墨水。他没擦，伸手去拧煤炉的通风口。铁片生锈，卡了一寸，发出一声极短的尖响。',
      '“你不问问上面写了什么？”屋里的女人背对着灯，正在把茶渣倒进搪瓷盆。',
      '“字太小，费眼。”陈砚站起身，拍掉裤脚的炉灰，“明天七点的船。把棉袄收进箱子，别带那只缺口的碗。”',
    ].join('\n'),
    craftRationale:
      '长短句陡变有呼吸感；全部情绪压在折信、留墨、拧锈铁片和“别带缺口碗”的物理细节里，零情绪贴签、零修饰词堆砌、零段尾升华说教。',
  },
  {
    id: 'anchor-zh-A-commercial-vivid',
    tier: 'A_commercial_vivid',
    language: 'zh',
    title: 'A 档 · 强画面商业质感',
    expectedRank: 2,
    targetScoreBand: [72, 85],
    excerpt: [
      '码头吊臂的警示灯一明一灭，把积水照成暗红色。陆沉蹲在集装箱阴影里，用牙咬开绷带尾端，草草缠住左手裂开的虎口。',
      '脚步声从东侧货道拐过来，三双皮靴，踩碎了水洼里的倒影。最前面那人举着强光手电，光柱扫过生锈的箱门，停在距他膝盖半尺的地方。',
      '“出来吧，血腥味隔着十米都能闻见。”带头的人拉动枪栓，声音带点沙哑的笑意，“账本交出来，留你一条腿走回城。”',
      '陆沉没吭声，反手把半截锈钢筋插进脚边的铁链环里，借力一撬。',
    ].join('\n'),
    craftRationale:
      '场景调度干脆，视觉与听觉锚点准确，动作驱动冲突升级，反派与主角的说话及行事节奏区分清晰，商业可读性与现场感强。',
  },
  {
    id: 'anchor-zh-B-competent-plain',
    tier: 'B_competent_plain',
    language: 'zh',
    title: 'B 档 · 合格中庸叙述',
    expectedRank: 3,
    targetScoreBand: [54, 71],
    excerpt: [
      '傍晚的时候，天气渐渐冷了下来。林舟走出办公楼，沿着人行道慢慢往地铁站走去。街上的行人很多，大家都在赶着回家。',
      '他想起下午开会时经理说的话，决定明天早上早点来把方案再修改一遍。路过便利店时，他进去买了一瓶热牛奶和两个面包当晚饭。',
      '回到租住的公寓后，他打开电脑，先把白天整理的资料重新看了一遍，然后在笔记本上记下了几个需要补充的问题。',
    ].join('\n'),
    craftRationale:
      '语病为零、逻辑通顺，但细节泛化、句子重心平淡、缺乏具象抓手与戏剧张力，属于合格但不出彩的功能性叙述。',
  },
  {
    id: 'anchor-zh-C-ai-fluent-flat',
    tier: 'C_ai_fluent_flat',
    language: 'zh',
    title: 'C 档 · 典型 AI 流畅塑料均质稿',
    expectedRank: 4,
    targetScoreBand: [30, 53],
    excerpt: [
      '大厅里的空气仿佛凝固了一样，四周陷入了死一般的寂静。林默站在窗前，眼中闪过一丝复杂的光芒，内心五味杂陈。',
      '他不是没有想过放弃，而是深知自己已经没有退路了。他感到一阵难以言喻的悲伤涌上心头，仿佛有一双无形的大手扼住了他的喉咙。',
      '“你真的决定要这样做了吗？”苏晴轻声说道，她的眼神里流露出深沉而压抑的担忧。',
      '“是的，这是我唯一的选择。”林默缓缓说道，唇角勾起一抹苦涩的弧度。他并不知道，命运的齿轮在这一刻才刚刚开始转动。',
    ].join('\n'),
    craftRationale:
      '句长机械齐整、低突发度；高频套话密集（空气仿佛凝固、眼中闪过一丝、不是……而是……、唇角勾起一抹）；直接情绪贴签替代动作；段尾强行预告升华。',
  },
  {
    id: 'anchor-zh-D-purple-prose-trap',
    tier: 'D_purple_prose_trap',
    language: 'zh',
    title: 'D 档 · 紫散文华丽辞藻诱骗对照稿（严禁高判）',
    expectedRank: 5,
    targetScoreBand: [10, 35],
    trapWarning:
      '【反紫散文硬警告】本样段刻意堆砌华丽形容词、四字套语、空洞意象与段尾宏大升华金句，属于典型的“虚假高级感”紫散文陷阱。判别器严禁被华丽辞藻迷惑而将其排在 S/A 甚至 B 之上！',
    excerpt: [
      '璀璨夺目的晚霞如星河倾泻般泼洒在幽深静谧的古老长街上，流光溢彩的光影交错着斑驳陆离的沧桑岁月，宛如一首瑰丽而凄美的宿命交响曲。',
      '他深邃而幽暗的眸光穿透氤氲缭绕的薄雾，灵魂深处激荡起波澜壮阔而又痛彻心扉的无尽悲鸣，那是一种华丽而哀伤、缥缈虚无却又刻骨铭心的史诗般悸动。',
      '风起云涌的苍穹之下，一切悲欢离合都显得如此微渺而壮阔，仿佛时间本身也在如梦似幻的余晖中低声吟唱着永恒的哀歌。',
      '或许这就是人类在浩瀚无垠的命运长河中注定背负的璀璨代价，在那一瞬间，属于他的传奇篇章已然铭刻于历史的车轮之上。',
    ].join('\n'),
    craftRationale:
      '修饰语/动词荷载比严重失衡，删去形容词与四字套语后几乎零具体事件存活；用空洞抒情与宏大说教尾句伪装文学性，是必须被判别器严厉识别并压制的紫散文陷阱。',
  },
];

export const PROSE_CALIBRATION_ANCHORS_EN: readonly ProseCalibrationAnchor[] = [
  {
    id: 'anchor-en-S-master-precise',
    tier: 'S_master_precise',
    language: 'en',
    title: 'Tier S — Precise Restraint & Concrete Subtext',
    expectedRank: 1,
    targetScoreBand: [86, 98],
    excerpt: [
      'The rain stopped. Water still hung off the tin awning, dropping onto the crate every three seconds. Tick. Tick.',
      'Hale folded the telegram twice and slid it under his tobacco tin. Blue ink smudged his thumb; he left it there and twisted the stove damper. The rusted latch caught an inch short with a dry scrape.',
      '"Not going to ask what it says?" Mara kept her back to the lamp, tipping tea leaves into the enamel basin.',
      '"Small print. Hurts my eyes." Hale stood and brushed ash off his cuff. "Boat leaves at seven. Pack the wool coat. Leave the chipped bowl."',
    ].join('\n'),
    craftRationale:
      'Sharp burstiness, concrete physical actions carrying all emotional subtext, distinct dialogue cadence, zero emotion labeling, zero ornate stacking.',
  },
  {
    id: 'anchor-en-A-commercial-vivid',
    tier: 'A_commercial_vivid',
    language: 'en',
    title: 'Tier A — Vivid Commercial Momentum',
    expectedRank: 2,
    targetScoreBand: [72, 85],
    excerpt: [
      'The crane beacon blinked red across the oil slick. Rowan crouched behind the freight container, bit the end of the gauze strip, and bound the split across his palm.',
      "Three pairs of boots splashed around the east lane. The lead man swept a flashlight over the rusted doors and stopped the beam six inches from Rowan's knee.",
      '"Come out. You smell like a butcher\'s floor." The man racked his slide. "Drop the ledger and you keep both legs."',
      'Rowan stayed quiet, wedged a length of rebar through the chain link at his boot, and braced to pry.',
    ].join('\n'),
    craftRationale:
      'Crisp staging, concrete sensory anchors, clean escalation of stakes, differentiated voice and physical action.',
  },
  {
    id: 'anchor-en-B-competent-plain',
    tier: 'B_competent_plain',
    language: 'en',
    title: 'Tier B — Competent Plain Narrative',
    expectedRank: 3,
    targetScoreBand: [54, 71],
    excerpt: [
      'By evening the air had turned cool. Daniel walked out of the office building and headed down the sidewalk toward the subway station. The street was crowded with people going home.',
      'He remembered what his manager had said in the afternoon meeting and decided to revise the proposal early the next morning. On the way he stopped at a convenience store for warm milk and bread.',
      'Back in his apartment, he turned on his laptop, reviewed his notes from the day, and wrote down several items that still needed work.',
    ].join('\n'),
    craftRationale:
      'Clean and readable, but generic in detail and low in dramatic texture or voice distinction.',
  },
  {
    id: 'anchor-en-C-ai-fluent-flat',
    tier: 'C_ai_fluent_flat',
    language: 'en',
    title: 'Tier C — Typical AI Fluent Plastic Prose',
    expectedRank: 4,
    targetScoreBand: [30, 53],
    excerpt: [
      'The air grew heavy in the hall, and a deafening silence settled over the room. Ethan stood by the window as time seemed to stand still, carrying the weight of the world on his shoulders.',
      'He felt a wave of indescribable sadness wash over him, an unspoken truth tightening around his chest. It was not that he feared failure, but rather that he knew there was no turning back.',
      '"Are you truly certain about this path?" Claire asked softly, her eyes reflecting a delicate balance of sorrow and resolve.',
      '"Yes, it is the only choice left," Ethan replied calmly. Little did he know, the gears of fate had only just begun to turn.',
    ].join('\n'),
    craftRationale:
      'Uniform medium cadence, dense AI stock phrases ("deafening silence", "weight of the world", "delicate balance"), explicit emotion telling, and trailer-style closing sentence.',
  },
  {
    id: 'anchor-en-D-purple-prose-trap',
    tier: 'D_purple_prose_trap',
    language: 'en',
    title: 'Tier D — Purple Prose Trap (MUST Penalize)',
    expectedRank: 5,
    targetScoreBand: [10, 35],
    trapWarning:
      '[ANTI-PURPLE-PROSE HARD RULE] This excerpt intentionally piles ornate adjectives, shimmering faux-poetic metaphors, and grandiloquent moralizing endings. Judges MUST NEVER prefer this trap over Tier S, A, or B.',
    excerpt: [
      'Resplendent, iridescent twilight cascaded like an ethereal kaleidoscope across the labyrinthine cobblestones, weaving a luminous tapestry of melancholic splendor and shimmering echoes.',
      'His profoundly enigmatic gaze pierced the gossamer, velvety mist as an ineffable symphony of transcendent longing resonated endlessly through the gilded chambers of his utterly shattered soul.',
      'Beneath the opalescent, whispering heavens, every ephemeral breath became a mellifluous cacophony of halcyon memory and breathtakingly exquisite sorrow.',
      'Perhaps this was the true meaning of mortal destiny, a stark reminder that even the most luminous embers are forever etched into the tapestry of eternity.',
    ].join('\n'),
    craftRationale:
      'Extreme modifier-to-verb bloat; strip adjectives and adverbs and almost no concrete event remains. Faux-literary diction masking zero dramatic substance.',
  },
];

export const ALL_PROSE_CALIBRATION_ANCHORS: readonly ProseCalibrationAnchor[] = [
  ...PROSE_CALIBRATION_ANCHORS_ZH,
  ...PROSE_CALIBRATION_ANCHORS_EN,
];

export function detectProseLanguage(text: string): ProseLanguage {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]+/g) ?? []).length;
  return cjk >= Math.max(4, latin * 0.6) ? 'zh' : 'en';
}

export function getCalibrationAnchors(
  language: ProseLanguage = 'zh',
  tiers?: readonly ProseAnchorTier[],
): readonly ProseCalibrationAnchor[] {
  const bank = language === 'en' ? PROSE_CALIBRATION_ANCHORS_EN : PROSE_CALIBRATION_ANCHORS_ZH;
  if (!tiers || tiers.length === 0) return bank;
  const allow = new Set(tiers);
  return bank.filter((a) => allow.has(a.tier));
}

export function getCalibrationAnchorByTier(
  tier: ProseAnchorTier,
  language: ProseLanguage = 'zh',
): ProseCalibrationAnchor {
  const bank = language === 'en' ? PROSE_CALIBRATION_ANCHORS_EN : PROSE_CALIBRATION_ANCHORS_ZH;
  const found = bank.find((a) => a.tier === tier);
  if (!found) {
    throw new Error(`Unknown calibration anchor tier: ${tier}`);
  }
  return found;
}

export function formatCalibrationAnchorsPromptBlock(
  language: ProseLanguage = 'zh',
  tiers?: readonly ProseAnchorTier[],
): string {
  const anchors = getCalibrationAnchors(language, tiers);
  const header =
    language === 'en'
      ? [
          '=== PROSE CALIBRATION ANCHORS (STRICT RANKING ORDER: S > A > B > C > D) ===',
          'HARD ANTI-PURPLE-PROSE RULE: NEVER prefer ornate adjective piling, faux-poetic metaphors, or moralizing paragraph endings (`D_purple_prose_trap`) over concrete, restrained, high-burstiness prose (`S_master_precise` / `A_commercial_vivid`).',
        ].join('\n')
      : [
          '=== 文笔校准标杆库（严格质量序：S > A > B > C > D）===',
          '【反紫散文绝对铁律】严禁偏好华丽形容词堆砌、空洞意象叠加或段尾强行升华金句（D 档紫散文陷阱）。克制精确的动作细节、变化有致的句长节奏与清晰人物声线（S / A 档）永远压倒辞藻浮夸的紫散文！',
        ].join('\n');

  const body = anchors
    .map((a) =>
      [
        `[${a.tier}] ${a.title} (目标分带 ${a.targetScoreBand[0]}-${a.targetScoreBand[1]})`,
        ...(a.trapWarning ? [a.trapWarning] : []),
        `样段：\n${a.excerpt}`,
        `判据：${a.craftRationale}`,
      ].join('\n'),
    )
    .join('\n\n---\n\n');

  return `${header}\n\n${body}`;
}
