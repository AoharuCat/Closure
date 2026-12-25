/** Subagent role id → i18n key map; unknown ids fall back to raw id. */
const ROLE_LABELS: Record<string, string> = {
  'story-planner-agent': 'agent.role.story-planner-agent',
  'episode-planner-agent': 'agent.role.episode-planner-agent',
  'researcher-agent': 'agent.role.researcher-agent',
  'style-analyzer-agent': 'agent.role.style-analyzer-agent',
  'draft-writer-agent': 'agent.role.draft-writer-agent',
  'multi-review-agent': 'agent.role.multi-review-agent',
  'revision-guard-agent': 'agent.role.revision-guard-agent',
  'revision-optimizer-agent': 'agent.role.revision-optimizer-agent',
  'adjudicator-agent': 'agent.role.adjudicator-agent',
  'arc-audit-agent': 'agent.role.arc-audit-agent',
  'arc-emergence-agent': 'agent.role.arc-emergence-agent',
  'promise-emergence-agent': 'agent.role.promise-emergence-agent',
  'asset-loader-agent': 'agent.role.asset-loader-agent',
  'chapter-task-agent': 'agent.role.chapter-task-agent',
  'completeness-verify-agent': 'agent.role.completeness-verify-agent',
  'continuity-memory-agent': 'agent.role.continuity-memory-agent',
  'director-agent': 'agent.role.director-agent',
  'event-extractor-cognitive': 'agent.role.event-extractor-cognitive',
  'event-extractor-emotional': 'agent.role.event-extractor-emotional',
  'event-extractor-factional': 'agent.role.event-extractor-factional',
  'event-extractor-physical': 'agent.role.event-extractor-physical',
  'event-extractor-relational': 'agent.role.event-extractor-relational',
  'intake-agent': 'agent.role.intake-agent',
  'retrieval-agent': 'agent.role.retrieval-agent',
  'ripple-diagnosis-agent': 'agent.role.ripple-diagnosis-agent',
  'route-agent': 'agent.role.route-agent',
  'world-amender-agent': 'agent.role.world-amender-agent',
  'episode-batch-reviewer-agent': 'agent.role.episode-batch-reviewer-agent',
  'search-boost-searcher-agent': 'agent.role.search-boost-searcher-agent',
  'search-boost-summarizer-agent': 'agent.role.search-boost-summarizer-agent',
  'atlas-sync-review-agent': 'agent.role.atlas-sync-review-agent',
  'brief-reviewer-agent': 'agent.role.brief-reviewer-agent',
  'world-sim-auditor-agent': 'agent.role.world-sim-auditor-agent',
  'world-sim-tick-agent': 'agent.role.world-sim-tick-agent',
  'world-extractor-agent': 'agent.role.world-extractor-agent',
  'story-sync-agent': 'agent.role.story-sync-agent',
  'reader-audit-agent': 'agent.role.reader-audit-agent',
  'reader-audit': 'agent.role.reader-audit-agent',
  'council-member-agent': 'agent.role.council-member-agent',
};

/** Translates `<role>·<modelId>` by localizing the base role while preserving the model suffix. */
export function roleLabel(role: string, t: (key: string) => string): string {
  const sep = role.indexOf('·');
  if (sep > 0) {
    return `${roleLabel(role.slice(0, sep), t)}${role.slice(sep)}`;
  }
  const key = ROLE_LABELS[role] ?? ROLE_LABELS[role.toLowerCase()];
  if (!key) return role;
  const label = t(key);
  return label === key ? role : label;
}
