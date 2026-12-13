/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge v4.0.9 MIT (`src/lib/ai/prompt-seeds-craft.ts`).
 *
 * 5-Dimension Anti-Dogmatic De-AI Craft Workshop & `#1` Author-Diff Style Few-Shot
 * Injection rules (`antiAiCraftWorkshop.ts`).
 *
 * Philosophy:
 *   Style serves the author and genre. Never flatten all prose into short sentences,
 *   colloquial slang, or detached minimalism; preserve intentional repetition, lyricism,
 *   humor, and unreliable narration. Never fabricate actions/props to replace needed
 *   abstractions, and never claim AI-detector pass guarantees.
 */

import {
  formatStyleCalibrationFeedback,
  formatStyleFewShotPairs,
  type StyleCalibrationFeedback,
  type StyleRevisionPair,
} from '../nodes/styleLearningEngine';

export const ANTI_AI_WORKSHOP_DIMENSIONS = [
  'diagnose',
  'faithful',
  'rhythm',
  'detail',
  'voice',
] as const;

export type AntiAiWorkshopDimensionId = (typeof ANTI_AI_WORKSHOP_DIMENSIONS)[number];

export interface AntiAiWorkshopRecipe {
  id: AntiAiWorkshopDimensionId;
  seedCode: 'DEAI-DIAGNOSE' | 'DEAI-FAITHFUL' | 'DEAI-RHYTHM' | 'DEAI-DETAIL' | 'DEAI-VOICE';
  name: string;
  summary: string;
  principles: readonly string[];
  antiDogmaBoundaries: readonly string[];
  example?: {
    before: string;
    after: string;
    tradeoff: string;
  };
}

export const ANTI_AI_CRAFT_SYSTEM_PREAMBLE = [
  '你是 Closure 的反教条去 AI 味修稿搭档。文风服务于作者与题材，润色旨在改善阅读体验，而非机械套用模板。',
  '未授权的姓名、数字、否定关系、因果先后、人物已知信息与结局必须保持原样；不得凭空新增摔杯子、攥手指、雨声等无关动作或设定来补洞。',
  '不要把所有文本强行改成短句、口语或冷淡白描；保留作者有意的重复、舒缓叙述、抒情、幽默、华丽辞藻与不可靠叙述。',
  '不输出 AI 概率百分比，不承诺通过任何 AI 检测工具。',
].join('\n');

export const ANTI_AI_WORKSHOP_RECIPES: Readonly<
  Record<AntiAiWorkshopDimensionId, AntiAiWorkshopRecipe>
> = {
  diagnose: {
    id: 'diagnose',
    seedCode: 'DEAI-DIAGNOSE',
    name: '去 AI 味体检（先定位，再决定改哪儿）',
    summary: '只标有证据的问题，严格区分个人文风与机械重复。',
    principles: [
      '最多定位五处确实妨碍阅读的表达，每处给“原文短引 → 本场为何有问题 → 最小修改示例”。',
      '重点检查：同一意思解释多遍、抽象情绪取代具体处境、每段相同起落、全员同腔、无来源比喻或结尾说教。',
      '明确区分“可改进”与“作者可能有意保留”；没有明显问题就明确保留，不为凑数挑错。',
    ],
    antiDogmaBoundaries: [
      '常见词出现本身不构成问题；不给 AI 概率或未校准检测分数。',
      '不借体检重写全篇，只建议下一步最值得做的一种局部修稿。',
    ],
  },
  faithful: {
    id: 'faithful',
    seedCode: 'DEAI-FAITHFUL',
    name: '保真轻修（最小必要改动）',
    summary: '保留情节与作者口吻，只清除无新增信息的重复解释与不合处境的套话。',
    principles: [
      '当动作或台词已明确表达结论、后句仅重复命名同一结论时，保留承载事实的句子并删去同义解释句。',
      '调整明显不合人物处境的现成比喻与连续重复句式；有效原句原样保留，不为证明改过而逐句换词。',
      '删去泛泛总结时保留其中独有信息；有信息价值且缺具体依据的抽象句保留原貌。',
    ],
    antiDogmaBoundaries: [
      '姓名、数字、否定、先后关系、人物已知信息与情绪强度必须保真。',
      '不擅自编造身体动作或环境细节替代心理句，不把书面叙述强行全部口语化。',
    ],
    example: {
      before: '他把退票单推回去，没有签字。他用拒绝签字表明了自己的拒绝。',
      after: '他把退票单推回去，没有签字。',
      tradeoff: '删去同义解释，保留未签字的否定事实，不新增额外动作。',
    },
  },
  rhythm: {
    id: 'rhythm',
    seedCode: 'DEAI-RHYTHM',
    name: '句群与呼吸（打破齐步走节拍）',
    summary: '修正每段同型起落与句长板结，保留长短句各自的叙事用途。',
    principles: [
      '识别连续重复起句、同型转折与固定“动作—比喻—总结”段式，按动作速度与焦点重排停顿。',
      '按需合并碎裂的同质短句或拆开信息过载的长句；平静叙述可保长句，急促动作也不必句句单行。',
    ],
    antiDogmaBoundaries: [
      '不统一禁用“而、却、仿佛”，不硬性规定每句字数，不删尽副词或所有比喻。',
      '不通过故意写错别字制造人味；保留有意的排比、回环与角色口癖。',
    ],
    example: {
      before: '她数了数零钱。她看了看价签。她把最小的苹果放了回去。',
      after: '她数了数零钱，又看了看价签，把最小的苹果放了回去。',
      tradeoff: '同一连续动作可合并；若作者有意刻画犹豫停顿，原有短句同样成立。',
    },
  },
  detail: {
    id: 'detail',
    seedCode: 'DEAI-DETAIL',
    name: '细节有用才留下（去空泛堆砌与情绪贴签）',
    summary: '减少无差别感官堆砌与抽象情绪标签，保护有功能的叙事细节。',
    principles: [
      '优先保留服务于行动、人物判断、环境限制、伏笔或气氛的具体细节；同一功能堆叠时留最准一处。',
      '遇到“复杂、难以形容、无比震撼”等空泛标签，优先复用原文已有观察承接；无依据时保必要概述。',
    ],
    antiDogmaBoundaries: [
      '气氛本身即有价值，不强制每个物件都承担伏笔；不要在每个情绪后强配一套生理反应。',
      '原文刻意华丽、荒诞或抒情之处不自动降成白描；专名、数量、颜色等线索事实不得随意替换。',
    ],
    example: {
      before: '屋里极其寒冷，刺骨的冷意充斥每个角落。窗沿上的水结了冰。',
      after: '窗沿上的水结了冰。',
      tradeoff: '“冷”已由原文结冰细节承担时可删同义强调，绝不凭空新增破窗或炉火。',
    },
  },
  voice: {
    id: 'voice',
    seedCode: 'DEAI-VOICE',
    name: '对白保留人情与分寸（去客服腔与轮流讲理）',
    summary: '消除过度完整、礼貌套叠与复述设定的对白，保留人物分寸与必要直说。',
    principles: [
      '删去客服式礼貌铺垫与轮流复述对方观点的台词，保留说话人真实意图、要求、拒绝与承诺。',
      '允许自然停顿、未说满或直接回答；按人物身份与关系区分克制、正式、啰嗦或职业化语气。',
    ],
    antiDogmaBoundaries: [
      '不吞掉关键事实，不能把明确拒绝改成含糊默认；不为每句台词强加动作。',
      '不靠硬加流行梗、脏话、方言或全员毒舌假装自然；不追加解释读者已懂的旁白。',
    ],
    example: {
      before: '“感谢你的建议，但我必须明确地告诉你，我不会把钥匙交给你。”',
      after: '“你的意思我明白。钥匙不能给你。”',
      tradeoff: '保留理解与拒绝；若是正式外交场合，原句礼节亦可按需保留。',
    },
  },
};

export const CHINESE_ANTI_AI_ELEVEN_CRITERIA_ANCHORS: readonly string[] = [
  '1.三段式排比泛滥（不是…而是…/既…又…甚至…）→ 留信息增量最高层，用动作/感官次序拉开',
  '2.情绪直译与抽象总括（难以言喻/空气凝固）→ 复用场内既有器物、视线停顿或动作阻滞',
  '3.翻译腔与冗余连接副词（与此同时/值得注意的是/某种程度上）→ 删垫词，靠主语切换与事件推进',
  '4.模板化微动作复读（指节发白/瞳孔骤缩/勾起弧度/喉结滚动）→ 改写为具体物件触感与发声呼吸',
  '5.句尾升华与说教收束（终于明白真谛/命运齿轮转动）→ 删格言，镜头停在最后感官残留',
  '6.过度对称修辞与强造意象（像无形的刀/宛如…一般）→ 减堆叠明喻，直写声光温触',
  '7.伪深度反思独白（紧急场条理化心理剖析）→ 收紧为临场瞬时判断与半句念头',
  '8.全知视角过度解释动机（因为他深知/这正是她想要的）→ 动作已明即删解说，留白潜台词',
  '9.修饰语堆叠过载（单句 3+ 抽象定语）→ 仅留影响动作选择或空间感受的一处精准修饰',
  '10.机械场景过渡句（时间一分一秒过去/夜幕悄然降临）→ 直接切入时间流逝后的实景变化',
  '11.均质化句长与节奏失衡（连续句长方差过小）→ 按场景急缓揉开长短句错落（literaryFreeform 豁免）',
];

export interface AntiAiWorkshopCompileOptions {
  dimensions?: readonly AntiAiWorkshopDimensionId[];
  includeExamples?: boolean;
  includeElevenCriteriaAnchors?: boolean;
}

/**
 * Compile a compact prompt rule block from the selected 5-dim anti-dogmatic De-AI recipes.
 */
export function compileAntiAiCraftWorkshopRules(
  options: AntiAiWorkshopCompileOptions = {},
): string {
  const dims =
    options.dimensions && options.dimensions.length > 0
      ? options.dimensions
      : (['faithful', 'rhythm', 'detail', 'voice'] as const);
  const includeExamples = options.includeExamples ?? false;
  const includeElevenCriteria = options.includeElevenCriteriaAnchors ?? true;

  const lines: string[] = [
    '【五维反教条去 AI 味手艺纪律】',
    '- 核心边界：文风服务作者与题材，保留有意重复/抒情/长句/直说；只删无新增信息的套话与重复解释，绝不编造新动作或篡改事实。',
  ];

  for (const dimId of dims) {
    const recipe = ANTI_AI_WORKSHOP_RECIPES[dimId];
    if (!recipe) continue;
    lines.push(`- [${recipe.seedCode}] ${recipe.name}：${recipe.principles[0]}`);
    lines.push(`  · 反教条边界：${recipe.antiDogmaBoundaries[0]}`);
    if (includeExamples && recipe.example) {
      lines.push(
        `  · 示例：原「${recipe.example.before}」→ 改「${recipe.example.after}」（${recipe.example.tradeoff}）`,
      );
    }
  }

  if (includeElevenCriteria) {
    lines.push(
      '【十一项中文去 AI 味实操判据锚点（只给具体证据句与动作/感官改法，严禁输出 AI 味百分比）】',
      ...CHINESE_ANTI_AI_ELEVEN_CRITERIA_ANCHORS.map((anchor) => `- ${anchor}`),
    );
  }

  return lines.join('\n');
}

/**
 * Build a complete system+user prompt for running a specific De-AI workshop pass on prose.
 */
export function buildAntiAiWorkshopPrompt(input: {
  dimension: AntiAiWorkshopDimensionId;
  text: string;
  authorHint?: string;
}): { system: string; user: string } {
  if (!(ANTI_AI_WORKSHOP_DIMENSIONS as readonly string[]).includes(input.dimension)) {
    throw new Error(
      `未知去 AI 味工坊维度 "${String(input.dimension)}"，合法维度：${ANTI_AI_WORKSHOP_DIMENSIONS.join(', ')}`,
    );
  }
  const recipe = ANTI_AI_WORKSHOP_RECIPES[input.dimension];
  const userParts = [
    `【当前修稿维度：${recipe.seedCode} · ${recipe.name}】`,
    ...recipe.principles.map((p) => `- ${p}`),
    ...recipe.antiDogmaBoundaries.map((b) => `- [边界] ${b}`),
    ...(recipe.example
      ? [
          `【方法示例（仅迁移方法，不带入内容）】\n原句：${recipe.example.before}\n处理后：${recipe.example.after}\n取舍：${recipe.example.tradeoff}`,
        ]
      : []),
    `【待处理正文】\n${input.text}`,
    ...(input.authorHint?.trim()
      ? [`【作者本次要求与不可改动项】\n${input.authorHint.trim()}`]
      : []),
  ];
  return {
    system: ANTI_AI_CRAFT_SYSTEM_PREAMBLE,
    user: userParts.join('\n\n'),
  };
}

/**
 * Compile `#1` learned author-revision-diff Few-Shot samples + calibration feedback
 * into a concise writer-rules prompt injection block.
 */
export function compileLearnedStylePromptBlock(input: {
  pairs: readonly StyleRevisionPair[];
  calibrationFeedback?: readonly StyleCalibrationFeedback[];
  maxPairs?: number;
  includePending?: boolean;
}): string {
  const fewShotBlock = formatStyleFewShotPairs(input.pairs, {
    limit: input.maxPairs,
    includePending: input.includePending,
  });
  const feedbackBlock = input.calibrationFeedback?.length
    ? formatStyleCalibrationFeedback(input.calibrationFeedback)
    : '';
  if (!fewShotBlock && !feedbackBlock) return '';

  return [
    '【#1 作者改稿自动学习文风样本（仅迁移表达偏好，严禁照抄样例剧情/专名）】',
    fewShotBlock,
    ...(feedbackBlock ? [`【近期文风校准反馈】\n${feedbackBlock}`] : []),
  ]
    .filter(Boolean)
    .join('\n\n');
}
