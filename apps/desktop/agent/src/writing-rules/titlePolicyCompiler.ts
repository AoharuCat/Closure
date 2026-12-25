import {
  BUILTIN_TITLE_PRESETS,
  getBuiltInTitlePresetById,
  resolveEffectiveVolumeTitleRule,
  type ChapterRuleOverrides,
  type ChapterTitlePolicy,
  type ResolvedVolumeChapterTitleRule,
  type VolumeChapterTitleRule,
} from '@closure/shared-contracts';

export interface BuiltInTitlePresetCard {
  presetCardId: string;
  label: string;
  isAdultR18Only: boolean;
  promptDirective: string;
  sampleTitles: string[];
}

/** 由 `@closure/shared-contracts` 的 `BUILTIN_TITLE_PRESETS` 单一事实源派生，消除三源漂移。 */
export const BUILTIN_TITLE_PRESET_CARDS: readonly BuiltInTitlePresetCard[] = Object.freeze(
  BUILTIN_TITLE_PRESETS.map((preset) =>
    Object.freeze({
      presetCardId: preset.presetCardId,
      label: preset.label,
      isAdultR18Only: preset.isAdultR18Only,
      promptDirective: preset.promptDirective,
      sampleTitles: [...preset.sampleTitles],
    }),
  ),
);

export function getBuiltInTitlePresetCard(
  presetCardId: string,
  options?: { allowAdult?: boolean },
): BuiltInTitlePresetCard | undefined {
  const preset = getBuiltInTitlePresetById(presetCardId, options);
  if (!preset) return undefined;
  return {
    presetCardId: preset.presetCardId,
    label: preset.label,
    isAdultR18Only: preset.isAdultR18Only,
    promptDirective: preset.promptDirective,
    sampleTitles: [...preset.sampleTitles],
  };
}

export type TitleValidationIssueCode =
  | 'EMPTY_TITLE'
  | 'TOO_SHORT'
  | 'TOO_LONG'
  | 'BAN_EM_DASH'
  | 'BAN_COLON'
  | 'BANNED_PATTERN_HIT'
  | 'MISSING_CONCRETE_ANCHOR'
  | 'OVERSTUFFED_POSSESSIVE_PLATTER'
  | 'SPOILER_KEYWORD_HIT'
  | 'EXACT_DUPLICATE_RECENT'
  | 'ANTI_CLONE_STRUCTURE_REPEATED'
  | 'ANTI_CLONE_FIXED_SHELL_MISMATCH'
  | 'ANTI_CLONE_CORE_WORD_REPEATED';

export interface TitleValidationIssue {
  code: TitleValidationIssueCode;
  message: string;
}

export interface TitleValidationResult {
  passed: boolean;
  normalizedTitle: string;
  resolvedRule: ResolvedVolumeChapterTitleRule;
  issues: TitleValidationIssue[];
}

export interface CompileChapterTitleOptions {
  /** 当前集所属分卷 ID（对齐 outline.phases[].id / episode.phase_ref） */
  phaseId?: string | null;
  /** 当前分卷展示名称（可选） */
  phaseTitle?: string | null;
  /** 最近 N 章已使用标题（用于跨章防克隆） */
  recentTitles?: readonly string[];
  /** 是否允许使用纯 R18 专属章名预设 */
  allowAdult?: boolean;
  /** 单章标题临时覆写 */
  chapterOverrides?: ChapterRuleOverrides;
  /** 是否要求同时产出主标题 + 备选章名（如集纲规划或单章重拟） */
  includeCandidatesInstruction?: boolean;
}

const EM_DASH_REGEX = /——|--|—/;
const COLON_REGEX = /[：:]/;
const CHAPTER_PREFIX_STRIP_REGEX =
  /^第\s*[零一二三四五六七八九十百千万0-9.]+\s*[章节回幕]\s*[：:·\s-]*/u;
const ABSTRACT_ONLY_TITLES = new Set([
  '命运',
  '抉择',
  '危机',
  '真相',
  '觉醒',
  '风暴',
  '暗流',
  '转折',
  '宿命',
  '降临',
  '对决',
  '秘密',
  '开始',
  '终结',
  '迷雾',
  '深渊',
]);
const SPOILER_KEYWORDS_REGEX = /(?:真相大白|凶手就是|最终惨死|彻底覆灭|大结局揭晓|同归于尽)/u;

function codePointLen(text: string): number {
  return Array.from(text).length;
}

export function stripOrdinalPrefixFromTitle(rawTitle: string): string {
  return rawTitle.trim().replace(CHAPTER_PREFIX_STRIP_REGEX, '').trim();
}

type StructuralTitleShape =
  | 'em_dash_bilingual'
  | 'em_dash_pair'
  | 'colon_subtitle'
  | 'question_hook'
  | 'ordinal_object'
  | 'conjunction_pair'
  | 'possessive_de'
  | 'numeric_anchor'
  | 'compact_phrase';

const ORDINAL_OBJECT_REGEX = /第[零一二三四五六七八九十百千万0-9]+[枚颗把道声件张封页盏次]/u;
const SPOKEN_CLAUSE_START_REGEX =
  /^(?:我|你|他|她|它|我们|你们|他们|关于|把|给|和|在|从|为|让|别|谁|怎么|为什么|总而言之|先让|原来|难道|不就是)/u;
const CONVERSATIONAL_PUNCT_REGEX = /[？?！!，,（(）)「」『』“”"]/u;

function classifyTitleShape(title: string): StructuralTitleShape {
  if (EM_DASH_REGEX.test(title) && /[A-Za-z]{2,}/.test(title)) {
    return 'em_dash_bilingual';
  }
  if (EM_DASH_REGEX.test(title)) {
    return 'em_dash_pair';
  }
  if (COLON_REGEX.test(title)) {
    return 'colon_subtitle';
  }
  if (/(?:[？?][！!]*|[！!]+[？?])$/.test(title)) {
    return 'question_hook';
  }
  if (ORDINAL_OBJECT_REGEX.test(title)) {
    return 'ordinal_object';
  }
  if (/^.{1,6}[与和及同].{1,6}$/u.test(title)) {
    return 'conjunction_pair';
  }
  if (/^[^，,。！？!?（）()]{2,}的[^，,。！？!?（）()]{2,}$/u.test(title)) {
    return 'possessive_de';
  }
  if (/[0-9零一二三四五六七八九十百千万]+/u.test(title)) {
    return 'numeric_anchor';
  }
  return 'compact_phrase';
}

/**
 * 识别 AI 高频「[地点]+[时段]+[数字]+[冷僻物]」过长偏正名词拼盘（如《罐头厂清晨的六百美元糖蜜账》），
 * 同时严格放行口语问句、人称短句、带标点吐槽句与正常 2–9 字偏正短题。
 */
export function isOverstuffedPossessivePlatter(title: string): boolean {
  const len = codePointLen(title);
  if (len < 9) return false;
  if (
    CONVERSATIONAL_PUNCT_REGEX.test(title) ||
    EM_DASH_REGEX.test(title) ||
    COLON_REGEX.test(title)
  ) {
    return false;
  }
  if (SPOKEN_CLAUSE_START_REGEX.test(title)) return false;
  const parts = title.split('的');
  if (parts.length < 2) return false;
  // 含多个「的」的无标点长偏正名词串
  if (parts.length >= 3 && len >= 9) return true;
  const left = parts[0] ?? '';
  const right = parts[1] ?? '';
  const leftLen = codePointLen(left);
  const rightLen = codePointLen(right);
  // 两端都偏长的无标点名词拼盘（如 5+1+7=13 字的「罐头厂清晨的六百美元糖蜜账」）
  if (len >= 10 && leftLen >= 4 && rightLen >= 4) {
    return true;
  }
  // 9 字偏正拼盘同时叠加时段词与数字/量词堆叠
  const hasTimeToken = /(?:清晨|凌晨|午夜|黄昏|雨夜|黎明|暮色|深夜|傍晚)/u.test(left);
  const hasNumberToken = /[0-9零一二三四五六七八九十百千万两]+/u.test(right);
  return len >= 9 && leftLen >= 4 && rightLen >= 4 && (hasTimeToken || hasNumberToken);
}

function extractFixedShellCoreTokens(title: string): string[] {
  const parts = title
    .split(/——|--|—|[：:]/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const tokens: string[] = [];
  for (const part of parts) {
    if (/[A-Za-z]{2,}/.test(part)) {
      const words = part
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'from', 'with', 'into'].includes(w));
      tokens.push(...words);
    } else {
      const cleaned = part.replace(/[^\p{Script=Han}0-9]/gu, '');
      if (cleaned.length >= 2) {
        tokens.push(cleaned);
      }
    }
  }
  return tokens;
}

/**
 * 合并整书 `ChapterTitlePolicy`、分卷覆写（`phaseId`）与可选单章 `titleRuleOverride`。
 */
export function resolveChapterTitleRuleWithOverrides(
  policy: ChapterTitlePolicy | null | undefined,
  phaseId?: string | null,
  titleRuleOverride?: Partial<VolumeChapterTitleRule>,
): ResolvedVolumeChapterTitleRule {
  if (!titleRuleOverride || Object.keys(titleRuleOverride).length === 0) {
    return resolveEffectiveVolumeTitleRule(policy ?? undefined, phaseId);
  }
  const basePolicy: ChapterTitlePolicy = policy
    ? {
        ...policy,
        volumeOverrides: { ...policy.volumeOverrides },
      }
    : {
        enabled: true,
        volumeOverrides: {},
        generalChecks: {
          enforceLengthRange: true,
          minChars: 2,
          maxChars: 24,
          banEmDashAndColonSubtitles: true,
          banEmDash: true,
          banColon: true,
          requireConcreteAnchor: false,
          antiSpoilerLock: true,
          useBannedTitlePatterns: true,
        },
        bannedTitlePatterns: [],
        recentTitlesAntiCloneWindow: 5,
        candidateCount: 3,
      };

  const syntheticKey = '__chapter_override__';
  const existingForPhase =
    (phaseId && basePolicy.volumeOverrides[phaseId]) || basePolicy.defaultRule;

  basePolicy.volumeOverrides[syntheticKey] = {
    enabled: true,
    antiCloneMode: existingForPhase?.antiCloneMode ?? 'diverse_hooks',
    exampleTitles: existingForPhase?.exampleTitles ?? [],
    ...existingForPhase,
    ...titleRuleOverride,
    phaseId: syntheticKey,
  };

  return resolveEffectiveVolumeTitleRule(basePolicy, syntheticKey);
}

/**
 * 校验单个章节标题候选是否满足当前分卷解析后的规则与防克隆窗口：
 * - 自动尊重 `沉沦——The Revolution` 等示范样题触发的破折号/冒号/具象锚点豁免；
 * - 支持 `diverse_hooks`（句式结构防连撞）与 `fixed_pattern_vary_core`（固定排式壳 + 严禁复读核心词）。
 */
export function validateChapterTitleCandidate(
  rawCandidate: string,
  policy: ChapterTitlePolicy | null | undefined,
  options?: CompileChapterTitleOptions,
): TitleValidationResult {
  const resolved = resolveChapterTitleRuleWithOverrides(
    policy,
    options?.phaseId,
    options?.chapterOverrides?.titleRuleOverride,
  );
  const normalized = stripOrdinalPrefixFromTitle(rawCandidate);
  const issues: TitleValidationIssue[] = [];

  if (!resolved.enabled) {
    return { passed: true, normalizedTitle: normalized, resolvedRule: resolved, issues };
  }

  if (!normalized) {
    issues.push({ code: 'EMPTY_TITLE', message: '章节标题不能为空。' });
    return { passed: false, normalizedTitle: normalized, resolvedRule: resolved, issues };
  }

  const len = codePointLen(normalized);
  if (resolved.enforceLengthRange) {
    if (len < resolved.minChars) {
      issues.push({
        code: 'TOO_SHORT',
        message: `标题长度（${len}字）低于当前分卷下限（${resolved.minChars}字）。`,
      });
    }
    if (len > resolved.maxChars) {
      issues.push({
        code: 'TOO_LONG',
        message: `标题长度（${len}字）超出当前分卷上限（${resolved.maxChars}字）。`,
      });
    }
  }

  if (resolved.banEmDash && EM_DASH_REGEX.test(normalized)) {
    issues.push({
      code: 'BAN_EM_DASH',
      message: '当前分卷禁止在章名中使用破折号副标题（未配置破折号示范样题豁免）。',
    });
  }

  if (resolved.banColon && COLON_REGEX.test(normalized)) {
    issues.push({
      code: 'BAN_COLON',
      message: '当前分卷禁止在章名中使用冒号副标题（未配置冒号示范样题豁免）。',
    });
  }

  if (resolved.useBannedTitlePatterns && resolved.bannedTitlePatterns.length > 0) {
    for (const pattern of resolved.bannedTitlePatterns) {
      let matched = false;
      try {
        matched = new RegExp(pattern, 'u').test(normalized);
      } catch {
        matched = normalized.includes(pattern);
      }
      if (matched) {
        issues.push({
          code: 'BANNED_PATTERN_HIT',
          message: `标题命中禁用套路模式：${pattern}`,
        });
        break;
      }
    }
  }

  if (resolved.requireConcreteAnchor && ABSTRACT_ONLY_TITLES.has(normalized)) {
    issues.push({
      code: 'MISSING_CONCRETE_ANCHOR',
      message: `标题「${normalized}」过于空泛抽象，请落到本章具体人物、事件或悬念。`,
    });
  }

  if (
    resolved.antiCloneMode !== 'fixed_pattern_vary_core' &&
    resolved.presetCardId !== 'light_novel_quip' &&
    isOverstuffedPossessivePlatter(normalized)
  ) {
    issues.push({
      code: 'OVERSTUFFED_POSSESSIVE_PLATTER',
      message: `标题「${normalized}」堆叠了过多偏正定语（地点/时段/数字/物件拼盘），请收束为 1 个清晰焦点。`,
    });
  }

  if (resolved.antiSpoilerLock && SPOILER_KEYWORDS_REGEX.test(normalized)) {
    issues.push({
      code: 'SPOILER_KEYWORD_HIT',
      message: '标题直接剧透终局胜负或真凶底牌，违反防剧透锁。',
    });
  }

  const windowSize = resolved.recentTitlesAntiCloneWindow;
  const recentNormalized = (options?.recentTitles ?? [])
    .slice(-Math.max(0, windowSize))
    .map(stripOrdinalPrefixFromTitle)
    .filter((t) => t.length > 0);

  if (recentNormalized.includes(normalized)) {
    issues.push({
      code: 'EXACT_DUPLICATE_RECENT',
      message: `标题与最近 ${windowSize} 章已有标题完全重名。`,
    });
  } else if (recentNormalized.length > 0) {
    if (resolved.antiCloneMode === 'fixed_pattern_vary_core') {
      // 若示范样题统一采用破折号双语或冒号排式，核查固定壳一致且核心词不重样
      const sampleNeedsEmDash =
        resolved.exampleTitles.length > 0 &&
        resolved.exampleTitles.every((ex) => EM_DASH_REGEX.test(ex));
      const sampleNeedsColon =
        resolved.exampleTitles.length > 0 &&
        resolved.exampleTitles.every((ex) => COLON_REGEX.test(ex));

      if (sampleNeedsEmDash && !EM_DASH_REGEX.test(normalized)) {
        issues.push({
          code: 'ANTI_CLONE_FIXED_SHELL_MISMATCH',
          message:
            '当前分卷要求保持破折号固定排式壳（如「中文词——English」），候选标题未对齐排式。',
        });
      } else if (sampleNeedsColon && !COLON_REGEX.test(normalized)) {
        issues.push({
          code: 'ANTI_CLONE_FIXED_SHELL_MISMATCH',
          message: '当前分卷要求保持冒号固定排式壳，候选标题未对齐排式。',
        });
      }

      const candidateTokens = extractFixedShellCoreTokens(normalized);
      const recentTokenSet = new Set(recentNormalized.flatMap(extractFixedShellCoreTokens));
      const repeatedToken = candidateTokens.find((tok) => recentTokenSet.has(tok));
      if (repeatedToken) {
        issues.push({
          code: 'ANTI_CLONE_CORE_WORD_REPEATED',
          message: `固定排式下核心词「${repeatedToken}」与近期章节重复，需更换核心意象词。`,
        });
      }
    } else {
      // diverse_hooks: 避免连续多章落入同一显性句式结构（放宽常见问号句与数字句阈值，严控「第N枚/把/颗」与「XX的YY」模板）
      const candidateShape = classifyTitleShape(normalized);
      if (candidateShape !== 'compact_phrase') {
        const sameShapeCount = recentNormalized.filter(
          (prev) => classifyTitleShape(prev) === candidateShape,
        ).length;
        const shapeThreshold =
          candidateShape === 'question_hook' || candidateShape === 'numeric_anchor'
            ? 3
            : candidateShape === 'ordinal_object'
              ? 1
              : 2;
        if (sameShapeCount >= shapeThreshold) {
          issues.push({
            code: 'ANTI_CLONE_STRUCTURE_REPEATED',
            message: `最近 ${windowSize} 章已多次使用同类标题句式（${candidateShape}），请切换钩子句式。`,
          });
        }
      }
      if (codePointLen(normalized) >= 4) {
        const prefix2 = Array.from(normalized).slice(0, 2).join('');
        const samePrefixCount = recentNormalized.filter(
          (prev) => Array.from(prev).slice(0, 2).join('') === prefix2,
        ).length;
        if (samePrefixCount >= 1) {
          issues.push({
            code: 'ANTI_CLONE_STRUCTURE_REPEATED',
            message: `标题开头词「${prefix2}」与近期章名雷同，请变换切入角度。`,
          });
        }
      }
    }
  }

  return {
    passed: issues.length === 0,
    normalizedTitle: normalized,
    resolvedRule: resolved,
    issues,
  };
}

/**
 * 编译面向规划节点（`episode-planner`）与写作节点（`writer`）的三级按卷章节标题指令块：
 * - 当 `policy.enabled === false` 时严格产出 0 字节 `""`；
 * - 自动注入当前分卷专属规律、示范样题、自动豁免说明、近 N 章避重列表及「1 主标题 + 2 备选章名」要求。
 */
export function compileChapterTitleDirective(
  policy: ChapterTitlePolicy | null | undefined,
  options?: CompileChapterTitleOptions,
): string {
  if (!policy || !policy.enabled) {
    return '';
  }

  const resolved = resolveChapterTitleRuleWithOverrides(
    policy,
    options?.phaseId,
    options?.chapterOverrides?.titleRuleOverride,
  );
  if (!resolved.enabled) {
    return '';
  }

  const lines: string[] = [];
  const scopeLabel =
    resolved.source === 'volume_override'
      ? `分卷专属规律（${options?.phaseTitle ? `${options.phaseTitle} / ` : ''}${resolved.matchedPhaseId ?? ''}）`
      : resolved.source === 'book_default'
        ? '全书默认规律'
        : '通用标题底线';
  lines.push(`生效层级：${scopeLabel}`);

  if (resolved.presetCardId) {
    const preset = getBuiltInTitlePresetCard(resolved.presetCardId, {
      allowAdult: options?.allowAdult ?? false,
    });
    if (preset) {
      lines.push(`套用流派章名钩子【${preset.label}】：${preset.promptDirective}`);
    }
  }

  if (resolved.customRulePrompt) {
    lines.push(`作者自定义命名规律：${resolved.customRulePrompt}`);
  }

  if (resolved.exampleTitles.length > 0) {
    lines.push(`示范样题对齐：${resolved.exampleTitles.map((t) => `《${t}》`).join('、')}`);
  }

  if (resolved.enforceLengthRange) {
    lines.push(
      `字数区间：不含「第X章」序号前缀，控制在 ${resolved.minChars}–${resolved.maxChars} 字之间。`,
    );
  }

  const punctRules: string[] = [];
  if (resolved.banEmDash) punctRules.push('禁用破折号「——」副标题');
  if (resolved.banColon) punctRules.push('禁用冒号「：」副标题');
  if (punctRules.length > 0) {
    lines.push(`标点纪律：${punctRules.join('；')}。`);
  } else if (
    resolved.autoExemptions.includes('banEmDash') ||
    resolved.autoExemptions.includes('banColon')
  ) {
    lines.push('标点豁免：已按示范样题自动放行对应破折号/冒号排式。');
  }

  lines.push(
    '真网文起名四律：① 单焦点一眼可读：每章只抓 1 个最勾人的焦点（人物/动作/反差/悬念/吐槽），2–5 字极简短题与 8–22 字活人吐槽句同等合法；② 严禁四层偏正名词拼盘：禁止把「地点+时段+数字+冷僻物」硬拼成一长串（反例：《罐头厂清晨的六百美元糖蜜账》《北防波堤的雾银刻度》）；③ 避开高频 AI 味尸斑词：不用「半盏冷茶」「违约金」「停表」「失温临界」「雾银刻度」「第N枚/把/颗」以及动辄「清晨的/雨夜的+账/底牌/筹码/余温/回响」；④ 允许真实网文高频活人标点：可自然使用「？」「！」「（）」「，」传达反问、惊愕与吐槽。',
  );

  if (resolved.requireConcreteAnchor) {
    lines.push(
      '避免空泛抽象大词：不要单用《危机》《宿命》《命运》等空词充标题，落到本章具体人物、事件、反差或悬念即可（不必硬凑器物、时间刻度或地点）。',
    );
  }

  if (resolved.antiSpoilerLock) {
    lines.push('防剧透锁：严禁在章名中提前点破本章终局反转或真凶底牌。');
  }

  if (resolved.antiCloneMode === 'fixed_pattern_vary_core') {
    lines.push(
      '防克隆模式【固定排式换核】：严格保持示范样题的句法排式外壳，但每章核心意象词与外文词根必须焕新，禁止复读近期词根。',
    );
  } else {
    lines.push(
      '防克隆模式【多钩子轮换】：相邻章节自然交替极简短题、动作冲突、悬念反问或口语吐槽等不同句式，不要连续套用「XX的YY」偏正长题或「第N枚/把/颗」模板。',
    );
  }

  const recent = (options?.recentTitles ?? [])
    .slice(-Math.max(0, resolved.recentTitlesAntiCloneWindow))
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (recent.length > 0) {
    lines.push(
      `近 ${recent.length} 章已用标题（严禁撞型或重词）：${recent.map((t) => `《${t}》`).join('、')}。`,
    );
  }

  if (options?.includeCandidatesInstruction && resolved.candidateCount >= 2) {
    const backupCount = resolved.candidateCount - 1;
    lines.push(
      `多候选章名：除确定的 1 个主标题外，请额外构思 ${backupCount} 个不同切入角度的备选章名（共 ${resolved.candidateCount} 个候选），供工作台一键换名。`,
    );
  }

  return `【章节标题命名规则】\n- ${lines.join('\n- ')}`;
}
