/** Shared by the actual chain definition and its readonly cold review projection. */
export const CHAPTER_CHECKPOINT_STAGES = {
  'brief-reviewer-node': 'brief',
  'draft-writer-agent': 'draft',
  'revision-guard-agent': 'revision-guard',
  'route-agent': 'final',
} as const;
