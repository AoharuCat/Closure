import type { ChapterAuthorProvenance } from '../contracts/chapter-frontmatter';
import type {
  ConditionalFeedbackChapterKind,
  ConditionalFeedbackRatingScope,
  ConditionalFeedbackRuleLayer,
  ConditionalFeedbackScope,
} from '../contracts/conditional-feedback-matcher';
import type { EffectiveRatingTrackDecision } from '../contracts/effective-rating-track';
import type { ModelCapabilityProbeProfile } from '../contracts/model-capability-probe';
import type { UsageDrilldownResponse, UsageDrilldownWindow } from '../contracts/usage';
import type {
  GenerateNameCandidatesResult,
  NameCandidateKind,
  NameCultureFamily,
  NameStyleTag,
} from '../naming/nameGenerator';
import type { MinimalOverlapConflictWindow } from '../utils/charThreeWayMerge';

export interface ChapterCasMergePreviewDto {
  readonly ok: boolean;
  readonly strategy: 'identical' | 'fast_forward' | 'char_auto_merged' | 'conflict';
  readonly hasConflict: boolean;
  readonly conflictCount: number;
  readonly autoMergedHunkCount: number;
  readonly mergedText: string;
  readonly hasLockedViolation: boolean;
  readonly conflicts: readonly MinimalOverlapConflictWindow[];
}

export interface ChapterCasConflictResponse {
  readonly ok: false;
  readonly kind: 'cas-conflict';
  readonly chapterId: string;
  readonly expectedContentHash: string;
  readonly actualContentHash: string;
  readonly currentDiskContent: string;
  readonly mergePreview?: ChapterCasMergePreviewDto;
}

export interface ChapterSetProvenanceLockInput {
  readonly projectPath: string;
  readonly chapterId?: string;
  readonly chapterPath?: string;
  readonly locked: boolean;
  readonly expectedContentHash?: string;
  readonly casBaseContent?: string;
}

export type ChapterSetProvenanceLockResult =
  | {
      readonly ok: true;
      readonly chapterId: string;
      readonly relativePath: string;
      readonly provenance: ChapterAuthorProvenance;
      readonly locked: boolean;
      readonly contentHash: string;
      readonly writtenContent: string;
    }
  | ChapterCasConflictResponse;

export interface ProjectWriteFileCasInput {
  readonly projectPath: string;
  readonly fullPath: string;
  readonly content: string;
  readonly expectedContentHash?: string;
  readonly casBaseContent?: string | null;
  readonly chapterId?: string;
  readonly forceOverwrite?: boolean;
}

export type ProjectWriteFileCasResult =
  | {
      readonly ok: true;
      readonly chapterId: string;
      readonly relativePath: string;
      readonly contentHash: string;
      readonly writtenContent: string;
    }
  | ChapterCasConflictResponse;

export type SettingCulturalNameCardType =
  | 'character'
  | 'location'
  | 'organization'
  | 'place'
  | 'title_rank';

export interface GenerateCulturalNamesIpcInput {
  readonly projectPath?: string;
  readonly culture: NameCultureFamily;
  readonly kind?: NameCandidateKind;
  readonly cardType?: SettingCulturalNameCardType;
  readonly count?: number;
  readonly seed?: string;
  readonly styleTag?: NameStyleTag;
  readonly extraExistingNames?: readonly string[];
}

export interface GenerateCulturalNamesIpcResult extends GenerateNameCandidatesResult {
  readonly auditedAgainstExistingCount: number;
  readonly effectiveAllowAdult: boolean;
}

export interface UsageDrilldownInput {
  readonly window: UsageDrilldownWindow;
  readonly projectId?: string;
}

export interface ListModelCapabilityProbesResult {
  readonly schemaVersion: number;
  readonly updatedAt: string;
  readonly profiles: Readonly<Record<string, ModelCapabilityProbeProfile>>;
}

export interface ProbeModelCapabilitiesInput {
  readonly explicitTrigger: true;
  readonly keyId: string;
  readonly modelId: string;
  readonly maxTotalTokens?: number;
  readonly probeThinkingOffWhenStaticIllegal?: boolean;
}

export type ProbeModelCapabilitiesErrorCode =
  | 'explicit-trigger-required'
  | 'token-budget-exceeded'
  | 'sandbox-denied'
  | 'local-only-denied'
  | 'not-found'
  | 'unsupported-protocol'
  | 'probe-failed';

export type ProbeModelCapabilitiesResult =
  | { readonly ok: true; readonly profile: ModelCapabilityProbeProfile }
  | {
      readonly ok: false;
      readonly code: ProbeModelCapabilitiesErrorCode;
      readonly message: string;
    };

export type WritingRuleDryRunExclusionReasonDto =
  | 'disabled'
  | 'expired_ttl'
  | 'scope_mismatch'
  | 'adult_track_blocked'
  | 'condition_mismatch'
  | 'budget_truncated';

export interface WritingRuleDryRunEntryDto {
  readonly ruleId: string;
  readonly title: string;
  readonly matched: boolean;
  readonly exclusionReason?: WritingRuleDryRunExclusionReasonDto;
  readonly autoRewriteEligible: boolean;
  readonly ruleLayer: ConditionalFeedbackRuleLayer;
  readonly ratingScope: ConditionalFeedbackRatingScope;
  readonly priority: number;
}

export interface WritingRuleForbiddenTermHitDto {
  readonly term: string;
  readonly count: number;
}

export interface DryRunWritingRulesIpcInput {
  readonly projectPath: string;
  readonly sampleDraftText?: string;
  readonly applyTo?: ConditionalFeedbackScope;
  readonly chapterId?: string | null;
  readonly episodeId?: string | null;
  readonly chapterKind?: ConditionalFeedbackChapterKind | string | null;
  readonly characterIds?: readonly string[];
  readonly philosophyLenses?: readonly string[];
  readonly sceneTags?: readonly string[];
  readonly includeEphemeralNote?: boolean;
}

export interface DryRunWritingRulesIpcResult {
  readonly effectiveRatingTrack: EffectiveRatingTrackDecision;
  readonly allowAdult: boolean;
  readonly effectiveAutoRewrite: boolean;
  readonly matchedRules: readonly WritingRuleDryRunEntryDto[];
  readonly excludedRules: readonly WritingRuleDryRunEntryDto[];
  readonly ruleEvaluations: readonly WritingRuleDryRunEntryDto[];
  readonly ephemeralNoteWouldApply: boolean;
  readonly ephemeralNoteTargetChapterId?: string;
  readonly compiledPromptPreview: string;
  readonly forbiddenTermHits: readonly WritingRuleForbiddenTermHitDto[];
  readonly estimatedPromptTokens: number;
}

export interface Chapter05xDesktopApi {
  setProvenanceLock(input: ChapterSetProvenanceLockInput): Promise<ChapterSetProvenanceLockResult>;
}
export interface Project05xDesktopApi {
  writeFileCas(input: ProjectWriteFileCasInput): Promise<ProjectWriteFileCasResult>;
}
export interface Setting05xDesktopApi {
  generateCulturalNames(
    input: GenerateCulturalNamesIpcInput,
  ): Promise<GenerateCulturalNamesIpcResult>;
  dryRunWritingRules(input: DryRunWritingRulesIpcInput): Promise<DryRunWritingRulesIpcResult>;
}
export interface Models05xDesktopApi {
  usageDrilldown(input: UsageDrilldownInput): Promise<UsageDrilldownResponse>;
  listCapabilityProbes(): Promise<ListModelCapabilityProbesResult>;
  probeCapabilities(input: ProbeModelCapabilitiesInput): Promise<ProbeModelCapabilitiesResult>;
}
