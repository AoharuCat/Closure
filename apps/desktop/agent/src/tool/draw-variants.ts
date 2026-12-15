import { z } from 'zod';
import {
  doesEffectiveRatingTrackAllowAdult,
  type EffectiveRatingTrack,
} from '@closure/shared-contracts';
import { getSession } from '../agent/session';
import {
  DrawVariantsError,
  MAX_DRAW_VARIANTS,
  MIN_DRAW_VARIANTS,
  getDefaultDrawVariantsScheduler,
  isShowcaseSandboxPath,
  normalizeProjectPathKey,
  type DrawVariantCandidate,
  type VariantGeneratorFn,
} from '../runtime/drawVariants';
import { isAuthorizedExecutionMode, type SessionPermissionMode } from '../runtime/toolPolicy';
import { generate } from '../provider/ipc-provider';
import { defineTool } from './define';

/**
 * W3A Phase 2 (#6): `draw_variants` tool definition (Level-2 deferred via `discover_tools`).
 * Pure top-level `z.object(...)` (zero `allOf`) for Draft-7 JSON Schema compatibility.
 */

export const drawVariantsDirectionSchema = z.object({
  id: z.string().min(1).optional().describe('Optional variant ID'),
  label: z
    .string()
    .min(1)
    .max(80)
    .describe('Direction label (e.g. "Taut Suspense", "Fast Action", "Interior Focus")'),
  stylePrompt: z
    .string()
    .min(1)
    .max(2000)
    .describe('Style, perspective, or pacing instruction for this variant'),
  focusTags: z.array(z.string().min(1)).max(8).optional().describe('Optional focus tags'),
});

export const drawVariantsInputSchema = z.object({
  action: z
    .enum(['draw', 'inspect', 'commit'])
    .default('draw')
    .describe(
      'Operation: draw (generate 2-10 parallel style/opening/scenario variants with Bradley-Terry ranking without writing files), inspect (view an existing variant session), or commit (adopt / hybrid_synthesize / critique_and_regenerate).',
    ),
  mode: z
    .enum(['standard', 'opening', 'scenario_pivot'])
    .optional()
    .describe(
      'Generation mode: standard (explicit directions), opening (Opening Arena, defaults to 5 orthogonal opening strategies), or scenario_pivot (three-way staging pivot paradigms).',
    ),
  variantCount: z
    .number()
    .int()
    .min(MIN_DRAW_VARIANTS)
    .max(MAX_DRAW_VARIANTS)
    .optional()
    .describe(
      `Optional variant count (${MIN_DRAW_VARIANTS}-${MAX_DRAW_VARIANTS}; defaults to 5 in opening mode, 3 in scenario_pivot mode)`,
    ),
  directorConstraints: z
    .array(
      z.enum([
        'lower_volume_undercurrent',
        'zero_psych_pure_action',
        'foil_noise_buffer',
        'moving_stage',
      ]),
    )
    .max(4)
    .optional()
    .describe(
      'Optional scenario/staging director constraints (lower-volume undercurrent, zero-psych pure action, foil-noise buffer, or moving stage)',
    ),
  antiClicheBlacklist: z
    .array(z.string().min(1).max(80))
    .max(24)
    .optional()
    .describe('Optional cross-variant anti-cliché phrases to prevent clone openings'),
  maxConcurrency: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe('Optional bounded generation concurrency (1-5, default 3)'),
  chapterId: z
    .string()
    .min(1)
    .optional()
    .describe('Target chapter ID for committing or baseline comparison'),
  basePrompt: z
    .string()
    .min(1)
    .max(8000)
    .optional()
    .describe('Required for draw: writing task and plot requirements for the passage'),
  baselineText: z
    .string()
    .max(100_000)
    .optional()
    .describe('Optional reference passage for diff summary and integrity checking'),
  directions: z
    .array(drawVariantsDirectionSchema)
    .min(MIN_DRAW_VARIANTS)
    .max(MAX_DRAW_VARIANTS)
    .optional()
    .describe(
      `For standard mode: ${MIN_DRAW_VARIANTS}-${MAX_DRAW_VARIANTS} distinct style or narrative directions (optional in opening / scenario_pivot modes)`,
    ),
  drawSessionId: z
    .string()
    .min(1)
    .optional()
    .describe('Required for inspect and commit: session ID returned by draw'),
  winnerVariantId: z
    .string()
    .min(1)
    .optional()
    .describe('Required for adopt commit: author-selected winning variant ID'),
  commitAction: z
    .enum(['adopt', 'hybrid_synthesize', 'critique_and_regenerate'])
    .optional()
    .describe(
      'Commit action: adopt (default), hybrid_synthesize (merge 2+ variants), or critique_and_regenerate (retain opinion to Hindsight and regenerate)',
    ),
  selectedVariantIds: z
    .array(z.string().min(1))
    .min(2)
    .max(MAX_DRAW_VARIANTS)
    .optional()
    .describe('For hybrid_synthesize: 2+ variant IDs to synthesize'),
  beatInstructions: z
    .string()
    .max(4000)
    .optional()
    .describe('Optional beat merge instructions for hybrid_synthesize'),
  critique: z
    .string()
    .min(1)
    .max(4000)
    .optional()
    .describe('Author critique to retain in Hindsight before regenerating'),
  positiveReplacement: z
    .string()
    .max(600)
    .optional()
    .describe('Optional positive replacement cue for critique_and_regenerate'),
  autoCreateChapterIfMissing: z
    .boolean()
    .optional()
    .describe('Auto-create target chapter in project.yaml on adopt when missing'),
  expectedBaselineHash: z
    .string()
    .min(16)
    .optional()
    .describe('Optional for commit: expected baseline content hash for conflict checking'),
  requireAdultTrack: z
    .boolean()
    .optional()
    .describe('Whether to require adult content track (refused if not allowed by project rating)'),
});

export type DrawVariantsInput = z.infer<typeof drawVariantsInputSchema>;

let _customVariantGenerator: VariantGeneratorFn | undefined;

/** Test / W3B host injection seam for custom variant generation. */
export function setDrawVariantGeneratorForTest(fn: VariantGeneratorFn | undefined): void {
  _customVariantGenerator = fn;
}

const VALID_RATING_TRACKS = new Set<EffectiveRatingTrack>([
  'all_ages',
  'adult_only',
  'dual_track_public',
  'dual_track_adult',
]);

function resolveEffectiveRatingTrack(readContext: unknown): EffectiveRatingTrack {
  if (!readContext || typeof readContext !== 'object') return 'all_ages';
  const rec = readContext as { effectiveRatingTrack?: unknown; allowAdult?: unknown };
  if (
    typeof rec.effectiveRatingTrack === 'string' &&
    VALID_RATING_TRACKS.has(rec.effectiveRatingTrack as EffectiveRatingTrack)
  ) {
    return rec.effectiveRatingTrack as EffectiveRatingTrack;
  }
  return rec.allowAdult === true ? 'adult_only' : 'all_ages';
}

function resolveToolPermissionMode(ctx: {
  sessionId: string;
  permissionMode?: SessionPermissionMode;
}): SessionPermissionMode {
  return ctx.permissionMode ?? getSession(ctx.sessionId)?.permissionMode ?? 'discussion';
}

function createDefaultVariantGenerator(sessionId?: string): VariantGeneratorFn {
  const normalizedSessionId =
    typeof sessionId === 'string' && sessionId.trim().length > 0 ? sessionId.trim() : undefined;
  return async (req) => {
    const system = [
      'You are executing Closure Draw Mode / Opening Arena variant generation.',
      ...(req.mode ? [`Mode: ${req.mode}`] : []),
      `Variant Label: ${req.direction.label}`,
      `Style Direction: ${req.direction.stylePrompt}`,
      ...(req.peerDirections?.length
        ? [
            `Differentiate sharply from peer variants: ${req.peerDirections.map((p) => p.label).join(' / ')}`,
          ]
        : []),
      ...(req.antiClicheBlacklist?.length
        ? [`Anti-Cliché Blacklist (FORBIDDEN phrases): ${req.antiClicheBlacklist.join('、')}`]
        : []),
      !doesEffectiveRatingTrackAllowAdult(req.effectiveRatingTrack)
        ? 'Rating Track: ALL_AGES (strictly all-ages, zero explicit adult content).'
        : 'Rating Track: ADULT.',
      'Output ONLY the drafted narrative prose without meta-commentary.',
    ].join('\n');

    const userText = [
      ...(req.groundedContext?.trim()
        ? [`[Grounded Book & Chapter Context]\n${req.groundedContext.trim()}`]
        : []),
      req.basePrompt,
      ...(req.baselineText ? [`[Reference Baseline Passage]\n${req.baselineText}`] : []),
    ].join('\n\n');

    const res = await generate(
      [{ id: `draw_${req.variantId}`, role: 'user', content: userText, createdAt: Date.now() }],
      system,
      [],
      req.abort,
      {
        taskType: 'draw-variants',
        ...(normalizedSessionId ? { sessionId: normalizedSessionId } : {}),
      },
    );
    return res.content;
  };
}

export const drawVariantsTool = defineTool<DrawVariantsInput>({
  id: 'draw_variants',
  description:
    'Generate 2-10 parallel prose variants (standard style draw, Opening Arena default-5 strategies, or Scenario/Staging Pivot three-way staging paradigms) with Bradley-Terry blind ranking, comparison metrics, and diffs. Drawing writes nothing to disk; after the author selects a winner, commit saves only the winning variant. Respects read-only demo sandboxes and project content ratings.',
  parameters: drawVariantsInputSchema,
  async execute(params, ctx) {
    const scheduler = getDefaultDrawVariantsScheduler();
    const action = params.action ?? 'draw';
    const effectiveRatingTrack = resolveEffectiveRatingTrack(ctx.readContext);
    const permissionMode = resolveToolPermissionMode(
      ctx as { sessionId: string; permissionMode?: SessionPermissionMode },
    );

    try {
      if (action === 'draw') {
        const mode = params.mode ?? 'standard';
        const needsExplicitDirections = mode === 'standard';
        if (
          !params.basePrompt ||
          (needsExplicitDirections &&
            (!params.directions || params.directions.length < MIN_DRAW_VARIANTS))
        ) {
          return {
            title: 'draw_variants(draw)',
            output: `draw_variants(action="draw") 需要提供 basePrompt${needsExplicitDirections ? ` 与 ${MIN_DRAW_VARIANTS}–${MAX_DRAW_VARIANTS} 个 directions` : ''}。`,
            metadata: { ok: false, reason: 'missing-draw-inputs' },
          };
        }
        const session = await scheduler.draw({
          projectPath: ctx.projectPath,
          targetChapterId: params.chapterId,
          mode,
          variantCount: params.variantCount,
          directorConstraints: params.directorConstraints,
          antiClicheBlacklist: params.antiClicheBlacklist,
          maxConcurrency: params.maxConcurrency,
          basePrompt: params.basePrompt,
          baselineText: params.baselineText,
          directions: params.directions,
          generator: _customVariantGenerator ?? createDefaultVariantGenerator(ctx.sessionId),
          abort: ctx.abort,
          isShowcaseSandbox: isShowcaseSandboxPath(ctx.projectPath),
          effectiveRatingTrack,
          requireAdultTrack: params.requireAdultTrack,
        });

        const summaryLines = [
          `## Draw Mode 多候选抽卡完成（模式：${session.mode ?? 'standard'}，会话：${session.drawSessionId}，共 ${session.variants.length} 候选，未落盘）`,
          ...session.variants.map((v) =>
            v.status === 'ok'
              ? `- **${v.variantId}**「${v.label}」${v.blindRank ? ` [#${v.blindRank} BT:${v.bradleyTerryScore ?? '-'} 签约:${v.signingScore ?? '-'}]` : ''}：${v.metrics.charCount} 字 | 对话占比 ${Math.round(v.metrics.dialogueRatio * 100)}% | 均句长 ${v.metrics.avgSentenceLength} | 词汇多样度 ${v.metrics.lexicalDiversity} | sha256:${v.contentSha256.slice(0, 10)}`
              : `- **${v.variantId}**「${v.label}」：生成失败（${v.error ?? 'unknown'}）`,
          ),
          '',
          '_请由作者对比选择胜出候选（adopt / hybrid_synthesize / critique_and_regenerate）后再提交落盘。_',
        ];
        return {
          title: `draw_variants(${session.drawSessionId})`,
          output: summaryLines.join('\n'),
          metadata: {
            ok: session.variants.some((v) => v.status === 'ok'),
            drawSessionId: session.drawSessionId,
            mode: session.mode,
            effectiveRatingTrack: session.effectiveRatingTrack,
            variants: session.variants,
            pairwiseDivergence: session.pairwiseDivergence,
            arenaRanking: session.arenaRanking,
            committed: false,
          },
        };
      }

      if (action === 'inspect') {
        if (!params.drawSessionId) {
          return {
            title: 'draw_variants(inspect)',
            output: 'draw_variants(action="inspect") 需要提供 drawSessionId。',
            metadata: { ok: false, reason: 'missing-draw-session-id' },
          };
        }
        const session = scheduler.getSession(params.drawSessionId);
        if (!session) {
          return {
            title: 'draw_variants(inspect)',
            output: `未找到抽卡会话 "${params.drawSessionId}"。`,
            metadata: { ok: false, reason: 'draw-session-not-found' },
          };
        }
        if (
          normalizeProjectPathKey(session.projectPath) !== normalizeProjectPathKey(ctx.projectPath)
        ) {
          return {
            title: 'draw_variants(inspect)',
            output: 'draw_variants: draw session belongs to a different project.',
            metadata: { ok: false, reason: 'project-mismatch' },
          };
        }
        if (
          doesEffectiveRatingTrackAllowAdult(session.effectiveRatingTrack) &&
          !doesEffectiveRatingTrackAllowAdult(effectiveRatingTrack)
        ) {
          return {
            title: 'draw_variants(inspect)',
            output:
              'draw_variants: adult-track draw session cannot be inspected under all-ages track.',
            metadata: { ok: false, reason: 'rating-track-blocked' },
          };
        }
        return {
          title: `draw_variants(inspect:${session.drawSessionId})`,
          output: JSON.stringify({
            drawSessionId: session.drawSessionId,
            committed: session.committed,
            winnerVariantId: session.winnerVariantId ?? null,
            variants: session.variants.map((v) => ({
              variantId: v.variantId,
              label: v.label,
              status: v.status,
              metrics: v.metrics,
              contentSha256: v.contentSha256,
            })),
          }),
          metadata: { ok: true, session },
        };
      }

      // action === 'commit' — MUST go through scheduler.commitWinner() / scheduler.draw() for full sandbox,
      // permissionMode, projectPath ownership, dual-track, and double-commit enforcement.
      const commitAction = params.commitAction ?? 'adopt';
      if (!params.drawSessionId) {
        return {
          title: 'draw_variants(commit)',
          output: 'draw_variants(action="commit") 需要提供 drawSessionId。',
          metadata: { ok: false, reason: 'missing-commit-selection' },
        };
      }
      const existingSession = scheduler.getSession(params.drawSessionId);
      const targetChapterId = params.chapterId ?? existingSession?.targetChapterId;

      if (commitAction === 'critique_and_regenerate') {
        const critique = params.critique?.trim();
        if (!critique) {
          return {
            title: 'draw_variants(commit)',
            output: 'draw_variants(commitAction="critique_and_regenerate") 需要提供非空 critique。',
            metadata: { ok: false, reason: 'missing-critique' },
          };
        }
        if (!existingSession) {
          throw new DrawVariantsError(
            'draw-session-not-found',
            `draw-variants: session "${params.drawSessionId}" not found`,
          );
        }
        if (
          normalizeProjectPathKey(existingSession.projectPath) !==
          normalizeProjectPathKey(ctx.projectPath)
        ) {
          throw new DrawVariantsError(
            'project-mismatch',
            'draw-variants: draw session belongs to a different project',
          );
        }
        if (!isAuthorizedExecutionMode(permissionMode)) {
          throw new DrawVariantsError(
            'permission-denied',
            `draw-variants: regenerate requires execution/auto permission, got "${permissionMode}"`,
          );
        }
        const regenerated = await scheduler.draw({
          projectPath: ctx.projectPath,
          targetChapterId,
          mode: existingSession.mode,
          directorConstraints: existingSession.directorConstraints,
          antiClicheBlacklist: existingSession.antiClicheBlacklist,
          basePrompt:
            `${existingSession.basePrompt ?? ''}\n\n[作者最新批评与迭代要求]\n${critique}`.trim(),
          baselineText: existingSession.baselineText,
          directions: existingSession.directions,
          generator: _customVariantGenerator ?? createDefaultVariantGenerator(ctx.sessionId),
          abort: ctx.abort,
          isShowcaseSandbox: isShowcaseSandboxPath(ctx.projectPath),
          effectiveRatingTrack,
          requireAdultTrack: params.requireAdultTrack ?? existingSession.requireAdultTrack,
        });
        return {
          title: `draw_variants(critique_and_regenerate:${regenerated.drawSessionId})`,
          output: `已按批评意见重新生成 ${regenerated.variants.length} 份候选（新会话：${regenerated.drawSessionId}）。`,
          metadata: {
            ok: regenerated.variants.some((v) => v.status === 'ok'),
            type: 'draw_variant_regenerate',
            commitAction,
            drawSessionId: regenerated.drawSessionId,
            critique,
            regeneratedSession: regenerated,
            committed: false,
          },
        };
      }

      let winnerVariantId = params.winnerVariantId?.trim() ?? '';
      let overrideContent: string | undefined;
      if (commitAction === 'hybrid_synthesize') {
        const ids = Array.from(
          new Set((params.selectedVariantIds ?? []).map((id) => id.trim()).filter(Boolean)),
        );
        if (ids.length < 2) {
          return {
            title: 'draw_variants(commit)',
            output:
              'draw_variants(commitAction="hybrid_synthesize") 需要提供至少 2 个 selectedVariantIds。',
            metadata: { ok: false, reason: 'missing-selected-variants' },
          };
        }
        if (!existingSession) {
          throw new DrawVariantsError(
            'draw-session-not-found',
            `draw-variants: session "${params.drawSessionId}" not found`,
          );
        }
        if (
          normalizeProjectPathKey(existingSession.projectPath) !==
          normalizeProjectPathKey(ctx.projectPath)
        ) {
          throw new DrawVariantsError(
            'project-mismatch',
            'draw-variants: draw session belongs to a different project',
          );
        }
        if (isShowcaseSandboxPath(ctx.projectPath)) {
          throw new DrawVariantsError(
            'showcase-sandbox-readonly',
            'draw-variants: showcase sandbox project is strictly read-only',
          );
        }
        if (!isAuthorizedExecutionMode(permissionMode)) {
          throw new DrawVariantsError(
            'permission-denied',
            `draw-variants: hybrid_synthesize requires execution/auto permission, got "${permissionMode}"`,
          );
        }
        if (
          doesEffectiveRatingTrackAllowAdult(existingSession.effectiveRatingTrack) &&
          !doesEffectiveRatingTrackAllowAdult(effectiveRatingTrack)
        ) {
          throw new DrawVariantsError(
            'rating-track-blocked',
            'draw-variants: cannot commit an adult-track draw session onto an all-ages track',
          );
        }
        if (existingSession.committed) {
          throw new DrawVariantsError(
            'already-committed',
            `draw-variants: session "${existingSession.drawSessionId}" was already committed`,
          );
        }
        const picked = ids
          .map((id) =>
            existingSession.variants.find((v) => v.variantId === id && v.status === 'ok'),
          )
          .filter((v): v is DrawVariantCandidate => Boolean(v));
        if (picked.length < 2) {
          throw new DrawVariantsError(
            'variant-not-found',
            'draw-variants: selected variants missing or failed',
          );
        }
        const generator = _customVariantGenerator ?? createDefaultVariantGenerator(ctx.sessionId);
        const synthesisPrompt = [
          '请融合以下多个候选版本的核心优点，合成一篇声线统一、连贯自然的正文。',
          ...(params.beatInstructions?.trim()
            ? [`作者融合指令：${params.beatInstructions.trim()}`]
            : []),
          ...picked.map((v, i) => `【候选 ${i + 1} · ${v.label}】\n${v.text}`),
        ].join('\n\n');
        overrideContent = await generator({
          variantId: `hybrid_${ids.slice(0, 3).join('_')}`,
          index: 0,
          direction: {
            id: 'hybrid_synthesize',
            label: '融合合成方案',
            stylePrompt: params.beatInstructions?.trim() || '融合多候选优点形成统一终稿',
          },
          basePrompt: synthesisPrompt,
          effectiveRatingTrack,
          mode: existingSession.mode,
          abort: ctx.abort,
        });
        winnerVariantId = `hybrid_${ids.slice(0, 3).join('_')}`;
      } else if (!winnerVariantId) {
        return {
          title: 'draw_variants(commit)',
          output: 'draw_variants(action="commit") 需要提供 drawSessionId 与 winnerVariantId。',
          metadata: { ok: false, reason: 'missing-commit-selection' },
        };
      }

      let committedWinner: DrawVariantCandidate | undefined;
      let committedContent = '';

      const committed = await scheduler.commitWinner({
        drawSessionId: params.drawSessionId,
        winnerVariantId,
        projectPath: ctx.projectPath,
        ...(targetChapterId
          ? { targetRelativePath: `chapters/${targetChapterId.replace(/\.md$/i, '')}.md` }
          : {}),
        effectiveRatingTrack,
        permissionMode,
        isShowcaseSandbox: isShowcaseSandboxPath(ctx.projectPath),
        expectedBaselineHash: params.expectedBaselineHash,
        ...(overrideContent ? { overrideContent } : {}),
        writer: {
          writeWinner: async (content, winner) => {
            committedContent = content;
            committedWinner = winner;
          },
        },
      });

      return {
        title: `draw_variants(${commitAction}:${committed.winnerVariantId})`,
        output: `已选定胜出候选 ${committed.winnerVariantId}「${committedWinner?.label ?? committed.winnerVariantId}」（${committed.charCount} 字，sha256:${committed.contentSha256.slice(0, 12)}），等待宿主执行落盘。`,
        metadata: {
          ok: true,
          type: 'draw_variant_selection',
          commitAction,
          drawSessionId: committed.drawSessionId,
          winnerVariantId: committed.winnerVariantId,
          chapterId: targetChapterId,
          content: committedContent,
          contentSha256: committed.contentSha256,
          discardedVariantIds: committed.discardedVariantIds,
          committed: true,
        },
      };
    } catch (err) {
      if (err instanceof DrawVariantsError) {
        return {
          title: `draw_variants(${action})`,
          output: err.message,
          metadata: { ok: false, reason: err.code },
        };
      }
      throw err;
    }
  },
});
