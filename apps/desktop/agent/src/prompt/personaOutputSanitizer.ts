import {
  DEFAULT_LEADER_PERSONA_CONFIG,
  leaderPersonaConfigSchema,
  type LeaderPersonaConfig,
} from '@closure/shared-contracts';
import type { LeaderPersonaConfigInput } from './leaderPersona';

export interface SanitizedTextResult {
  text: string;
  strippedCount: number;
  matchedMarkers: string[];
}

export interface SanitizedPayloadResult<T> {
  value: T;
  strippedCount: number;
  matchedMarkers: string[];
}

/**
 * 单一真源：所有落盘作品资产、规划蓝图、设定记忆与后台推演指令的工具白名单。
 * Shell 单一关口（`toolExecution.ts`）与 `remote.ts` 均复用 `shouldSanitizeToolArgs`，严禁双套清单漂移。
 */
export const PERSONA_SANITIZED_TOOL_IDS: ReadonlySet<string> = new Set<string>([
  // 蓝图与大纲规划
  'screenwriting_blueprint_commit',
  'creative_brief_update',
  'genre_contract_update',
  'outline_update',
  'overview_update',
  'volume_update',
  'episode_outlines_update',
  'scene_graph_update',
  'info_release_map_update',
  'growth_curve_update',
  'pacing_curve_update',
  'emotion_curve_update',
  'promise_ledger_update',
  'foreshadow_update',
  'arc_ledger_update',
  'story_decisions_update',
  // 设定、角色、世界表与空间地图
  'asset_cards_update',
  'setting_md_update',
  'relationship_graph_update',
  'relationship_graph_apply',
  'card_schema_update',
  'world_table_define',
  'world_table_mutate',
  'write_world_events',
  'amend_world_state',
  'atlas_edit',
  'atlas_operation',
  'story_sync_apply',
  // 正文、改写与工作台草稿
  'chapter_create',
  'chapter_update',
  'chapter_write',
  'rewrite_passage',
  'workbench_write_draft',
  'write_file',
  'studio_prompt_edit',
  // 记忆、规则与技艺沉淀
  'record_author_opinion',
  'memory_update',
  'save_craft_doc',
  'writing_rules_update',
  'configure_writing_style_and_rules',
  'creative_preferences_update',
  'author_profile_update',
  'feedback_ledger_write',
  // 深度推演与子系统指令
  'deep_inquiry_start',
  'deep_inquiry_steer',
  'deep_inquiry_decide',
  'deep_inquiry_apply',
  'deep_inquiry_plan_change',
  'deep_inquiry_merge',
]);

/** 判断某工具入参是否须经过人设净水中间件（单一真源）。 */
export function shouldSanitizeToolArgs(toolName: string): boolean {
  if (!toolName || typeof toolName !== 'string') return false;
  return PERSONA_SANITIZED_TOOL_IDS.has(toolName.trim());
}

const STRUCTURAL_STRING_KEYS = new Set<string>([
  'id',
  'draftId',
  'chapterId',
  'episodeId',
  'sceneId',
  'phaseId',
  'phase_ref',
  'arcId',
  'arcRef',
  'cardId',
  'characterId',
  'targetId',
  'fromId',
  'toId',
  'runId',
  'nodeId',
  'parentNodeId',
  'rootNodeId',
  'branchId',
  'branchName',
  'refId',
  'settingId',
  'tableId',
  'unitId',
  'directiveId',
  'restoreSupersededId',
  'canonicalKey',
  'boardId',
  'memberId',
  'agentType',
  'domain',
  'scope',
  'ratingScope',
  'targetScope',
  'bookDistributionProfile',
  'projectContentMode',
  'applyBuiltInSuiteId',
  'type',
  'kind',
  'status',
  'mode',
  'action',
  'operation',
  'op',
  'role',
  'presetId',
  'quirkLevel',
  'filePath',
  'relPath',
  'path',
  'projectPath',
  'sessionId',
  'workId',
  'namespace',
  'b64hash',
  'hash',
  'sha256',
  'source',
  'sourceType',
  'visibility',
  'createdAt',
  'updatedAt',
  'color',
  'icon',
  'slug',
]);

const ASCII_IDENTIFIER_RE = /^[A-Za-z0-9_.:/#-]+$/;

const LEADING_META_LINE_RE =
  /^(?:(?:好的|收到|好嘞|没问题|来啦|明白|放心|嘿嘿|哼哼)[^。！？!?\n]{0,24}(?:主人|铲屎官|博士|老师|总编大人)|(?:主人|铲屎官|博士|老师)[，,！!~～\s]{1,4}(?:本喵|本总工|可露希尔|琉璃幻梦|这?就|已经|下面|以下是)|[^\n]{0,28}(?:本喵|本总工)[^\n]{0,28}[：:])$/u;

const TRAILING_META_LINE_RE =
  /^(?:[^\n]{0,40}(?:草莓味小鱼干|快夸夸本喵|本喵随时待命|本总工随时待命)[^\n]*|(?:主人|铲屎官|博士|老师)[，,！!~～\s]{0,3}[^\n]{0,30}(?:觉得怎么样|看看满不满意|要不要本喵再改|需要调整随时喊)[^\n]*)$/u;

const PARENTHETICAL_META_ASIDE_RE =
  /[（(][^）)\n]{0,48}?(?:本喵|本总工|可露希尔|琉璃幻梦|草莓味小鱼干|铲屎官|(?:摇尾巴|竖起猫耳|晃尾巴|晃着猫?尾巴)|(?:罗德岛(?:总工程师|工程部)|工程部(?:连夜|飞线|抢修)))[^）)\n]{0,48}?[）)]/gu;

const FIRST_PERSON_PERSONA_CLAUSE_RE =
  /(?:本喵|本总工)(?:觉得|认为|建议|看来|猜想|整理了?|汇总了?|特地)?[，,：:\s]*/gu;

const HONORIFIC_META_PREFIX_RE =
  /(?:^|(?<=[。！？!?\n]))\s*(?:铲屎官|主人)[，,！!~～：:\s]+(?=(?:第[零一二三四五六七八九十百千万\d]+[章节卷幕回]|【|#|-|\*|\d+\.))/gu;

// 仅在叙事/规划元语境或与工程部人设自称共现时剥离以下隐喻黑话，避免误伤科幻/工业题材正文。
const STORY_META_ANCHOR_RE =
  /总纲|大纲|卷纲|集纲|细纲|分场|伏笔|主线|支线|暗线|剧情|故事|节奏|情绪曲线|人物|角色|动机|冲突|爽点|结构|章节|水章|战力|逻辑|设定|世界观|桥段|转折|悬念|钩子|开篇|高潮|收尾|叙事|幕次|漏洞|人设|弧线|编剧/u;

const PERSONA_ENGINEERING_ANCHOR_RE = /本总工|可露希尔|罗德岛总工程师|罗德岛工程部|PRTS/u;

// 无论何种上下文均非字面工业描写的纯规划黑话短语
const UNMISTAKABLE_ENGINEERING_META_RE =
  /(?:顺手)?(?:焊死(?:逻辑)?漏洞|爽点增压(?:方案)?|伏笔断路(?:悬空)?|水章泄压掉电)/gu;

// 通用工程词（电路排线 / 功率满载 / 飞线抢修 / 泄压掉电 / 承重龙骨 / 短路跳闸）
// 仅在同分句/邻近窗口出现剧情规划锚点或人设锚点时精准剥离。
const CONTEXTUAL_ENGINEERING_JARGON_RE =
  /(?:(?:像|犹如|如同)?(?:精密)?(?:舰船)?(?:电路排线|功率满载|线路满载|飞线抢修(?:方案)?|泄压掉电|承重龙骨|短路跳闸)(?:一样|一般)?)/gu;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripContextualEngineeringJargon(
  input: string,
  addMarker: (marker: string) => void,
): string {
  let out = input.replace(UNMISTAKABLE_ENGINEERING_META_RE, (m) => {
    addMarker(`eng_meta:${m.replace(/^顺手/, '')}`);
    return '';
  });

  // 先处理显式引号包裹的工程隐喻标签，如 “伏笔断路悬空”“水章泄压掉电”“动机短路跳闸”
  out = out.replace(
    /[“"「『]([^”"」』\n]{0,10}(?:伏笔|水章|战力|动机|主线|剧情|大纲|节奏)[^”"」』\n]{0,8}(?:断路|泄压掉电|短路跳闸|电路排线|功率满载|承重龙骨|飞线抢修)[^”"」』\n]{0,6})[”"」』]/gu,
    (full, inner: string) => {
      addMarker(`eng_quoted:${inner}`);
      return '';
    },
  );

  // 再在短句上下文窗口内剥离与剧情/人设锚点共现的工程部隐喻词
  out = out.replace(
    CONTEXTUAL_ENGINEERING_JARGON_RE,
    (fullMatch, offset: number, whole: string) => {
      const start = Math.max(0, offset - 28);
      const end = Math.min(whole.length, offset + fullMatch.length + 28);
      const windowSlice = whole.slice(start, end);
      // 限定在同一句（不跨句号/问号/叹号/换行）判断语境
      const before = whole.slice(start, offset);
      const after = whole.slice(offset + fullMatch.length, end);
      const leftBreak = Math.max(
        before.lastIndexOf('。'),
        before.lastIndexOf('！'),
        before.lastIndexOf('？'),
        before.lastIndexOf('\n'),
      );
      const rightBreakCandidates = [
        after.indexOf('。'),
        after.indexOf('！'),
        after.indexOf('？'),
        after.indexOf('\n'),
      ].filter((idx) => idx >= 0);
      const rightBreak =
        rightBreakCandidates.length > 0 ? Math.min(...rightBreakCandidates) : after.length;
      const sentenceSlice = `${before.slice(leftBreak + 1)}${fullMatch}${after.slice(0, rightBreak)}`;

      if (
        STORY_META_ANCHOR_RE.test(sentenceSlice) ||
        PERSONA_ENGINEERING_ANCHOR_RE.test(windowSlice)
      ) {
        addMarker(`eng_jargon:${fullMatch}`);
        return '';
      }
      return fullMatch;
    },
  );

  return out;
}

function collectCustomPersonaTerms(persona: LeaderPersonaConfig | null): {
  names: string[];
  catchphrases: string[];
} {
  if (!persona || persona.presetId !== 'custom') {
    return { names: [], catchphrases: [] };
  }
  const activeCustom =
    Array.isArray(persona.customPersonas) && persona.customPersonas.length > 0
      ? (persona.customPersonas.find((item) => item.id === persona.activeCustomPersonaId) ??
        persona.customPersonas[0])
      : undefined;

  const nameSet = new Set<string>();
  const addName = (candidate?: string) => {
    const trimmed = candidate?.trim();
    if (trimmed && trimmed.length >= 2 && trimmed.length <= 32) {
      nameSet.add(trimmed);
    }
  };
  addName(activeCustom?.name);
  addName(persona.customName);

  const catchphraseSet = new Set<string>();
  const promptText = activeCustom?.prompt ?? persona.customPersonaPrompt ?? '';
  if (promptText) {
    // 仅吸收 prompt 中显式标注为「自称/口头禅/口癖」的引号词，防止误伤普通创作词汇
    const labeledRe =
      /(?:自称|口头禅|口癖)(?:是|为|[：:\s]){0,3}[「“"『]([^」”"』\n]{2,14})[」”"』]/gu;
    let match: RegExpExecArray | null;
    while ((match = labeledRe.exec(promptText)) !== null) {
      const term = match[1]?.trim();
      if (term) catchphraseSet.add(term);
    }
  }

  return {
    names: [...nameSet],
    catchphrases: [...catchphraseSet],
  };
}

function resolveEffectiveAuthorTitle(
  persona: LeaderPersonaConfig | null,
  rawInput?: LeaderPersonaConfigInput | null,
): string | undefined {
  if (!persona) return undefined;
  const activeCustom =
    persona.presetId === 'custom' &&
    Array.isArray(persona.customPersonas) &&
    persona.customPersonas.length > 0
      ? (persona.customPersonas.find((item) => item.id === persona.activeCustomPersonaId) ??
        persona.customPersonas[0])
      : undefined;
  const hasExplicitInputTitle = Boolean(
    rawInput && typeof rawInput.authorTitle === 'string' && rawInput.authorTitle.trim().length > 0,
  );
  const resolved =
    !hasExplicitInputTitle && activeCustom?.authorTitle?.trim()
      ? activeCustom.authorTitle.trim()
      : persona.authorTitle;
  return resolved && resolved !== '老师' ? resolved : undefined;
}

function stripCustomPersonaTerms(
  input: string,
  names: readonly string[],
  catchphrases: readonly string[],
  effectiveAuthorTitle: string | undefined,
  addMarker: (marker: string) => void,
): string {
  let out = input;

  for (const name of names) {
    const escaped = escapeRegExp(name);
    // 1. 括号内包含自定义人设名的吐槽/旁注
    out = out.replace(
      new RegExp(`[（(][^）)\\n]{0,48}?${escaped}[^）)\\n]{0,48}?[）)]`, 'gu'),
      () => {
        addMarker(`custom_aside:${name}`);
        return '';
      },
    );
    // 2. 自称/署名前缀/元点评短语
    out = out.replace(
      new RegExp(
        `(?:^|(?<=[。！？!?\\n]))\\s*(?:我|作为|我是)?(?:本)?${escaped}\\s*[：:]\\s*`,
        'gu',
      ),
      () => {
        addMarker(`custom_prefix:${name}`);
        return '';
      },
    );
    out = out.replace(
      new RegExp(
        `(?:(?:由|让|帮|替)?(?:本)?${escaped})(?:觉得|认为|建议|提醒|整理了?|汇总了?|撰写了?|编写了?|优化了?|润色了?|准备了?|点评|吐槽|看来|特地|在此|随时待命|注|提示|补充|推荐|表示|说)[，,：:\\s]*`,
        'gu',
      ),
      () => {
        addMarker(`custom_clause:${name}`);
        return '';
      },
    );
    // 3. 明确自称 `本<name>`
    out = out.replace(new RegExp(`本${escaped}`, 'gu'), () => {
      addMarker(`custom_self:${name}`);
      return '';
    });
  }

  for (const phrase of catchphrases) {
    const escaped = escapeRegExp(phrase);
    out = out.replace(new RegExp(`${escaped}[~～！!。，,]*`, 'gu'), () => {
      addMarker(`custom_catchphrase:${phrase}`);
      return '';
    });
  }

  if (effectiveAuthorTitle) {
    const escapedTitle = escapeRegExp(effectiveAuthorTitle);
    out = out.replace(
      new RegExp(`(?:给|替|帮)${escapedTitle}(?:整理的|撰写的|写的|准备的)`, 'gu'),
      () => {
        addMarker(`authorTitle:${effectiveAuthorTitle}`);
        return '';
      },
    );
    out = out.replace(
      new RegExp(
        `(?:^|(?<=[。！？!?\\n]))\\s*${escapedTitle}[，,！!~～：:\\s]+(?=(?:第[零一二三四五六七八九十百千万\\d]+[章节卷幕回]|【|#|-|\\*|\\d+\\.))`,
        'gu',
      ),
      () => {
        addMarker(`authorTitle_prefix:${effectiveAuthorTitle}`);
        return '';
      },
    );
  }

  return out;
}

/**
 * 精准剔除句尾/分句尾猫娘语气词（如 `喵~`、`喵！`、`喵。`、`喵呜~`），
 * 同时 100% 保护正常小说描写猫的句子（如 `黑猫喵了一声`、`小猫喵呜着`、`「喵——」`）。
 */
function stripSentenceFinalCatParticles(
  input: string,
  addMarker: (marker: string) => void,
): string {
  // 仅匹配紧跟在汉字/字母/数字/右括号书名号之后的 `喵` 或 `喵呜`，且其后紧跟波浪号、中文句末标点或行尾；
  // 排除后接 `了/着/地/叫/声/喵` 等动词/拟声词形态，并排除同一短分句内含 `猫/狸/咪` 的动物描写。
  const re =
    /([\u4e00-\u9fffA-Za-z0-9）)】》])(喵呜|喵)([~～]+[。！？!?…]*|[。！？…]+|[!?]+(?=[”"」』）)]*(?:\s|$))|$)/gu;

  return input.replace(
    re,
    (
      fullMatch,
      prevChar: string,
      particle: string,
      punct: string,
      offset: number,
      whole: string,
    ) => {
      const lookbehindStart = Math.max(0, offset - 12);
      const recentSlice = whole.slice(lookbehindStart, offset + 1);
      // 若同一短分句中刚出现猫类动物词（如“小猫轻轻喵~”“黑猫朝她喵！”），保留原样绝不误伤
      const clauseBoundary = Math.max(
        recentSlice.lastIndexOf('，'),
        recentSlice.lastIndexOf('。'),
        recentSlice.lastIndexOf('！'),
        recentSlice.lastIndexOf('？'),
        recentSlice.lastIndexOf('\n'),
        recentSlice.lastIndexOf('「'),
        recentSlice.lastIndexOf('“'),
      );
      const currentClause =
        clauseBoundary >= 0 ? recentSlice.slice(clauseBoundary + 1) : recentSlice;
      if (/[猫狸咪]/u.test(currentClause)) {
        return fullMatch;
      }

      addMarker(particle + (punct.startsWith('~') || punct.startsWith('～') ? '~' : ''));
      // 若后缀仅为波浪号 `~` / `～`，直接剥除波浪号；若为句号/叹号/问号，保留正常标点（剥去多余波浪号）
      const cleanedPunct = punct.replace(/[~～]+/gu, '');
      return `${prevChar}${cleanedPunct}`;
    },
  );
}

function resolveNormalizedPersona(
  personaConfig?: LeaderPersonaConfigInput | null,
): LeaderPersonaConfig | null {
  if (!personaConfig) return null;
  const parsed = leaderPersonaConfigSchema.safeParse({
    ...DEFAULT_LEADER_PERSONA_CONFIG,
    ...personaConfig,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * 第二层代码级人设口癖净水器（纯确定性同步消毒）：
 * 剥离落盘草稿、大纲、设定卡、章节任务书与正文中的主对话人设元语（如 `本喵`、句尾 `喵~`/`喵！`/`喵。`、
 * 首尾对 `主人`/`铲屎官` 的寒暄包装行、`本总工`、`草莓味小鱼干` 等），同时严守不误伤正常描写猫或角色台词。
 */
export function sanitizePersonaQuirksFromText(
  rawText: string,
  personaConfig?: LeaderPersonaConfigInput | null,
): SanitizedTextResult {
  if (!rawText || typeof rawText !== 'string' || ASCII_IDENTIFIER_RE.test(rawText)) {
    return { text: rawText, strippedCount: 0, matchedMarkers: [] };
  }

  const normalizedPersona = resolveNormalizedPersona(personaConfig);
  let strippedCount = 0;
  const markerSet = new Set<string>();
  const recordHit = (marker: string) => {
    strippedCount += 1;
    markerSet.add(marker);
  };

  let working = rawText;

  // 1. 剥离多行草案首尾明显的聊天寒暄包装行（仅当存在至少 2 行有效内容且非小说对白行时触发）
  const lines = working.split(/\r?\n/);
  const nonEmptyIndices = lines
    .map((line, idx) => (line.trim().length > 0 ? idx : -1))
    .filter((idx) => idx >= 0);

  if (nonEmptyIndices.length >= 2) {
    const firstIdx = nonEmptyIndices[0]!;
    const firstTrimmed = lines[firstIdx]!.trim();
    if (
      firstTrimmed.length <= 85 &&
      !/^[#>*\-0-9「『“"]/.test(firstTrimmed) &&
      LEADING_META_LINE_RE.test(firstTrimmed)
    ) {
      lines[firstIdx] = '';
      recordHit('leading_meta_greeting');
    }

    const remainingNonEmpty = lines
      .map((line, idx) => (line.trim().length > 0 ? idx : -1))
      .filter((idx) => idx >= 0);
    if (remainingNonEmpty.length >= 1) {
      const lastIdx = remainingNonEmpty[remainingNonEmpty.length - 1]!;
      const lastTrimmed = lines[lastIdx]!.trim();
      if (
        lastTrimmed.length <= 90 &&
        !/^[#>*\-0-9「『“"]/.test(lastTrimmed) &&
        TRAILING_META_LINE_RE.test(lastTrimmed)
      ) {
        lines[lastIdx] = '';
        recordHit('trailing_meta_signoff');
      }
    }
    if (markerSet.has('leading_meta_greeting') || markerSet.has('trailing_meta_signoff')) {
      working = lines.join('\n').replace(/^\n+|\n+$/g, '');
    }
  }

  // 2. 剥离括号内的人设元吐槽（如 `（本喵超得意喵~）`、`（铲屎官快看这里）`）
  working = working.replace(PARENTHETICAL_META_ASIDE_RE, () => {
    recordHit('parenthetical_persona_aside');
    return '';
  });

  // 3. 剥离第一人称人设自称（`本喵`、`本总工`）
  working = working.replace(FIRST_PERSON_PERSONA_CLAUSE_RE, (m) => {
    recordHit(m.includes('本喵') ? '本喵' : '本总工');
    return '';
  });

  // 4. 剥离分句开头对作者的元称呼前缀（不触碰引号内的角色台词如「主人，请用茶」）
  working = working.replace(HONORIFIC_META_PREFIX_RE, () => {
    recordHit('author_honorific_prefix');
    return '';
  });
  working = working.replace(/(?:给|替|帮)(?:铲屎官|主人)(?:整理的|撰写的|写的|准备的)/gu, () => {
    recordHit('author_honorific_meta');
    return '';
  });

  // 5. 动态吸收并清洗自定义人设名、自称、显式口头禅与自定义称呼
  const { names: customNames, catchphrases: customCatchphrases } =
    collectCustomPersonaTerms(normalizedPersona);
  const effectiveAuthorTitle = resolveEffectiveAuthorTitle(normalizedPersona, personaConfig);
  if (customNames.length > 0 || customCatchphrases.length > 0 || effectiveAuthorTitle) {
    working = stripCustomPersonaTerms(
      working,
      customNames,
      customCatchphrases,
      effectiveAuthorTitle,
      recordHit,
    );
  }

  // 6. 精准剥离可露希尔工程部隐喻黑话（仅在剧情规划锚点或工程部人设锚点共现时触发，不误伤科幻/工业正文）
  working = stripContextualEngineeringJargon(working, recordHit);

  // 在剥离句尾猫语助词前先规整因前置剥除留下的孤立逗号/空格，防止「，喵~」逃过匹配
  if (strippedCount > 0) {
    working = working
      .replace(/(^|\n)\s*[，,、；;]+\s*/gu, '$1')
      .replace(/([，,])[，,]+/gu, '$1')
      .replace(/[，,、；;]+\s*(?=(?:喵呜|喵)(?:[~～。！？!?…]+|$))/gu, '');
  }

  // 7. 剥离句尾/分句尾猫娘口癖语气词（`喵~` / `喵！` / `喵。` / `喵呜~`），保护正常写猫语句
  working = stripSentenceFinalCatParticles(working, recordHit);

  // 清理因剥除人设词留下的多余连续标点或句首孤立逗号
  if (strippedCount > 0) {
    working = working
      .replace(/(^|\n)\s*[，,、；;]+\s*/gu, '$1')
      .replace(/([，,])[，,]+/gu, '$1')
      .replace(/([。！？!?])[，,、；;]+/gu, '$1')
      .replace(/[，,、；;]+\s*$/gu, '')
      .replace(/ {2,}/g, ' ')
      .trim();
  }

  // 保底：若原文本非空而清洗后意外变空，回退原文本防破坏必填校验
  if (!working && rawText.trim().length > 0) {
    return { text: rawText, strippedCount: 0, matchedMarkers: [] };
  }

  return {
    text: working,
    strippedCount,
    matchedMarkers: [...markerSet],
  };
}

/**
 * 递归清洗结构化工具参数载荷（自动跳过 ID、枚举、路径、锚点等结构性键）。
 */
export function sanitizePersonaQuirksFromPayload<T>(
  payload: T,
  personaConfig?: LeaderPersonaConfigInput | null,
  options?: { skipKeys?: readonly string[] },
): SanitizedPayloadResult<T> {
  const extraSkip = new Set(options?.skipKeys ?? []);
  let totalStripped = 0;
  const allMarkers = new Set<string>();

  const visit = (node: unknown, currentKey?: string): unknown => {
    if (typeof node === 'string') {
      if (currentKey && (STRUCTURAL_STRING_KEYS.has(currentKey) || extraSkip.has(currentKey))) {
        return node;
      }
      const res = sanitizePersonaQuirksFromText(node, personaConfig);
      if (res.strippedCount > 0) {
        totalStripped += res.strippedCount;
        for (const m of res.matchedMarkers) allMarkers.add(m);
      }
      return res.text;
    }
    if (Array.isArray(node)) {
      let mutated = false;
      const mapped = node.map((item) => {
        const nextItem = visit(item, currentKey);
        if (nextItem !== item) mutated = true;
        return nextItem;
      });
      return mutated ? mapped : node;
    }
    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      // 跳过选区锚点对象（anchor 含精确原文 quote 与偏移量，绝不可改动半个字符！）
      if ('rangeHint' in rec && 'quote' in rec) {
        return node;
      }
      let mutated = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (STRUCTURAL_STRING_KEYS.has(k) || extraSkip.has(k)) {
          out[k] = v;
          continue;
        }
        const nextVal = visit(v, k);
        if (nextVal !== v) mutated = true;
        out[k] = nextVal;
      }
      return mutated ? out : node;
    }
    return node;
  };

  const sanitized = visit(payload) as T;
  return {
    value: sanitized,
    strippedCount: totalStripped,
    matchedMarkers: [...allMarkers],
  };
}
