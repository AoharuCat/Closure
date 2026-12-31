import type { ModelConfig, ModelRef } from '@closure/shared-contracts';
import { modelDisplayName } from '../model/modelDisplay';

/** Subagent role id → i18n key map; unknown ids fall back to raw id. */
const ROLE_LABELS: Record<string, string> = {
  'story-planner-agent': 'agent.role.story-planner-agent',
  'episode-planner-agent': 'agent.role.episode-planner-agent',
  'asset-architect-agent': 'agent.role.asset-architect-agent',
  'researcher-agent': 'agent.role.researcher-agent',
  'style-analyzer-agent': 'agent.role.style-analyzer-agent',
  'draft-writer-agent': 'agent.role.draft-writer-agent',
  'multi-review-agent': 'agent.role.multi-review-agent',
  'revision-guard-agent': 'agent.role.revision-guard-agent',
  'revision-optimizer-agent': 'agent.role.revision-optimizer-agent',
  'adjudicator-agent': 'agent.role.adjudicator-agent',
  'arc-emergence-agent': 'agent.role.arc-emergence-agent',
  'macro-prose-reader-judge': 'agent.role.macro-prose-reader-judge',
  'promise-emergence-agent': 'agent.role.promise-emergence-agent',
  'completeness-verify-agent': 'agent.role.completeness-verify-agent',
  'director-agent': 'agent.role.director-agent',
  'event-extractor-cognitive': 'agent.role.event-extractor-cognitive',
  'event-extractor-emotional': 'agent.role.event-extractor-emotional',
  'event-extractor-factional': 'agent.role.event-extractor-factional',
  'event-extractor-physical': 'agent.role.event-extractor-physical',
  'event-extractor-relational': 'agent.role.event-extractor-relational',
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

const EMBEDDED_MODEL_HINT_RE = /gemini|claude|gpt|deepseek|qwen|o\d|sonnet|opus|haiku|neon|helium/i;

/** Formats expanded subagent/council header role text without leaking raw model IDs or depth tags. */
export function formatChildHeaderRole(
  rawRole: string,
  resolveModelName: (modelId: string) => string,
  t: (key: string) => string,
): string {
  if (rawRole === 'council-member-agent' || rawRole.startsWith('council-member-agent·')) {
    const parts = rawRole.split('·');
    const rawModel = parts[1]?.trim();
    const modelId = rawModel && rawModel !== 'default' ? rawModel : undefined;
    const perspective = parts.slice(2).join('·').trim() || t('agent.councilMemberDefaultRole');
    const friendly = modelId ? resolveModelName(modelId) : '';
    return friendly ? `${perspective} · ${friendly}` : perspective;
  }
  const localized = roleLabel(rawRole, t);
  const dotParts = localized
    .split('·')
    .map((part) => part.trim())
    .filter(Boolean);
  if (dotParts.length >= 2 && EMBEDDED_MODEL_HINT_RE.test(dotParts[1])) {
    return [dotParts[0], ...dotParts.slice(2)].join(' · ');
  }
  const m =
    /^(.+?)-([a-z][a-z0-9]*(?:-[a-z0-9.]+)+)-(.+)$/i.exec(localized) ??
    /^(.+?)-([a-z][a-z0-9]*(?:-[a-z0-9.]+)+)$/i.exec(localized);
  if (m && EMBEDDED_MODEL_HINT_RE.test(m[2])) {
    const perspective = m[3]?.trim();
    const base = perspective ? `${m[1].trim()} · ${perspective}` : m[1].trim();
    const friendly = resolveModelName(m[2]);
    return friendly ? `${base} · ${friendly}` : base;
  }
  return localized;
}

/** Resolves a subagent/council header role using the message's model config and attribution. */
export function formatChildHeaderRoleForMessage(
  rawRole: string,
  modelConfig: ModelConfig | undefined,
  generatedBy: ModelRef | undefined,
  t: (key: string) => string,
): string {
  return formatChildHeaderRole(
    rawRole,
    (mid) => {
      const k = modelConfig?.keys.find((e) => e.models.some((m) => m.id === mid));
      return modelDisplayName(
        modelConfig,
        generatedBy?.modelId === mid ? generatedBy : k ? { keyId: k.id, modelId: mid } : undefined,
      );
    },
    t,
  );
}
