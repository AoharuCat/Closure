import { randomUUID } from 'node:crypto';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { archiveReadHash } from './research-archive-dependencies';
import { WRITING_MEMORY_INSTRUCTIONS } from './writing-memory';
import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  detectArcStagnation,
  selectScenesForEpisode,
  verificationVerdictSchema,
  type AppearanceGapStat,
  type ArcStagnationInfo,
  type GenerateFallbackEntry,
  type ResearchBrief,
  type ResearchBriefDeviation,
  type SceneGraph,
  type ThinkingControl,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import {
  injectNativeLoopRoleToolGuide,
  NativeAgentLoopUnavailableError,
  requireNativeAgentLoopSession,
  type CreateNativeAgentLoopSession,
} from './native-agent-loop';
import { isChainConsultationTool } from '../runtime/toolPolicy';
import {
  applyEscalateBelt,
  isNonBlockingContradictionCategory,
  runPhaseWithParse,
  type WriterVerifier,
  type WriterVerifyInput,
  type WriterVerificationOutcome,
} from './writer-node';
import { isBenignDeviationOnlyEscalation } from './writerNodeAuthorialHelper';
import { hasCompleteChapterBrief } from './writerTransientRetryHelper';
import { fetchExistingArcBeats, resolveEpisodeIndex } from './arc-emergence-node';
import { fetchAppearanceGapStatsViaTools } from './mention-query';
import { loadAgentPrompt } from '../prompt/agentPrompt';
import { renderTemplate } from '../prompt/template';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import { isAbortError, type GenerateFn } from './llm-node';
import { extractJson } from './extract-json';
import { registry } from '../tool/registry';
import { logger } from '../logger';
import type { SessionMessage, ToolDefinition } from '../types';

/** 核实子循环轮数上限（独立保险丝：常规 8 轮，完整任务卡进一步收紧至 6 轮）。 */
export const VERIFIER_MAX_ROUNDS = 8;
export const VERIFIER_COMPLETE_BRIEF_MAX_ROUNDS = 6;

/** 核实收束标记（核实员输出 verdict JSON 后另起一行单独写）。 */
const VERIFIER_STOP_MARKER = '<VERIFICATION_VERDICT_READY>';

/**
 * 资料员工具集 = 写手同款只读十四件（Story 8.7 S8 扩 catalog/get_entry/query_mentions；E9.6 W2 加
 * query_craft——核实 craft 出处回查；含认知图——核实「角色此刻知道什么」对照）。
 * **无档案写权限**（archive_issues 只报告不改卡）——classifyTool 全 'read' 测试钉死（AC-4）。
 */
// Keep the imported binding live: writer-node and native-chapter-operation
// participate in the same module cycle, so an eager copy can capture undefined.
export const VERIFIER_TOOL_IDS: readonly string[] = UNIFIED_RETRIEVAL_TOOL_IDS.filter(
  (id) => !isChainConsultationTool(id),
);

// ── 机械弹药包（纯代码，dispatch 前算好随请求递入）──

/**
 * 弹药包（纯代码产物；降级注记记哪路数据源不可得——弹药是建议依据，缺了不阻断核实）。
 *
 * `intervals` = `AppearanceGapStat[]`（Story 8.7 S9 起**双源**：出场账 mention 行优先——提及也算露面；
 * 无账/窗缺的 subject 退世界状态 patches 口径，逐条 `basis` 标注口径）。统计本体 = shared-contracts
 * `buildAppearanceGapStats` 单源纯函数（三暴露面共用：query_mentions gap_stats 视图 / 本弹药面 /
 * 4.4 completeness L1），本文件不重写口径。
 */
export interface VerifierAmmo {
  intervals: AppearanceGapStat[];
  stagnantArcs: ArcStagnationInfo[];
  /** 数据源不可得注记（出场账/世界状态/摘要窗未注册等；空 = 全源可得或确无数据）。 */
  degradedReasons: string[];
}

/** 出场间隔弹药条目上限（防长篇全实体倾倒胀弹药段；按间隔降序取前 N——最久未露面者最有建议价值）。 */
export const AMMO_INTERVAL_CAP = 12;

/** 只报「距本章开场 ≥ 此间隔」的实体（近期活跃者无建议价值，滤掉省弹药段篇幅）。 */
export const AMMO_INTERVAL_MIN_GAP = 1;

/**
 * 本章开场 storyTime 锚：本章场集（scene_graph 命中本章 episode 的场）的最小 storyTime。
 * 取 min 而非首场（interval 锚要「本章最早故事时刻」，首场序受数组序影响）。
 * scene_graph 缺 / 本章无场 / 场无 storyTime → undefined（间隔统计降级，弧停滞照常）。
 */
export function resolveAnchorStoryTime(
  sceneGraph: SceneGraph | undefined,
  episodeId: string | undefined,
): number | undefined {
  const scenes = selectScenesForEpisode(sceneGraph, episodeId);
  let min: number | undefined;
  for (const s of scenes) {
    if (typeof s.storyTime === 'number' && Number.isFinite(s.storyTime)) {
      if (min === undefined || s.storyTime < min) min = s.storyTime;
    }
  }
  return min;
}

/**
 * 弹药文本 shaping（纯函数）：把间隔统计 + 弧停滞信号整成核实员可读的紧凑段。
 * 措辞说人话（agent-tools 双规则）——报机械事实（多久没露面 + 口径），不替 LLM 下创作结论。
 */
export function buildAmmoText(ammo: VerifierAmmo): string {
  const lines: string[] = ['（以下为机械统计事实，仅供你组织叙事建议用；不影响四判定许可）'];
  if (ammo.intervals.length > 0) {
    lines.push(
      '出场间隔统计（出场账口径＝登场与被提及都算露面；标「世界状态口径」的条目＝出场账未覆盖到，只按最后一次状态变化计，轻度出场会被高估间隔）：',
    );
    for (const it of ammo.intervals) {
      const ep = it.lastEpisodeId !== undefined ? `，最后露面 ${it.lastEpisodeId}` : '';
      const basis = it.basis === 'patches' ? '（世界状态口径）' : '';
      lines.push(`- ${it.entryId}${ep}：距本章开场 storyTime 差 ${it.storyTimeGap}${basis}`);
    }
  } else {
    lines.push('出场间隔统计：无（近期各实体均有露面，或出场账/世界状态暂无记录）。');
  }
  if (ammo.stagnantArcs.length > 0) {
    lines.push('弧停滞信号（线弧/成长弧连续多章无新节拍，未闭合）：');
    for (const s of ammo.stagnantArcs) {
      lines.push(
        `- 弧 ${s.arcRef}（${s.arcKind === 'line' ? '线弧' : '成长弧'}）：已连续 ${s.chaptersSinceLastBeat} 章无新节拍（末拍 episode #${s.lastBeatEpisodeIndex}）`,
      );
    }
  } else {
    lines.push('弧停滞信号：无。');
  }
  if (ammo.degradedReasons.length > 0) {
    lines.push(`（部分统计不可得：${ammo.degradedReasons.join('；')}——相应建议可略）`);
  }
  return lines.join('\n');
}

/** Only the actual selector/interpretation inputs consumed below; other scenes
 * and outlines do not become a whole-project invalidation stamp. */
function archiveAmmoInputBasis(input: {
  episodeId?: unknown;
  sceneGraph?: unknown;
  episodeOutlines?: unknown;
  approvedDeviations?: unknown;
}) {
  const episodeId = typeof input.episodeId === 'string' ? input.episodeId : undefined;
  return {
    episodeId,
    anchor: resolveAnchorStoryTime(
      input.sceneGraph && typeof input.sceneGraph === 'object'
        ? (input.sceneGraph as SceneGraph)
        : undefined,
      episodeId,
    ),
    episodeIndex: resolveEpisodeIndex(input.episodeOutlines, episodeId ?? ''),
    approvedDeviations: input.approvedDeviations ?? [],
  };
}

/**
 * 默认弹药取数（builtin registry 工具路径，mirror fetchWorldPatchesViaTool / fetchExistingArcBeats 先例）。
 * 间隔统计走 mention-query 组合面（S9 双源单源腿：出场账 + 世界状态 + 章摘要窗 → buildAppearanceGapStats）；
 * 弧停滞照旧两路取数。各路独立 graceful：任一路缺只降该路 + 注记，不阻断核实主体。
 *
 * Story 8.7 S9 export：completeness-verify-node L1 计数信号复用同一组合面（fetchAppearanceGapStatsViaTools）；
 * 本函数导出供弹药双源测试直测（fetch seam 惯例，mirror fetchExistingArcBeats）。
 */
export async function fetchAmmoViaTools(
  projectPath: string,
  input: WriterVerifyInput,
): Promise<VerifierAmmo> {
  const native = currentNativeChapterOperation();
  const prepare = async (): Promise<VerifierAmmo> => {
    const degradedReasons: string[] = [];

    let intervals: AppearanceGapStat[] = [];
    const { anchor, episodeIndex } = archiveAmmoInputBasis(input);
    if (anchor === undefined) {
      degradedReasons.push('本章开场 storyTime 无法解析（scene_graph 缺或本章无场）');
    } else {
      const face = await fetchAppearanceGapStatsViaTools(projectPath, anchor, {
        cap: AMMO_INTERVAL_CAP,
        minGap: AMMO_INTERVAL_MIN_GAP,
      });
      intervals = face.stats;
      degradedReasons.push(...face.degradedReasons);
    }

    let stagnantArcs: ArcStagnationInfo[] = [];
    const beats = await fetchExistingArcBeats(projectPath);
    if (beats === undefined) {
      degradedReasons.push('弧节拍查询不可用');
    } else if (episodeIndex === undefined) {
      degradedReasons.push('本章 episodeIndex 无法解析（episode_outlines 缺或不含本章）');
    } else {
      stagnantArcs = detectArcStagnation(beats, episodeIndex);
    }

    const ammo = { intervals, stagnantArcs, degradedReasons };
    return ammo;
  };
  return native ? native.prepareResearchArchiveAmmo(input, prepare) : prepare();
}

// ── 产出映射（机械判定，纯函数——AC-3 测试锚点）──

/** verdict → 写手节点 outcome 三态映射（硬事实矛盾恒阻断；0 矛盾且仅良性扩写不误挂起）。 */
export function mapVerdictToOutcome(
  brief: ResearchBrief,
  verdict: VerificationVerdict,
  approvedDeviations?: readonly ResearchBriefDeviation[],
): WriterVerificationOutcome {
  if (
    verdict.contradictionCategory === 'fact_error' ||
    (verdict.escalate === true &&
      !isNonBlockingContradictionCategory(verdict.contradictionCategory) &&
      !isBenignDeviationOnlyEscalation(brief, verdict))
  ) {
    return { kind: 'escalate', verdict };
  }
  return applyEscalateBelt(
    brief,
    verdict.pass ? { kind: 'pass', verdict } : { kind: 'gaps', verdict },
    approvedDeviations,
  );
}

// ── 核实子循环工厂 ──

export interface ResearchVerifierDeps {
  /** LLM 生成 seam（mirror AgentLoopDeps.generate——节点注入 + mock 测试）。 */
  generate: GenerateFn;
  /** 工具解析 seam（缺省 builtin registry.get——测试注入 fake 绕开全局单例）。 */
  resolveTool?: (id: string) => ToolDefinition | undefined;
  modelRef?: { keyId: string; modelId: string };
  /**
   * S4b（task 08-25 design §1.2/§2）：档位思考策略——与 modelRef 成对（writer-selfcheck
   * assignment 整体，chapter-chain 装配处归一）。undefined = auto 零行为变化。
   */
  thinking?: ThinkingControl;
  /**
   * S4c（design §4.1「native conversation 补闸门」）：核实子循环 pre-gate 窗口——selfcheck
   * assignment 的模型 limits（装配处注入）。缺省 undefined → S4a 接收面回落 1M。
   */
  contextWindowTokens?: number;
  /** S4c：压缩红线百分比（chapter-chain 链装配时 readContextPolicy() 现读注入，全局一份）。 */
  redlinePercent?: number;
  signal?: AbortSignal;
  /**
   * 09-12 agy provider（design §3.1 装配点③）：核实子循环的逻辑会话键（chapter-chain
   * 装配 `chain:<childSessionId>:verify`——CR-21 与写手循环 `:writer` 分键）——进核实
   * 子循环 generate opts；'' 与 undefined 同义 = 缺席（单发冷路径，两态纪律）。
   */
  sessionKey?: string;
  /**
   * 09-12 子2 fallback chains（H2 透传面）：writer-selfcheck 档回退链（核实器随自查档
   * assignment——chapter-chain 装配处归一注入）。空链不占位。
   */
  fallbacks?: GenerateFallbackEntry[];
  /**
   * 09-12 usage-panel：任务档位/流程标签（chapter-chain 装配传 'writer-selfcheck'——
   * 核实子循环与写手自查同档）。undefined = 未标注。
   */
  taskType?: string;
  /**
   * 09-12 子2（design §7）：模型切换回调（chapter-chain 装配方注入，补 nodeId/role 转
   * ChainStreamEvent 'model-fallback' 事件）。缺省不传（网关 logger.warn 兜底）。
   */
  onFallback?: (event: {
    from: { keyId: string; modelId: string };
    to: { keyId: string; modelId: string };
    reason: string;
    attempt: number;
  }) => void;
  /**
   * 09-13 子2 W1（design §1 思考流）：核实子循环流回调——**reasoning-only**（verdict 是
   * JSON 产物，text 滤除不上行——mirror writer-node 通道政策「text 仅阶段二」）。chapter-chain
   * 装配注入（补 nodeId/role + phase='research' → workflow onNodeDelta）。缺省不开（零回归）。
   */
  onDelta?: (d: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) => void;
  /**
   * 09-13 子2 W4（design §3）：链内工具调用观测回调（mirror WriterNodeDeps.onToolCall——
   * 核实子循环的只读十四件工具调用上行，同节点位 draft-writer-agent）。chapter-chain 装配
   * 注入（补 nodeId 转 ChainStreamEvent 'chain-tool'）。缺省不开（零回归）。
   * CR 批 CR-11：payload 可携 `nodeId?`（下方 native conversation deps 注入归属节点位）。
   */
  onToolCall?: (d: {
    nodeId?: string;
    toolName: string;
    inputSummary: string;
    resultCount: number;
    status: 'ok' | 'error';
  }) => void;
  /**
   * MR-3 D3：native 会话工厂（Pi Durable Harness/Session native 车道——chapter-chain 装配
   * 注入）。每次核实调用创建独立 native child conversation；返回 undefined（未注入 / 所用
   */
  createNativeLoop?: CreateNativeAgentLoopSession;
  /** 项目路径（弹药取数工具调用 + 核实循环 ToolContext）。 */
  projectPath: string;
  /** 弹药取数 seam（缺省 builtin registry 工具路径——测试注入 fake 免真实 IPC）。 */
  fetchAmmo?: (input: WriterVerifyInput) => Promise<VerifierAmmo>;
  /** 核实轮数上限（缺省完整任务卡 6 轮 / 常规 8 轮；测试可注入收窄）。 */
  maxRounds?: number;
}

/** 核实指令（stablePrefix 已携任务卡/简报/弹药——此为核实任务本身的说人话指令）。 */
const VERIFIER_PROMPT = [
  '请对照上方任务卡核查写手的调查简报，判定他是否可以出发动笔：',
  '- 高效批量抽查：请在同一回合并行批量调用所需只读工具（如同时抽查 recall_story + inspect_plot + inspect_world + read_chapters），切勿逐个串行多轮慢查；任务卡完整时请聚焦关键事实与真正盲区，力争 2–4 轮内收束 verdict。',
  '- 任务卡点名的实体/场是否都有核查记录；关键事实的出处是否真实可查（可抽查）；从任务卡反向审视是否仍有缺漏。',
  '- 发现缺漏 → 填 gaps（缺什么 + 去哪查的线索，不要替写手查好塞内容）；设定卡疑似过时/矛盾 → archive_issues。',
  '- 矛盾四分法判别（严禁把创作张力或议会/任务卡范围内的局部细节扩写误杀为吃书阻断）：',
  '  1) 客观事实吃书（时间线/生死/地理/硬设定冲突）→ contradictionCategory="fact_error"，checklist.contradictions_zero=false 且 escalate=true（阻断上报）；',
  '  2) 结构性戏剧张力源（立场/利益/誓言冲突）→ contradictionCategory="dramatic_tension"，checklist.contradictions_zero=true 且 escalate=false（放行并保护张力）；',
  '  3) 主观认知差或言不由衷（角色受视角局限/欺骗/偏见）→ contradictionCategory="subjective_cognition"，checklist.contradictions_zero=true 且 escalate=false（放行并隔离视点）；',
  '  4) 刻意诗意留白与悬念 → contradictionCategory="poetic_ambiguity"，checklist.contradictions_zero=true 且 escalate=false（放行勿填死）；',
  '  5) 0 事实矛盾且仅属议会决议/有机升格/局部描写细化的 deviations → 保持 contradictions_zero=true 且 escalate=false，正常放行。',
  '- 有叙事建议（依据弹药统计）填 suggestions——建议不影响判定，别因建议没用上而压许可。',
  '按系统说明输出核实结果 JSON，输出完另起一行单独写 ' + VERIFIER_STOP_MARKER + '。',
].join('\n');

function verdictRetryPrompt(errorMessage: string): string {
  return [
    `你上次的核实结果无法解析为合法 verdict（错误：${errorMessage}）。`,
    '请对照系统说明检查字段名与格式（pass 必须与四判定一致：全过才 true；pass=false 时 gaps 不得为空），重新输出完整 JSON，末尾另起一行单独写 ' +
      VERIFIER_STOP_MARKER +
      '。',
  ].join('\n');
}

/** verdict parse（verificationVerdictSchema——pass↔checklist / pass↔gaps 一致性 refine 在 schema 边界钉死）。 */
function tryParseVerdict(content: string): VerificationVerdict {
  return verificationVerdictSchema.parse(JSON.parse(extractJson(content)));
}

/**
 * 构造资料（核实）员：WriterVerifier seam 的真实现（writer-node deps.verifier 注入；缺省 no-op 由
 * writer-node 自带）。独立上下文子循环——system = retrieval-agent.yaml（agent id 保留不改，design D4，
 * 语义转岗由 prompt 重写承载）；stablePrefix = 任务卡 + 调查简报 + 机械弹药包（yaml user 段三 var）；
 * 工具 = 写手同款只读十四件（同引用自动跟随）；轮数上限独立保险丝（VERIFIER_MAX_ROUNDS）。
 */
export function createResearchVerifier(deps: ResearchVerifierDeps): WriterVerifier {
  const resolveTool = deps.resolveTool ?? ((id: string) => registry.get(id));
  const fetchAmmo =
    deps.fetchAmmo ?? ((input: WriterVerifyInput) => fetchAmmoViaTools(deps.projectPath, input));
  const resolveBudget = (input: WriterVerifyInput): number =>
    deps.maxRounds ??
    (hasCompleteChapterBrief(input.chapterBrief)
      ? VERIFIER_COMPLETE_BRIEF_MAX_ROUNDS
      : VERIFIER_MAX_ROUNDS);

  const prepareInputs = async (
    input: WriterVerifyInput,
    beforeAmmo?: Parameters<NonNullable<WriterVerifier['prepareArchiveReuse']>>[1],
  ) => {
    const { system, userTemplate } = await loadAgentPrompt('retrieval-agent');
    const tools = VERIFIER_TOOL_IDS.map(resolveTool).filter(
      (tool): tool is ToolDefinition => tool !== undefined,
    );
    const missing = VERIFIER_TOOL_IDS.filter((id) => !tools.some((tool) => tool.id === id));
    if (missing.length) return { missing };
    const effectiveSystem = injectNativeLoopRoleToolGuide({
      lane: 'verify',
      systemPrompt: system,
      tools,
    });
    await beforeAmmo?.({ systemPrompt: effectiveSystem, tools });
    if (deps.fetchAmmo) currentNativeChapterOperation()?.recordUnqualifiedResearchArchiveInput();
    const ammo = await fetchAmmo(input);
    const stablePrefix: SessionMessage[] = [
      {
        id: randomUUID(),
        role: 'user',
        content: renderTemplate(userTemplate, {
          chapterTask: formatCompactPromptKv(input.chapterBrief ?? {}),
          researchBrief: formatCompactPromptKv(input.brief),
          ammo: `${buildAmmoText(ammo)}\n\n${WRITING_MEMORY_INSTRUCTIONS}`,
        }),
        createdAt: Date.now(),
      },
    ];
    if (!deps.fetchAmmo)
      currentNativeChapterOperation()?.bindResearchArchivePreparedPrefix(ammo, stablePrefix);
    return { system: effectiveSystem, tools, ammo, stablePrefix };
  };
  const verify: WriterVerifier = async (input) => {
    const finish = async (
      outcome: WriterVerificationOutcome,
    ): Promise<WriterVerificationOutcome> => {
      await currentNativeChapterOperation()?.completeResearchArchiveVerification(outcome);
      return outcome;
    };
    try {
      const prepared = await prepareInputs(input);
      const missing = prepared.missing ?? [];

      // 工具环境预检（mirror writer-node 边界②）：部分 miss = 接线缺陷（响亮，不静默残缺开跑）；
      // 全 miss = 工具环境不可用 → graceful pass（核实增强缺失，写作照常；R2-盲3 degraded 标记）。
      if (missing.length === VERIFIER_TOOL_IDS.length) {
        logger.error('research-verifier: tools unavailable → fail-closed (拒绝无工具假 pass)');
        return finish({
          kind: 'failed',
          reason: 'verifier_tools_unavailable',
          message: 'research-verifier 只读工具环境不可用，拒绝放行写正文',
        });
      }
      if (missing.length > 0) {
        logger.error(
          { missing },
          'research-verifier: partial tool wiring → fail-closed (拒绝残缺工具集放行)',
        );
        return finish({
          kind: 'failed',
          reason: 'verifier_tools_partial',
          message: `research-verifier 只读工具接线缺失：${missing.join(', ')}`,
        });
      }

      if (!prepared.stablePrefix) throw new Error('research-verifier: preparation unavailable');
      const { system, tools, stablePrefix } = prepared;

      const nativeLoopSession = await requireNativeAgentLoopSession(deps.createNativeLoop, {
        lane: 'verify',
        modelRefs: [deps.modelRef],
        signal: deps.signal,
      });
      // Verification JSON is not a prose stream.
      const nativeOnDelta = deps.onDelta
        ? (d: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) => {
            if (d.channel !== 'reasoning') return;
            deps.onDelta!(d);
          }
        : undefined;
      const result = await runPhaseWithParse({
        buildLoop: (budget) =>
          nativeLoopSession.loop({
            role: 'writer-selfcheck',
            stopMarker: VERIFIER_STOP_MARKER,
            systemPrompt: system,
            tools,
            stablePrefix,
            modelRef: deps.modelRef,
            thinking: deps.thinking,
            fallbacks: deps.fallbacks,
            onDelta: nativeOnDelta,
            onFallback: deps.onFallback,
            onToolCall: (event) => {
              currentNativeChapterOperation()?.observeResearchArchiveTool(
                event.toolName,
                event.args,
              );
              const { args: _toolArgs, ...publicEvent } = event;
              deps.onToolCall?.(publicEvent);
            },
            budget,
          }),
        firstPrompt: VERIFIER_PROMPT,
        retryPrompt: verdictRetryPrompt,
        budget: resolveBudget(input),
        parse: tryParseVerdict,
        archivePhase: { purpose: 'verification', kind: 'initial' },
      });
      currentNativeChapterOperation()?.recordResearchArchiveMessages(result.messages);
      if (!result.ok) {
        logger.error(
          { kind: result.kind, lastError: result.lastError },
          'research-verifier: verification loop failed → fail-closed',
        );
        return finish({
          kind: 'failed',
          reason:
            result.kind === 'consecutive_errors'
              ? 'verifier_consecutive_errors'
              : 'verifier_parse_failed',
          message: result.lastError
            ? `research-verifier 核实失败（${result.kind}：${result.lastError}）`
            : `research-verifier 核实失败（${result.kind}）`,
        });
      }
      const outcome = mapVerdictToOutcome(input.brief, result.value, input.approvedDeviations);
      return finish(
        outcome.kind === 'pass' && prepared.ammo.degradedReasons.length
          ? { ...outcome, degraded: true }
          : outcome,
      );
    } catch (err) {
      if (isAbortError(err) || err instanceof NativeAgentLoopUnavailableError) throw err; // 取消语义：传播（writer-node 重抛给 chainRunner）。
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err: message }, 'research-verifier: unexpected error → fail-closed');
      return finish({
        kind: 'failed',
        reason: 'verifier_error',
        message: `research-verifier 核实异常中断：${message}`,
      });
    }
  };
  if (!deps.fetchAmmo)
    verify.prepareArchiveReuse = async (input, beforeAmmo, retainedInput) => {
      if (
        !retainedInput ||
        typeof retainedInput !== 'object' ||
        Array.isArray(retainedInput) ||
        archiveReadHash(archiveAmmoInputBasis(retainedInput)) !==
          archiveReadHash(archiveAmmoInputBasis(input))
      )
        throw new Error('research-archive-prepared-input-changed');
      const prepared = await prepareInputs(input, beforeAmmo);
      if (!prepared.stablePrefix || prepared.ammo.degradedReasons.length)
        throw new Error('research-archive-default-ammo-incomplete');
      const userContent = `${prepared.stablePrefix.map((m) => m.content).join('\n\n')}\n\n${VERIFIER_PROMPT}`;
      return {
        systemPrompt: prepared.system,
        tools: prepared.tools,
        userContent,
        preparedResult: prepared.ammo,
        reconstructPrompt: (record, previous) => {
          if (record.attempt?.purpose !== 'verification' || record.attempt.kind !== 'initial')
            throw new Error('research-archive-phase-unavailable');
          if (record.attempt.parseAttempt === 1) return userContent;
          if (
            previous?.purpose !== 'verification' ||
            previous.answerText === undefined ||
            previous.attempt?.parseAttempt !== 1
          )
            throw new Error('research-archive-retry-answer-unavailable');
          try {
            tryParseVerdict(previous.answerText);
          } catch (error) {
            return verdictRetryPrompt(error instanceof Error ? error.message : String(error));
          }
          throw new Error('research-archive-retry-answer-was-valid');
        },
      };
    };
  return verify;
}
