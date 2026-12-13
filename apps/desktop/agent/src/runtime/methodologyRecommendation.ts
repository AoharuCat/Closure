import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// ── 9.5 LLM 动态选方法论（design §2）：专用单发判定模块（零工具循环；冷启动期由 sessionStateNote 调用）──

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { findGenreValueOfTag } from '@closure/shared-contracts';
import type { CommitmentEntry, ModelRef, PipelineStageFacts } from '@closure/shared-contracts';
import { logger } from '../logger';
import type { generate } from '../provider/ipc-provider';
import type { RecommendationDeadlineCall } from './recommendationDeadline';
import {
  createRecommendationJudgeEngine,
  type RecommendationJudgeCacheEntry,
} from './recommendationJudgeEngine';

/** 判定调用的计量任务标签（C3.1 全调用面计量惯例——不标 = ledger NULL 组）。 */
export const METHODOLOGY_JUDGE_TASK_TYPE = 'methodology-judge';

/** HTTP 判定总预算；可信 CLI 路由使用 recommendationDeadline 的独立有界预算。 */
export const METHODOLOGY_JUDGE_TIMEOUT_MS = 8000;

/**
 * CR-10（9.5 CR 批）：失败缓存 TTL——过期后同指纹可重试。保留「防毗邻 turn 空烧」的意图
 * （判定失败后的紧邻 turn 不再空烧 LLM），但单次瞬时故障不再终身降级该语境（15 分钟后
 * 自然恢复重试路径——design D3 措辞同步）。
 */
export const METHODOLOGY_JUDGE_FAILURE_TTL_MS = 15 * 60 * 1000;

// ── 数据形态 ──

/**
 * 判定候选简历（catalog 一致性过的方法论元数据面）。name 全字段透传——description/
 * appliesTo/produces 只进考卷文本供 LLM 语义读（红线：禁机械过滤键用法）。
 */
export interface MethodologyJudgeCandidate {
  name: string;
  description?: string;
  appliesTo?: string;
  produces?: string;
}

export interface MethodologyRecommendationItem {
  name: string;
  reason: string;
}

export interface MethodologyJudgeInputDeps {
  /** creative_brief.rawRequirement 灵感原文（原文不 trim 进指纹——保「原文变化」指纹面可见；CR-16 长度界内截断）。 */
  rawRequirement: string | undefined;
  /** creative_brief.genre_tags（loader 归一产物；只作语境文本，零过滤）。 */
  genreTags: readonly string[];
  /** creative_brief.commitments（loader 归一产物；只作语境文本；CR-16 合计长度界）。 */
  commitments: readonly CommitmentEntry[];
  /** 故事现状事实（computePipelineStage 单源——纯计数/布尔，只报事实零语义）。 */
  facts: PipelineStageFacts;
  /** 全量候选（含一致性方法论 + 无问卷戏剧智库）。 */
  candidates: readonly MethodologyJudgeCandidate[];
  /** 可选：近期有效工作台草稿标题/摘要或近期用户对话摘录（当 rawRequirement 未改写时解锁冷启动推荐）。 */
  recentContextExcerpt?: string;
}

export interface MethodologyJudgeInput {
  userPrompt: string;
  fingerprint: string;
}

export const methodologyRecommendationSchema = z.object({
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        reason: z.string().min(1).max(200),
      }),
    )
    .min(1)
    .max(3),
});

const RAW_REQUIREMENT_EXAM_CHAR_CAP = 4000;
const COMMITMENTS_EXAM_CHAR_CAP = 4000;
const EXAM_TRUNCATION_MARKER = '（已截断）';

/** 界内原样；越界截断 + 标注。考卷与指纹共用同一截断形（指纹 = 可见考卷输入的纯函数）。 */
function capExamText(value: string, cap: number): string {
  return value.length > cap ? value.slice(0, cap) + EXAM_TRUNCATION_MARKER : value;
}

/**
 * 承诺行合计界：逐行累加，越界行的剩余预算内截断 + 标注，其后整行丢弃——截断标注即
 * 「还有更多没展示」的如实信号（不假称全量）。
 */
function capCommitmentLines(lines: readonly string[], cap: number): string[] {
  const capped: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > cap) {
      const remaining = cap - used;
      capped.push(
        remaining > 0 ? line.slice(0, remaining) + EXAM_TRUNCATION_MARKER : EXAM_TRUNCATION_MARKER,
      );
      return capped;
    }
    capped.push(line);
    used += line.length;
  }
  return capped;
}

// ── 输入装配（纯函数）──

/**
 * 类型语境语义化（CR-5 单源化后形态）：消费 shared-contracts `findGenreValueOfTag` 富查询
 * （轴 label + playbookRef 一次拿到），零本地匹配算法。miss（词表外自由值）原样保留并
 * 如实标注——自由值合法非报错（先验非门禁）。
 */
function describeGenreTagForJudge(tag: string): string {
  const trimmed = tag.trim();
  if (!trimmed) return '';
  const hit = findGenreValueOfTag(trimmed);
  if (hit === undefined) return `「${trimmed}」（类型库词表外自由值）`;
  return hit.playbookRef !== undefined
    ? `「${trimmed}」（${hit.axisLabel}，该题材有 playbook 可参考）`
    : `「${trimmed}」（${hit.axisLabel}）`;
}

/** 故事现状事实清单（存在性/计数 only——范式红线：永不判「该不该有/够不够」）。 */
function renderFactsForJudge(facts: PipelineStageFacts): string[] {
  const lines: string[] = [];
  lines.push(facts.hasInspirationRecorded ? '灵感已记入项目档案' : '灵感未记');
  lines.push(`角色卡 ${facts.characterCardCount} 张`);
  lines.push(`世界条目 ${facts.worldEntryCount} 条`);
  if (facts.hasWorldSetting) lines.push('世界设定已有内容');
  lines.push(`大纲 ${facts.outlinePhaseCount} 卷`);
  lines.push(`场结构 ${facts.sceneNodeCount} 个场景节点`);
  lines.push(`成长弧 ${facts.growthCurveCount} 条`);
  lines.push(`集纲 ${facts.episodeCount} 集`);
  lines.push(facts.writeReadyLikely ? '结构上已可开写' : '结构上尚未到可开写程度');
  lines.push(facts.preferencesSet ? '作者工作方式偏好已问过' : '作者工作方式偏好未问');
  return lines;
}

const JUDGE_SYSTEM_PROMPT =
  '你是网文写作助手的方法论选型判断器：只根据给定材料判断当前创作情境最该用哪几条方法论 skill，严格按要求的 JSON 格式输出，不输出任何其他内容。';

/**
 * 判定考卷装配 + 输入指纹（纯函数——同输入同指纹；输入全量决定指纹）。
 *
 * fingerprint = sha256(JSON) over { raw 截断形, sortedGenreTags, cappedCommitmentLines
 * （JSON 对排序键——type 是自由值，type+content 串接在边界碰撞时区分不了
 * ('HE','E…')/('HEE','…') 两对，稳定排序回落插入序会破「同集合同指纹」）, facts,
 * name-sorted candidates[name+description+appliesTo+produces] }。排序用码点比较不用
 * localeCompare（ICU 环境差异会破指纹确定性）。「scene 内容变化但计数不变 → 指纹不变」
 * 为正确行为（内容不进考卷，重算必同答——事实面 = PipelineStageFacts 级，design §2）。
 * 跨项目同输入命中同缓存为正确行为（同题同答）。
 *
 * CR-6：candidates 按 name 码点排序后再进指纹与考卷——fs/catalog 枚举序非稳定契约，
 * 同内容不同枚举序必须产同指纹（假重算 = 空烧 LLM）。CR-16：raw / commitments 越界
 * 截断形同时进考卷与指纹（考卷可见内容 = 指纹输入，截断外的变更不触发重判定是正确语义
 * ——重算也看不见那部分，必得同答）。
 */
export function buildMethodologyJudgeInput(deps: MethodologyJudgeInputDeps): MethodologyJudgeInput {
  // 归一（集合语义）：tag trim 滤空去重、承诺条目去重（type+content 组合键），再码点排序——
  // 同集合不同序/含重复的输入产同考卷同指纹（重复元素零信息量，不该触发重判定）。
  const normalizedGenreTags = [
    ...new Set(deps.genreTags.map((tag) => tag.trim()).filter((tag) => tag.length > 0)),
  ].sort(compareCodepoint);
  // 排序键 = 去重同款 JSON 对（唯一无歧义全序）——串接键碰撞对会让稳定排序回落
  // 插入序，破「同集合不同序产同指纹」。
  const commitmentSortKey = (entry: { type: string; content: string }): string =>
    JSON.stringify([entry.type, entry.content]);
  const normalizedCommitments = [
    ...new Map(
      deps.commitments.map((entry) => [
        commitmentSortKey(entry),
        { type: entry.type, content: entry.content },
      ]),
    ).values(),
  ].sort((a, b) => compareCodepoint(commitmentSortKey(a), commitmentSortKey(b)));
  const cappedCommitmentLines = capCommitmentLines(
    normalizedCommitments.map((entry) => `${entry.type}：${entry.content}`),
    COMMITMENTS_EXAM_CHAR_CAP,
  );
  // CR-16：灵感原文与近期草稿/对话摘录长度界（原文不 trim 语义保留——只在越界时截断标注）。
  const cappedRawRequirement =
    deps.rawRequirement !== undefined
      ? capExamText(deps.rawRequirement, RAW_REQUIREMENT_EXAM_CHAR_CAP)
      : undefined;
  const cappedRecentExcerpt =
    deps.recentContextExcerpt !== undefined && deps.recentContextExcerpt.trim().length > 0
      ? capExamText(deps.recentContextExcerpt.trim(), 1600)
      : undefined;
  const sortedCandidates = [...deps.candidates].sort((a, b) => compareCodepoint(a.name, b.name));

  const genreLines = normalizedGenreTags.map((tag) => describeGenreTagForJudge(tag));
  const factLines = renderFactsForJudge(deps.facts);
  const candidateLines = sortedCandidates.map((skill, index) => {
    const bits: string[] = [];
    if (skill.description) bits.push(skill.description);
    if (skill.appliesTo) bits.push(`适用：${skill.appliesTo}`);
    if (skill.produces) bits.push(`产出方向：${skill.produces}`);
    return bits.length > 0
      ? `${index + 1}. ${skill.name}——${bits.join('；')}`
      : `${index + 1}. ${skill.name}`;
  });

  const hasRaw = cappedRawRequirement !== undefined && cappedRawRequirement.trim().length > 0;
  const sections: string[] = [
    '判断当前创作情境该用哪条方法论或戏剧智库。材料如下。',
    '',
    '## 灵感原文（作者原话，逐字保留）',
    hasRaw ? cappedRawRequirement : '（未记录）',
    ...(cappedRecentExcerpt ? ['', '## 近期构思草稿与对话摘录', cappedRecentExcerpt] : []),
    '',
    '## 类型标签（先验不是门禁——任何类型都能用任何方法论；这里只是体会题材强调面的参考，不要据此排除任何候选）',
    genreLines.length > 0 ? genreLines.map((line) => `· ${line}`).join('\n') : '· （未定类型标签）',
    '',
    '## 核心承诺（作者已许下的题材承诺）',
    cappedCommitmentLines.length > 0
      ? cappedCommitmentLines.map((line) => `· ${line}`).join('\n')
      : '· （还没有核心承诺）',
    '',
    '## 故事现状（纯代码盘点，只报事实）',
    factLines.map((line) => `· ${line}`).join('\n'),
    '',
    '## 候选方法论（全部可用项——只能从中选）',
    candidateLines.length > 0 ? candidateLines.join('\n') : '（无候选）',
    '',
    '## 题',
    '判断当前创作情境最该用哪 1-3 条方法论或戏剧智库，按优先次序排列。判断依据是「故事当前需要什么」——同一个类型在不同场景可能需要不同方法论，不要按类型套模板；方法论是通用调色板。逐条给理由（每条不超过 200 字），说清「为什么是它、为什么是现在」。宁缺毋滥：只推真正值得现在用的，不凑数。',
    '',
    '只输出 JSON，不要任何其他文字：',
    '{"items":[{"name":"<候选内的 skill 名>","reason":"<理由>"}]}',
  ];

  const fingerprintPayload = {
    raw: cappedRawRequirement ?? '',
    ...(cappedRecentExcerpt ? { recentContextExcerpt: cappedRecentExcerpt } : {}),
    sortedGenreTags: normalizedGenreTags,
    cappedCommitmentLines,
    facts: deps.facts,
    candidates: sortedCandidates.map((skill) => ({
      name: skill.name,
      description: skill.description ?? '',
      appliesTo: skill.appliesTo ?? '',
      produces: skill.produces ?? '',
    })),
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(fingerprintPayload)).digest('hex');

  return { userPrompt: sections.join('\n'), fingerprint };
}

/** 码点字典序（非 locale——ICU 差异会破指纹确定性）。CR-6/CR-14 与 workflow 侧共享（降级态列名序）。 */
export function compareCodepoint(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// ── 判定调用（协议总预算内含重试 + 降级 undefined）──

export interface JudgedRecommendationCall extends RecommendationDeadlineCall {
  /** leader 车道 generateImpl（调用点传入——保 options.generate mock 测试缝，复审 Note 1）。 */
  generate: typeof generate;
  /** review-judge 档解析的模型引用（D2——语义判断类任务档）。 */
  modelRef: ModelRef | undefined;
  /** 计量归因（leader 会话 id；C3.1 三跳第二跳惯例；后台补算路径无会话可省）。 */
  sessionId?: string;
  /** per-project 最新成功推荐的记账键（IPC 拉取源，D6）。 */
  projectPath: string;
  /** 显式调用上限，只能缩短协议缺省预算。 */
  timeoutMs?: number;
  /** Main-maintained current source; checked before publishing even a shared/cached result. */
  validateSource?: () => void;
}

function parseJudgedRecommendationCandidate(
  parsed: unknown,
  candidateSet: ReadonlySet<string>,
): MethodologyRecommendationItem[] | undefined {
  const schemaParse = methodologyRecommendationSchema.safeParse(parsed);
  if (!schemaParse.success) return undefined;
  if (schemaParse.data.items.some((item) => !candidateSet.has(item.name.trim()))) return undefined;
  const seen = new Set<string>();
  const items: MethodologyRecommendationItem[] = [];
  for (const item of schemaParse.data.items) {
    const name = item.name.trim();
    const reason = item.reason.trim();
    if (!reason) return undefined;
    if (seen.has(name)) continue;
    seen.add(name);
    items.push({ name, reason });
  }
  return items.length > 0 ? items : undefined;
}

export type JudgedRecommendationCacheEntry =
  RecommendationJudgeCacheEntry<MethodologyRecommendationItem>;

const methodologyJudgeEngine = createRecommendationJudgeEngine<
  MethodologyRecommendationItem,
  ReadonlySet<string>
>({
  logPrefix: 'methodology judge',
  taskType: METHODOLOGY_JUDGE_TASK_TYPE,
  systemPrompt: JUDGE_SYSTEM_PROMPT,
  httpTimeoutMs: METHODOLOGY_JUDGE_TIMEOUT_MS,
  defaultFailureTtlMs: METHODOLOGY_JUDGE_FAILURE_TTL_MS,
  formatFailureDetail: '无法解析为有效 JSON，或推荐名不在候选集合内',
  parseJsonCandidate: parseJudgedRecommendationCandidate,
});

export async function generateJudgedRecommendation(
  input: MethodologyJudgeInput,
  candidateNames: readonly string[],
  call: JudgedRecommendationCall,
): Promise<MethodologyRecommendationItem[] | undefined> {
  return methodologyJudgeEngine.generate({
    fingerprint: input.fingerprint,
    userPrompt: input.userPrompt,
    context: new Set(candidateNames),
    call,
    onSuccess: ({ items, startedAt }) => {
      recordPerProjectLatestRecommendation(call.projectPath, {
        fingerprint: input.fingerprint,
        items,
        generatedAt: startedAt,
      });
    },
  });
}

export function _setMethodologyFailureTtlForTest(ms: number | undefined): void {
  methodologyJudgeEngine.setFailureTtlForTest(ms);
}

export function lookupJudgedRecommendation(
  fingerprint: string,
): JudgedRecommendationCacheEntry | undefined {
  return methodologyJudgeEngine.lookup(fingerprint);
}

export interface ProjectMethodologyRecommendation {
  fingerprint: string;
  items: readonly MethodologyRecommendationItem[];
  /** 判定发起时戳（ms epoch——晚到覆盖防护排序键；非完成时戳，语义见 generateJudgedRecommendation）。 */
  generatedAt: number;
}

/** CR-16：per-project 内存 map LRU cap（项目多开场景防无界增长）。 */
const PER_PROJECT_RECOMMENDATION_CAP = 16;
const perProjectLatestRecommendation = new Map<string, ProjectMethodologyRecommendation>();

/** CR-1：持久化路径 `<project>/.orison/methodology-recommendation.json`。 */
function methodologyRecommendationFilePath(projectPath: string): string {
  return path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'methodology-recommendation.json');
}

function evictPerProjectOverCap(): void {
  while (perProjectLatestRecommendation.size > PER_PROJECT_RECOMMENDATION_CAP) {
    const oldest = perProjectLatestRecommendation.keys().next().value;
    if (oldest === undefined) break;
    perProjectLatestRecommendation.delete(oldest);
  }
}

/**
 * per-project 最新成功推荐记账（内存 map + 磁盘原子写）。
 *
 * - CR-8 晚到覆盖防护：`generatedAt`（发起时戳）早于在场条目 → 不覆盖（慢归来的旧语境
 *  结果不得顶掉新语境结果；同时戳/更新 → 覆盖合法）。
 * - CR-1 持久化：原子写 `.orison/methodology-recommendation.json`（重启后 Picker 拉取可
 *  读回——克制指纹在 session meta 跨重启挡住重判定时，推荐位不再静默消失）。写失败只
 *  warn（内存 map 仍是运行时权威源，下个成功判定再试落盘）。
 */
function recordPerProjectLatestRecommendation(
  projectPath: string,
  recommendation: ProjectMethodologyRecommendation,
): void {
  const existing = perProjectLatestRecommendation.get(projectPath);
  if (existing !== undefined && recommendation.generatedAt < existing.generatedAt) {
    logger.info(
      {
        projectPath,
        incomingFingerprint: recommendation.fingerprint,
        keptFingerprint: existing.fingerprint,
      },
      'methodology judge: late-arriving older recommendation not overwriting newer per-project entry',
    );
    return;
  }
  perProjectLatestRecommendation.delete(projectPath);
  perProjectLatestRecommendation.set(projectPath, recommendation);
  evictPerProjectOverCap();
  try {
    const filePath = methodologyRecommendationFilePath(projectPath);
    // .orison 目录兜底建（mirror persistence.ts sessionsDir 惯例——atomicWrite 自身不建父目录）。
    mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(filePath, JSON.stringify(recommendation, null, 2), 'utf-8');
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'methodology judge: per-project recommendation persist failed (memory map remains authoritative)',
    );
  }
}

/**
 * per-project 最新**成功**推荐（W3 IPC 拉取源 'agent:get-methodology-recommendation'；
 * D6：仅成功态——未判定过 / 降级 → undefined）。只读内存 map，不触盘。
 */
export function getLatestMethodologyRecommendation(
  projectPath: string,
): ProjectMethodologyRecommendation | undefined {
  return perProjectLatestRecommendation.get(projectPath);
}

/**
 * CR-1：拉取侧读回——内存 map miss 时读磁盘持久化文件（重启恢复窗：进程重启后 map 已空
 * 而 session meta 克制指纹仍挡重判定，推荐位靠本读回重现）。读到的合法条目回填内存 map
 *（免后续拉取重复读盘；不回写盘）。
 */
export function getOrLoadLatestMethodologyRecommendation(
  projectPath: string,
): ProjectMethodologyRecommendation | undefined {
  const cached = perProjectLatestRecommendation.get(projectPath);
  if (cached !== undefined) return cached;
  const loaded = loadPersistedMethodologyRecommendation(projectPath);
  if (loaded !== undefined) {
    perProjectLatestRecommendation.delete(projectPath);
    perProjectLatestRecommendation.set(projectPath, loaded);
    evictPerProjectOverCap();
  }
  return loaded;
}

/**
 * CR-1：磁盘读回 + 形态守卫（fingerprint 非空 string / generatedAt 有限 number / items
 * 非空且逐元素 {非空 name, 非空 reason}）——坏文件视同缺席（下一成功判定原子覆写），
 * 不抛不炸拉取面。
 */
export function loadPersistedMethodologyRecommendation(
  projectPath: string,
): ProjectMethodologyRecommendation | undefined {
  const filePath = methodologyRecommendationFilePath(projectPath);
  try {
    if (!existsSync(filePath)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (parsed === null || typeof parsed !== 'object') return undefined;
    const record = parsed as { fingerprint?: unknown; items?: unknown; generatedAt?: unknown };
    if (typeof record.fingerprint !== 'string' || record.fingerprint.length === 0) return undefined;
    if (typeof record.generatedAt !== 'number' || !Number.isFinite(record.generatedAt))
      return undefined;
    if (!Array.isArray(record.items) || record.items.length === 0) return undefined;
    const items: MethodologyRecommendationItem[] = [];
    for (const item of record.items) {
      if (item === null || typeof item !== 'object') return undefined;
      const { name, reason } = item as { name?: unknown; reason?: unknown };
      if (typeof name !== 'string' || name.trim().length === 0) return undefined;
      if (typeof reason !== 'string' || reason.trim().length === 0) return undefined;
      items.push({ name: name.trim(), reason });
    }
    return { fingerprint: record.fingerprint, items, generatedAt: record.generatedAt };
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'methodology judge: persisted recommendation unreadable → treated as absent',
    );
    return undefined;
  }
}

/**
 * CR-1：拉取侧后台补算策略（freshness miss 时由 runtime 拉取路径调用，不阻塞 IPC）。
 * ok 缓存命中 → 零 LLM 刷新 per-project 记账；TTL 内 failed 命中 → 保留 stale 不动
 * （CR-9 改向）；miss → generateJudgedRecommendation（inflight 去重 + 8s 预算内判）。
 */
export async function refreshMethodologyRecommendationForProject(
  input: MethodologyJudgeInput,
  candidateNames: readonly string[],
  call: JudgedRecommendationCall,
): Promise<MethodologyRecommendationItem[] | undefined> {
  if (call.signal?.aborted) return undefined;
  const cached = lookupJudgedRecommendation(input.fingerprint);
  if (cached?.kind === 'ok') {
    call.validateSource?.();
    recordPerProjectLatestRecommendation(call.projectPath, {
      fingerprint: input.fingerprint,
      items: cached.items,
      generatedAt: Date.now(),
    });
    return cached.items;
  }
  if (cached?.kind === 'failed') return undefined; // TTL 内失败——stale 继续服务
  return generateJudgedRecommendation(input, candidateNames, call);
}

/** 测试缝：清空模块级缓存（用例间隔离）。 */
export function __clearMethodologyRecommendationCachesForTest(): void {
  methodologyJudgeEngine.clearForTest();
  perProjectLatestRecommendation.clear();
}
