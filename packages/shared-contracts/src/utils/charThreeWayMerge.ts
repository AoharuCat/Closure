/**
 * Types & default window constant for bounded char-level 3-way merge.
 * Runtime implementation lives exclusively in `@closure/native-core` (Rust).
 */

export const DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS = 512;

export interface CharTextSpan {
  readonly start: number;
  readonly end: number;
  readonly label?: string;
}

export interface CharDiffHunk {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly replacement: string;
}

export interface MinimalOverlapConflictWindow {
  readonly index: number;
  readonly overlapBaseStart: number;
  readonly overlapBaseEnd: number;
  readonly windowBaseStart: number;
  readonly windowBaseEnd: number;
  readonly prefixContext: string;
  readonly suffixContext: string;
  readonly baseExcerpt: string;
  readonly mainExcerpt: string;
  readonly branchExcerpt: string;
  readonly locked?: boolean;
  readonly lockLabel?: string;
}

export interface CharThreeWayMergeOptions {
  readonly contextWindowChars?: number;
  readonly baseLockedSpans?: readonly CharTextSpan[];
  readonly maxDiffCells?: number;
}

export interface CharThreeWayMergeResult {
  readonly ok: boolean;
  readonly mergedText: string;
  readonly strategy: 'identical' | 'fast_forward' | 'char_auto_merged' | 'conflict';
  readonly autoMergedHunkCount: number;
  readonly conflicts: readonly MinimalOverlapConflictWindow[];
  readonly hasLockedViolation: boolean;
}
