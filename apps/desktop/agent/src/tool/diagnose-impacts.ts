import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { z } from 'zod';
import {
  buildWorldStateSnapshot,
  fieldMetadataSchema,
  rippleDocumentWitness,
  narrowReadContext,
  computeAffectedFields,
  creativeFieldKeys,
  sceneGraphSchema,
  type CreativeFieldKey,
  type RippleImpactFinding,
  type RippleImpactResult,
  type SceneGraph,
  type WorldStateSnapshot,
  sameSourceRevision,
  type SourceRef,
} from '@closure/shared-contracts';
import {
  formatImpactTypeVocab,
  parseRippleImpacts,
  rippleSourceReadSchema,
  rippleSourceSelectorSchema,
} from '@closure/shared-contracts/agent-tools';
import { defineTool } from './define';
import { logger } from '../logger';
import type { SkillExecutorRef } from '../types';
import type { ToolContext } from '../types';
import { fetchWorldPatchesViaTool } from '../nodes/world-state-query';
import { registry } from './registry';
import { executeChainToolCall } from '../gateway';
import { formatCompactPromptKv } from '../utils/compactPromptKv';

const BOM_CHAR_CODE = 0xfeff;

// ── stale 字段描述（L2 changeDiff var 用，帮 LLM 理解各字段代表什么数据）──
const FIELD_DESCRIPTIONS: Record<string, string> = {
  creative_brief: '创作概要（题材/主题/基调/结构 pattern/禁忌/约束）',
  world_setting: '世界设定（前提/时代/世界宪法/基调规则/开放问题）',
  outline: '大纲（主线/核心冲突/重大转折点/结局方向）',
  episode_outlines: '集纲（分集大纲/伏笔登记/分弧结构）',
  growth_curve: '角色成长弧（伤口/欲望/需要/转折点/终点状态）',
  pacing_curve: '节奏曲线（张弛节奏设计）',
  emotion_curve: '情绪目标弧（per-scene 目标情绪/情绪动态/VAD）',
  asset_cards: '设定卡片（角色/地点/道具/组织/规则/视觉母题/传说/金手指）',
  relationship_graph: '关系图（角色间关系节点+边/关系类型/可见性）',
  promise_registry: 'Promise 登记簿（伏笔 plant/payoff/承诺/兑现态）',
  info_release_map: '信息释放图（透露/隐瞒策略/信息操控指令）',
  scene_graph: '场景图（场节点/边/线/结构角色/时间戳）',
};

// Coarse recovery budget; omissions remain explicit diagnostic gaps.
const MAX_DIAGNOSTIC_SCENES = 128;

/** 单候选场诊断报告（喂 L2 prompt 的 candidateScenes var 元素）。 */
interface CandidateSceneReport {
  sceneId: string;
  episodeId?: string;
  storyTime: number;
  storyTimeLabel?: string;
  role?: string;
  outcomeType?: string;
  pacingRole?: string;
  lineTags: string[];
  assetRefs: string[];
  /** 截至本场 storyTime 的 world state 累积状态（JSON 串）；无数据 = '无'。 */
  worldStateSummary: string;
  /** true = 该场无 world state events（snapshot 空），L2 应产 no-events finding。 */
  degraded: boolean;
}

/** 单候选线诊断报告（喂 L2 prompt）。 */
interface CandidateLineReport {
  lineId: string;
  name?: string;
  topology_role?: string;
  thread_ref?: string;
  mice_type?: string;
}

/** L1 候选缩小 + world-state 取数结果。 */
interface L1CandidateResult {
  scope: {
    kind: 'coarse' | 'reverse-reference';
    reason: string;
    totalScenes: number;
    omittedScenes: number;
    sourceField?: string;
    sourceVersion?: number;
    changedCardIds?: string[];
    changedSceneIds?: string[];
    changedLineIds?: string[];
    sourceChange?: SourceRef;
    sourceBefore?: SourceRef | null;
    sourceCapture?: DiagnosticSource['impact'];
    dependencyCoverage?: 'partial';
    scannedScenes?: number;
    scannedLines?: number;
    scannedEdges?: number;
    referenceWork?: number;
    traversedEdges?: number;
    visitedScenes?: number;
    candidateScenes?: number;
    candidateLines?: number;
    omittedLines?: number;
  };
  scenes: CandidateSceneReport[];
  lines: CandidateLineReport[];
  /** true = 缩小到子集（仅 narrowable stale）；false = 全图候选（含非 narrowable stale）。 */
  narrowed: boolean;
  /** true = 项目无 world state events（fetchWorldPatchesViaTool 返空/undefined）。 */
  noWorldState: boolean;
  /** true = 项目有旧章正文但无 world state（backfill 需求信号，2.4）。 */
  backfillNeeded: boolean;
}

// project.yaml 读取（mirror write-chapter.ts loadChainProjectInput）

/** diagnose_impacts 需的 project.yaml 子集。 */
interface DiagnoseProjectInput {
  document: Record<string, unknown>;
  fieldMetadata: Record<string, { stale?: unknown } | undefined>;
  sceneGraph: SceneGraph | undefined;
  /** novel.chapters（判断是否有旧章正文，backfill precheck 用）。 */
  hasChapters: boolean;
}

/**
 * 读 project.yaml 并解析为 diagnose_impacts 所需字段（agent 直读，mirror write_chapter）。
 *
 * 防御（mirror write-chapter.ts loadChainProjectInput）：BOM-strip + malformed yaml → null。
 * scene_graph safeParse 降级 undefined（graceful，非崩）。
 */
async function loadDiagnoseProjectInput(projectPath: string): Promise<DiagnoseProjectInput | null> {
  const filePath = path.join(projectPath, 'project.yaml');
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'diagnose_impacts: project.yaml unreadable',
    );
    return null;
  }

  const bomStripped = raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = yaml.parse(bomStripped);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'diagnose_impacts: project.yaml malformed yaml',
    );
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const obj = parsed as Record<string, unknown>;

  // field_metadata：读 stale 标记（候选源）。非 object → 空 map。
  const fmRaw = obj.field_metadata;
  const fieldMetadata: Record<string, { stale?: unknown } | undefined> =
    fmRaw && typeof fmRaw === 'object' && !Array.isArray(fmRaw)
      ? (fmRaw as Record<string, Record<string, unknown>>)
      : {};

  // scene_graph：safeParse 降级 undefined（mirror write_chapter 透传 assemble 内 safeParse 哲学，
  // 但本 tool 无 assemble——直接 safeParse 拿 typed SceneGraph 供 reverse-ref 用）。
  let sceneGraph: SceneGraph | undefined;
  if (obj.scene_graph && typeof obj.scene_graph === 'object') {
    const sgResult = sceneGraphSchema.safeParse(obj.scene_graph);
    if (sgResult.success) {
      sceneGraph = sgResult.data;
    } else {
      logger.warn(
        { err: sgResult.error.message, projectPath },
        'diagnose_impacts: scene_graph safeParse failed → treat as empty graph',
      );
    }
  }

  // novel.chapters：backfill precheck（2.4）——判断是否有旧章正文。
  let hasChapters = false;
  if (obj.novel && typeof obj.novel === 'object' && !Array.isArray(obj.novel)) {
    const novel = obj.novel as { chapters?: unknown };
    if (Array.isArray(novel.chapters) && novel.chapters.length > 0) {
      hasChapters = true;
    }
  }

  return { document: obj, fieldMetadata, sceneGraph, hasChapters };
}

/**
 * 读 stale 字段（mirror listStaleFieldsHandler 逻辑，field_metadata[*].stale===true）。
 *
 * 纯代码磁盘查询（ADR-3）。按 creativeFieldKeys enum 序保序（非 Object.entries 依赖 yaml 写入序）。
 */
function findStaleFields(
  fieldMetadata: Record<string, { stale?: unknown } | undefined>,
): CreativeFieldKey[] {
  return creativeFieldKeys.filter((key) => fieldMetadata[key]?.stale === true);
}

function findDiagnosticFields(
  fieldMetadata: DiagnoseProjectInput['fieldMetadata'],
): CreativeFieldKey[] {
  return creativeFieldKeys.filter((key) => {
    if (fieldMetadata[key]?.stale === true) return true;
    const parsed = key === 'scene_graph' && fieldMetadataSchema.safeParse(fieldMetadata[key]);
    return parsed && parsed.success && parsed.data.diagnosticBasis?.sourceField === key;
  });
}

/** One bounded index pass, then a visited-set walk of the existing directed scene edges.
 * References select author-plan candidates only; they prove neither story truth nor read authority. */
function reverseCandidates(
  graph: SceneGraph,
  basis: {
    sourceField: string;
    changedCardIds: string[];
    changedSceneIds?: string[];
    changedLineIds?: string[];
  },
  scope: L1CandidateResult['scope'],
): { sceneIds: Set<string>; lineIds: Set<string> } | undefined {
  if (graph.nodes.length > 4096 || graph.lines.length > 4096 || graph.edges.length > 8192) {
    scope.reason = 'reverse-reference-graph-budget';
    return;
  }
  const nodes = new Set<string>(),
    lines = new Set<string>(),
    edges = new Set<string>();
  const scenesByCard = new Map<string, Set<string>>(),
    scenesByLine = new Map<string, Set<string>>();
  const linesByCard = new Map<string, Set<string>>(),
    outgoing = new Map<string, string[]>();
  const nodeLines = new Map<string, string[]>();
  let work = 0;
  Object.assign(scope, {
    scannedScenes: 0,
    scannedLines: 0,
    scannedEdges: 0,
    referenceWork: 0,
    traversedEdges: 0,
    visitedScenes: 0,
  });
  const spend = () => {
    if (work >= 32768) return false;
    scope.referenceWork = ++work;
    return true;
  };
  const add = (index: Map<string, Set<string>>, key: string, value: string) => {
    const refs = index.get(key) ?? new Set<string>();
    refs.add(value);
    index.set(key, refs);
  };
  const unavailable = (reason: string) => {
    scope.reason = reason;
    return undefined;
  };
  for (const line of graph.lines) {
    if (!spend()) return unavailable('reverse-reference-work-budget');
    scope.scannedLines!++;
    if (lines.has(line.id)) return unavailable('reverse-reference-duplicate-id');
    lines.add(line.id);
    if (line.thread_ref) add(linesByCard, line.thread_ref, line.id);
  }
  for (const node of graph.nodes) {
    if (!spend()) return unavailable('reverse-reference-work-budget');
    scope.scannedScenes!++;
    if (nodes.has(node.id)) return unavailable('reverse-reference-duplicate-id');
    nodes.add(node.id);
    nodeLines.set(node.id, node.lineTags);
    if (basis.changedCardIds.length > 0 && node.assetRefs === undefined)
      return unavailable('reverse-reference-scene-refs-unavailable');
    for (const cardId of node.assetRefs ?? []) {
      if (!spend()) return unavailable('reverse-reference-work-budget');
      add(scenesByCard, cardId, node.id);
    }
    for (const lineId of node.lineTags) {
      if (!spend()) return unavailable('reverse-reference-work-budget');
      if (!lines.has(lineId)) return unavailable('reverse-reference-line-unavailable');
      add(scenesByLine, lineId, node.id);
    }
  }
  for (const edge of graph.edges) {
    if (!spend()) return unavailable('reverse-reference-work-budget');
    scope.scannedEdges!++;
    if (edges.has(edge.id)) return unavailable('reverse-reference-duplicate-id');
    edges.add(edge.id);
    if (!nodes.has(edge.from) || !nodes.has(edge.to))
      return unavailable('reverse-reference-scene-unavailable');
    const refs = outgoing.get(edge.from) ?? [];
    refs.push(edge.to);
    outgoing.set(edge.from, refs);
  }
  const sceneIds = new Set(basis.changedSceneIds ?? []),
    lineIds = new Set(basis.changedLineIds ?? []);
  for (const cardId of basis.changedCardIds) {
    for (const sceneId of scenesByCard.get(cardId) ?? []) {
      if (!spend()) return unavailable('reverse-reference-work-budget');
      sceneIds.add(sceneId);
    }
    for (const lineId of linesByCard.get(cardId) ?? []) {
      if (!spend()) return unavailable('reverse-reference-work-budget');
      lineIds.add(lineId);
    }
  }
  for (const lineId of lineIds) {
    if (!lines.has(lineId)) return unavailable('reverse-reference-removed-line');
    for (const sceneId of scenesByLine.get(lineId) ?? []) {
      if (!spend()) return unavailable('reverse-reference-work-budget');
      sceneIds.add(sceneId);
    }
  }
  if ([...sceneIds].some((id) => !nodes.has(id)))
    return unavailable('reverse-reference-removed-scene');
  // A scene's directed dependencies propagate only for a captured scene-source edit.
  // Card/relationship navigation keeps the existing explicit scene/line reference contract.
  if (basis.sourceField === 'scene_graph' || basis.sourceField === 'world-generation') {
    const queue = [...sceneIds];
    scope.visitedScenes = sceneIds.size;
    for (let cursor = 0; cursor < queue.length; cursor++) {
      for (const target of outgoing.get(queue[cursor]) ?? []) {
        if (!spend()) return unavailable('reverse-reference-work-budget');
        scope.traversedEdges!++;
        if (!sceneIds.has(target)) {
          sceneIds.add(target);
          queue.push(target);
          scope.visitedScenes = sceneIds.size;
        }
      }
    }
  }
  scope.visitedScenes = sceneIds.size;
  for (const sceneId of sceneIds)
    for (const id of nodeLines.get(sceneId) ?? []) {
      if (!spend()) return unavailable('reverse-reference-work-budget');
      lineIds.add(id);
    }
  return { sceneIds, lineIds };
}

/** Resolve the actual host child/turn, preserving its inherited parent scope. */
async function requalifyDiagnosticContext(ctx: ToolContext): Promise<void> {
  ctx.abort.throwIfAborted();
  if (!ctx.readContext || !ctx.nativeTurnReference)
    throw new Error('read-context-ripple-scope-unavailable');
  if (!ctx.skillExecutor?.resolveNativeReadContext)
    throw new Error('read-context-ripple-native-qualification-unavailable');
  const current = await ctx.skillExecutor.resolveNativeReadContext(
    ctx.sessionId,
    ctx.nativeTurnReference,
    ctx.readContext.target.episodeId,
  );
  ctx.abort.throwIfAborted();
  if (
    current?.status !== 'qualified' ||
    current.context.contextSha256 !== ctx.readContext.contextSha256 ||
    !narrowReadContext(ctx.readContext, current.context).ok ||
    !narrowReadContext(current.context, ctx.readContext).ok
  )
    throw new Error('read-context-ripple-native-scope-changed');
}

/** Last delivery check is synchronous, after the final native authority await. */
function assertDiagnosticDocumentCurrent(projectPath: string, input: DiagnoseProjectInput): void {
  const raw = readFileSync(path.join(projectPath, 'project.yaml'), 'utf8');
  const current = yaml.parse(raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw);
  if (
    !current ||
    typeof current !== 'object' ||
    Array.isArray(current) ||
    rippleDocumentWitness(current as Record<string, unknown>) !==
      rippleDocumentWitness(input.document)
  )
    throw new Error('diagnostic-source-changed');
}

type DiagnosticSource = z.infer<typeof rippleSourceReadSchema>;
async function readDiagnosticSource(
  ctx: ToolContext,
  source: SourceRef,
): Promise<DiagnosticSource> {
  const tool = registry.get('query_world_slice');
  if (!tool) throw new Error('ripple-source-reader-unavailable');
  const result = await executeChainToolCall({
    tool,
    toolId: 'query_world_slice',
    params: { sourceChange: source },
    ctx,
  });
  ctx.abort.throwIfAborted();
  if (result.metadata?.ok !== true)
    throw new Error(
      `ripple-source-read-unavailable:${String(result.metadata?.reason ?? 'missing-result')}`,
    );
  const read = rippleSourceReadSchema.parse(result.metadata.sourceChange);
  if (!sameSourceRevision(source, read.source))
    throw new Error('ripple-source-reader-selection-mismatch');
  return read;
}

async function requalifyDiagnosticDelivery(
  ctx: ToolContext,
  input: DiagnoseProjectInput,
  source?: DiagnosticSource,
) {
  await requalifyDiagnosticContext(ctx);
  if (
    source &&
    JSON.stringify(await readDiagnosticSource(ctx, source.source)) !== JSON.stringify(source)
  )
    throw new Error('ripple-source-transition-changed');
  assertDiagnosticDocumentCurrent(ctx.projectPath, input);
}

/** Bounded coarse candidates; exact changed-source identities are unavailable. */
async function buildCandidateReport(
  input: DiagnoseProjectInput,
  projectPath: string,
  ctx: ToolContext,
  source?: DiagnosticSource,
): Promise<L1CandidateResult> {
  const { sceneGraph, hasChapters } = input;

  if (!ctx.abort || !ctx.readContext || !ctx.nativeTurnReference)
    throw new Error('read-context-ripple-scope-unavailable');
  ctx.abort.throwIfAborted();
  // The authored graph has no source-qualified historical/character projection.
  // Never substitute the full plan for an unavailable narrower projection.
  if (
    ctx.readContext.h.kind !== 'whole-book-author-plan' ||
    ctx.readContext.pov.kind !== 'author' ||
    path.resolve(ctx.readContext.projectPath) !== path.resolve(projectPath) ||
    ctx.readContext.workId !== (input.document.meta as { id?: unknown } | undefined)?.id
  ) {
    throw new Error('read-context-ripple-plan-projection-unavailable');
  }
  let narrowed = false;
  const scope: L1CandidateResult['scope'] = {
    kind: 'coarse',
    reason: 'changed-source-identities-unavailable',
    totalScenes: sceneGraph?.nodes.length ?? 0,
    omittedScenes: Math.max(0, (sceneGraph?.nodes.length ?? 0) - MAX_DIAGNOSTIC_SCENES),
  };
  if (source)
    Object.assign(scope, {
      reason: source.reason,
      sourceChange: source.source,
      sourceBefore: source.impact?.before,
      sourceCapture: source.impact,
    });
  if (!sceneGraph) {
    scope.reason = 'diagnostic-scene-graph-unavailable';
    return { scope, scenes: [], lines: [], narrowed, noWorldState: false, backfillNeeded: false };
  }

  const diagnosticFields = findDiagnosticFields(input.fieldMetadata);
  const parsedMetadata = diagnosticFields.map((field) =>
    fieldMetadataSchema.safeParse(input.fieldMetadata[field]),
  );
  const bases = parsedMetadata.map((meta) =>
    meta.success ? meta.data.diagnosticBasis : undefined,
  );
  const fieldBasis = bases[0];
  const basis = source
    ? source.impact && {
        sourceField: 'world-generation' as const,
        changedCardIds: source.impact.changedCardIds,
        changedSceneIds: source.impact.changedSceneIds,
        changedLineIds: [] as string[],
        sourceVersion: undefined,
        coarse: source.impact.coverage !== 'explicit',
      }
    : fieldBasis;
  const sourceMeta = fieldMetadataSchema.safeParse(
    fieldBasis && input.fieldMetadata[fieldBasis.sourceField],
  );
  const witness = rippleDocumentWitness(input.document);
  const tracked =
    basis &&
    !basis.coarse &&
    (source
      ? true
      : sourceMeta.success &&
        !sourceMeta.data.stale &&
        sourceMeta.data.version === fieldBasis?.sourceVersion &&
        bases.every(
          (item) =>
            item &&
            item.documentWitness === witness &&
            JSON.stringify(item) === JSON.stringify(fieldBasis),
        ) &&
        diagnosticFields.every(
          (field) =>
            fieldBasis &&
            (computeAffectedFields(fieldBasis.sourceField).includes(field) ||
              (field === 'scene_graph' && fieldBasis.sourceField === field)),
        ));
  let selectedNodes = sceneGraph.nodes.slice(0, MAX_DIAGNOSTIC_SCENES);
  const candidateLineIds = new Set<string>();
  if (tracked) {
    const reverse = reverseCandidates(sceneGraph, basis, scope);
    const referenced = reverse && sceneGraph.nodes.filter((node) => reverse.sceneIds.has(node.id));
    // Full-graph enumeration is never presented as a precise narrowed result.
    if (
      reverse &&
      referenced &&
      (referenced.length < sceneGraph.nodes.length || (source && referenced.length === 0))
    ) {
      narrowed = true;
      selectedNodes = referenced.slice(0, MAX_DIAGNOSTIC_SCENES);
      for (const id of reverse.lineIds) candidateLineIds.add(id);
      Object.assign(scope, {
        kind: 'reverse-reference',
        reason: `tracked-${basis.sourceField}-edit-explicit-scene-and-line-references`,
        sourceField: basis.sourceField,
        sourceVersion: basis.sourceVersion,
        changedCardIds: basis.changedCardIds,
        ...(basis.changedSceneIds ? { changedSceneIds: basis.changedSceneIds } : {}),
        ...(basis.changedLineIds ? { changedLineIds: basis.changedLineIds } : {}),
        dependencyCoverage: 'partial',
        candidateScenes: referenced.length,
        candidateLines: candidateLineIds.size,
        omittedScenes: Math.max(0, referenced.length - MAX_DIAGNOSTIC_SCENES),
      });
    } else if (referenced) scope.reason = 'reverse-references-do-not-narrow';
  } else if (!source && basis) scope.reason = 'diagnostic-basis-or-graph-coverage-unavailable';
  scope.candidateScenes ??= sceneGraph.nodes.length;
  scope.candidateLines ??= candidateLineIds.size;
  const candidateSceneIds = new Set(selectedNodes.map((node) => node.id));

  // 无候选场（assetRefs 全未填 + 仅 narrowable stale → 空集 / scene_graph 无 nodes）。
  if (candidateSceneIds.size === 0 && candidateLineIds.size === 0) {
    return { scope, scenes: [], lines: [], narrowed, noWorldState: false, backfillNeeded: false };
  }

  // world-state 一次取（mirror fetchWorldPatchesViaTool「取一次 reduce N 次」DRY 模式）。
  if (!ctx.abort || !ctx.readContext || !ctx.nativeTurnReference)
    throw new Error('read-context-ripple-scope-unavailable');
  const patches =
    ctx.readContext.t.kind === 'ordinal-bound'
      ? await fetchWorldPatchesViaTool(projectPath, {
          sessionId: ctx.sessionId,
          abort: ctx.abort,
          readContext: ctx.readContext,
          nativeTurnReference: ctx.nativeTurnReference,
        })
      : undefined;
  const noWorldState = !patches || patches.length === 0;

  // backfill precheck（2.4）：无 world state + 有旧章 → 建议补提取。
  // ⚠️ 实际 backfill 执行（跑 extractor）需 generate fn + prose 读取，跨 agent/shell 边界——
  // 本 tool 层无 generate 注入（defineTool execute 不收 generate），故只检测 + 标信号，
  // 执行归 TODO（design §3 / world-state-backfill.ts:35-49 注释已标 Phase 2 接线）。
  const backfillNeeded = ctx.readContext.t.kind === 'ordinal-bound' && noWorldState && hasChapters;

  // 构建候选场报告（per-scene structure + world state snapshot）。
  const scenes: CandidateSceneReport[] = [];
  for (const node of selectedNodes) {
    if (!candidateSceneIds.has(node.id)) continue;
    const storyTime = typeof node.storyTime === 'number' ? node.storyTime : 0;

    // buildWorldStateSnapshot at storyTime（纯函数 reduce，mirror brief-compiler stateAtT）。
    let worldStateSummary = '无';
    let degraded = false;
    if (!noWorldState && patches) {
      const snapshot: WorldStateSnapshot = buildWorldStateSnapshot(patches, storyTime, {
        subjectCap: 8,
      });
      if (snapshot.subjects.length > 0) {
        // 紧凑 KV：subjectId + 关键属性（mirror brief-compiler stateAtT 紧凑形态）。
        worldStateSummary = formatCompactPromptKv(
          snapshot.subjects.map((s) => ({
            subject: s.subjectId,
            state: s.state,
            issues: s.issueCount,
          })),
        );
      } else {
        // 该 storyTime 截断点无 populated 状态 → degraded（mirror fetchWorldStateSnapshotViaTool 空→undefined）。
        degraded = true;
      }
    } else {
      // 项目无 world state → 全 degraded。
      degraded = true;
    }

    scenes.push({
      sceneId: node.id,
      ...(node.episodeId ? { episodeId: node.episodeId } : {}),
      storyTime,
      ...(node.storyTimeLabel ? { storyTimeLabel: node.storyTimeLabel } : {}),
      ...(node.role ? { role: node.role } : {}),
      ...(node.outcomeType ? { outcomeType: node.outcomeType } : {}),
      ...(node.pacingRole ? { pacingRole: node.pacingRole } : {}),
      lineTags: node.lineTags,
      assetRefs: node.assetRefs ?? [],
      worldStateSummary,
      degraded,
    });
  }

  // 候选线报告（结构 digest，mirror SceneLineDigest）。
  scope.omittedLines = Math.max(0, candidateLineIds.size - MAX_DIAGNOSTIC_SCENES);
  const lines: CandidateLineReport[] = sceneGraph.lines
    .filter((line) => candidateLineIds.has(line.id))
    .slice(0, MAX_DIAGNOSTIC_SCENES)
    .map((line) => ({
      lineId: line.id,
      ...(line.name ? { name: line.name } : {}),
      ...(line.topology_role ? { topology_role: line.topology_role } : {}),
      ...(line.thread_ref ? { thread_ref: line.thread_ref } : {}),
      ...(line.mice_type ? { mice_type: line.mice_type } : {}),
    }));
  return { scope, scenes, lines, narrowed, noWorldState, backfillNeeded };
}

/** 渲染 staleFields 为 L2 changeDiff var（字段名 + 描述，帮 LLM 理解改动性质）。 */
function renderChangeDiff(staleFields: CreativeFieldKey[]): string {
  return staleFields.map((f) => `- ${f}：${FIELD_DESCRIPTIONS[f] ?? '创作数据字段'}`).join('\n');
}

/** 渲染 candidateScenes 为 L2 var（扁平 KV 串）。 */
function renderCandidateScenes(
  scenes: CandidateSceneReport[],
  lines: CandidateLineReport[],
): string {
  return formatCompactPromptKv({ scenes, lines });
}

// L2 dispatch（mirror dispatchRevisionOptimizer / dispatchAdjudicator）

/**
 * 派发 ripple-diagnosis-agent 子 agent + parse findings（design §2.3 / mirror dispatchRevisionOptimizer）。
 *
 * 流程：
 *  1. skillExecutor 缺 → graceful 返 null（不假信心，mirror dispatchRevisionOptimizer）。
 *  2. 派发 ripple-diagnosis-agent（vars：staleFields/changeDiff/candidateScenes/impactTypeVocab；
 *     allowedTools=['query_world_state']——带只读查询辅助判断，无写工具）。
 *  3. parseRippleImpacts（三路径鲁棒；失败返 null）。
 *  4. parse 成功 → 返 RippleImpactResult（caller 呈 leader）。
 *  5. 任何失败 → 返 null（caller graceful 降级 degraded findings）。
 *
 * 🔑 graceful 不假信心（mirror 裁决器 D5 / completeness-verify AC6）：绝不编造 findings——
 * 失败时 caller 产 degraded findings（标「诊断失败需人工」），非假 pass。
 */
export async function dispatchRippleDiagnosis(
  ctx: {
    sessionId: string;
    abort?: AbortSignal;
    spawnDepth?: number;
    /** R2 #3 二段：leader 工具 ctx 的 child 事件通道（可选——直调/测试不带则不透传）。 */
    emitChildEvent?: ToolContext['emitChildEvent'];
    skillExecutor?: Pick<SkillExecutorRef, 'runAgentWithExplicitSystem'>;
  },
  vars: {
    staleFields: string;
    changeDiff: string;
    candidateScenes: string;
  },
): Promise<RippleImpactResult | null> {
  if (!ctx.skillExecutor?.runAgentWithExplicitSystem) {
    logger.warn(
      { sessionId: ctx.sessionId },
      'dispatchRippleDiagnosis: runAgentWithExplicitSystem unavailable → graceful skip (no fabricated findings)',
    );
    return null;
  }

  // vars 加 impactTypeVocab（词表先验注入 prompt，mirror QUERY_CRAFT_DESCRIPTION 词表注入）。
  const fullVars: Record<string, string> = {
    ...vars,
    impactTypeVocab: formatImpactTypeVocab(),
  };

  let content: string;
  try {
    const result = await ctx.skillExecutor.runAgentWithExplicitSystem(
      ctx.sessionId,
      'ripple-diagnosis-agent',
      fullVars,
      {
        ...(ctx.abort ? { abort: ctx.abort } : {}),
        ...(ctx.spawnDepth !== undefined ? { spawnDepth: ctx.spawnDepth } : {}),
        ...(ctx.emitChildEvent ? { emitChildEvent: ctx.emitChildEvent } : {}), // R2 #3 二段：child 事件透传
        allowedTools: ['query_world_state'],
      },
    );
    content = result.content;
  } catch (err) {
    logger.warn(
      { sessionId: ctx.sessionId, err: err instanceof Error ? err.message : String(err) },
      'dispatchRippleDiagnosis: ripple-diagnosis-agent dispatch failed → graceful skip (no fabricated findings)',
    );
    return null;
  }

  const parsed = parseRippleImpacts(content);
  if (!parsed) {
    logger.warn(
      { sessionId: ctx.sessionId },
      'dispatchRippleDiagnosis: parseRippleImpacts failed → graceful skip (no fabricated findings)',
    );
    return null;
  }
  return parsed;
}

// graceful degraded findings（无 world state / L2 失败时 L1 纯代码产，mirror completeness-verify AC6）

/**
 * 为 degraded 候选场产 no-events finding（graceful，design §2.3 / AC6 永不假 pass）。
 *
 * 无 world state events 的场无法判实际冲突 → 标 degraded finding 告知作者「需补提取 / 人工核」，
 * **非静默跳过**（守 100% 无误报无漏报的「不漏报」侧）。
 */
function buildDegradedFindings(
  scenes: CandidateSceneReport[],
  backfillNeeded: boolean,
): RippleImpactFinding[] {
  return scenes
    .filter((s) => s.degraded)
    .map((s) => ({
      code: 'no-events',
      severity: 'warning' as const,
      impactType: 'no-events',
      message: `场 ${s.sceneId} 无 world state 实际轨数据，无法诊断实际冲突（${
        backfillNeeded ? '旧章未补提取' : '该 storyTime 前无 events'
      }）。建议补提取后重诊或人工核对。`,
      targets: [{ kind: 'scene' as const, id: s.sceneId }],
      suggestion: backfillNeeded
        ? '项目有旧章但无 world state 数据——先补提取旧章 world state（diagnose_impacts 前置 backfill），再重新诊断。'
        : '该场 storyTime 前无已提取的 world events——人工核对该场是否受改动影响。',
      degraded: true,
    }));
}

// diagnose_impacts tool（defineTool，mirror writeChapterTool）

const diagnoseImpactsParams = z.object({
  sourceChange: rippleSourceSelectorSchema
    .optional()
    .describe(
      '选择已发布世界状态返回的来源修订，诊断它对作者计划的明确引用影响；不据此判断故事事实或授予权限',
    ),
});

export const diagnoseImpactsTool = defineTool({
  id: 'diagnose_impacts',
  description:
    '诊断作者改动对下游的实际影响（涟漪语义诊断）。按已记录的卡片、关系或场景改动查找明确引用的候选场与线；改动依据不足时使用有界粗字段候选。由 LLM 判断「实际受影响 + 影响类型」' +
    '（查 world state 累积状态 + scene 结构，不读正文）。返回 ripple-impact findings（severity/impactType/targets/suggestion）。' +
    '找到了不是替你修了——finding 是诊断结果，作者导演如何传播。无 world state 的场标 degraded（建议补提取）。',
  parameters: diagnoseImpactsParams,
  async execute(params, ctx) {
    try {
      await requalifyDiagnosticContext(ctx);
    } catch (error) {
      ctx.abort?.throwIfAborted();
      return {
        title: 'diagnose_impacts',
        output: '当前本机原始阅读依据不可用，未读取计划或运行诊断。',
        metadata: {
          ok: false,
          degraded: true,
          findings: [],
          reason: error instanceof Error ? error.message : 'read-context-ripple-unavailable',
        },
      };
    }
    // ── 1. 读 project.yaml（mirror write_chapter loadChainProjectInput）──
    const input = await loadDiagnoseProjectInput(ctx.projectPath);
    if (!input) {
      return {
        title: 'diagnose_impacts',
        output: `无法读取 project.yaml（${ctx.projectPath} 缺失或不可读），无法诊断。`,
      };
    }

    // ── 2. L1a：读 stale 字段（候选源）──
    const staleFields = findStaleFields(input.fieldMetadata);
    const diagnosticFields = findDiagnosticFields(input.fieldMetadata);
    if (diagnosticFields.length === 0 && !params.sourceChange) {
      return {
        title: 'diagnose_impacts',
        output: '当前无 stale 字段标记；尚未核查源依赖，不能据此判定所有来源均为最新。',
        metadata: {
          ok: true,
          findings: [],
          degraded: true,
          staleFields: [],
          dependencyStatus: 'unknown',
        },
      };
    }

    // ── 3. L1b：候选缩小 + world-state 取数（纯代码）──
    let candidates: L1CandidateResult;
    let source: DiagnosticSource | undefined;
    try {
      if (params.sourceChange) source = await readDiagnosticSource(ctx, params.sourceChange);
      candidates = await buildCandidateReport(input, ctx.projectPath, ctx, source);
    } catch (error) {
      ctx.abort?.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      return {
        title: 'diagnose_impacts',
        output: '涟漪诊断来源资格不可用；保留 stale 标记，请在原请求范围内重新读取后诊断。',
        metadata: {
          ok: false,
          findings: [],
          degraded: true,
          staleFields,
          reason,
          recovery: 'qualified-readonly-diagnosis',
        },
      };
    }

    const diagnosticOrigin = source
      ? {
          sourceChange: source.source,
          before: source.impact?.before,
          coverage: source.impact?.coverage ?? 'coarse',
          reason: source.reason,
        }
      : { fields: diagnosticFields };
    const originLabel = source
      ? `sourceChange ${JSON.stringify(source.source)}`
      : `待诊断字段（${diagnosticFields.join(', ')}）`;

    // 无候选场（scene_graph 空 / reverse-ref 空集）→ 告知 leader。
    if (candidates.scenes.length === 0 && candidates.lines.length === 0) {
      try {
        await requalifyDiagnosticDelivery(ctx, input, source);
      } catch (error) {
        ctx.abort.throwIfAborted();
        return {
          title: 'diagnose_impacts',
          output: '本次诊断阅读依据已变化，请重新读取。',
          metadata: {
            ok: false,
            degraded: true,
            findings: [],
            reason: error instanceof Error ? error.message : 'read-context-ripple-unavailable',
          },
        };
      }
      return {
        title: 'diagnose_impacts',
        output: `${originLabel} 无可诊断候选场；场图缺失或显式引用无命中，均不代表没有未记录的影响。`,
        metadata: {
          ok: true,
          findings: [],
          degraded: true,
          staleFields,
          diagnosticFields,
          diagnosticOrigin,
          candidateScope: candidates.scope,
        },
      };
    }

    // Missing world evidence is a diagnostic gap. A source change does not authorize extractor replay.

    const current = await loadDiagnoseProjectInput(ctx.projectPath);
    ctx.abort?.throwIfAborted();
    if (
      !current ||
      rippleDocumentWitness(current.document) !== rippleDocumentWitness(input.document)
    ) {
      return {
        title: 'diagnose_impacts',
        output: '诊断来源已变化，请重新读取。',
        metadata: { ok: false, degraded: true, findings: [], reason: 'diagnostic-source-changed' },
      };
    }

    if (ctx.readContext?.t.kind === 'unknown') {
      try {
        await requalifyDiagnosticDelivery(ctx, input, source);
      } catch (error) {
        ctx.abort.throwIfAborted();
        return {
          title: 'diagnose_impacts',
          output: '本次计划阅读依据已失效，请重新确定范围。',
          metadata: {
            ok: false,
            degraded: true,
            findings: [],
            reason: error instanceof Error ? error.message : 'read-context-ripple-unavailable',
          },
        };
      }
      // Planned scene ordinals are navigation data, never an actual-world time bound.
      // No semantic child can silently issue a world query without that bound.
      const planCandidates = candidates.scenes.map((scene) => ({
        sceneId: scene.sceneId,
        episodeId: scene.episodeId,
        assetRefs: scene.assetRefs,
        plannedStoryOrdinal: scene.storyTime,
        timeMeaning: 'author-plan-ordinal' as const,
      }));
      return {
        title: 'diagnose_impacts',
        output: `作者计划候选 ${planCandidates.length} 场（${candidates.scope.kind}）；故事时间范围未知，未查询实际世界状态，也未判定实际冲突。场景序数仅用于计划定位，不代表物理日期。请先指定故事时间范围，再诊断实际世界影响。`,
        metadata: {
          ok: true,
          findings: [],
          degraded: true,
          staleFields,
          diagnosticFields,
          diagnosticOrigin,
          candidateScope: candidates.scope,
          diagnosticMode: 'author-plan-only',
          worldStateStatus: 'time-unknown',
          planCandidates,
          recovery: 'choose-story-time-for-world-diagnosis',
        },
      };
    }

    // ── 4. L2：派发 ripple-diagnosis-agent（语义裁判）──
    const result = await dispatchRippleDiagnosis(ctx, {
      staleFields: source ? originLabel : diagnosticFields.join(', '),
      changeDiff:
        renderChangeDiff(diagnosticFields) +
        (source ? `\n${JSON.stringify(diagnosticOrigin)}` : '') +
        (candidates.narrowed
          ? `\n改动来源：${candidates.scope.sourceField}；卡片：${candidates.scope.changedCardIds?.join(', ')}；场：${candidates.scope.changedSceneIds?.join(', ') ?? ''}；线：${candidates.scope.changedLineIds?.join(', ') ?? ''}。候选来自当前作者计划的显式引用；依赖覆盖仍不完整，不代表实际冲突或无遗漏。`
          : '\n明确依赖不足或不能进一步缩小；以下仅为有界粗字段候选，不是精确受影响集合。') +
        '不得据此自动重写或重放旧动作。',
      candidateScenes: renderCandidateScenes(candidates.scenes, candidates.lines),
    });

    // ── 5. 结果汇总 + graceful fallback（mirror completeness-verify-node AC6）──
    let findings: RippleImpactFinding[];
    let summary: string;
    let degraded: boolean;
    let degradationNote: string | undefined;

    if (result) {
      // L2 成功 → 用 L2 findings + 补 L1 degraded（no-events 场若 L2 漏标，L1 补）。
      // L2 已按 prompt 产 no-events finding for degraded scenes；但若 L2 漏标，L1 补齐（守不漏报）。
      findings = result.findings;
      summary = result.summary;
      degraded = result.degraded;
      degradationNote = result.degradationNote;

      // L1 补漏：degraded 场无对应 no-events finding → 补（mirror revision-guard filterValidFindings 补漏哲学）。
      const l2DegradedSceneIds = new Set(
        findings
          .filter((f) => f.code === 'no-events')
          .flatMap((f) => f.targets.filter((t) => t.kind === 'scene').map((t) => t.id)),
      );
      const l1Degraded = buildDegradedFindings(candidates.scenes, candidates.backfillNeeded);
      for (const f of l1Degraded) {
        if (!l2DegradedSceneIds.has(f.targets[0].id)) {
          findings.push(f);
          degraded = true;
        }
      }
    } else {
      // L2 失败（dispatch/parse 失败 / skillExecutor 缺）→ L1 纯代码产 degraded findings（AC6 永不假 pass）。
      findings = buildDegradedFindings(candidates.scenes, candidates.backfillNeeded);
      summary = candidates.backfillNeeded
        ? '涟漪诊断未能完成（L2 不可用 / 失败），且项目无 world state 数据——所有候选场标 degraded。建议补提取 world state 后重诊。'
        : '涟漪诊断未能完成（L2 不可用 / 失败）——候选场标 degraded，建议人工核对或重试。';
      degraded = true;
      degradationNote =
        'L2 ripple-diagnosis-agent dispatch/parse failed → L1 degraded fallback (AC6)';
    }

    // backfill 信号进 summary（2.4 告知作者）。
    if (candidates.backfillNeeded && !degradationNote?.includes('backfill')) {
      degradationNote =
        (degradationNote ?? '') + ' 项目有旧章但无 world state 数据（backfill needed）。';
    }

    const finalInput = await loadDiagnoseProjectInput(ctx.projectPath);
    ctx.abort?.throwIfAborted();
    if (
      !finalInput ||
      rippleDocumentWitness(finalInput.document) !== rippleDocumentWitness(input.document)
    ) {
      return {
        title: 'diagnose_impacts',
        output: '诊断期间来源已变化，请重新读取。',
        metadata: { ok: false, degraded: true, findings: [], reason: 'diagnostic-source-changed' },
      };
    }
    try {
      await requalifyDiagnosticDelivery(ctx, input, source);
    } catch (error) {
      ctx.abort.throwIfAborted();
      return {
        title: 'diagnose_impacts',
        output: '诊断阅读依据已失效，请重新读取。',
        metadata: {
          ok: false,
          degraded: true,
          findings: [],
          reason: error instanceof Error ? error.message : 'read-context-ripple-unavailable',
        },
      };
    }

    // ── 6. 呈 leader（output 文字 + metadata findings）──
    // top-N 不截断（呈现层 Phase 3 loadRippleImpactsForLeader 截断；tool 层全给）。
    const errorCount = findings.filter((f) => f.severity === 'error').length;
    const warnCount = findings.filter((f) => f.severity === 'warning').length;
    const degradedCount = findings.filter((f) => f.degraded).length;
    const outputLines = [
      candidates.narrowed
        ? `改动来源 ${candidates.scope.sourceField} → 显式反向引用候选 ${candidates.scenes.length} 场；依赖覆盖仍不完整，不能断言其余场均不受影响。`
        : `${originLabel}；粗字段诊断候选 ${candidates.scenes.length}/${candidates.scope.totalScenes}，预算省略 ${candidates.scope.omittedScenes} 场。未形成精确反向依赖结论。`,
      `涟漪诊断完成：${source ? originLabel : `${diagnosticFields.length} 个待诊断字段`} → ${candidates.scenes.length} 候选场 → ${findings.length} findings`,
      `（${errorCount} error / ${warnCount} warning${degradedCount > 0 ? ` / ${degradedCount} degraded` : ''}）。`,
      summary,
    ];
    if (candidates.backfillNeeded) {
      outputLines.push(
        '⚠️ 项目有旧章但无 world state 数据——建议先补提取（backfill）以启用完整诊断。',
      );
    }

    return {
      title: 'diagnose_impacts',
      output: outputLines.join('\n'),
      metadata: {
        ok: true,
        findings,
        summary,
        degraded: true,
        staleFields,
        diagnosticFields,
        diagnosticOrigin,
        candidateScope: candidates.scope,
        ...(degradationNote ? { degradationNote } : {}),
      },
    };
  },
});
