/** Proposed shared DTO. Main qualifies all sources; renderer requests confer no authority. */
import { z } from 'zod';
import { sourceRefSchema } from './source-lifecycle';
import { promiseLifecycleActionSchema } from './promise-projection';
import type { SourceRef } from './source-lifecycle';
import type { EpisodeOutline } from './creativeFields/outlineV2SchemaAndHelpers';
import type { PromiseRegistry } from './creativeFields/promiseRegistry';
import type { SceneGraph } from './creativeFields/sceneGraph';
import type { PromiseProjectedEntry } from './promise-projection';
import type { PublishedSourceSpan } from './grounded-beat';

export const promiseWorkspaceReadInputSchema = z
  .object({ projectDir: z.string().min(1), expectedSource: sourceRefSchema.optional() })
  .strict();
export const promiseAuthorCommitInputSchema = z
  .object({
    projectDir: z.string().min(1),
    expectedSource: sourceRefSchema,
    actionKey: z.string().min(1).max(256),
    actions: z
      .array(promiseLifecycleActionSchema)
      .min(1)
      .max(128)
      .refine(
        (rows) =>
          rows.every(
            (row) =>
              row.type === 'add_promise' ||
              row.type === 'set_arrangement' ||
              row.type === 'author_control',
          ),
        'Author workspace cannot create accepted occurrences or legacy beats',
      ),
  })
  .strict();
export type PromiseWorkspaceReadInput = z.infer<typeof promiseWorkspaceReadInputSchema>;
export type PromiseAuthorCommitInput = z.infer<typeof promiseAuthorCommitInputSchema>;
/** IDs select an actual current accepted occurrence. They carry no path or source grant. */
export const promiseWorkspaceOpenSourceInputSchema = z
  .object({
    projectDir: z.string().min(1),
    expectedSource: sourceRefSchema,
    promiseId: z.string().min(1).max(256),
    occurrenceId: z.string().min(1).max(1024),
  })
  .strict();
export type PromiseWorkspaceOpenSourceInput = z.infer<typeof promiseWorkspaceOpenSourceInputSchema>;
export interface PromiseWorkspaceSourceTarget {
  projectDir: string;
  path: string;
  name: string;
  content: string;
  source: SourceRef;
  span: PublishedSourceSpan['span'];
  reveal: {
    line: number;
    column: number;
    text: string;
    sourceRange: { start: number; end: number };
  };
}
export type PromiseWorkspaceOpenSourceResult =
  { ok: true; target: PromiseWorkspaceSourceTarget } | PromiseWorkspaceFailure;
export interface PromiseAuthorProgress {
  /** Fixed author overview; never a native model H/T/POV grant or whole-line fulfillment certificate. */
  status: 'partial' | 'unknown';
  basisRefs: SourceRef[];
  entries: PromiseProjectedEntry[];
  gaps: string[];
}
export interface PromiseWorkspaceSnapshot {
  source: SourceRef;
  graph?: SceneGraph;
  episodeOutlines?: EpisodeOutline[];
  promiseRegistry?: PromiseRegistry;
  progress: PromiseAuthorProgress;
}
export interface PromiseWorkspaceFailure {
  ok: false;
  code: string;
  message: string;
  effect: 'none' | 'unknown';
}
export type PromiseWorkspaceReadResult =
  ({ ok: true } & PromiseWorkspaceSnapshot) | PromiseWorkspaceFailure;
export type PromiseAuthorCommitResult =
  | ({
      ok: true;
      status: 'committed';
      receipt: { actionKey: string; proposalId: string; version: number; occurrenceKey: string };
    } & PromiseWorkspaceSnapshot)
  | PromiseWorkspaceFailure;
export interface PromiseWorkspaceDesktopApi {
  read(input: PromiseWorkspaceReadInput): Promise<PromiseWorkspaceReadResult>;
  commit(input: PromiseAuthorCommitInput): Promise<PromiseAuthorCommitResult>;
  openSource?(input: PromiseWorkspaceOpenSourceInput): Promise<PromiseWorkspaceOpenSourceResult>;
}
