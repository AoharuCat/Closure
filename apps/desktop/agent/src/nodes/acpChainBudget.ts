import {
  BRIEF_COMPILE_SEGMENT_NAMES,
  DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS,
  applyAcpByteBudgetToBrief,
  estimateBriefSegments,
  isAntigravityAcpModelRef,
  selectScenesForEpisode,
  truncateUtf8HeadTail,
  utf8ByteLength,
  type AcpCompileByteThresholds,
  type BuildCompileReportResult,
  type CompileTier,
  type SceneGraph,
  type StyleExemplarDensityTier,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../contracts/run';
import { renderTemplate } from '../prompt/template';
import { resolveTaskModel } from '../runtime/taskModelRouting';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import { readProjectStyleMarkdownSync } from '../writing-rules/projectRulesLoader';
import {
  STYLE_EXEMPLAR_ACP_TIER_ARTIFACT_KEY,
  compileStyleExemplarPromptBundle,
  composeWriterBaseStyleWithExemplars,
  loadProjectStyleExemplarLibrarySync,
  resolveAcpDowngradeExemplarTiers,
} from '../writing-rules/styleExemplarCompiler';
import { resolveRunAllowAdult } from './epistemicWorldPatchFallback';

const ACP_WRITER_PREFIX_TARGET_BYTES = DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS.moveToRetrievalBytes;
const ACP_WRITER_PREFIX_HARD_BYTES = DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS.hardBytes;
const ACP_ADJUDICATOR_TOTAL_BUDGET_BYTES = 120_000;
const ACP_ADJUDICATOR_DEFAULT_SYSTEM_RESERVE_BYTES = 8_000;

const BRIEF_SEGMENT_NAME_SET: ReadonlySet<string> = new Set(BRIEF_COMPILE_SEGMENT_NAMES);

const ACP_SETTINGS_RETRIEVAL_NOTE =
  '\n\n[ACP 字节预算降级：部分长设定与参考段已转为按需检索引用，请按需调用 inspect_world / recall_story / inspect_atlas / search_craft 查阅]';

function isPositiveFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function readExplicitAcpByteBudgetFromArtifacts(
  artifacts?: Record<string, unknown>,
): { enabled: boolean; thresholds?: Partial<AcpCompileByteThresholds> } | undefined {
  const raw = artifacts?.['acp_byte_budget'];
  if (typeof raw === 'boolean') return { enabled: raw };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.enabled === 'boolean') {
      const thresholds: Partial<AcpCompileByteThresholds> = {};
      if (isPositiveFiniteNumber(rec.warnBytes)) thresholds.warnBytes = rec.warnBytes;
      if (isPositiveFiniteNumber(rec.moveToRetrievalBytes)) {
        thresholds.moveToRetrievalBytes = rec.moveToRetrievalBytes;
      }
      if (isPositiveFiniteNumber(rec.hardBytes)) thresholds.hardBytes = rec.hardBytes;
      return { enabled: rec.enabled, thresholds };
    }
  }
  return undefined;
}

export function resolveAcpByteThresholds(
  run?: RunSnapshot,
  override?: Partial<AcpCompileByteThresholds>,
): Readonly<AcpCompileByteThresholds> {
  const explicit = readExplicitAcpByteBudgetFromArtifacts(run?.artifacts)?.thresholds;
  return {
    warnBytes: isPositiveFiniteNumber(override?.warnBytes)
      ? override.warnBytes
      : (explicit?.warnBytes ?? DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS.warnBytes),
    moveToRetrievalBytes: isPositiveFiniteNumber(override?.moveToRetrievalBytes)
      ? override.moveToRetrievalBytes
      : (explicit?.moveToRetrievalBytes ??
        DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS.moveToRetrievalBytes),
    hardBytes: isPositiveFiniteNumber(override?.hardBytes)
      ? override.hardBytes
      : (explicit?.hardBytes ?? DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS.hardBytes),
  };
}

function hydrateModelRefProtocol(modelRef: {
  keyId?: string;
  modelId?: string;
  protocol?: string;
}): { keyId?: string; modelId?: string; protocol?: string } {
  if (typeof modelRef.protocol === 'string' && modelRef.protocol.trim().length > 0) {
    return modelRef;
  }
  const keyId = typeof modelRef.keyId === 'string' ? modelRef.keyId.trim() : '';
  if (!keyId) return modelRef;
  const candidates = [
    resolveTaskModel('writer-draft'),
    resolveTaskModel('writer-selfcheck'),
    resolveTaskModel('dialogue'),
    resolveTaskModel('dispatch'),
  ];
  const matched = candidates.find(
    (slot) =>
      slot?.keyId === keyId && typeof slot.protocol === 'string' && slot.protocol.trim().length > 0,
  );
  return matched ? { ...modelRef, protocol: matched.protocol } : modelRef;
}

/**
 * Determine whether the chapter-writing chain should activate ACP UTF-8 byte budgeting.
 * When `modelRef` is explicitly provided, hydrates missing `protocol` by matching `keyId` against
 * configured task slots (handling stripped wire refs like `{ keyId: 'key_001', modelId }`)
 * without bleeding across unrelated keys.
 */
export function isChapterChainAcpByteBudgetEnabled(
  run?: RunSnapshot,
  modelRef?: { keyId?: string; modelId?: string; protocol?: string },
): boolean {
  const explicit = readExplicitAcpByteBudgetFromArtifacts(run?.artifacts);
  if (explicit !== undefined) return explicit.enabled;
  if (modelRef !== undefined) {
    return isAntigravityAcpModelRef(hydrateModelRefProtocol(modelRef));
  }
  if (isAntigravityAcpModelRef(resolveTaskModel('writer-draft'))) return true;
  if (isAntigravityAcpModelRef(resolveTaskModel('writer-selfcheck'))) return true;
  return false;
}

/**
 * Determine whether `adjudicator-agent` should apply ACP UTF-8 variable budgeting.
 * Prioritizes explicit adjudicator-only override, then the configured judge slot
 * (`route-judge` / `review-judge`) so a 1M HTTP judge is never truncated by writer-side
 * `acp_byte_budget: true`; falls back to run/initial `acp_byte_budget` only when unconfigured.
 */
export function isAdjudicatorAcpByteBudgetEnabled(
  run?: RunSnapshot,
  initialArtifacts?: Record<string, unknown>,
  explicitOverride?: boolean,
): boolean {
  if (typeof explicitOverride === 'boolean') return explicitOverride;
  const adjudicatorOverride =
    run?.artifacts?.['adjudicator_acp_byte_budget'] ??
    initialArtifacts?.['adjudicator_acp_byte_budget'];
  if (typeof adjudicatorOverride === 'boolean') return adjudicatorOverride;
  const judgeSlot = resolveTaskModel('route-judge') ?? resolveTaskModel('review-judge');
  if (judgeSlot !== undefined) {
    return isAntigravityAcpModelRef(judgeSlot);
  }
  const fallback =
    readExplicitAcpByteBudgetFromArtifacts(run?.artifacts) ??
    readExplicitAcpByteBudgetFromArtifacts(initialArtifacts);
  return fallback?.enabled ?? false;
}

function maxCompileTier(a: CompileTier, b: CompileTier): CompileTier {
  const rank: Record<CompileTier, number> = { L0: 0, L1: 1, L2: 2 };
  return rank[a] >= rank[b] ? a : b;
}

function serializedArtifactUtf8Bytes(value: unknown): number {
  if (typeof value === 'string') return utf8ByteLength(value);
  if (value === undefined || value === null) return 0;
  try {
    return utf8ByteLength(JSON.stringify(value));
  } catch {
    return 0;
  }
}

/**
 * Layer the Antigravity ACP UTF-8 byte budget ladder on top of `buildCompileReport` results
 * inside `brief-compiler-node`. Recomputes `report.segments` and `report.total` after demotion.
 */
export function applyAcpByteBudgetToCompiledReport(input: {
  run: RunSnapshot;
  compiled: BuildCompileReportResult;
  sceneGraph: SceneGraph | undefined;
  episodeId: string | undefined;
  writingMemory: unknown;
  writingMemoryInstructions: string;
}): BuildCompileReportResult {
  if (!isChapterChainAcpByteBudgetEnabled(input.run)) {
    return input.compiled;
  }
  const artifacts = input.run.artifacts;
  const settingsRaw =
    typeof artifacts['settings_context'] === 'string' ? artifacts['settings_context'] : '';
  const storyPlanRaw = JSON.stringify(selectScenesForEpisode(input.sceneGraph, input.episodeId));
  const memoryRaw = `${formatCompactPromptKv({ writingMemory: input.writingMemory })}\n\n${input.writingMemoryInstructions}`;
  const styleBytes =
    serializedArtifactUtf8Bytes(artifacts['style_context']) +
    serializedArtifactUtf8Bytes(artifacts['volume_retrospective_handoff']);
  const prevTailBytes = serializedArtifactUtf8Bytes(artifacts['previous_chapter_tail']);
  const visualBytes = serializedArtifactUtf8Bytes(artifacts['canonical_visual_evidence']);
  const baseBytes =
    utf8ByteLength(settingsRaw) +
    utf8ByteLength(storyPlanRaw) +
    utf8ByteLength(memoryRaw) +
    styleBytes +
    prevTailBytes +
    visualBytes;

  const acpResult = applyAcpByteBudgetToBrief({
    brief: input.compiled.brief,
    baseBytes,
    thresholds: resolveAcpByteThresholds(input.run),
  });

  if (acpResult.tier === 'L0' && acpResult.degraded.length === 0 && !acpResult.overloaded) {
    return input.compiled;
  }

  const nonBriefSegments = input.compiled.report.segments.filter(
    (seg) => !BRIEF_SEGMENT_NAME_SET.has(seg.name) && seg.name !== 'brief',
  );
  const recomputedBriefSegments = estimateBriefSegments(acpResult.brief);
  const nextSegments = [...nonBriefSegments, ...recomputedBriefSegments];
  const nextTotal = nextSegments.reduce((sum, seg) => sum + seg.token_estimate, 0);
  const mergedDegraded = [...(input.compiled.report.degraded ?? []), ...acpResult.degraded];

  return {
    brief: acpResult.brief,
    tier: maxCompileTier(input.compiled.tier, acpResult.tier),
    report: {
      ...input.compiled.report,
      segments: nextSegments.length > 0 ? nextSegments : [{ name: 'brief', token_estimate: 0 }],
      total: nextTotal,
      ...(mergedDegraded.length > 0 ? { degraded: mergedDegraded } : {}),
      overloaded: input.compiled.report.overloaded || acpResult.overloaded,
    },
  };
}

export interface WriterStablePrefixBudgetInput {
  userTemplate: string;
  vars: Record<string, string>;
  run: RunSnapshot;
  styleParts: {
    baseStyle: string;
    stablePrefixRulesBlock: string;
    conditionalFeedbackBlock: string;
    antiAiBlock: string;
    learnedStyleBlock: string;
    volumeRetroHandoff: string;
  };
  acpByteBudget?: boolean;
  modelRef?: { keyId?: string; modelId?: string; protocol?: string };
  maxPrefixBytes?: number;
}

function joinNonEmpty(parts: readonly string[]): string {
  return parts.filter((part) => part.length > 0).join('\n\n');
}

function hardCapPreservingPreviousTail(
  rendered: string,
  targetBytes: number,
  prevTail: string,
): string {
  if (utf8ByteLength(rendered) <= targetBytes) return rendered;
  if (!prevTail) {
    return truncateUtf8HeadTail(
      rendered,
      targetBytes,
      '\n\n[ACP 字节预算硬截断：请用只读检索工具按需补充细节]\n\n',
      0.65,
      0.3,
    ).text;
  }
  const tailBlock = `\n\n【前文尾段（保连贯完整保留）】\n${prevTail}`;
  const tailBlockBytes = utf8ByteLength(tailBlock);
  if (tailBlockBytes >= targetBytes) {
    return truncateUtf8HeadTail(prevTail, targetBytes, '\n...[ACP 尾段极值裁剪]...\n', 0.2, 0.8)
      .text;
  }
  const bodyBudget = targetBytes - tailBlockBytes;
  const trimmedBody = truncateUtf8HeadTail(
    rendered,
    bodyBudget,
    '\n\n[ACP 字节预算降级：次要背景段已转按需检索，请用 inspect_world / recall_story 查阅]\n\n',
    0.75,
    0.2,
  ).text;
  return trimmedBody.includes(prevTail) ? trimmedBody : `${trimmedBody}${tailBlock}`;
}

/**
 * Render `draft-writer-agent` stablePrefix, applying deterministic ACP UTF-8 budgeting only when
 * the active run/slot uses Antigravity ACP (or explicit `acpByteBudget: true`).
 * Preserves core brief continuity and full `previous_chapter_tail` through every fallback step.
 */
export function renderWriterStablePrefixWithAcpBudget(
  input: WriterStablePrefixBudgetInput,
): string {
  const vars = { ...input.vars };
  vars.styleContext = joinNonEmpty([
    input.styleParts.baseStyle,
    input.styleParts.stablePrefixRulesBlock,
    input.styleParts.conditionalFeedbackBlock,
    input.styleParts.antiAiBlock,
    input.styleParts.learnedStyleBlock,
    input.styleParts.volumeRetroHandoff,
  ]);
  const initialRendered = renderTemplate(input.userTemplate, vars);
  const enabled =
    input.acpByteBudget ?? isChapterChainAcpByteBudgetEnabled(input.run, input.modelRef);
  if (!enabled) return initialRendered;

  const th = resolveAcpByteThresholds(input.run);
  const requestedCap = isPositiveFiniteNumber(input.maxPrefixBytes)
    ? input.maxPrefixBytes
    : (th.moveToRetrievalBytes ?? ACP_WRITER_PREFIX_TARGET_BYTES);
  const targetBytes = Math.min(requestedCap, th.hardBytes ?? ACP_WRITER_PREFIX_HARD_BYTES);
  if (utf8ByteLength(initialRendered) <= targetBytes) return initialRendered;

  const prevTail =
    typeof input.run.artifacts['previous_chapter_tail'] === 'string'
      ? input.run.artifacts['previous_chapter_tail'].trim()
      : '';

  // Step 1: Progressively demote optional non-critical style appendices to retrieval notes.
  const optionalDrops: Array<keyof WriterStablePrefixBudgetInput['styleParts']> = [
    'volumeRetroHandoff',
    'learnedStyleBlock',
    'antiAiBlock',
  ];
  const activeStyle = { ...input.styleParts };
  let demotedAnyStyle = false;
  for (const key of optionalDrops) {
    if (!activeStyle[key]) continue;
    activeStyle[key] = '';
    demotedAnyStyle = true;
    vars.styleContext = joinNonEmpty([
      activeStyle.baseStyle,
      activeStyle.stablePrefixRulesBlock,
      activeStyle.conditionalFeedbackBlock,
      activeStyle.antiAiBlock,
      activeStyle.learnedStyleBlock,
      activeStyle.volumeRetroHandoff,
      demotedAnyStyle ? '[ACP 字节预算降级：次要风格参考已精简，优先保持核心章简报与前文衔接]' : '',
    ]);
    const nextRendered = renderTemplate(input.userTemplate, vars);
    if (utf8ByteLength(nextRendered) <= targetBytes) return nextRendered;
  }

  // Step 1.5: Gracefully downgrade style exemplars (`deep -> standard -> compact`) preserving pinned anchors.
  const rawExemplarLib = loadProjectStyleExemplarLibrarySync(
    input.run.projectPath,
    input.run.artifacts,
  );
  if (rawExemplarLib && activeStyle.baseStyle) {
    const allowAdult = resolveRunAllowAdult(input.run);
    const curTier = (input.run.artifacts[STYLE_EXEMPLAR_ACP_TIER_ARTIFACT_KEY] ??
      rawExemplarLib.densityTier) as StyleExemplarDensityTier;
    const rawStyleMd = input.run.projectPath
      ? readProjectStyleMarkdownSync(input.run.projectPath, 60_000)
      : '';
    for (const nextTier of resolveAcpDowngradeExemplarTiers(curTier)) {
      const downgraded = compileStyleExemplarPromptBundle({
        projectPath: input.run.projectPath,
        library: rawExemplarLib,
        artifacts: input.run.artifacts,
        allowAdult,
        densityTierOverride: nextTier,
      });
      if (!downgraded.active || !downgraded.pinnedBlock) break;
      activeStyle.baseStyle = composeWriterBaseStyleWithExemplars({
        bundle: downgraded,
        rawStyleMdBody: rawStyleMd,
      });
      input.run.artifacts[STYLE_EXEMPLAR_ACP_TIER_ARTIFACT_KEY] = nextTier;
      vars.styleContext = joinNonEmpty([
        activeStyle.baseStyle,
        activeStyle.stablePrefixRulesBlock,
        activeStyle.conditionalFeedbackBlock,
        activeStyle.antiAiBlock,
        activeStyle.learnedStyleBlock,
        activeStyle.volumeRetroHandoff,
        `[ACP 字节预算降级：文风范段已降至 ${nextTier} 档，保常驻锚点与前文衔接]`,
      ]);
      const nextRendered = renderTemplate(input.userTemplate, vars);
      if (utf8ByteLength(nextRendered) <= targetBytes) return nextRendered;
    }
  }

  // Step 2: Trim long settings/projectContext into retrieval pointer while preserving head directory.
  let currentRendered = renderTemplate(input.userTemplate, vars);
  let excess = utf8ByteLength(currentRendered) - targetBytes;
  if (excess > 0 && vars.projectContext) {
    const ctxBytes = utf8ByteLength(vars.projectContext);
    const desiredCtxBytes = Math.max(2_000, ctxBytes - excess - 512);
    if (desiredCtxBytes < ctxBytes) {
      vars.projectContext = truncateUtf8HeadTail(
        vars.projectContext,
        desiredCtxBytes,
        ACP_SETTINGS_RETRIEVAL_NOTE,
        0.8,
        0.15,
      ).text;
      currentRendered = renderTemplate(input.userTemplate, vars);
      excess = utf8ByteLength(currentRendered) - targetBytes;
    }
  }

  // Step 3: Trim bloated storyPlan if still above target.
  if (excess > 0 && vars.storyPlan && utf8ByteLength(vars.storyPlan) > 12_000) {
    const planBytes = utf8ByteLength(vars.storyPlan);
    const desiredPlanBytes = Math.max(8_000, planBytes - excess - 512);
    vars.storyPlan = truncateUtf8HeadTail(
      vars.storyPlan,
      desiredPlanBytes,
      '\n...[ACP 字节预算降级：部分场次元数据已省略，请用 inspect_plot 查阅]...\n',
      0.7,
      0.25,
    ).text;
    currentRendered = renderTemplate(input.userTemplate, vars);
    excess = utf8ByteLength(currentRendered) - targetBytes;
  }

  // Step 4: Trim chapterTask while explicitly preserving full previous_chapter_tail continuity.
  if (excess > 0 && vars.chapterTask) {
    const tailAnchor = prevTail ? `\n\n【前文尾段（保连贯完整保留）】\n${prevTail}` : '';
    const tailBytes = utf8ByteLength(tailAnchor);
    const taskBytes = utf8ByteLength(vars.chapterTask);
    const desiredTaskBytes = Math.max(tailBytes + 4_000, taskBytes - excess - 512);
    if (desiredTaskBytes < taskBytes) {
      const bodyBudget = Math.max(2_000, desiredTaskBytes - tailBytes);
      const trimmedBody = truncateUtf8HeadTail(
        vars.chapterTask,
        bodyBudget,
        '\n...[ACP 字节预算降级：长任务附加参考已转检索，请用 recall_story / inspect_world 查阅]...\n',
        0.75,
        0.2,
      ).text;
      vars.chapterTask =
        prevTail && !trimmedBody.includes(prevTail) ? `${trimmedBody}${tailAnchor}` : trimmedBody;
      currentRendered = renderTemplate(input.userTemplate, vars);
    }
  }

  // Step 5: Final hard guard — never chop previous_chapter_tail when trimming remaining background.
  return hardCapPreservingPreviousTail(currentRendered, targetBytes, prevTail);
}

/**
 * Bound all `adjudicator-agent` prompt variables under ACP mode (deducting system prompt bytes)
 * so long chapters, decisions, or arc contexts never breach the 180 KB single-turn ceiling.
 */
export function boundAdjudicatorVarsForAcp(
  vars: Record<string, string>,
  acpEnabled: boolean,
  systemPromptBytes = ACP_ADJUDICATOR_DEFAULT_SYSTEM_RESERVE_BYTES,
): Record<string, string> {
  if (!acpEnabled) return vars;
  const safeSysBytes = isPositiveFiniteNumber(systemPromptBytes) ? systemPromptBytes : 0;
  const availableBudget = Math.max(16_000, ACP_ADJUDICATOR_TOTAL_BUDGET_BYTES - safeSysBytes);
  const totalBytes = Object.values(vars).reduce((sum, v) => sum + utf8ByteLength(v), 0);
  if (totalBytes <= availableBudget) return vars;

  const baseCaps = {
    chapterBrief: 26_000,
    draftText: 48_000,
    escalateFindings: 20_000,
    existingDecisions: 8_000,
    arcContext: 10_000,
  };
  const baseSum = Object.values(baseCaps).reduce((a, b) => a + b, 0);
  const scale = availableBudget < baseSum ? availableBudget / baseSum : 1;

  return {
    ...vars,
    chapterBrief: truncateUtf8HeadTail(
      vars.chapterBrief ?? '',
      Math.floor(baseCaps.chapterBrief * scale),
      '\n...[ACP adjudicator brief truncated]...\n',
    ).text,
    draftText: truncateUtf8HeadTail(
      vars.draftText ?? '',
      Math.floor(baseCaps.draftText * scale),
      '\n...[ACP adjudicator draft middle truncated]...\n',
      0.55,
      0.4,
    ).text,
    escalateFindings: truncateUtf8HeadTail(
      vars.escalateFindings ?? '',
      Math.floor(baseCaps.escalateFindings * scale),
      '\n...[ACP adjudicator findings truncated]...\n',
    ).text,
    existingDecisions: truncateUtf8HeadTail(
      vars.existingDecisions ?? '',
      Math.floor(baseCaps.existingDecisions * scale),
      '\n...[ACP adjudicator decisions truncated]...\n',
    ).text,
    arcContext: truncateUtf8HeadTail(
      vars.arcContext ?? '',
      Math.floor(baseCaps.arcContext * scale),
      '\n...[ACP adjudicator arc context truncated]...\n',
    ).text,
  };
}
