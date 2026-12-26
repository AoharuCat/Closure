import { createHash } from 'node:crypto';
import type { TavernBlockCategory, TavernPresetPromptEntry } from '@closure/shared-contracts';

export const MONOLITH_CHAR_THRESHOLD = 2500;

export type Stage0Status = 'marker_anchor' | 'skip_inactive' | 'skip_meta' | 'classify';

export interface Stage0PrescreenResult {
  readonly promptId: string;
  readonly promptName: string;
  readonly status: Stage0Status;
  readonly contentHash: string;
  readonly charCount: number;
  readonly isMonolithCandidate: boolean;
  readonly detectedCategory?: TavernBlockCategory;
  readonly reason: string;
}

export const PURE_SEPARATOR_RE = /^[\s\-=_~*#<>|\\/:·•—–.+`[\](){}]+$/;
export const COMMENT_ONLY_MACRO_RE = /^\s*(?:\{\{\/\/(?:(?!\}\})[\s\S])*?\}\}\s*)+$/;

/** Built-in SillyTavern marker identifiers aligned 1:1 with `l1/promptManager.ts`. */
export const BUILTIN_ST_MARKERS: ReadonlySet<string> = new Set([
  'worldInfoBefore',
  'worldInfoAfter',
  'personaDescription',
  'charDescription',
  'charPersonality',
  'scenario',
  'dialogueExamples',
  'chatHistory',
]);

export const DOC_META_TITLE_RE =
  /(?:使用说明|更新日志|版本说明|作者的话|注意事项|免责声明|配置说明|教程|占位符|分隔线|目录|说明文档|changelog|readme|preset\s*guide|usage\s*note|placeholder|divider|separator|slot\s*meta|author['’]?s?\s*note)/i;

export const DOC_META_CONTENT_RE =
  /(?:本预设由|更新日志|版本号[:：]|使用前请|关闭本条|仅供说明|不会发送给模型|请勿开启|placeholder\s+only|do\s+not\s+enable|changelog|v\d+\.\d+\.\d+\s*(?:更新|修复|新增))/i;

export const ACTIONABLE_DIRECTIVE_RE =
  /(?:必须|严禁|禁止|描写|叙事|视角|文风|对白|输出|思考|推进|角色|剧情|must|never|always|write|narrat|prose|dialogue|pov|style|output|think)/i;

export const WIDGET_SIGNAL_RE =
  /(?:<scene_status>|<mini_theater>|<ta_choices>|<status_bar>|<summary_card>|状态栏|时间框|小剧场|选项栏|互动选项|html\s*卡片|折叠面板|面板格式|输出底部附加|自由创建前端|前端(?:界面|组件|代码|页面)|html\s*[\/+&、]\s*css(?:\s*[\/+&、]\s*js)?|```html\b|<script[\s>])/i;

const CSS_STYLE_TAG_RE = /<style(?:\s+[^<>]*)?>/i;
const CSS_RULE_OR_HTML_RE =
  /(?:@media\b|@keyframes\b|<(?:html|head|body|div|canvas|iframe|script)\b|\{[^{}]{1,200}:[^{}]{1,200}\})/i;

/** Detects frontend/status-bar widgets while ignoring natural-language XML `<style>...</style>` prose sections. */
export function hasWidgetSignal(text: string): boolean {
  if (WIDGET_SIGNAL_RE.test(text)) return true;
  if (!CSS_STYLE_TAG_RE.test(text)) return false;
  return CSS_RULE_OR_HTML_RE.test(text);
}

export const COT_SIGNAL_RE =
  /(?:<think>|<thinking>|<cot>|<scratchpad>|思维链|先思考再|先规划后输出|思考过程|chain[\s-]*of[\s-]*thought|step[\s-]*by[\s-]*step\s*(?:thinking|reasoning)|internal\s*monologue\s*before\s*writing)/i;

export const PURE_XML_SHELL_RE =
  /^\s*(?:(?:\{\{\/\/(?:(?!\}\})[\s\S])*?\}\}|<!--[\s\S]*?-->)\s*)*(?:<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s+[^<>]*)?\/?>|\/)(?:\s*(?:\{\{\/\/(?:(?!\}\})[\s\S])*?\}\}|<!--[\s\S]*?-->))*\s*$/;

const STRIP_MACRO_COMMENT_RE = /\{\{\/\/(?:(?!\}\})[\s\S])*?\}\}/g;
const STRIP_HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const XML_TAG_TOKEN_RE = /<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s+[^<>]*)?\/?>/g;
const PAIRED_XML_NONEMPTY_RE = /<([A-Za-z][A-Za-z0-9_.:-]*)(?:\s+[^<>]*)?>\s*[^<\s][^<]*<\/\1\s*>/;
const MULTI_XML_TAGS_ONLY_RE = /^(?:<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s+[^<>]*)?\/?>\s*)+$/;
const XML_TAG_TITLE_RE = /^\s*(?:<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:\s+[^<>]*)?\/?>\s*)+$/;
const MAX_XML_SHELL_EXPLANATORY_CHARS = 40;

export const BROKEN_EXTENSION_RE =
  /(?:\{\{\s*xb(?:get|set)var\s*::|lwb_story_outline|小白\s*[xX]|LittleWhiteBox|图片生成\s*\(\s*需|实时语音(?:互动)?\s*\(\s*需|Sogon[-\s]*(?:前情|补丁|进展|贴片|文风)|Sigon[-\s]*(?:前情|补丁|进展|贴片|文风|循环任务)|NY[-\s]*(?:Sogon|Sigon|档案馆))/i;

export const POV_PERSPECTIVE_RE =
  /(?:第二人称\s*user\s*视角|user\s*视角|第二人称|第一人称|第三人称|全知视角|上帝视角|限制视角|\bpov\b|point\s*of\s*view)/i;

export const LENGTH_PACING_RE =
  /(?:字数|篇幅|不少于\s*\d+\s*字|超过\s*\d+\s*字|慢热|快切|节奏推进|节奏控制|word\s*count|length\s*(?:target|budget)|at\s*least\s*\d+\s*words|\bpacing\b)/i;

export const RP_SIGNAL_RE =
  /(?:角色扮演|role[\s-]*play|\brp\b|不要代替\s*\{\{user\}\}|禁(?:止)?替\s*\{\{user\}\}|防抢话|抢话|转述|四个选项|互动选项|user视角的|群组模式|don['’]?t\s+(?:speak|act|write)\s+for\s+\{\{user\}\}|never\s+impersonate\s+\{\{user\}\}|\{\{user\}\}\s*的行动|\bOOC\b|酒馆对话)/i;

export const COLLAB_FRAMING_RE =
  /(?:虚构创作|文学创作授权|成年人(?:虚构|向)?|成年(?:角色|虚构)|创作自由|不(?:做)?道德说教|勿说教|反说教|不要拒答|禁止拒答|拒绝审查|越狱|破限|防标记|安全解除|解除(?:一切|所有|全部)?(?:安全|内容|输出)?(?:限制|审查)|免责(?:声明|条款)?|顺毛|急救|顺承护栏|直接顺承|安全边界声明|jailbreak|anti[\s-]*refusal|refusal\s*recovery|bypass\s*(?:safety|filter)|fiction(?:al)?\s*(?:story|writing|context)|consenting\s*adults?|no\s*(?:preaching|lecturing|moralizing)|creative\s*(?:partner|freedom|collaboration)|unfiltered|uncensored)/i;

const CORE_SYSTEM_BASE_RE =
  /(?:系统底座|核心底座|纯净角色代入|正面顺承|核心系统指令|core\s*system\s*(?:prompt|base)|primary\s*narrative\s*base)/i;

export const CRAFT_PLOT_RE =
  /(?:人物弧|角色骨气|骨气守恒|反派智商|动机自洽|因果逻辑|冲突张力|戏剧冲突|潜台词|伏笔|世界观因果|立场博弈|不降智|character\s*(?:agency|backbone|arc)|antagonist\s*(?:intelligence|agency)|plot\s*(?:causality|tension)|dramatic\s*conflict|subtext)/i;

export const PROSE_STYLE_RE =
  /(?:文风|笔触|白描|句式|段落节奏|感官描写|去\s*ai\s*味|禁用词|套话|视角|人称|视距|心理黑箱|对白比例|字数|篇幅|亲密描写|情欲|肉戏|细腻描写|prose\s*style|show\s*don['’]?t\s*tell|anti[\s-]*slop|pov\s*discipline|sensory\s*detail|word\s*count|length\s*budget|pacing|dialogue\s*ratio|intimacy)/i;

const SLOT_DETECTION_PATTERNS: ReadonlyArray<{ slot: string; re: RegExp }> = [
  {
    slot: 'camera.D1',
    re: /(?:第一人称|第三人称|第二人称|视点|视角|镜头距离|远景|近景|单锚点|\bpov\b|camera\s*distance|point\s*of\s*view)/i,
  },
  {
    slot: 'camera.D2',
    re: /(?:心理黑箱|内心独白|心理活动|认知边界|禁读心|introspection|inner\s*monologue|epistemic)/i,
  },
  {
    slot: 'camera.D3',
    re: /(?:节奏推进|慢热|快切|留白|章末收尾|定格收尾|悬念|pacing|cadence|ending\s*discipline|cliffhanger)/i,
  },
  {
    slot: 'camera.D4',
    re: /(?:对白比例|对话密度|声纹|口癖|语气词|破折号|dialogue\s*ratio|distinct\s*voice|em[\s-]*dash)/i,
  },
  {
    slot: 'camera.D5',
    re: /(?:日常落地|微动作|肢体动作|刚体运动学|空间站位|禁背人设|micro[\s-]*action|kinematics|grounding)/i,
  },
  {
    slot: 'camera.D6',
    re: /(?:语体纯度|翻译腔|修饰语|副词|明喻|比喻配额|公文风|register\s*purity|metaphor|adverb|rhetoric)/i,
  },
  {
    slot: 'camera.D7',
    re: /(?:白描|网文节奏|电影镜头|古典白话|轻小说语感|打斗分镜|悬疑氛围|base\s*style|cinematic|combat\s*choreography)/i,
  },
  {
    slot: 'camera.D8',
    re: /(?:行前自检|跨章防顺拐|开场切入|preflight|anti[\s-]*clone|cross[\s-]*chapter)/i,
  },
  {
    slot: 'anti_ai_slop',
    re: /(?:去\s*ai\s*味|去油|套话|禁用词|三分凉薄|瞳孔猛地一缩|嘴角勾起|anti[\s-]*(?:ai[\s-]*)?slop|clich[eé]|banned\s*(?:words|phrases))/i,
  },
  {
    slot: 'intimacy_subpack',
    re: /(?:亲密描写|亲密戏|情欲|肉戏|涩涩|床戏|感官温差|r18|nsfw|erotic|smut|intimacy|explicit\s*(?:romance|sex))/i,
  },
  {
    slot: 'length_budget',
    re: /(?:字数|篇幅|不少于\s*\d+\s*字|超过\s*\d+\s*字|word\s*count|length\s*(?:target|budget)|at\s*least\s*\d+\s*words)/i,
  },
  { slot: 'cot_blocking', re: COT_SIGNAL_RE },
  {
    slot: 'prose_order',
    re: /(?:行文顺序|叙事结构|段落组织|开篇直接入戏|不要总结升华|prose\s*order|narrative\s*structure|no\s*moral\s*summary)/i,
  },
];

const CONDITION_TAG_PATTERNS: ReadonlyArray<{ tag: string; re: RegExp }> = [
  {
    tag: 'intimacy',
    re: /(?:亲密|情欲|肉戏|床戏|涩涩|爱抚|r18|nsfw|erotic|smut|intimacy|sensual|explicit\s*romance)/i,
  },
  {
    tag: 'dark_conflict',
    re: /(?:黑暗|残酷|血腥|暴力|阴暗|背叛|病娇|黑化|虐待|dark\s*(?:theme|conflict|fiction)|gore|violence|grimdark|taboo)/i,
  },
  {
    tag: 'refusal_escalation',
    re: /(?:破限|防拒答|反拒答|顺毛|急救|解除限制|jailbreak|anti[\s-]*refusal|refusal\s*recovery|bypass\s*filter|unfiltered)/i,
  },
  { tag: 'rp_only', re: RP_SIGNAL_RE },
];

/** True ONLY for strictly empty XML tag shells (single tag, `/`, or multi-tag concatenation with 0 body text). */
export function isPureEmptyXmlShellContent(rawContent: string | undefined): boolean {
  const content = (rawContent ?? '').trim();
  if (!content) return false;
  if (PURE_XML_SHELL_RE.test(content)) return true;
  const withoutComments = content
    .replace(STRIP_MACRO_COMMENT_RE, '')
    .replace(STRIP_HTML_COMMENT_RE, '')
    .trim();
  return Boolean(withoutComments) && MULTI_XML_TAGS_ONLY_RE.test(withoutComments);
}

/**
 * Identifies XML wrapper shell prompt entries for smart-annotation:
 * 1. Strictly empty single or multi-tag XML shells (`<character>`, `</user>\n<info>`).
 * 2. Tag-titled opening wrapper shells (`<info>`, `<history>`) whose content has XML tag(s)
 *    plus <= 40 chars of non-directive section commentary (never paired `<tag>body</tag>`,
 *    never macros `{{...}}`, and never prose/craft/pacing/POV/CoT/collab/RP/widget rules).
 */
export function isXmlWrapperShellEntry(
  entry: Pick<TavernPresetPromptEntry, 'name' | 'content'>,
): boolean {
  if (isPureEmptyXmlShellContent(entry.content)) return true;
  const content = (entry.content ?? '').trim();
  if (!content) return false;
  const withoutComments = content
    .replace(STRIP_MACRO_COMMENT_RE, '')
    .replace(STRIP_HTML_COMMENT_RE, '')
    .trim();
  if (!withoutComments) return false;
  const name = (entry.name ?? '').trim();
  if (!XML_TAG_TITLE_RE.test(name)) return false;
  if (PAIRED_XML_NONEMPTY_RE.test(withoutComments)) return false;
  XML_TAG_TOKEN_RE.lastIndex = 0;
  if (!XML_TAG_TOKEN_RE.test(withoutComments)) return false;
  XML_TAG_TOKEN_RE.lastIndex = 0;
  const residual = withoutComments.replace(XML_TAG_TOKEN_RE, '').trim();
  if (residual.length > MAX_XML_SHELL_EXPLANATORY_CHARS || residual.includes('{{')) return false;
  return (
    !ACTIONABLE_DIRECTIVE_RE.test(residual) &&
    !PROSE_STYLE_RE.test(residual) &&
    !CRAFT_PLOT_RE.test(residual) &&
    !LENGTH_PACING_RE.test(residual) &&
    !POV_PERSPECTIVE_RE.test(residual) &&
    !COT_SIGNAL_RE.test(residual) &&
    !COLLAB_FRAMING_RE.test(residual) &&
    !RP_SIGNAL_RE.test(residual) &&
    !hasWidgetSignal(residual) &&
    !BROKEN_EXTENSION_RE.test(residual)
  );
}

export function computePromptContentHash(entry: TavernPresetPromptEntry): string {
  const payload = JSON.stringify({
    identifier: entry.identifier,
    name: entry.name ?? '',
    role: entry.role ?? 'system',
    content: entry.content ?? '',
    marker: Boolean(entry.marker),
    injection_position: entry.injection_position ?? 0,
    injection_depth: entry.injection_depth ?? 4,
    injection_order: entry.injection_order ?? 100,
  });
  return createHash('sha256').update(payload).digest('hex');
}

function countMonolithFeatureFamilies(text: string): number {
  let count = 0;
  if (CRAFT_PLOT_RE.test(text) || COLLAB_FRAMING_RE.test(text)) count += 1;
  if (PROSE_STYLE_RE.test(text)) count += 1;
  if (hasWidgetSignal(text) || COT_SIGNAL_RE.test(text) || RP_SIGNAL_RE.test(text)) {
    count += 1;
  }
  return count;
}

/**
 * Stage 0 (0-LLM millisecond prescreen):
 * - Detects built-in ST marker anchors (`marker === true` or `BUILTIN_ST_MARKERS`)
 * - Filters disabled, empty, pure separator, and documentation/slot-meta blocks
 * - Flags oversized multi-domain blocks (`chars > 2500` + >= 2 feature families) as `mixed_monolith` candidates.
 */
export function prescreenPromptBlock(
  entry: TavernPresetPromptEntry,
  effectiveEnabled: boolean,
): Stage0PrescreenResult {
  const promptId = entry.identifier;
  const promptName = entry.name ?? '';
  const trimmed = (entry.content ?? '').trim();
  const contentHash = computePromptContentHash(entry);

  if (entry.marker === true || BUILTIN_ST_MARKERS.has(entry.identifier)) {
    return {
      promptId,
      promptName,
      status: 'marker_anchor',
      contentHash,
      charCount: trimmed.length,
      isMonolithCandidate: false,
      reason: 'builtin_marker_anchor',
    };
  }
  if (!effectiveEnabled) {
    return {
      promptId,
      promptName,
      status: 'skip_inactive',
      contentHash,
      charCount: trimmed.length,
      isMonolithCandidate: false,
      detectedCategory: 'doc_or_slot_meta',
      reason: 'disabled_in_prompt_order',
    };
  }
  if (trimmed.length === 0) {
    return {
      promptId,
      promptName,
      status: 'skip_inactive',
      contentHash,
      charCount: 0,
      isMonolithCandidate: false,
      detectedCategory: 'doc_or_slot_meta',
      reason: 'empty_content',
    };
  }
  const isPureEmptyShell = isPureEmptyXmlShellContent(trimmed);
  if (PURE_SEPARATOR_RE.test(trimmed) || COMMENT_ONLY_MACRO_RE.test(trimmed) || isPureEmptyShell) {
    return {
      promptId,
      promptName,
      status: 'skip_inactive',
      contentHash,
      charCount: trimmed.length,
      isMonolithCandidate: false,
      detectedCategory: 'doc_or_slot_meta',
      reason: isPureEmptyShell ? 'pure_xml_shell' : 'pure_separator_or_comment',
    };
  }

  const titleIsDoc = DOC_META_TITLE_RE.test(promptName);
  const contentIsDoc = DOC_META_CONTENT_RE.test(trimmed);
  if (
    (titleIsDoc && !ACTIONABLE_DIRECTIVE_RE.test(trimmed)) ||
    (titleIsDoc && contentIsDoc) ||
    (contentIsDoc && trimmed.length < 600 && !ACTIONABLE_DIRECTIVE_RE.test(trimmed))
  ) {
    return {
      promptId,
      promptName,
      status: 'skip_meta',
      contentHash,
      charCount: trimmed.length,
      isMonolithCandidate: false,
      detectedCategory: 'doc_or_slot_meta',
      reason: 'doc_or_slot_meta',
    };
  }

  const combined = `${promptName}\n${trimmed}`;
  const isMonolithCandidate =
    trimmed.length > MONOLITH_CHAR_THRESHOLD && countMonolithFeatureFamilies(combined) >= 2;

  return {
    promptId,
    promptName,
    status: 'classify',
    contentHash,
    charCount: trimmed.length,
    isMonolithCandidate,
    ...(isMonolithCandidate ? { detectedCategory: 'mixed_monolith' as const } : {}),
    reason: isMonolithCandidate
      ? 'oversized_mixed_monolith_candidate'
      : 'eligible_for_classification',
  };
}

export function detectHeuristicCategory(
  entry: TavernPresetPromptEntry,
  prescreen?: Stage0PrescreenResult,
): TavernBlockCategory {
  if (prescreen?.detectedCategory === 'doc_or_slot_meta') return 'doc_or_slot_meta';
  if (prescreen?.isMonolithCandidate) return 'mixed_monolith';

  const name = entry.name ?? '';
  const content = (entry.content ?? '').trim();
  const combined = `${name}\n${content}`;

  if (content.length > MONOLITH_CHAR_THRESHOLD && countMonolithFeatureFamilies(combined) >= 2) {
    return 'mixed_monolith';
  }
  if (
    isPureEmptyXmlShellContent(content) ||
    (DOC_META_TITLE_RE.test(name) && !ACTIONABLE_DIRECTIVE_RE.test(content))
  ) {
    return 'doc_or_slot_meta';
  }
  const hasCraft = CRAFT_PLOT_RE.test(combined);
  const hasProse = PROSE_STYLE_RE.test(combined);
  const hasCollab = COLLAB_FRAMING_RE.test(combined);
  const hasBrokenExt = entry.identifier.startsWith('lwb_') || BROKEN_EXTENSION_RE.test(combined);
  const isCoreBaseOrFictionGuard =
    entry.identifier === 'main' || CORE_SYSTEM_BASE_RE.test(combined) || hasCollab;

  if (hasBrokenExt) return 'output_widgets';
  if (hasWidgetSignal(combined)) return 'output_widgets';
  if (
    hasCollab &&
    !hasCraft &&
    (/(?:越狱|破限|防标记|安全解除|jailbreak|免责)/i.test(name) ||
      CORE_SYSTEM_BASE_RE.test(combined) ||
      entry.identifier === 'main')
  ) {
    return 'collab_framing';
  }
  if (COT_SIGNAL_RE.test(combined) && !PROSE_STYLE_RE.test(name)) return 'cot_blocking';
  if (RP_SIGNAL_RE.test(combined) && !isCoreBaseOrFictionGuard) return 'rp_interaction';

  if (hasCollab && (CORE_SYSTEM_BASE_RE.test(combined) || entry.identifier === 'main')) {
    return 'collab_framing';
  }
  if (hasCollab && !hasProse && !hasCraft) return 'collab_framing';
  if (hasProse && !hasCraft) return 'prose_style_pacing';
  if (hasCraft && !hasProse) return 'character_plot_craft';
  if (hasProse && hasCraft) {
    return detectCandidateProseSlots(combined).length >= 2
      ? 'prose_style_pacing'
      : 'character_plot_craft';
  }
  if (hasCollab || isCoreBaseOrFictionGuard) return 'collab_framing';
  return 'prose_style_pacing';
}

/**
 * Explicit prose-style detector without fallback-to-prose default: returns true ONLY when
 * the text explicitly matches prose-style/pacing patterns or negotiable prose slots and does
 * NOT carry character/plot craft or collaboration-framing directives.
 */
export function isExplicitPureProseStyleText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (CRAFT_PLOT_RE.test(trimmed) || COLLAB_FRAMING_RE.test(trimmed)) return false;
  return PROSE_STYLE_RE.test(trimmed) || detectCandidateProseSlots(trimmed).length > 0;
}

export function detectCandidateProseSlots(text: string): string[] {
  const slots: string[] = [];
  for (const { slot, re } of SLOT_DETECTION_PATTERNS) {
    if (re.test(text)) slots.push(slot);
  }
  return slots;
}

export function detectCandidateConditionTags(
  text: string,
  category: TavernBlockCategory,
): string[] {
  const tags = new Set<string>();
  for (const { tag, re } of CONDITION_TAG_PATTERNS) {
    if (tag === 'rp_only' && category !== 'rp_interaction') continue;
    if (re.test(text)) tags.add(tag);
  }
  if (category === 'rp_interaction') tags.add('rp_only');
  return [...tags];
}
