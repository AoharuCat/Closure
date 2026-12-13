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
  /[（(][^）)\n]{0,48}?(?:本喵|本总工|草莓味小鱼干|铲屎官|(?:摇尾巴|竖起猫耳|晃尾巴))[^）)\n]{0,48}?[）)]/gu;

const FIRST_PERSON_PERSONA_CLAUSE_RE =
  /(?:本喵|本总工)(?:觉得|认为|建议|看来|猜想|整理了?|汇总了?|觉得这里|特地)?[，,：:\s]*/gu;

const HONORIFIC_META_PREFIX_RE =
  /(?:^|(?<=[。！？!?\n]))\s*(?:铲屎官|主人)[，,！!~～：:\s]+(?=(?:第[零一二三四五六七八九十百千万\d]+[章节卷幕回]|【|#|-|\*|\d+\.))/gu;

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

  // 若当前激活自定义人设且设置了明确的特定称呼（非通用“老师”），剥离元前缀“给<authorTitle>整理的”
  if (normalizedPersona?.authorTitle && normalizedPersona.authorTitle !== '老师') {
    const escapedTitle = normalizedPersona.authorTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const customHonorificMetaRe = new RegExp(
      `(?:给|替|帮)${escapedTitle}(?:整理的|撰写的|准备的)`,
      'gu',
    );
    working = working.replace(customHonorificMetaRe, () => {
      recordHit(`authorTitle:${normalizedPersona.authorTitle}`);
      return '';
    });
  }

  // 5. 剥离句尾/分句尾猫娘口癖语气词（`喵~` / `喵！` / `喵。` / `喵呜~`），保护正常写猫语句
  working = stripSentenceFinalCatParticles(working, recordHit);

  // 清理因剥除人设词留下的多余连续标点或句首孤立逗号
  if (strippedCount > 0) {
    working = working
      .replace(/(^|\n)\s*[，,、；;]+\s*/gu, '$1')
      .replace(/([，,])[，,]+/gu, '$1')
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
