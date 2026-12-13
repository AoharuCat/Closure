import type { EffectiveRatingTrack } from '../contracts/effective-rating-track';
import type { CocreationPermissionMode } from './cocreationKernelTypes';

// ── #6 Draw Mode Multi-Candidate Variants (agent.*) ──────────────────────────

export interface NextBeatCardDto {
  readonly title: string;
  readonly beatSummary: string;
  readonly involvedCharacterIds: readonly string[];
  readonly hookPromiseId?: string;
  readonly emotionShift: string;
  readonly respectsAdvanceCap: boolean;
  readonly unknownCharactersFlagged?: readonly string[];
}

export interface RunDrawVariantsIpcInput {
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly targetChapterId?: string;
  readonly mode?: 'standard' | 'opening' | 'scenario_pivot' | 'next_beat_cards';
  readonly includeSceneAnchors?: boolean;
  readonly variantCount?: number;
  readonly basePrompt: string;
  readonly baselineText?: string;
  readonly directions?: ReadonlyArray<{
    readonly id?: string;
    readonly label: string;
    readonly stylePrompt: string;
    readonly focusTags?: readonly string[];
  }>;
  readonly requireAdultTrack?: boolean;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface DrawVariantsSessionDto {
  readonly drawSessionId: string;
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly baselineHash?: string;
  readonly variants: ReadonlyArray<{
    readonly variantId: string;
    readonly index: number;
    readonly label: string;
    readonly stylePrompt: string;
    readonly status: 'ok' | 'error';
    readonly text: string;
    readonly contentSha256: string;
    readonly latencyMs: number;
    readonly metrics: {
      readonly charCount: number;
      readonly paragraphCount: number;
      readonly dialogueRatio: number;
      readonly avgSentenceLength: number;
      readonly sentenceLengthStdDev: number;
      readonly lexicalDiversity: number;
    };
    readonly diffFromBaseline?: {
      readonly addedLines: number;
      readonly removedLines: number;
      readonly unchangedLines: number;
      readonly charDelta: number;
      readonly previewLines: readonly string[];
    };
    readonly error?: string;
  }>;
  readonly pairwiseDivergence: ReadonlyArray<{
    readonly leftId: string;
    readonly rightId: string;
    readonly jaccardDistance: number;
  }>;
  readonly nextBeatCards?: readonly NextBeatCardDto[];
  readonly createdAt: number;
  readonly committed: boolean;
  readonly winnerVariantId?: string;
  readonly committedAt?: number;
}

export interface SelectDrawVariantIpcInput {
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly drawSessionId: string;
  readonly winnerVariantId: string;
  readonly targetChapterId?: string;
  readonly targetRelativePath?: string;
  readonly expectedBaselineHash?: string;
  readonly requireAdultTrack?: boolean;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface SelectDrawVariantIpcResult {
  readonly ok: true;
  readonly drawSessionId: string;
  readonly winnerVariantId: string;
  readonly discardedVariantIds: readonly string[];
  readonly contentSha256: string;
  readonly charCount: number;
  readonly writtenRelativePath?: string;
}
