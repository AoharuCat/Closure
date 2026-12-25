import {
  ARC_STAGNATION_CHAPTERS,
  arcAuditResultSchema,
  arcBeatSchema,
  deriveArcSpan,
  detectArcStagnation,
  detectUnitClosure,
  detectVolumeClosure,
  readGrowthCurves,
  type ArcBeat,
  type ArcAuditResult,
  type AssetCard,
  type ChapterChainProjectInput,
  type PiNativeCompletedArcAuditLocator,
  type PiNativeOccurrenceContext,
  type RelationshipGraph,
  type SceneGraph,
} from '@closure/shared-contracts';
import { executeChainToolCall } from '../../gateway';
import { logger } from '../../logger';
import {
  buildArcAuditCharacterRadarPayload,
  buildArcAuditContextHelper,
} from '../../nodes/characterRadarPrewriteHelper';
import { extractJson } from '../../nodes/extract-json';
import { UNIFIED_RETRIEVAL_TOOL_IDS } from '@closure/shared-contracts';
import type { RunSnapshotSummary } from '../../contracts/run';
import type { ToolContext } from '../../types';
import { registry } from '../registry';

type ArcAuditKind = 'closure' | 'stagnation';
type ArcAuditStage = 'query' | 'dispatch' | 'record';
type ArcKind = 'volume' | 'line' | 'growth' | 'unit';

async function fetchArcBeatsViaTool(
  ctx: ToolContext,
  narrow?: { arcRef?: string },
): Promise<ArcBeat[] | undefined> {
  ctx.abort.throwIfAborted();
  const tool = registry.get('query_arc');
  if (!tool) return undefined;
  try {
    const result = await executeChainToolCall({
      tool,
      toolId: 'query_arc',
      params: narrow?.arcRef !== undefined ? { arcRef: narrow.arcRef } : {},
      ctx: {
        sessionId: ctx.sessionId,
        projectPath: ctx.projectPath,
        abort: ctx.abort,
        ...(ctx.nativeTurnReference ? { nativeTurnReference: ctx.nativeTurnReference } : {}),
        ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
      },
    });
    ctx.abort.throwIfAborted();
    const meta = result.metadata as { beats?: unknown } | undefined;
    if (!meta || !Array.isArray(meta.beats)) return undefined;
    return meta.beats.flatMap((b) => {
      const parsed = arcBeatSchema.safeParse(b);
      return parsed.success ? [parsed.data] : [];
    });
  } catch (err) {
    ctx.abort.throwIfAborted();
    logger.warn(
      { projectPath: ctx.projectPath, err: err instanceof Error ? err.message : String(err) },
      'fetchArcBeatsViaTool: query_arc failed → graceful undefined',
    );
    return undefined;
  }
}

const ARC_AUDIT_CONTENT_SCHEMA = arcAuditResultSchema.omit({
  arcRef: true,
  arcKind: true,
  span: true,
});

export function parseArcAuditOutput(
  content: string,
  derived: {
    arcRef: string;
    arcKind: ArcKind;
    span: { fromEpisodeIndex: number; toEpisodeIndex: number };
  },
): ArcAuditResult | null {
  let root: unknown;
  try {
    root = JSON.parse(extractJson(content));
  } catch {
    return null;
  }
  const parsed = ARC_AUDIT_CONTENT_SCHEMA.safeParse(root);
  if (!parsed.success) return null;
  return { ...parsed.data, arcRef: derived.arcRef, arcKind: derived.arcKind, span: derived.span };
}

function resolveCurrentEpisodeIndex(
  episodeOutlines: ChapterChainProjectInput['episode_outlines'],
  episodeId: string,
): number | undefined {
  if (!Array.isArray(episodeOutlines)) return undefined;
  const current = episodeOutlines.find((e) => e?.id === episodeId);
  return typeof current?.index === 'number' ? current.index : undefined;
}

async function dispatchArcAudit(args: {
  ctx: ToolContext;
  auditKind: ArcAuditKind;
  arcRef: string;
  arcKind: ArcKind;
  span: { fromEpisodeIndex: number; toEpisodeIndex: number };
  arcContext: string;
  requirement: string;
}): Promise<{
  result: ArcAuditResult;
  locator?: PiNativeCompletedArcAuditLocator;
} | null> {
  args.ctx.abort.throwIfAborted();
  const skillExecutor = args.ctx.skillExecutor;
  if (!skillExecutor?.runAgentWithExplicitSystem) return null;
  const vars: Record<string, string> = {
    arcContext: args.arcContext,
    priorSummaries: '（历史弧审缺少原生完成输入证明，不作为本次判定依据。）',
    requirement: `${args.requirement}（本次只返回待作者核实的诊断草稿；不得登记创作决策或声称来源资格已核实。）`,
  };
  try {
    const result = await skillExecutor.runAgentWithExplicitSystem(
      args.ctx.sessionId,
      'arc-audit-agent',
      vars,
      {
        abort: args.ctx.abort,
        ...(args.ctx.spawnDepth !== undefined ? { spawnDepth: args.ctx.spawnDepth } : {}),
        ...(args.ctx.emitChildEvent ? { emitChildEvent: args.ctx.emitChildEvent } : {}),
        allowedTools: [...UNIFIED_RETRIEVAL_TOOL_IDS, 'query_world_tables', 'card_schema_read'],
        arcAudit: {
          auditKind: args.auditKind,
          arcRef: args.arcRef,
          arcKind: args.arcKind,
          span: args.span,
        },
      },
    );
    args.ctx.abort.throwIfAborted();
    const parsed = parseArcAuditOutput(result.content, args);
    return parsed
      ? { result: parsed, ...(result.nativeArcLocator ? { locator: result.nativeArcLocator } : {}) }
      : null;
  } catch (err) {
    args.ctx.abort.throwIfAborted();
    logger.warn(
      {
        arcRef: args.arcRef,
        auditKind: args.auditKind,
        err: err instanceof Error ? err.message : String(err),
      },
      'write_chapter: arc-audit dispatch failed → graceful skip (surface text only)',
    );
    return null;
  }
}

interface ArcAuditRecording {
  recorded: boolean;
  qualified: boolean;
}

async function recordArcAuditViaTool(
  ctx: ToolContext,
  auditKind: ArcAuditKind,
  result: ArcAuditResult,
  locator?: PiNativeCompletedArcAuditLocator,
): Promise<ArcAuditRecording> {
  ctx.abort.throwIfAborted();
  const tool = registry.get('record_arc_audit');
  if (!tool) {
    logger.warn(
      { arcRef: result.arcRef },
      'write_chapter: record_arc_audit tool not registered → history not persisted',
    );
    return { recorded: false, qualified: false };
  }
  try {
    const params = { auditKind, result, ...(locator ? { nativeCompletedInput: locator } : {}) };
    const execute = (nativeOccurrence?: PiNativeOccurrenceContext) =>
      executeChainToolCall({
        tool,
        toolId: 'record_arc_audit',
        params,
        ctx: {
          sessionId: ctx.sessionId,
          projectPath: ctx.projectPath,
          abort: ctx.abort,
          ...(ctx.nativeTurnReference ? { nativeTurnReference: ctx.nativeTurnReference } : {}),
          ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
          ...(nativeOccurrence ? { nativeOccurrence } : {}),
        },
        grant: { workflowId: 'chapter-chain', stage: 'arc-audit' },
      });
    const res =
      locator && ctx.skillExecutor?.runChapterArcAuditAction
        ? await ctx.skillExecutor.runChapterArcAuditAction(ctx.sessionId, params, execute)
        : await execute();
    ctx.abort.throwIfAborted();
    const meta = res.metadata;
    return {
      recorded:
        meta?.ok === true &&
        meta.recorded === true &&
        meta.arcRef === result.arcRef &&
        meta.auditKind === auditKind,
      qualified:
        locator !== undefined &&
        meta?.qualified === true &&
        typeof meta.nativeArcPublication === 'object' &&
        meta.nativeArcPublication !== null &&
        'kind' in meta.nativeArcPublication &&
        meta.nativeArcPublication.kind === 'native-arc-audit',
    };
  } catch (err) {
    ctx.abort.throwIfAborted();
    logger.warn(
      { arcRef: result.arcRef, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: record_arc_audit failed → history not persisted',
    );
    return { recorded: false, qualified: false };
  }
}

function formatUnverifiedArcAuditFindings(result: ArcAuditResult): string[] {
  if (result.findings.length === 0)
    return ['  · 未核实输出未列出 findings；不能据此判定通读完成或没有问题。'];
  const lines = ['  · 以下为待作者核实的诊断草稿：'];
  for (const finding of result.findings) {
    lines.push(
      `    [未核实/${finding.route}/${finding.category}/${finding.verdict}] ${finding.entityLabel} — ${finding.explanation}`,
    );
    lines.push(
      `      "${finding.quote}"（${finding.location}）；建议参考：${finding.suggestedFix}`,
    );
  }
  return lines;
}

export function formatArcAuditCancelled(stage: ArcAuditStage | 'post-settle'): string[] {
  const label = {
    query: '节拍读取',
    dispatch: '模型派发',
    record: '历史留存',
    'post-settle': '可选弧处理',
  }[stage];
  return [
    '',
    `弧审核已取消（${label}）；本次既有章节结果与落盘回执保持不变。未完成的弧审不视为已审，也不用于当前反哺。` +
      (stage === 'record'
        ? '历史留存未获确认；取消前可能发生写入，请核对原始回执，结果未知时不要重放。'
        : ''),
  ];
}

function countRoutes(result: ArcAuditResult): string {
  const defectCount = result.findings.filter((f) => f.route === 'defect').length;
  const deviationCount = result.findings.filter((f) => f.route === 'deviation').length;
  const grayCount = result.findings.filter((f) => f.route === 'gray').length;
  return `findings ${result.findings.length}（defect ${defectCount}/deviation ${deviationCount}/gray ${grayCount}）`;
}

export async function runArcAuditPostSettle(args: {
  summary: RunSnapshotSummary;
  ctx: ToolContext;
  episodeId: string;
  episodeOutlines: ChapterChainProjectInput['episode_outlines'];
  sceneGraph: SceneGraph | undefined;
  outlinePhases: unknown;
  storyUnits?: unknown;
  assetCards?: ChapterChainProjectInput['asset_cards'];
  growthCurvesRaw?: unknown;
  relationshipGraph?: RelationshipGraph;
}): Promise<string[]> {
  const {
    summary,
    ctx,
    episodeId,
    episodeOutlines,
    sceneGraph,
    outlinePhases,
    storyUnits,
    assetCards,
    growthCurvesRaw,
    relationshipGraph,
  } = args;
  const lines: string[] = [];
  let stage: ArcAuditStage = 'query';

  const runSingleAudit = async (opts: {
    auditKind: ArcAuditKind;
    arcRef: string;
    arcKind: ArcKind;
    span: { fromEpisodeIndex: number; toEpisodeIndex: number };
    arcContext: string;
    requirement: string;
    onQualified: string;
    onUnverified: (result: ArcAuditResult, recording: ArcAuditRecording) => string;
    onFailed: string;
  }): Promise<void> => {
    stage = 'dispatch';
    const dispatched = await dispatchArcAudit({
      ctx,
      auditKind: opts.auditKind,
      arcRef: opts.arcRef,
      arcKind: opts.arcKind,
      span: opts.span,
      arcContext: opts.arcContext,
      requirement: opts.requirement,
    });
    ctx.abort.throwIfAborted();
    const result = dispatched?.result;
    if (!result) {
      lines.push('', opts.onFailed);
      return;
    }
    stage = 'record';
    const recording = await recordArcAuditViaTool(ctx, opts.auditKind, result, dispatched?.locator);
    ctx.abort.throwIfAborted();
    lines.push('', recording.qualified ? opts.onQualified : opts.onUnverified(result, recording));
    lines.push(...formatUnverifiedArcAuditFindings(result));
  };

  try {
    ctx.abort.throwIfAborted();
    const allBeats = await fetchArcBeatsViaTool(ctx);
    ctx.abort.throwIfAborted();
    if (allBeats === undefined) return lines;

    const closeBeat = detectVolumeClosure(summary.arcEmergenceBeats ?? [], episodeId);
    if (closeBeat) {
      stage = 'query';
      const arcBeats = await fetchArcBeatsViaTool(ctx, { arcRef: closeBeat.arcRef });
      ctx.abort.throwIfAborted();
      const span = deriveArcSpan(arcBeats ?? allBeats, closeBeat.arcRef);
      if (span === undefined) {
        logger.warn(
          { arcRef: closeBeat.arcRef, episodeId },
          'write_chapter: volume close beat detected but span unresolvable (query_arc window truncation?) → skip closure audit',
        );
        lines.push(
          '',
          `弧审核：本章声明卷弧「${closeBeat.arcRef}」闭合，但全量节拍区间不可解析（读窗截断？）——关口大审未执行，请检查 arc_registry。`,
        );
      } else {
        const characterPipelineRadar = buildArcAuditCharacterRadarPayload({
          assetCards: assetCards as AssetCard[] | undefined,
          growthCurves: readGrowthCurves(growthCurvesRaw),
          arcBeats: allBeats,
          relationshipGraph,
          episodeOutlines,
          currentOrdinal: span.toEpisodeIndex,
        });
        await runSingleAudit({
          auditKind: 'closure',
          arcRef: closeBeat.arcRef,
          arcKind: 'volume',
          span,
          arcContext: buildArcAuditContextHelper({
            arcRef: closeBeat.arcRef,
            arcKind: 'volume',
            span,
            episodeOutlines,
            sceneGraph,
            outlinePhases,
            ...(characterPipelineRadar ? { characterPipelineRadar } : {}),
          }),
          requirement:
            '卷弧闭合关口大审（audit_kind=closure）：通读该卷 span 全部正文（chapter_read 逐章，跨 turn 累积），' +
            '先立卷摘要 arcSummary（通读撰写非折叠章摘要，含支线段/成长弧状态/情绪与主题观察/遗留钩子），' +
            '后批判 findings 六维（volume-arc/arc-drift/foreshadow-payoff/theme-earning/character-arc/emotion-arc），' +
            '每条 route 三档分类（defect/deviation/gray）+ quote/location grounding 硬要求。',
          onQualified: `弧审核：卷弧「${closeBeat.arcRef}」的原生完成输入与完整物理来源已由主进程核验并发布（span #${span.fromEpisodeIndex}-#${span.toEpisodeIndex}）。findings 仍为作者诊断，不代表语义事实或写入授权。`,
          onUnverified: (result, recording) =>
            `弧审核：卷弧「${result.arcRef}」闭合关口审计输出已返回（来源资格未核实）——span #${span.fromEpisodeIndex}-#${span.toEpisodeIndex}，` +
            `${countRoutes(result)}${result.arcSummary ? '，卷摘要草稿已返回（未经来源资格核实）' : ''}` +
            `${recording.recorded ? '；已留存未核实历史' : '；历史留存未获确认'}` +
            `；缺少原生完成输入证明，不能据此宣称通读完成或用于当前反哺${result.degraded ? `；⚠ degraded：${result.degradationNote ?? ''}` : ''}。`,
          onFailed: `弧审核：卷弧「${closeBeat.arcRef}」闭合触发关口大审，但派发/解析失败——本次未审，下一卷闭合或手动重试（详见日志）。`,
        });
      }
    }

    const unitCloseBeat = detectUnitClosure(summary.arcEmergenceBeats ?? [], episodeId);
    if (unitCloseBeat && unitCloseBeat.arcRef !== closeBeat?.arcRef) {
      stage = 'query';
      const unitArcBeats = await fetchArcBeatsViaTool(ctx, { arcRef: unitCloseBeat.arcRef });
      ctx.abort.throwIfAborted();
      const unitSpan = deriveArcSpan(unitArcBeats ?? allBeats, unitCloseBeat.arcRef);
      if (unitSpan === undefined) {
        logger.warn(
          { arcRef: unitCloseBeat.arcRef, episodeId },
          'write_chapter: unit close beat detected but span unresolvable → skip unit closure audit',
        );
        lines.push(
          '',
          `弧审核：本章声明单元弧「${unitCloseBeat.arcRef}」闭合，但全量节拍区间不可解析——单元轻量闭合审未执行，请检查 arc_registry。`,
        );
      } else {
        await runSingleAudit({
          auditKind: 'closure',
          arcRef: unitCloseBeat.arcRef,
          arcKind: 'unit',
          span: unitSpan,
          arcContext: buildArcAuditContextHelper({
            arcRef: unitCloseBeat.arcRef,
            arcKind: 'unit',
            span: unitSpan,
            episodeOutlines,
            sceneGraph,
            outlinePhases,
            storyUnits,
          }),
          requirement:
            `单元弧轻量闭合专注审（audit_kind=closure，arcKind=unit）：仅通读该单元 span #${unitSpan.fromEpisodeIndex}-#${unitSpan.toEpisodeIndex} 内少数章正文` +
            '（严禁越界通读整卷或全书），聚焦核查六步脉络闭环（obstacle↔solution 伏笔铺垫）、情绪蓄压与高潮结算匹配' +
            '（尊重克制/惨胜基调，不强套廉价爽点模板）、收官钩子衔接与单元内支线/承诺状态；可省略全卷级大摘要，产出带 quote/location grounding 与 route 三档分类的 findings。',
          onQualified: `弧审核：单元弧「${unitCloseBeat.arcRef}」的原生完成输入与完整物理来源已由主进程核验并发布（span #${unitSpan.fromEpisodeIndex}-#${unitSpan.toEpisodeIndex}）。findings 仍为作者诊断，不代表语义事实或写入授权。`,
          onUnverified: (result, recording) =>
            `弧审核：单元弧「${result.arcRef}」轻量闭合专注审输出已返回（来源资格未核实）——span #${unitSpan.fromEpisodeIndex}-#${unitSpan.toEpisodeIndex}，` +
            `${countRoutes(result)}${recording.recorded ? '；已留存未核实历史' : '；历史留存未获确认'}` +
            `；缺少原生完成输入证明，不能据此宣称通读完成或用于当前反哺${result.degraded ? `；⚠ degraded：${result.degradationNote ?? ''}` : ''}。`,
          onFailed: `弧审核：单元弧「${unitCloseBeat.arcRef}」闭合触发轻量专注审，但派发/解析失败——本次未审（详见日志）。`,
        });
      }
    }

    const currentEpisodeIndex = resolveCurrentEpisodeIndex(episodeOutlines, episodeId);
    if (currentEpisodeIndex !== undefined) {
      const stagnant = detectArcStagnation(allBeats, currentEpisodeIndex);
      for (const s of stagnant) {
        ctx.abort.throwIfAborted();
        const cadenceOffset =
          (s.chaptersSinceLastBeat - (ARC_STAGNATION_CHAPTERS + 1)) % ARC_STAGNATION_CHAPTERS;
        if (cadenceOffset !== 0) {
          const nextGap = s.chaptersSinceLastBeat + ARC_STAGNATION_CHAPTERS - cadenceOffset;
          lines.push(
            '',
            `弧审核：停滞弧「${s.arcRef}」已连续 ${s.chaptersSinceLastBeat} 章无新节拍；按 ${ARC_STAGNATION_CHAPTERS} 章间隔安排诊断，本章尚未到期（下次为距末拍 ${nextGap} 章）。未据历史认定已审。`,
          );
          continue;
        }
        stage = 'query';
        const arcBeats = await fetchArcBeatsViaTool(ctx, { arcRef: s.arcRef });
        ctx.abort.throwIfAborted();
        const span =
          (arcBeats !== undefined ? deriveArcSpan(arcBeats, s.arcRef) : undefined) ?? s.span;
        await runSingleAudit({
          auditKind: 'stagnation',
          arcRef: s.arcRef,
          arcKind: s.arcKind,
          span,
          arcContext: buildArcAuditContextHelper({
            arcRef: s.arcRef,
            arcKind: s.arcKind,
            span,
            episodeOutlines,
            sceneGraph,
            outlinePhases,
            chaptersSinceLastBeat: s.chaptersSinceLastBeat,
          }),
          requirement:
            `停滞专注审（audit_kind=stagnation）：弧「${s.arcRef}」已连续 ${s.chaptersSinceLastBeat} 章无新节拍` +
            `（末拍 episode #${s.lastBeatEpisodeIndex}，当前 #${currentEpisodeIndex}）——通读其节拍区间正文，` +
            '判停滞是「故意的长线铺垫」还是「漂移/遗忘」（arc-drift 维为主，verdict=stalled）。只产 findings 不产 arcSummary。',
          onQualified: `弧审核：停滞弧「${s.arcRef}」的原生完成输入与完整物理来源已由主进程核验并发布；findings 仍为作者诊断，不代表语义事实或写入授权。`,
          onUnverified: (result, recording) =>
            `弧审核：停滞弧「${result.arcRef}」专注审输出已返回（来源资格未核实；${s.chaptersSinceLastBeat} 章无节拍，span #${span.fromEpisodeIndex}-#${span.toEpisodeIndex}，findings ${result.findings.length}${result.degraded ? '，degraded' : ''}）；${recording.recorded ? '已留存未核实历史' : '历史留存未获确认'}。缺少原生完成输入证明，不能据此宣称通读完成或用于当前反哺：`,
          onFailed: `弧审核：停滞弧「${s.arcRef}」专注审派发/解析失败——本次未审（详见日志）。`,
        });
      }
    }

    return lines;
  } catch (error) {
    if (!ctx.abort.aborted) throw error;
    return [...lines, ...formatArcAuditCancelled(stage)];
  }
}
