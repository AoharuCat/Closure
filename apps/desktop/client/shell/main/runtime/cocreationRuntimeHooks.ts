import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  getDefaultFinalContextInspector,
  getDefaultProposalOverlayManager,
  getDefaultRunSteeringManager,
  getDefaultTurnWriteJournal,
  isShowcaseSandboxPath,
  runWithProjectSnapshot,
  type ContextTierId,
  type FinalContextPrunedEntry,
  type TurnWriteTargetKind,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import {
  doesEffectiveRatingTrackAllowAdult,
  estimateTextTokens,
  resolveModelInfo,
  type PiNativeTurnTiming,
} from '@closure/shared-contracts';
import type {
  AssistantMessage,
  Message,
  SystemMessage,
  TextContent,
  ToolResultMessage,
  UserMessage,
} from '@earendil-works/pi-ai';
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import { assertStrictlyInside } from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { loadNextVolumeRetrospectiveHandoffForProject } from '../foreshadow/volumeRetrospectiveEngine';
import type { ToolExecuteRequest } from '../ipc/toolExecution';
import type { ToolExecuteResponse } from '../ipc/toolHandlers/types';

const DIRECT_JOURNALED_WRITE_TOOLS = new Set([
  'chapter_write',
  'write_file',
  'rewrite_passage',
  'setting_md_update',
]);

const wrappedStyleChainRuntimes = new WeakSet<object>();

function inferToolTargetRelativePath(
  toolId: string,
  params: Record<string, unknown>,
  projectDir: string,
): { readonly relPath: string; readonly targetKind: TurnWriteTargetKind } | null {
  const normalizeRel = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const rel = path.isAbsolute(trimmed) ? path.relative(projectDir, trimmed) : trimmed;
    const posix = rel.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!posix || posix.startsWith('..') || posix.includes('\0')) return null;
    return posix;
  };

  if (toolId === 'chapter_write' || toolId === 'rewrite_passage') {
    const chId =
      typeof params.chapterId === 'string'
        ? params.chapterId.trim()
        : typeof params.chapter_id === 'string'
          ? params.chapter_id.trim()
          : '';
    if (chId) {
      return { relPath: `chapters/${chId.replace(/\.md$/i, '')}.md`, targetKind: 'chapter' };
    }
  }

  const rawPath =
    typeof params.path === 'string'
      ? params.path
      : typeof params.filePath === 'string'
        ? params.filePath
        : typeof params.relativePath === 'string'
          ? params.relativePath
          : '';
  const rel = normalizeRel(rawPath);
  if (!rel) return null;
  const targetKind: TurnWriteTargetKind = rel.startsWith('chapters/')
    ? 'chapter'
    : rel.startsWith('settings/')
      ? 'setting_md'
      : rel.toLowerCase() === 'project.yaml'
        ? 'project_yaml'
        : 'other';
  return { relPath: rel, targetKind };
}

/**
 * Symlink- and containment-guarded optional UTF-8 reader (`#8` P2):
 * Enforces `assertStrictlyInside(projectDir, abs)` AND `realpathSync` verification
 * so symlinks/junctions pointing outside `projectDir` can NEVER be read.
 */
export function readOptionalUtf8SyncSafe(
  projectDir: string,
  relPath: string,
): { existed: boolean; content: string | null } {
  try {
    const abs = path.resolve(projectDir, relPath);
    assertStrictlyInside(projectDir, abs);
    if (!existsSync(abs)) return { existed: false, content: null };
    const realRoot = realpathSync(path.resolve(projectDir));
    const realTarget = realpathSync(abs);
    assertStrictlyInside(realRoot, realTarget);
    return { existed: true, content: readFileSync(realTarget, 'utf8') };
  } catch {
    return { existed: false, content: null };
  }
}

const ADULT_BLOCK_PATTERNS: readonly RegExp[] = [
  /<adult_only\b[^>]*>[\s\S]*?<\/adult_only>/gi,
  /<!--\s*adult[_-]only\s*:\s*start\s*-->[\s\S]*?<!--\s*adult[_-]only\s*:\s*end\s*-->/gi,
  /<!--\s*adult[_-]only\s*-->[\s\S]*?(?=\n#{1,6}\s|$)/gi,
];

function stripAdultBlocksIfGeneral(text: string, allowAdult: boolean): string {
  if (allowAdult || !text) return text;
  let out = text;
  for (const re of ADULT_BLOCK_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[RESTRICTED_TRACK_FILTERED]');
  }
  return out;
}

function positiveSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Resolves the verified context window tokens for a native generation request across
 * gateway hard limits, active ChatGPT Plan bounds, gateway model catalog, and shared model registry.
 * Returns `undefined` when genuinely unknown (never fabricates a 128K placeholder).
 */
export function resolveVerifiedContextWindowTokens(input: {
  readonly gatewayModel?: {
    readonly api?: unknown;
    readonly verifiedContextWindow?: unknown;
    readonly contextWindow?: unknown;
    readonly closureHardLimits?: { readonly contextWindow?: unknown };
  };
  readonly planHardLimitsContextWindow?: unknown;
  readonly modelId?: string;
}): number | undefined {
  const fromHardLimits = positiveSafeInt(input.gatewayModel?.closureHardLimits?.contextWindow);
  if (fromHardLimits !== undefined) return fromHardLimits;
  const fromPlan = positiveSafeInt(input.planHardLimitsContextWindow);
  if (fromPlan !== undefined) return fromPlan;
  const fromVerified = positiveSafeInt(input.gatewayModel?.verifiedContextWindow);
  if (fromVerified !== undefined) return fromVerified;
  if (input.gatewayModel?.api !== 'closure-gateway') {
    const fromGateway = positiveSafeInt(input.gatewayModel?.contextWindow);
    if (fromGateway !== undefined) return fromGateway;
  }
  if (typeof input.modelId === 'string' && input.modelId.trim()) {
    const fromRegistry = positiveSafeInt(resolveModelInfo(input.modelId).limits?.contextWindow);
    if (fromRegistry !== undefined) return fromRegistry;
  }
  return undefined;
}

/**
 * Computes step-level timing (`ttftMs`, `durationMs`, `streamDurationMs`) for tok/s calculation,
 * falling back to `messageDurationMs` when wall-clock timestamps are unavailable or zero.
 */
export function computeStepTiming(input: {
  readonly startedAtMs?: number;
  readonly firstDeltaAtMs?: number;
  readonly finishedAtMs: number;
  readonly messageDurationMs?: unknown;
}): PiNativeTurnTiming | undefined {
  const msgDuration =
    typeof input.messageDurationMs === 'number' &&
    Number.isFinite(input.messageDurationMs) &&
    input.messageDurationMs >= 0
      ? Math.round(input.messageDurationMs)
      : undefined;
  const ttftMs =
    input.startedAtMs !== undefined &&
    input.firstDeltaAtMs !== undefined &&
    input.firstDeltaAtMs >= input.startedAtMs
      ? Math.round(input.firstDeltaAtMs - input.startedAtMs)
      : undefined;
  const measuredDurationMs =
    input.startedAtMs !== undefined && input.finishedAtMs >= input.startedAtMs
      ? Math.round(input.finishedAtMs - input.startedAtMs)
      : undefined;
  const durationMs =
    measuredDurationMs !== undefined && measuredDurationMs > 0
      ? measuredDurationMs
      : (msgDuration ?? measuredDurationMs);
  const measuredStreamMs =
    input.firstDeltaAtMs !== undefined && input.finishedAtMs >= input.firstDeltaAtMs
      ? Math.round(input.finishedAtMs - input.firstDeltaAtMs)
      : undefined;
  const streamDurationMs =
    measuredStreamMs !== undefined && measuredStreamMs > 0
      ? measuredStreamMs
      : (durationMs ?? measuredStreamMs);
  if (ttftMs === undefined && durationMs === undefined && streamDurationMs === undefined)
    return undefined;
  return {
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(streamDurationMs !== undefined ? { streamDurationMs } : {}),
  };
}

/**
 * Drains queued mid-run author steering directives at a safe native `beforeRequest` boundary
 * (after active tool settlements finish) and formats them as an injected user message for the next step.
 */
export function drainMidRunSteeringForNativeRequest(input: {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly turnId: string;
  readonly nowMs: number;
}): UserMessage | undefined {
  try {
    const consumed = getDefaultRunSteeringManager().consumeAtSafeBoundary(
      input.sessionId,
      input.turnId,
      input.projectPath,
    );
    if (!consumed.consumed || !consumed.injectedPrompt) return undefined;
    return {
      role: 'user',
      content: consumed.injectedPrompt,
      timestamp: input.nowMs,
    };
  } catch {
    return undefined;
  }
}

function extractPiMessageText(message: Message): string {
  if (message.role === 'system') {
    const sys = message as SystemMessage;
    const base =
      typeof sys.content === 'string'
        ? sys.content
        : sys.content
            .map((part) => (part.type === 'text' ? (part as TextContent).text : ''))
            .join('');
    const sections = sys.sections
      ? Object.entries(sys.sections)
          .filter(([, value]) => typeof value === 'string' && value.length > 0)
          .map(([name, value]) => `[section:${name}] ${value}`)
          .join('\n')
      : '';
    return sections ? `${base}\n${sections}` : base;
  }
  if (message.role === 'user') {
    const user = message as UserMessage;
    if (typeof user.content === 'string') return user.content;
    return user.content.map((part) => (part.type === 'text' ? part.text : '[image]')).join('\n');
  }
  if (message.role === 'assistant') {
    const assistant = message as AssistantMessage;
    return assistant.content
      .map((part) =>
        part.type === 'text'
          ? part.text
          : part.type === 'thinking'
            ? part.thinking
            : `[toolCall:${part.name}]`,
      )
      .join('\n');
  }
  const tool = message as ToolResultMessage;
  return tool.content.map((part) => (part.type === 'text' ? part.text : '[image]')).join('\n');
}

/**
 * Records a real 4-tier `FinalContextInspector` snapshot directly from the prepared native LLM request
 * (`beforeRequest`), enforcing main-process `EffectiveRatingTrack` dual-track isolation.
 */
export function recordRealFinalContextSnapshotFromRequest(input: {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly turnId: string;
  readonly compactionEpoch: number;
  readonly contextWindowTokens: number;
  readonly messages: readonly Message[];
  readonly toolResultsFolded?: readonly string[];
  readonly revokedOmitted?: readonly string[];
  readonly lcmSummaryPresent?: boolean;
}): void {
  const ratingDecision = resolveProjectEffectiveRatingTrack(input.projectPath);
  const allowAdult = doesEffectiveRatingTrackAllowAdult(ratingDecision.track);

  const buckets: Record<ContextTierId, { tokens: number; itemCount: number; labels: string[] }> = {
    tier1_system_rules: { tokens: 0, itemCount: 0, labels: [`track:${ratingDecision.track}`] },
    tier2_story_canon_memory: { tokens: 0, itemCount: 0, labels: [] },
    tier3_active_task_tools: { tokens: 0, itemCount: 0, labels: [] },
    tier4_recent_dialogue_tail: { tokens: 0, itemCount: 0, labels: [] },
  };
  const pushLabel = (tier: ContextTierId, label: string): void => {
    if (buckets[tier].labels.length < 16 && !buckets[tier].labels.includes(label)) {
      buckets[tier].labels.push(label);
    }
  };

  const previewChunks: string[] = [];
  for (const message of input.messages) {
    const rawText = extractPiMessageText(message);
    const safeText = stripAdultBlocksIfGeneral(rawText, allowAdult);
    const msgTokens = Math.max(0, estimateMessageTokens(message));

    if (message.role === 'system') {
      const sys = message as SystemMessage;
      const memorySplitIdx = Math.min(
        ...[
          rawText.indexOf('<pinned_context>'),
          rawText.indexOf('<setting_context>'),
          rawText.indexOf('## Prior Context Summary'),
        ].filter((idx) => idx >= 0),
      );
      if (Number.isFinite(memorySplitIdx) && memorySplitIdx >= 0) {
        const prefixText = rawText.slice(0, memorySplitIdx);
        const memText = rawText.slice(memorySplitIdx);
        const prefixTokens = estimateTextTokens(prefixText);
        const memTokens = Math.max(0, msgTokens - prefixTokens);
        buckets.tier1_system_rules.tokens += prefixTokens;
        buckets.tier1_system_rules.itemCount += 1;
        pushLabel('tier1_system_rules', 'system:instructions');
        buckets.tier2_story_canon_memory.tokens += memTokens;
        buckets.tier2_story_canon_memory.itemCount += 1;
        pushLabel('tier2_story_canon_memory', 'system:canon-memory');
      } else {
        buckets.tier1_system_rules.tokens += msgTokens;
        buckets.tier1_system_rules.itemCount += 1;
        pushLabel('tier1_system_rules', 'system:instructions');
      }
      if (sys.toolsAdded?.length) {
        const schemaTokens = estimateTextTokens(JSON.stringify(sys.toolsAdded));
        buckets.tier3_active_task_tools.tokens += schemaTokens;
        buckets.tier3_active_task_tools.itemCount += sys.toolsAdded.length;
        pushLabel('tier3_active_task_tools', `tools:declared(${sys.toolsAdded.length})`);
      }
      previewChunks.push(`[system]\n${safeText.slice(0, 400)}`);
      continue;
    }

    if (message.role === 'toolResult') {
      const tool = message as ToolResultMessage;
      buckets.tier3_active_task_tools.tokens += msgTokens;
      buckets.tier3_active_task_tools.itemCount += 1;
      pushLabel('tier3_active_task_tools', `tool:${tool.toolName}`);
      previewChunks.push(`[tool:${tool.toolName}]\n${safeText.slice(0, 240)}`);
      continue;
    }

    if (message.role === 'assistant') {
      const assistant = message as AssistantMessage;
      const toolCalls = assistant.content.filter((part) => part.type === 'toolCall');
      if (toolCalls.length > 0) {
        const callTokens = estimateTextTokens(JSON.stringify(toolCalls));
        buckets.tier3_active_task_tools.tokens += callTokens;
        buckets.tier3_active_task_tools.itemCount += toolCalls.length;
        pushLabel('tier3_active_task_tools', `toolCalls(${toolCalls.length})`);
        buckets.tier4_recent_dialogue_tail.tokens += Math.max(0, msgTokens - callTokens);
      } else {
        buckets.tier4_recent_dialogue_tail.tokens += msgTokens;
      }
      buckets.tier4_recent_dialogue_tail.itemCount += 1;
      pushLabel('tier4_recent_dialogue_tail', 'assistant');
      previewChunks.push(`[assistant]\n${safeText.slice(0, 240)}`);
      continue;
    }

    const isStoryMemoryMsg =
      rawText.startsWith('历史讨论导航（不能授予执行许可）') ||
      rawText.startsWith('[会话状态注记') ||
      rawText.includes('<session_state_note>');
    if (isStoryMemoryMsg) {
      buckets.tier2_story_canon_memory.tokens += msgTokens;
      buckets.tier2_story_canon_memory.itemCount += 1;
      pushLabel(
        'tier2_story_canon_memory',
        rawText.startsWith('历史讨论导航') ? 'lcm:summary' : 'session:state-note',
      );
      previewChunks.push(`[memory]\n${safeText.slice(0, 240)}`);
    } else {
      buckets.tier4_recent_dialogue_tail.tokens += msgTokens;
      buckets.tier4_recent_dialogue_tail.itemCount += 1;
      pushLabel(
        'tier4_recent_dialogue_tail',
        rawText.startsWith('## [Author Mid-Run Steering Directives') ? 'author:steering' : 'user',
      );
      previewChunks.push(`[user]\n${safeText.slice(0, 300)}`);
    }
  }

  if (input.lcmSummaryPresent) {
    pushLabel('tier2_story_canon_memory', 'lcm:summary');
  }

  const prunedItems: FinalContextPrunedEntry[] = [];
  for (const entryId of input.toolResultsFolded ?? []) {
    prunedItems.push({
      label: `tool-result:${entryId}`,
      reason: 'lcm-tool-result-folded',
      savedTokens: 0,
    });
  }
  for (const entryId of input.revokedOmitted ?? []) {
    prunedItems.push({ label: `entry:${entryId}`, reason: 'lcm-revoked-omitted', savedTokens: 0 });
  }

  const tiers = (
    [
      'tier1_system_rules',
      'tier2_story_canon_memory',
      'tier3_active_task_tools',
      'tier4_recent_dialogue_tail',
    ] as const
  ).map((tier) => ({
    tier,
    tokens: buckets[tier].tokens,
    itemCount: buckets[tier].itemCount,
    labels: buckets[tier].labels,
  }));

  getDefaultFinalContextInspector().record({
    sessionId: input.sessionId,
    projectPath: input.projectPath,
    turnId: input.turnId,
    compactionEpoch: input.compactionEpoch,
    contextWindowTokens: input.contextWindowTokens,
    tiers,
    ...(prunedItems.length > 0 ? { prunedItems } : {}),
    rawPayloadPreview: previewChunks.join('\n\n'),
  });
}

/**
 * Production hook for `agent:stream-message` turns:
 * 1. Consumes pending mid-run steering directives at the safe turn boundary (`RunSteeringManager`);
 * 2. Runs the turn inside `runWithProjectSnapshot({ projectPath }, ...)` so single-turn reads
 *    hit the immutable `AsyncLocalStorage` snapshot cache;
 * 3. Only records a lightweight fallback `FinalContextInspector` snapshot when no real piDurable
 *    `beforeRequest` snapshot was recorded during execution (never overwrites or pollutes real snapshots).
 */
export async function runAgentStreamTurnWithCocreationHooks<T>(
  input: {
    readonly sessionId: string;
    readonly projectPath?: string;
    readonly turnId: string;
    readonly content: string;
  },
  execute: (effectiveContent: string) => Promise<T>,
): Promise<T> {
  let effectiveContent = input.content;
  const steering = getDefaultRunSteeringManager();
  try {
    const consumed = steering.consumeAtSafeBoundary(
      input.sessionId,
      input.turnId,
      input.projectPath,
    );
    if (consumed.consumed && consumed.injectedPrompt) {
      effectiveContent = `${consumed.injectedPrompt}\n\n${effectiveContent}`;
    }
  } catch {
    // Best-effort steering boundary consumption; never blocks turn start.
  }

  if (input.projectPath?.trim()) {
    const inspector = getDefaultFinalContextInspector();
    let beforeSlotSeq = 0;
    try {
      beforeSlotSeq = inspector.getLatestSlot(input.sessionId, input.projectPath)?.slotSeq ?? 0;
    } catch {
      beforeSlotSeq = 0;
    }
    const ratingDecision = resolveProjectEffectiveRatingTrack(input.projectPath);
    const volumeRetrospectiveHandoff = loadNextVolumeRetrospectiveHandoffForProject(
      input.projectPath,
      {
        targetTrack: ratingDecision.track,
      },
    );
    try {
      return await runWithProjectSnapshot(
        {
          projectPath: input.projectPath,
          targetTrack: ratingDecision.track,
          volumeRetrospectiveHandoff,
        },
        () => execute(effectiveContent),
      );
    } finally {
      try {
        const afterSlotSeq =
          inspector.getLatestSlot(input.sessionId, input.projectPath)?.slotSeq ?? 0;
        if (afterSlotSeq === beforeSlotSeq) {
          const ratingDecision = resolveProjectEffectiveRatingTrack(input.projectPath);
          const safePreview = stripAdultBlocksIfGeneral(
            effectiveContent,
            doesEffectiveRatingTrackAllowAdult(ratingDecision.track),
          );
          const tokens = estimateTextTokens(safePreview);
          inspector.record({
            sessionId: input.sessionId,
            projectPath: input.projectPath,
            turnId: input.turnId,
            compactionEpoch: 0,
            contextWindowTokens: 128_000,
            tiers: [
              {
                tier: 'tier4_recent_dialogue_tail',
                tokens,
                itemCount: 1,
                labels: [
                  `turn:${input.turnId}`,
                  'fallback:non-pi-durable',
                  `track:${ratingDecision.track}`,
                ],
              },
            ],
            rawPayloadPreview: safePreview,
          });
        }
      } catch {
        // Best-effort RAM-only fallback recording; never masks turn result or error.
      }
    }
  }
  return execute(effectiveContent);
}

/**
 * Production outer wrapper for `handleToolExecute`:
 * - Ensures an active `AsyncLocalStorage` project snapshot exists during tool execution;
 * - Marks `RunSteeringManager` tool-settlement boundaries (`beginToolSettlement` / `endToolSettlement`);
 * - Records direct file-mutating tool writes into `TurnWriteJournal` (for `#7` LIFO reverse undo);
 * - Stages suggest-mode non-applied diff proposals into `ProposalOverlayManager` (for `#3` overlay approval).
 */
export async function wrapToolExecutionWithCocreationHooks(
  req: ToolExecuteRequest,
  execute: () => Promise<ToolExecuteResponse>,
): Promise<ToolExecuteResponse> {
  const steering = getDefaultRunSteeringManager();
  const journal = getDefaultTurnWriteJournal();
  const overlay = getDefaultProposalOverlayManager();

  const target = DIRECT_JOURNALED_WRITE_TOOLS.has(req.toolId)
    ? inferToolTargetRelativePath(req.toolId, req.params, req.projectDir)
    : null;
  const before = target ? readOptionalUtf8SyncSafe(req.projectDir, target.relPath) : null;
  const originalRequestId = req.nativeTurnReference?.originalRequestId?.trim();
  const turnId = originalRequestId || `turn:${req.sessionId}`;
  const aliasTurnIds = originalRequestId
    ? [`turn:${req.sessionId}:${originalRequestId}`]
    : undefined;

  const runInner = async (): Promise<ToolExecuteResponse> => {
    steering.beginToolSettlement(req.sessionId);
    try {
      const res = await execute();
      if (target && before) {
        const after = readOptionalUtf8SyncSafe(req.projectDir, target.relPath);
        if (after.existed && after.content !== null && after.content !== before.content) {
          journal.recordWrite({
            sessionId: req.sessionId,
            turnId,
            ...(aliasTurnIds ? { aliasTurnIds } : {}),
            projectPath: req.projectDir,
            toolId: req.toolId,
            targetPath: target.relPath,
            targetKind: target.targetKind,
            existedBefore: before.existed,
            beforeSnapshot: before.content,
            afterContent: after.content,
          });
        } else if (
          typeof res.metadata?.content === 'string' &&
          res.metadata.content !== before.content &&
          res.metadata?.applied === false
        ) {
          overlay.stageProposal(`${req.sessionId}:${turnId}`, {
            projectPath: req.projectDir,
            toolId: req.toolId,
            targetPath: target.relPath,
            targetKind:
              target.targetKind === 'chapter' || target.targetKind === 'setting_md'
                ? target.targetKind
                : 'other',
            summary: res.title || req.toolId,
            beforeContent: before.content ?? '',
            afterContent: res.metadata.content,
            existedBefore: before.existed,
            selected: true,
          });
        }
      }
      return res;
    } finally {
      steering.endToolSettlement(req.sessionId);
    }
  };

  const toolChapterId =
    typeof req.params.chapterId === 'string'
      ? req.params.chapterId.trim()
      : typeof req.params.chapter_id === 'string'
        ? req.params.chapter_id.trim()
        : undefined;
  const toolEpisodeId =
    typeof req.params.episodeId === 'string'
      ? req.params.episodeId.trim()
      : typeof req.params.episode_id === 'string'
        ? req.params.episode_id.trim()
        : undefined;
  const ratingDecision = resolveProjectEffectiveRatingTrack(req.projectDir, {
    ...(toolChapterId ? { targetChapterId: toolChapterId } : {}),
    ...(toolEpisodeId ? { targetEpisodeId: toolEpisodeId } : {}),
  });
  const volumeRetrospectiveHandoff = loadNextVolumeRetrospectiveHandoffForProject(req.projectDir, {
    ...(toolChapterId ? { targetChapterId: toolChapterId } : {}),
    ...(toolEpisodeId ? { targetEpisodeId: toolEpisodeId } : {}),
    targetTrack: ratingDecision.track,
  });

  return runWithProjectSnapshot(
    {
      projectPath: req.projectDir,
      targetTrack: ratingDecision.track,
      volumeRetrospectiveHandoff,
    },
    runInner,
  );
}

function extractStyleInjectionTargets(artifacts: Record<string, unknown>): {
  readonly targetChapterId?: string;
  readonly targetEpisodeId?: string;
} {
  const nonEmpty = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;

  const enhancedTarget = artifacts.native_enhanced_chapter_target as
    | { chapterId?: unknown; episodeId?: unknown }
    | undefined;
  const briefInput = artifacts.chapter_brief_input as
    | { chapterId?: unknown; chapter_id?: unknown; episodeId?: unknown; episode_id?: unknown }
    | undefined;

  const targetChapterId =
    nonEmpty(artifacts.chapterId) ??
    nonEmpty(enhancedTarget?.chapterId) ??
    nonEmpty(briefInput?.chapterId) ??
    nonEmpty(briefInput?.chapter_id);
  const targetEpisodeId =
    nonEmpty(artifacts.episodeId) ??
    nonEmpty(enhancedTarget?.episodeId) ??
    nonEmpty(briefInput?.episodeId) ??
    nonEmpty(briefInput?.episode_id);

  return {
    ...(targetChapterId ? { targetChapterId } : {}),
    ...(targetEpisodeId ? { targetEpisodeId } : {}),
  };
}

/**
 * Production `#1` Style Learning chapter-chain injector (`#6` Shell side):
 * Mirrors `installWorldSimV2ChainArtifactInjector` — idempotently wraps `runtime.runChapterChain`
 * so `run.artifacts['style_revision_pairs']` is populated from `<projectDir>/.closure/project.sqlite`
 * strictly filtered by main-process `EffectiveRatingTrack` before `writer-node.ts` runs.
 */
export function installStyleRevisionPairsChainArtifactInjector(
  runtime: Pick<WorkflowRuntime, 'runChapterChain' | 'getSession'> | null | undefined,
): void {
  if (!runtime || typeof runtime !== 'object') return;
  if (typeof runtime.runChapterChain !== 'function') return;
  if (wrappedStyleChainRuntimes.has(runtime)) return;

  const originalRunChapterChain = runtime.runChapterChain.bind(runtime);
  const wrappedRunChapterChain: WorkflowRuntime['runChapterChain'] = async (
    parentSessionId,
    initialArtifacts,
    options,
  ) => {
    const isResumeWithEmptyArtifacts =
      Boolean(options?.resume?.fromSnapshot || options?.redo) &&
      (!initialArtifacts || Object.keys(initialArtifacts).length === 0);

    let enrichedArtifacts = initialArtifacts;
    let chainProjectPath: string | undefined;
    let chainRatingTrack:
      | ReturnType<typeof resolveProjectEffectiveRatingTrack>['track']
      | undefined;
    let chainVolumeHandoff: string | null = null;
    if (!isResumeWithEmptyArtifacts && initialArtifacts && typeof initialArtifacts === 'object') {
      try {
        const session =
          typeof runtime.getSession === 'function'
            ? runtime.getSession(parentSessionId)
            : undefined;
        const projectPath = session?.projectPath;
        if (projectPath) {
          chainProjectPath = projectPath;
          const artifactsRec = initialArtifacts as Record<string, unknown>;
          const targets = extractStyleInjectionTargets(artifactsRec);
          const ratingDecision = resolveProjectEffectiveRatingTrack(projectPath, targets);
          chainRatingTrack = ratingDecision.track;
          const patches: Record<string, unknown> = {};
          if (artifactsRec.style_revision_pairs === undefined) {
            const { loadApprovedStyleRevisionPairsForTrack } = await import(
              './cocreationKernelLedgerService'
            );
            const pairs = loadApprovedStyleRevisionPairsForTrack(projectPath, ratingDecision.track);
            if (pairs.length > 0) patches.style_revision_pairs = pairs;
          }
          if (
            artifactsRec.effective_author_opinions_block === undefined &&
            artifactsRec.hindsight_author_opinions_block === undefined &&
            !isShowcaseSandboxPath(projectPath) &&
            !isShowcaseSandboxTarget(projectPath)
          ) {
            try {
              const { compileEffectiveAuthorOpinionsBlock } = await import(
                '@closure/storage-engine/runtime/hindsight'
              );
              const opinions = await compileEffectiveAuthorOpinionsBlock({
                projectPath,
                chapterId: targets.targetChapterId ?? null,
                effectiveAllowAdult: ratingDecision.allowAdult,
                maxChars: 2400,
              });
              if (!opinions.sandboxShortCircuited && opinions.markdown.trim()) {
                patches.effective_author_opinions_block = opinions.markdown;
                patches.hindsight_author_opinions_block = opinions.markdown;
              }
            } catch {
              // Non-blocking best-effort fresh Hindsight opinion injection.
            }
          }
          if (artifactsRec.volume_retrospective_handoff === undefined) {
            chainVolumeHandoff = loadNextVolumeRetrospectiveHandoffForProject(projectPath, {
              ...targets,
              targetTrack: ratingDecision.track,
            });
            if (chainVolumeHandoff) patches.volume_retrospective_handoff = chainVolumeHandoff;
          } else if (typeof artifactsRec.volume_retrospective_handoff === 'string') {
            chainVolumeHandoff = artifactsRec.volume_retrospective_handoff;
          }
          if (Object.keys(patches).length > 0) {
            enrichedArtifacts = { ...initialArtifacts, ...patches };
          }
        }
      } catch {
        // Non-blocking best-effort style & volume-handoff injection; never blocks chapter chain startup.
      }
    }

    if (chainProjectPath) {
      return runWithProjectSnapshot(
        {
          projectPath: chainProjectPath,
          ...(chainRatingTrack ? { targetTrack: chainRatingTrack } : {}),
          volumeRetrospectiveHandoff: chainVolumeHandoff,
        },
        () => originalRunChapterChain(parentSessionId, enrichedArtifacts, options),
      );
    }
    return originalRunChapterChain(parentSessionId, enrichedArtifacts, options);
  };

  try {
    (runtime as { runChapterChain: WorkflowRuntime['runChapterChain'] }).runChapterChain =
      wrappedRunChapterChain;
    wrappedStyleChainRuntimes.add(runtime);
  } catch {
    // Ignore frozen/read-only test runtime stubs.
  }
}
