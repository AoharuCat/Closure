// ── 9.6 研究真实性（design D4.1）：真实性预检单发判定模块（零工具循环；非门槛提醒，超时降级放行）──

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  isAdultOnlyAssetCard,
  type CardSchemaSpec,
  type ModelRef,
} from '@closure/shared-contracts';
import { logger } from '../logger';
import { registry } from '../tool/registry';
import type { generate } from '../provider/ipc-provider';
import type { RecommendationDeadlineCall } from './recommendationDeadline';
import {
  createRecommendationJudgeEngine,
  type RecommendationJudgeCacheEntry,
} from './recommendationJudgeEngine';

/** 预检判定调用的计量任务标签（C3.1 全调用面计量惯例——不标 = ledger NULL 组）。 */
export const RESEARCH_PRECHECK_TASK_TYPE = 'research-precheck';

/** HTTP 判定总预算；可信 CLI 路由使用 recommendationDeadline 的独立有界预算。 */
export const RESEARCH_PRECHECK_TIMEOUT_MS = 8000;

/**
 * 失败缓存 TTL（mirror 9.5 CR-10）：过期后同指纹可重试——防毗邻 turn 空烧，单次瞬时故障
 * 不终身降级该语境（15 分钟后自然恢复重试路径）。
 */
export const RESEARCH_PRECHECK_FAILURE_TTL_MS = 15 * 60 * 1000;

// ── 数据形态 ──

/**
 * 设定卡摘要投影（loader 防御抽取产——name 非空硬要求，summary/tier 缺则无）。tier 只取
 * core/micro 既有枚举值（垃圾值 → undefined → 排序落非 core 组，不炸考卷）。
 */
export interface AssetCardSummary {
  name: string;
  summary?: string;
  tier?: 'core' | 'micro';
}

/** 查证建议条目（判定输出单元——域 + 点 + 覆盖态 + 理由）。 */
export interface ResearchRecommendationItem {
  /** 真实性域词（LLM 自填开放值：医学/历史/科技/方言/某作品专有名词……）。 */
  domain: string;
  /** 具体查证点（查什么——一句话）。 */
  point: string;
  /** 已有考据条目覆盖（true = craft KB kaogu 命中已覆盖；false = 还缺）。 */
  covered: boolean;
  reason: string;
}

export interface ResearchJudgeInputDeps {
  /** creative_brief.rawRequirement 灵感原文（与 9.5 同源）。 */
  rawRequirement: string | undefined;
  /** 设定卡摘要投影（projectAssetCardSummaries 产——考卷内 core 优先 cap 20）。 */
  assetCardSummaries: readonly AssetCardSummary[];
  /** 集纲标题层（episode_outlines[].title——schema parsed 已保非空；考卷内 cap 30）。 */
  episodeTitles: readonly string[];
  /** 考据覆盖对照（fetchKaoguCoverageForExam 产；'' = 零命中/降级/无检索键——同形合法空）。 */
  kaoguCoverage: string;
  /** 当前轮与近期实质性用户对话原话（不局限于已落盘的 project.yaml）。 */
  recentUserMessages?: readonly string[];
}

export interface ResearchJudgeInput {
  userPrompt: string;
  fingerprint: string;
}

// ── 输出 schema（design D4.1）──

export const researchRecommendationSchema = z.object({
  suggestions: z
    .array(
      z.object({
        domain: z.string().min(1),
        point: z.string().min(1),
        covered: z.boolean(),
        reason: z.string().min(1).max(200),
      }),
    )
    .min(1)
    .max(3),
});

/**
 * 灵感原文考卷界 = kaogu 检索键界（S5「与考卷灵感段同源同 cap」）——单一常量双消费：
 * 考卷灵感段展示形与 fetchKaoguCoverageForExam 检索键形完全一致（判定看到的灵感 = 检索
 * 用的灵感，对照判断才对得齐）。1800 量级沿 realia 检索键先例（S1：长 query FTS 短语语义
 * 弱 + embed token 上限，cap 后召回主力 = 向量臂——此边界如实记录）。
 *
 * 09-25 CR 批 CR-8：**三处统一用「干净截断形」**（纯 slice，不带 marker）——检索键混入字面
 * 「（已截断）」标记会污染 embed/FTS（与 realia 干净 slice 双标准）；marker 只作考卷**独立行尾注**
 * （显示/指纹均以干净形 + truncated 布尔承载——考卷可见内容 = 指纹输入原则不变）。头部截断
 * 带位置偏置：灵感尾部提及的域不在检索键内（对照命中偏头部话题——已知边界如实记录，mirror
 * realia 头部偏置注记）。
 */
const RAW_REQUIREMENT_EXAM_CHAR_CAP = 4000;
const RECENT_USER_MESSAGES_EXAM_CAP = 6;
const RECENT_USER_MESSAGES_EXAM_CHAR_CAP = 2400;
const ASSET_CARD_EXAM_CAP = 20;
/** 设定卡 summary 考卷界（09-25 CR 批 CR-11）：只 cap 卡数不 cap 文长会让考卷超 token 上限系统性降级——projection 每 summary slice ~200 字（考卷显示与指纹同用截断形）。 */
const ASSET_CARD_SUMMARY_EXAM_CHAR_CAP = 200;
const EPISODE_TITLE_EXAM_CAP = 30;
const EXAM_TRUNCATION_MARKER = '（已截断）';
/** 考据对照注入考卷界（mirror 9.4 playbookRefs 注入界量级——考卷文本量控制；此面纯显示非检索键，marker 内联可留）。 */
const KAOGU_COVERAGE_EXAM_CHAR_CAP = 6000;
/** 考据覆盖检索键总上限（合并灵感、近期用户原话、设定卡与集纲摘要）。 */
const KAOGU_QUERY_TOTAL_CHAR_CAP = 4000;

const RESEARCH_REFRESH_COMMAND_PHRASES = ['刷新查证推荐', '更新考据覆盖'] as const;
const SUBSTANTIVE_EXTERNAL_CUE_RE =
  /(?:https?:\/\/|\b(?:wiki|mod|ip|hoi4|fandom|miraheze|moegirl|bwiki)\b|同人|二创|二次创作|原典|原作|历史|朝代|医学|急救|法律|军事|科技|设定|世界观|游戏|动漫)/iu;

/**
 * 从会话消息流提取近期实质性真实用户原话（过滤系统注记、显式刷新命令与 2–10 字寒暄短句），
 * 使 `research-precheck` 在首轮尚未落盘 `project.yaml` 或原创世界观中途引入新 IP/历史/专业要素时
 * 也能即时识别外部考据需求，同时避免「再聊两句」「继续」等短句引发每轮指纹漂移。
 */
export function extractSubstantiveRecentUserMessages(
  messages: ReadonlyArray<{
    readonly role: string;
    readonly kind?: string;
    readonly content: string;
  }>,
  maxCount: number = RECENT_USER_MESSAGES_EXAM_CAP,
): string[] {
  const collected: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user' || message.kind !== undefined) continue;
    const trimmed = message.content.replace(/\s+/g, ' ').trim();
    if (!trimmed) continue;
    if (RESEARCH_REFRESH_COMMAND_PHRASES.some((phrase) => trimmed.includes(phrase))) continue;
    if (trimmed.length < 12 && !SUBSTANTIVE_EXTERNAL_CUE_RE.test(trimmed)) continue;
    if (collected[collected.length - 1] === trimmed) continue;
    collected.push(trimmed);
  }
  return collected.slice(-Math.max(1, maxCount));
}

/** 干净截断（纯 slice 无 marker——检索键/考卷展示/指纹三用同形；marker 由调用方独立行承载）。 */
function capClean(value: string, cap: number): string {
  return value.length > cap ? value.slice(0, cap) : value;
}

/** 界内原样；越界截断 + 标注（marker 内联形——仅纯显示面用：kaogu 覆盖对照段，不作检索键）。 */
function capExamText(value: string, cap: number): string {
  return value.length > cap ? value.slice(0, cap) + EXAM_TRUNCATION_MARKER : value;
}

// ── 输入装配（纯函数）──

export interface ProjectAssetCardSummariesOptions {
  /** 项目权威双轨许可；`false` 时按与设定前缀同口径整卡过滤成人向/R18 标签/成人分类设定卡。 */
  allowAdult?: boolean;
  /** 项目级自定义卡片 Schema（用于判定 `customCategories[].adultOnly === true`）。 */
  cardSchema?: CardSchemaSpec | null;
}

/**
 * 设定卡防御投影（unknown[] → AssetCardSummary[]）：非对象/无名整卡跳过，同名卡去重保
 * 首现（重复元素零信息量不进指纹——mirror 9.5 归一哲学），summary/tier 类型不符则弃该字段。
 * 当 `options?.allowAdult === false` 时整卡过滤成人设定卡，避免名称与摘要泄漏进考据判定考卷。
 * 抽取宽容 mirror computePipelineStage.countAssetCards 单源哲学（坏元素跳过不炸整面）。
 */
export function projectAssetCardSummaries(
  rawCards: readonly unknown[] | undefined,
  options?: ProjectAssetCardSummariesOptions,
): AssetCardSummary[] {
  if (!rawCards) return [];
  const summaries: AssetCardSummary[] = [];
  const seen = new Set<string>();
  for (const raw of rawCards) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (options?.allowAdult === false && isAdultOnlyAssetCard(raw, options.cardSchema)) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.name !== 'string' || record.name.trim().length === 0) continue;
    const name = record.name.trim();
    if (seen.has(name)) continue;
    seen.add(name);
    const summary =
      typeof record.summary === 'string' && record.summary.trim().length > 0
        ? record.summary.trim()
        : undefined;
    const tier = record.tier === 'core' || record.tier === 'micro' ? record.tier : undefined;
    summaries.push({
      name,
      ...(summary !== undefined ? { summary } : {}),
      ...(tier !== undefined ? { tier } : {}),
    });
  }
  return summaries;
}

/**
 * 判定考卷装配 + 输入指纹（纯函数——同输入同指纹；输入全量决定指纹）。
 *
 * fingerprint = sha256(JSON) over { raw **干净**截断形 + rawTruncated 布尔, core-first-capped 卡投影
 * （name + summary slice ~200〔CR-11〕 + tier）, 卡截断标记, capped 标题层, 标题截断标记,
 * kaoguCoverage trim 归一截断形〔CR-15〕}——考卷可见内容 = 指纹输入（mirror 9.5）：截断外的
 * 变更不触发重判定（重算也看不见那部分，必得同答）；考据策展 → kaogu 命中变 → 指纹变 →
 * 自然重燃（判定能说「已覆盖/缺」，design D4.2 语义）。卡投影 core 优先稳定分区（组内保持
 * project.yaml 序——同文件态必同序，无需码点排序）；标题去重保首现。跨项目同输入命中同缓存
 * 为正确语义（同题同答）。
 */
export function buildResearchJudgeInput(deps: ResearchJudgeInputDeps): ResearchJudgeInput {
  // 归一：卡同名去重（projectAssetCardSummaries 已做）→ core 优先稳定分区 → cap 20。
  // CR-11：每卡 summary 再 slice ~200 字（显示与指纹同用截断形——考卷可见内容 = 指纹输入）。
  const coreFirst = [
    ...deps.assetCardSummaries.filter((card) => card.tier === 'core'),
    ...deps.assetCardSummaries.filter((card) => card.tier !== 'core'),
  ];
  const cappedCards = coreFirst.slice(0, ASSET_CARD_EXAM_CAP).map((card) => ({
    ...card,
    ...(card.summary !== undefined
      ? { summary: capClean(card.summary, ASSET_CARD_SUMMARY_EXAM_CHAR_CAP) }
      : {}),
  }));
  const cardsTruncated = coreFirst.length > ASSET_CARD_EXAM_CAP;
  // 标题归一：trim 滤空去重保首现 → cap 30。
  const normalizedTitles = [
    ...new Set(deps.episodeTitles.map((title) => title.trim()).filter((title) => title.length > 0)),
  ];
  const cappedTitles = normalizedTitles.slice(0, EPISODE_TITLE_EXAM_CAP);
  const titlesTruncated = normalizedTitles.length > cappedTitles.length;
  const cappedRawRequirement =
    deps.rawRequirement !== undefined
      ? capClean(deps.rawRequirement, RAW_REQUIREMENT_EXAM_CHAR_CAP)
      : undefined;
  const rawTruncated =
    deps.rawRequirement !== undefined && deps.rawRequirement.length > RAW_REQUIREMENT_EXAM_CHAR_CAP;
  const hasRaw = cappedRawRequirement !== undefined && cappedRawRequirement.trim().length > 0;
  const kaoguCoverageNormalized = capExamText(
    deps.kaoguCoverage,
    KAOGU_COVERAGE_EXAM_CHAR_CAP,
  ).trim();

  const normalizedRecentMessages: string[] = [];
  let recentMessagesTruncated = false;
  if (deps.recentUserMessages && deps.recentUserMessages.length > 0) {
    const cleaned = deps.recentUserMessages
      .map((msg) => msg.replace(/\s+/g, ' ').trim())
      .filter((msg) => msg.length > 0);
    const tail = cleaned.slice(-RECENT_USER_MESSAGES_EXAM_CAP);
    if (cleaned.length > tail.length) recentMessagesTruncated = true;
    let usedChars = 0;
    for (const msg of tail) {
      const remaining = RECENT_USER_MESSAGES_EXAM_CHAR_CAP - usedChars;
      if (remaining <= 0) {
        recentMessagesTruncated = true;
        break;
      }
      if (msg.length > remaining) {
        normalizedRecentMessages.push(msg.slice(0, remaining));
        recentMessagesTruncated = true;
        break;
      }
      normalizedRecentMessages.push(msg);
      usedChars += msg.length;
    }
  }

  const cardLines = cappedCards.map((card) => {
    const bits: string[] = [];
    if (card.tier === 'core') bits.push('核心卡');
    if (card.summary) bits.push(card.summary);
    return bits.length > 0 ? `· ${card.name}（${bits.join('：')}）` : `· ${card.name}`;
  });
  const titleLines = cappedTitles.map((title) => `· ${title}`);

  const sections: string[] = [
    '判断这些创作材料（包括近期用户对话原话、灵感、设定卡与集纲）涉及哪些真实世界知识或既有作品/游戏/Mod/IP 专有名词、哪些点值得动笔前或展开细节前先行查证/摸排。材料如下。',
    '',
    '## 灵感原文（作者原话，逐字保留）',
    hasRaw ? cappedRawRequirement : '（未记录）',
    ...(hasRaw && rawTruncated ? [EXAM_TRUNCATION_MARKER] : []),
    ...(normalizedRecentMessages.length > 0
      ? [
          '',
          `## 近期用户对话（当前轮与近期原话，共 ${normalizedRecentMessages.length} 条）`,
          ...normalizedRecentMessages.map((msg) => `· ${msg}`),
          ...(recentMessagesTruncated ? [EXAM_TRUNCATION_MARKER] : []),
        ]
      : []),
    '',
    `## 设定卡摘要（共列 ${cappedCards.length} 张${cardsTruncated ? `，还有更多未列出${EXAM_TRUNCATION_MARKER}` : ''}）`,
    cardLines.length > 0 ? cardLines.join('\n') : '· （还没有设定卡）',
    '',
    `## 大纲标题层（集纲标题，共列 ${cappedTitles.length} 条${titlesTruncated ? `，还有更多未列出${EXAM_TRUNCATION_MARKER}` : ''}）`,
    titleLines.length > 0 ? titleLines.join('\n') : '· （还没有集纲）',
    '',
    '## 已有考据条目（craft KB 考据类命中——判断覆盖态的对照材料）',
    kaoguCoverageNormalized.length > 0 ? kaoguCoverageNormalized : '· （暂无命中）',
    '',
    '## 题',
    '判断这些材料涉及哪些值得查证或原典摸排的真实世界域（医学 / 历史 / 军事 / 科技 / 方言 / 行业门道等）或既有作品/游戏/Mod/动漫/IP 要素（不仅限纯同人，也包括在原创世界观中局部融入的外部设定或专有名词），按优先次序给 1-3 条查证建议。每条说清：域（哪类知识或哪部作品/Mod 的设定）、点（具体查什么）、covered（该点是否已被上面的考据条目覆盖——true = 已覆盖 / false = 还缺）、理由（为什么值得查，不超过 200 字）。分寸：只看外部真实性或既有原典设定——完全纯架空自创体系一条也不要硬凑；优先列还缺的（covered=false），已覆盖的（covered=true）只在值得作者知道覆盖现状时列；内容缺没缺不归你判（那是完整性的事）。',
    '',
    '只输出 JSON，不要任何其他文字：',
    '{"suggestions":[{"domain":"<域词>","point":"<查证点>","covered":<true|false>,"reason":"<理由>"}]}',
  ];

  const fingerprintPayload: Record<string, unknown> = {
    raw: cappedRawRequirement ?? '',
    rawTruncated,
    assetCards: cappedCards.map((card) => ({
      name: card.name,
      summary: card.summary ?? '',
      tier: card.tier ?? '',
    })),
    cardsTruncated,
    episodeTitles: cappedTitles,
    titlesTruncated,
    kaoguCoverage: kaoguCoverageNormalized,
  };
  if (normalizedRecentMessages.length > 0) {
    fingerprintPayload.recentUserMessages = normalizedRecentMessages;
    if (recentMessagesTruncated) {
      fingerprintPayload.recentMessagesTruncated = true;
    }
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(fingerprintPayload)).digest('hex');

  return { userPrompt: sections.join('\n'), fingerprint };
}

// ── 考据覆盖对照检索（代码侧 registry 直调——B1 对齐，mirror fetchPlaybookRefsForAudit）──

/** 考据覆盖检索保守短超时（8s——悬挂本地检索绝不拖死主对话）。 */
export const KAOGU_FETCH_TIMEOUT_MS = 8_000;
/** 考据覆盖检索条数界（design D4.1 k≤10）。 */
const KAOGU_FETCH_K = 10;

/** TTL 5min：覆盖对照是慢变面（策展驱动），窗口内复用检索结果。 */
export const KAOGU_COVERAGE_CACHE_TTL_MS = 5 * 60 * 1000;
/** LRU cap：多项目/多灵感语境防无界增长（mirror 判定缓存 cap 32 量级收敛到检索键空间小）。 */
const KAOGU_COVERAGE_CACHE_CAP = 8;

type KaoguCoverageCacheEntry = { coverage: string; fetchedAt: number };
const kaoguCoverageCache = new Map<string, KaoguCoverageCacheEntry>();
let kaoguCoverageTtlMsForTest: number | undefined;

/** TTL 测试缝（mirror _setResearchFailureTtlForTest；undefined 复原）。 */
export function _setKaoguCoverageTtlForTest(ms: number | undefined): void {
  kaoguCoverageTtlMsForTest = ms;
}

/**
 * CR-1② 策展写穿失效：`save_craft_doc(craft_type='kaogu')` 成功完成 → 即刻清空覆盖缓存——
 * 策展→重燃零延迟原生达成（否则新收藏最长 5min 不可见）；「缓存命中 ⇒ 窗口内无 app 路径收藏
 * 差异」由此成立（任何成功策展即清，命中态不可能错过收藏）。钩在 agent 侧工具完成层
 * （agent/loop.ts toolResult 分支，非 shell）。
 */
export function invalidateKaoguCoverageCache(): void {
  kaoguCoverageCache.clear();
}

function recordKaoguCoverageCache(key: string, coverage: string): void {
  kaoguCoverageCache.delete(key);
  kaoguCoverageCache.set(key, { coverage, fetchedAt: Date.now() });
  while (kaoguCoverageCache.size > KAOGU_COVERAGE_CACHE_CAP) {
    const oldest = kaoguCoverageCache.keys().next().value;
    if (oldest === undefined) break;
    kaoguCoverageCache.delete(oldest);
  }
}

/** fetch 结果形（CR-1③：fetchedAt 在场 = 缓存命中，workflow 信号行新鲜度标注源）。 */
export interface KaoguCoverageResult {
  /** 检索产出（'' = 零命中/降级——同形合法空）。 */
  coverage: string;
  /** 缓存命中条目的取数时戳（undefined = 本次新鲜检索/无键短路面）。 */
  fetchedAt?: number;
}

export interface KaoguCoverageExtraContext {
  readonly recentUserMessages?: readonly string[];
  readonly assetCardSummaries?: readonly AssetCardSummary[];
  readonly episodeTitles?: readonly string[];
  /** 透传真实 leader 会话 ID（供 IPC 日志归因，不再硬编码空串）。 */
  readonly sessionId?: string;
  /** 外部取消信号（用户点击停止 ■ 时立即中止并上抛，不吞掉取消）。 */
  readonly signal?: AbortSignal;
}

function buildKaoguCoverageQuery(
  rawRequirement: string | undefined,
  extraContext?: KaoguCoverageExtraContext,
): string {
  const parts: string[] = [];
  const rawClean =
    rawRequirement !== undefined
      ? capClean(rawRequirement, RAW_REQUIREMENT_EXAM_CHAR_CAP).trim()
      : '';
  if (rawClean.length > 0) parts.push(rawClean);

  if (extraContext?.recentUserMessages && extraContext.recentUserMessages.length > 0) {
    const recentClean = extraContext.recentUserMessages
      .map((m) => m.replace(/\s+/g, ' ').trim())
      .filter((m) => m.length > 0)
      .slice(-RECENT_USER_MESSAGES_EXAM_CAP)
      .join('\n');
    if (recentClean.length > 0) parts.push(recentClean);
  }

  if (extraContext?.assetCardSummaries && extraContext.assetCardSummaries.length > 0) {
    const coreFirst = [
      ...extraContext.assetCardSummaries.filter((c) => c.tier === 'core'),
      ...extraContext.assetCardSummaries.filter((c) => c.tier !== 'core'),
    ].slice(0, 12);
    const cardSnippet = coreFirst
      .map((c) => (c.summary ? `${c.name}：${capClean(c.summary, 120)}` : c.name))
      .join('；');
    if (cardSnippet.length > 0) parts.push(cardSnippet);
  }

  if (extraContext?.episodeTitles && extraContext.episodeTitles.length > 0) {
    const titlesSnippet = [
      ...new Set(extraContext.episodeTitles.map((t) => t.trim()).filter(Boolean)),
    ]
      .slice(0, 15)
      .join('；');
    if (titlesSnippet.length > 0) parts.push(titlesSnippet);
  }

  if (parts.length === 0) return '';
  return capClean(parts.join('\n'), KAOGU_QUERY_TOTAL_CHAR_CAP);
}

/**
 * 考据覆盖对照检索（query_craft 直调 craft_type='kaogu'）：检索键合并灵感原文、近期用户原话、
 * 核心设定卡与集纲标题（无 marker 干净截断），确保冷启动无已落盘灵感或外部设定写在设定卡/对话中时
 * 仍能正确检索已有考据覆盖。五路降级全返 `{ coverage: '' }`，零命中 = 合法 miss 不 warn。
 */
export async function fetchKaoguCoverageForExam(
  projectPath: string,
  rawRequirement: string | undefined,
  timeoutMs: number = KAOGU_FETCH_TIMEOUT_MS,
  extraContext?: KaoguCoverageExtraContext,
  sessionId?: string,
): Promise<KaoguCoverageResult> {
  const externalSignal = extraContext?.signal;
  externalSignal?.throwIfAborted();
  const query = buildKaoguCoverageQuery(rawRequirement, extraContext);
  if (query.trim().length === 0) return { coverage: '' };
  const cached = kaoguCoverageCache.get(query);
  if (
    cached &&
    Date.now() - cached.fetchedAt <= (kaoguCoverageTtlMsForTest ?? KAOGU_COVERAGE_CACHE_TTL_MS)
  ) {
    kaoguCoverageCache.delete(query);
    kaoguCoverageCache.set(query, cached);
    return { coverage: cached.coverage, fetchedAt: cached.fetchedAt };
  }
  const tool = registry.get('query_craft');
  if (!tool) {
    logger.warn(
      'research precheck: query_craft not registered → kaogu coverage degrade to empty（考卷对照段「暂无命中」）',
    );
    return { coverage: '' };
  }
  const controller = new AbortController();
  const timedOut = Symbol('kaogu-coverage-timeout');
  const aborted = Symbol('kaogu-coverage-aborted');
  let resolveTimeout!: (v: typeof timedOut) => void;
  let resolveAbort!: (v: typeof aborted) => void;
  const timeoutPromise = new Promise<typeof timedOut>((resolve) => {
    resolveTimeout = resolve;
  });
  const abortPromise = new Promise<typeof aborted>((resolve) => {
    resolveAbort = resolve;
  });
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
    resolveAbort(aborted);
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException('kaogu coverage timeout', 'AbortError'));
    resolveTimeout(timedOut);
  }, timeoutMs);
  try {
    if (externalSignal?.aborted) onExternalAbort();
    const resolvedSessionId = (sessionId ?? extraContext?.sessionId ?? '').trim();
    const raced = await Promise.race([
      tool.execute(
        { query, craft_type: 'kaogu', k: KAOGU_FETCH_K },
        { projectPath, sessionId: resolvedSessionId, abort: controller.signal },
      ),
      timeoutPromise,
      abortPromise,
    ]);
    if (raced === aborted || externalSignal?.aborted) {
      throw externalSignal?.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (raced === timedOut) {
      logger.warn(
        { projectPath, timeoutMs },
        'research precheck: query_craft 索引超时 → kaogu coverage degrade to empty',
      );
      return { coverage: '' };
    }
    const result = raced as { output?: unknown; metadata?: unknown };
    const meta = result.metadata as { count?: unknown; error?: unknown } | undefined;
    if (meta && typeof meta.error === 'string') {
      logger.warn(
        { projectPath, err: meta.error },
        'research precheck: query_craft handler failed → kaogu coverage degrade to empty',
      );
      return { coverage: '' };
    }
    if (typeof meta?.count !== 'number' || meta.count <= 0) {
      recordKaoguCoverageCache(query, '');
      return { coverage: '' };
    }
    if (typeof result.output !== 'string' || result.output.trim().length === 0) {
      logger.warn(
        { projectPath },
        'research precheck: query_craft output malformed (non-string/blank despite count>0) → kaogu coverage degrade to empty',
      );
      return { coverage: '' };
    }
    recordKaoguCoverageCache(query, result.output);
    return { coverage: result.output };
  } catch (err) {
    if (externalSignal?.aborted) throw externalSignal.reason ?? err;
    logger.warn(
      { projectPath, err: err instanceof Error ? err.message : String(err) },
      'research precheck: query_craft threw → kaogu coverage degrade to empty',
    );
    return { coverage: '' };
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

// ── 判定调用（协议总预算内含重试 + 降级 undefined）──

export interface ResearchPrecheckCall extends RecommendationDeadlineCall {
  /** leader 车道 generateImpl（调用点传入——保 options.generate mock 测试缝，mirror 9.5）。 */
  generate: typeof generate;
  /** review-judge 档解析的模型引用（D4.1——语义判断类任务档，与 9.5 判定同档）。 */
  modelRef: ModelRef | undefined;
  /** 计量归因（leader 会话 id；C3.1 惯例）。 */
  sessionId?: string;
  /** Narrows sharing only; main still proves the real session/project origin. */
  projectPath?: string;
  /** 显式调用上限，只能缩短协议缺省预算。 */
  timeoutMs?: number;
}

function parseResearchRecommendationCandidate(
  parsed: unknown,
): ResearchRecommendationItem[] | undefined {
  const schemaParse = researchRecommendationSchema.safeParse(parsed);
  if (!schemaParse.success) return undefined;
  const seen = new Set<string>();
  const items: ResearchRecommendationItem[] = [];
  for (const item of schemaParse.data.suggestions) {
    const domain = item.domain.trim();
    const point = item.point.trim();
    const reason = item.reason.trim();
    if (!domain || !point || !reason) return undefined;
    const key = JSON.stringify([domain, point]);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ domain, point, covered: item.covered, reason });
  }
  return items.length > 0 ? items : undefined;
}

const RESEARCH_JUDGE_SYSTEM_PROMPT =
  '你是网文写作助手的真实性预检判断器：只根据给定材料判断哪些真实世界知识或既有作品专有名词值得动笔前查证，严格按要求的 JSON 格式输出，不输出任何其他内容。';

export type ResearchRecommendationCacheEntry =
  RecommendationJudgeCacheEntry<ResearchRecommendationItem>;

const researchJudgeEngine = createRecommendationJudgeEngine<ResearchRecommendationItem>({
  logPrefix: 'research precheck',
  taskType: RESEARCH_PRECHECK_TASK_TYPE,
  systemPrompt: RESEARCH_JUDGE_SYSTEM_PROMPT,
  httpTimeoutMs: RESEARCH_PRECHECK_TIMEOUT_MS,
  defaultFailureTtlMs: RESEARCH_PRECHECK_FAILURE_TTL_MS,
  formatFailureDetail: '无法解析为有效 JSON，或字段缺失/为空白',
  parseJsonCandidate: parseResearchRecommendationCandidate,
});

export async function generateResearchRecommendation(
  input: ResearchJudgeInput,
  call: ResearchPrecheckCall,
): Promise<ResearchRecommendationItem[] | undefined> {
  return researchJudgeEngine.generate({
    fingerprint: input.fingerprint,
    userPrompt: input.userPrompt,
    context: undefined,
    call,
  });
}

export function _setResearchFailureTtlForTest(ms: number | undefined): void {
  researchJudgeEngine.setFailureTtlForTest(ms);
}

export function lookupResearchRecommendation(
  fingerprint: string,
): ResearchRecommendationCacheEntry | undefined {
  return researchJudgeEngine.lookup(fingerprint);
}

/** 测试缝：清空模块级缓存（用例间隔离——含 CR-1① kaogu 覆盖 TTL 微缓存与其 TTL 覆写）。 */
export function __clearResearchRecommendationCachesForTest(): void {
  researchJudgeEngine.clearForTest();
  kaoguCoverageCache.clear();
  kaoguCoverageTtlMsForTest = undefined;
}
