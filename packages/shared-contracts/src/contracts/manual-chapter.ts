import type { ChapterBrief } from './chapter-brief';
import type { AutoCreateChapterPlan } from './chapter-integration';
import type {
  PiNativeChapterCheckpoint,
  PiNativeChapterSourceBasis,
  PiNativeOperationRef,
} from './piDialoguePorts';

/** A native locator, never an author grant or a model tool occurrence. */
export interface PiNativeManualChapterAuthorRef {
  readonly kind: 'manual-chapter';
  readonly operation: PiNativeOperationRef;
  readonly inputEntryId: string;
  readonly packetSha256: string;
}
export interface PiNativeManualChapterInput {
  readonly projectPath: string;
  /** Stable for retries of this exact author click. */
  readonly actionId: string;
  readonly episodeId: string;
  readonly chapterBrief?: ChapterBrief;
  readonly chapterId?: string;
  readonly sceneIds?: readonly string[];
  readonly readContext?: import('./read-context').ReadContextSelection;
  readonly postWriteMode?: 'full_5axis' | 'compact_budgeted';
}
export interface PiNativeManualChapterView {
  readonly author: PiNativeManualChapterAuthorRef;
  readonly request: PiNativeManualChapterInput;
  readonly basis: PiNativeChapterSourceBasis;
  readonly chapterId: string;
  readonly createPlan?: AutoCreateChapterPlan;
  readonly checkpoint?: PiNativeChapterCheckpoint;
  readonly cancelled: boolean;
  readonly contentQuestions: readonly {
    readonly entryId: string;
    readonly question: PiNativeManualChapterContentQuestion;
    readonly checkpoint: import('./piDialoguePorts').PiNativeChapterCheckpointRef;
    readonly answer?: {
      readonly entryId: string;
      readonly answer: PiNativeManualChapterContentAnswer['answer'];
    };
  }[];
  readonly result?: {
    readonly entryId: string;
    readonly value: import('./toolGateway').Json;
    readonly postCheckpointFailure?: string;
  };
}
export interface PiNativeManualChapterContentQuestion {
  readonly author: PiNativeManualChapterAuthorRef;
  readonly questionId: string;
  readonly runId: string;
  readonly text: string;
  readonly candidates: readonly { readonly headline: string }[];
}
export interface PiNativeManualChapterContentAnswer {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly questionId: string;
  readonly answer:
    | { readonly kind: 'candidate'; readonly index: number; readonly text: string }
    | { readonly kind: 'write'; readonly text: string };
}
