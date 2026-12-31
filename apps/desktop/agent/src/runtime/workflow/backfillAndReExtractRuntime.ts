import { runBackfillImpl } from './backfillRuntime';
import { reExtractChapterImpl } from './reExtractChapterRuntime';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';

export function createBackfillAndReExtractRuntime(ctx: WorkflowRuntimeContext): {
  methods: Pick<WorkflowRuntime, 'runBackfill' | 'reExtractChapter'>;
} {
  return {
    methods: {
      runBackfill: runBackfillImpl(ctx),
      reExtractChapter: reExtractChapterImpl(ctx),
    },
  };
}
