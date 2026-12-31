import { z } from 'zod';
import {
  CONDITIONAL_FEEDBACK_SCOPES,
  writingRulesConfigSchema,
  type ClosureDesktopApi,
  type EffectiveRatingTrackDecision,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { evaluateWritingRulesDryRun } from '@closure/desktop-agent';
import { readWritingRulesSync } from './toolHandlers/cardSchemaAndGraphHandlers';
import { resolveProjectEffectiveRatingTrack } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';

const WRITING_RULES_DRY_RUN_CHANNEL = 'writing-rules:dry-run' as const;

type DryRunInput = Parameters<ClosureDesktopApi['setting']['dryRunWritingRules']>[0];
type DryRunResult = Awaited<ReturnType<ClosureDesktopApi['setting']['dryRunWritingRules']>>;

const dryRunWritingRulesInputSchema = z
  .object({
    projectPath: z.string().trim().min(1),
    sampleDraftText: z.string().max(100_000).optional(),
    applyTo: z.enum(CONDITIONAL_FEEDBACK_SCOPES).optional(),
    chapterId: z.string().trim().min(1).max(160).nullable().optional(),
    episodeId: z.string().trim().min(1).max(160).nullable().optional(),
    chapterKind: z.string().trim().min(1).max(64).nullable().optional(),
    characterIds: z.array(z.string().trim().min(1).max(120)).max(64).optional(),
    philosophyLenses: z.array(z.string().trim().min(1).max(120)).max(32).optional(),
    sceneTags: z.array(z.string().trim().min(1).max(120)).max(64).optional(),
    includeEphemeralNote: z.boolean().optional(),
  })
  .strict();

export interface WritingRulesDryRunIpcDeps {
  readonly readWritingRules?: (projectPath: string) => WritingRulesConfig | null;
  readonly resolveEffectiveTrack?: (
    projectPath: string,
    targetChapterId?: string,
  ) => EffectiveRatingTrackDecision;
  readonly nowIso?: () => string;
}

export interface RegisterWritingRulesDryRunIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly deps?: WritingRulesDryRunIpcDeps;
}

export function runWritingRulesDryRunForProject(
  rawInput: DryRunInput,
  ctx: { projectPath?: string; ratingTrack?: EffectiveRatingTrackDecision } = {},
  deps: WritingRulesDryRunIpcDeps = {},
): DryRunResult {
  const input = dryRunWritingRulesInputSchema.parse(rawInput);
  const projectPath = ctx.projectPath ?? input.projectPath;
  const targetChapterId = input.chapterId ?? undefined;

  // Fail-closed: always derive allowAdult from main-process authoritative project track.
  const effectiveTrack =
    ctx.ratingTrack ??
    (deps.resolveEffectiveTrack
      ? deps.resolveEffectiveTrack(projectPath, targetChapterId)
      : resolveProjectEffectiveRatingTrack(projectPath, {
          ...(targetChapterId ? { targetChapterId } : {}),
        }));

  const loadedRules = (deps.readWritingRules ?? readWritingRulesSync)(projectPath);
  const rulesConfig: WritingRulesConfig = loadedRules ?? writingRulesConfigSchema.parse({});

  // Strictly zero disk writes, zero ephemeralRevisionNote consumption, zero LLM calls.
  const evaluated = evaluateWritingRulesDryRun({
    rulesConfig,
    context: {
      applyTo: input.applyTo ?? 'write',
      allowAdult: effectiveTrack.allowAdult,
      ...(input.chapterId !== undefined ? { chapterId: input.chapterId } : {}),
      ...(input.episodeId !== undefined ? { episodeId: input.episodeId } : {}),
      ...(input.chapterKind !== undefined ? { chapterKind: input.chapterKind } : {}),
      ...(input.characterIds ? { characterIds: input.characterIds } : {}),
      ...(input.philosophyLenses ? { philosophyLenses: input.philosophyLenses } : {}),
      ...(input.sceneTags ? { sceneTags: input.sceneTags } : {}),
    },
    ttlOptions: {
      currentEpisodeId: input.episodeId ?? input.chapterId ?? undefined,
      nowIso: (deps.nowIso ?? (() => new Date().toISOString()))(),
    },
    ...(input.sampleDraftText !== undefined ? { sampleDraftText: input.sampleDraftText } : {}),
    includeEphemeralNote: input.includeEphemeralNote ?? true,
  });

  return effectiveTrack.allowAdult
    ? evaluated
    : { ...evaluated, effectiveRatingTrack: effectiveTrack, allowAdult: false };
}

export function registerWritingRulesDryRunIpc(
  options: RegisterWritingRulesDryRunIpcOptions = {},
): DomainActionRegistrar {
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'project-bound',
    redactDto: true,
    ...options.registrarDefaults,
  });

  registrar.action<[DryRunInput], DryRunResult>({
    channel: WRITING_RULES_DRY_RUN_CHANNEL,
    schema: dryRunWritingRulesInputSchema,
    sandboxWrite: 'allow',
    pathScope: 'read',
    dualTrack: (_e, _p, input) => ({
      ...(input.chapterId ? { targetChapterId: input.chapterId } : {}),
    }),
    projectLock: false,
    handler: (ctx, input) =>
      runWritingRulesDryRunForProject(
        input,
        {
          projectPath: ctx.projectPath ?? input.projectPath,
          ratingTrack: ctx.ratingTrack,
        },
        options.deps,
      ),
  });

  return registrar;
}
