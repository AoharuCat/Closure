import {
  TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY,
  TAVERN_SOVEREIGNTY_ARTIFACT_KEY,
  resolveEffectiveRelaxedAuditDimensions,
  type TavernSovereigntyRuntimeOptions,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import {
  doesEffectiveRatingTrackAllowAdult,
  isAnyTavernTrackEnabled,
  resolveTavernBindingForTrack,
  type EnhancedPolicyTrack,
} from '@closure/shared-contracts';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../../../ipc/showcaseExecutionPolicy';
import { resolveChapterChainSovereigntySlots } from '../compiler';
import {
  getDefaultTavernAssetStore,
  readProjectTavernBinding,
  type TavernAssetStore,
} from '../store';
import { readWritingRulesDigest } from '../store/runtimeSupport';

const wrappedTavernSovereigntyRuntimes = new WeakSet<object>();

export function resolveTavernSovereigntyForChapterChain(
  projectPath: string,
  options?: {
    readonly targetChapterId?: string;
    readonly scene?: 'chapter_draft' | 'chapter_revision';
    readonly readBinding?: typeof readProjectTavernBinding;
    readonly resolveRatingTrack?: typeof resolveProjectEffectiveRatingTrack;
    readonly assetStore?: Pick<
      TavernAssetStore,
      'isModuleUnlocked' | 'getPreset' | 'findLatestRoutingMatrixForPreset'
    >;
  },
): {
  readonly sovereignty: TavernSovereigntyRuntimeOptions;
  readonly relaxedAuditDimensions: string[];
} | null {
  const trimmedPath = typeof projectPath === 'string' ? projectPath.trim() : '';
  if (!trimmedPath || isShowcaseSandboxTarget(trimmedPath)) return null;
  let rawBinding: ReturnType<typeof readProjectTavernBinding>;
  try {
    rawBinding = (options?.readBinding ?? readProjectTavernBinding)(trimmedPath);
  } catch {
    return null;
  }
  if (!isAnyTavernTrackEnabled(rawBinding)) return null;

  const trackDecision = (options?.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack)(
    trimmedPath,
    options?.targetChapterId ? { targetChapterId: options.targetChapterId } : undefined,
  );
  const allowAdult =
    trackDecision.allowAdult && doesEffectiveRatingTrackAllowAdult(trackDecision.track);
  const policyTrack: EnhancedPolicyTrack = allowAdult ? 'r18' : 'all_ages';
  const binding = resolveTavernBindingForTrack(rawBinding, policyTrack);
  if (!(allowAdult ? binding.enabledTracks.r18 : binding.enabledTracks.allAges)) return null;

  const scene = options?.scene ?? 'chapter_draft';
  const sceneOverride = binding.sceneOverrides?.[scene];
  if (sceneOverride?.enabled === false) return null;

  let store = options?.assetStore;
  if (!store) {
    try {
      store = getDefaultTavernAssetStore();
    } catch {
      return null;
    }
  }
  if (!store.isModuleUnlocked()) return null;

  const styleSovereignty = binding.styleSovereignty;
  const activePresetId =
    sceneOverride?.presetId !== undefined ? sceneOverride.presetId : binding.activePresetId;
  const preset = activePresetId
    ? (() => {
        try {
          return store.getPreset(activePresetId);
        } catch {
          return null;
        }
      })()
    : null;
  const hasInlineCustomPrompt = Boolean(
    binding.inlineCustomPrompt?.enabled && binding.inlineCustomPrompt.content.trim().length > 0,
  );
  if (!preset && !hasInlineCustomPrompt) return null;

  const cachedMatrix = preset
    ? (() => {
        try {
          return store.findLatestRoutingMatrixForPreset(preset.id);
        } catch {
          return null;
        }
      })()
    : null;
  const rules = readWritingRulesDigest(trimmedPath);
  const { replacedSlots, relaxedAuditDimensions: rawRelaxed } = resolveChapterChainSovereigntySlots(
    {
      preset,
      cachedMatrix,
      binding,
      writingRulesSha256: rules.sha256,
      closurePromptVersion: 'closure-prompts-v1',
    },
  );

  const sovereignty: TavernSovereigntyRuntimeOptions = {
    enabled: true,
    styleSovereignty,
    replacedSlots,
    relaxedAuditDimensions: rawRelaxed,
    pureProsePhase2: styleSovereignty === 'tavern_auto_yield' && Boolean(preset),
    role: 'prose_writer',
    bindingStyleSovereignty: styleSovereignty,
  };
  const relaxedAuditDimensions = resolveEffectiveRelaxedAuditDimensions(sovereignty);
  return {
    sovereignty: { ...sovereignty, relaxedAuditDimensions },
    relaxedAuditDimensions,
  };
}

export function installTavernSovereigntyChainArtifactInjector(
  runtime: Pick<WorkflowRuntime, 'runChapterChain' | 'getSession'> | null | undefined,
): void {
  if (!runtime || typeof runtime !== 'object') return;
  if (typeof runtime.runChapterChain !== 'function') return;
  if (wrappedTavernSovereigntyRuntimes.has(runtime)) return;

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
    if (!isResumeWithEmptyArtifacts && initialArtifacts && typeof initialArtifacts === 'object') {
      try {
        const session =
          typeof runtime.getSession === 'function'
            ? runtime.getSession(parentSessionId)
            : undefined;
        const projectPath = session?.projectPath;
        const artifactsRec = initialArtifacts as Record<string, unknown>;
        if (projectPath && artifactsRec[TAVERN_SOVEREIGNTY_ARTIFACT_KEY] === undefined) {
          const extractNonEmpty = (val: unknown): string | undefined =>
            typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
          const targetChapterId =
            extractNonEmpty(artifactsRec.target_chapter_id) ??
            extractNonEmpty(artifactsRec.chapter_id) ??
            extractNonEmpty(
              (artifactsRec.native_enhanced_chapter_target as { chapterId?: unknown } | undefined)
                ?.chapterId,
            ) ??
            extractNonEmpty(
              (artifactsRec.chapter_brief_input as { chapterId?: unknown } | undefined)?.chapterId,
            );
          const scene =
            artifactsRec.revision_intent !== undefined ? 'chapter_revision' : 'chapter_draft';
          const resolved = resolveTavernSovereigntyForChapterChain(projectPath, {
            ...(targetChapterId ? { targetChapterId } : {}),
            scene,
          });
          if (resolved) {
            enrichedArtifacts = {
              ...initialArtifacts,
              [TAVERN_SOVEREIGNTY_ARTIFACT_KEY]: resolved.sovereignty,
              ...(resolved.relaxedAuditDimensions.length > 0 &&
              artifactsRec[TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY] === undefined
                ? {
                    [TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY]: resolved.relaxedAuditDimensions,
                  }
                : {}),
            };
          }
        }
      } catch {
        // Non-blocking best-effort tavern sovereignty injection.
      }
    }
    return originalRunChapterChain(parentSessionId, enrichedArtifacts, options);
  };
  runtime.runChapterChain = wrappedRunChapterChain;
  wrappedTavernSovereigntyRuntimes.add(runtime);
}
