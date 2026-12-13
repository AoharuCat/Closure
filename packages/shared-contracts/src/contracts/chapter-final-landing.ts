import { stripChapterFrontmatter } from './chapter-integration';
/** A ready final checkpoint is still RUNNING. This predicate supplies no write grant. */
export function isChapterFinalLandingReady(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const snapshot = value as Record<string, unknown>;
  if (
    snapshot.status !== 'running' ||
    snapshot.currentNodeId !== 'route-agent' ||
    !snapshot.artifacts ||
    typeof snapshot.artifacts !== 'object' ||
    Array.isArray(snapshot.artifacts)
  )
    return false;
  const artifacts = snapshot.artifacts as Record<string, unknown>;
  const route = artifacts.route_decision as { decision?: unknown } | undefined;
  const execution = artifacts.native_chain_execution as
    | { nodes?: Record<string, { completed?: unknown }> }
    | undefined;
  const draft = artifacts['draft.initial'] as { text?: unknown } | undefined;
  return (
    route?.decision === 'accept_as_truth' &&
    execution?.nodes?.['route-agent']?.completed === true &&
    typeof draft?.text === 'string' &&
    draft.text.trim().length > 0 &&
    artifacts.chapter_accept !== undefined
  );
}

/** Exact accepted source for the post-landing extractors. The marker is only a
 * text selection fact: native admission independently requires its actual body
 * occurrence/receipt and validates the immutable source before any provider/write.
 * Use the existing producer's frontmatter stripping and CRLF normalization;
 * preserve headings. Historical chains without this marker keep their draft.
 */
export function chapterFinalSourceText(
  artifacts: Readonly<Record<string, unknown>>,
  fallback?: string,
): string | undefined {
  const accept = artifacts.chapter_accept as { candidate?: { content?: unknown } } | undefined;
  const landing = artifacts.native_manual_pre_extraction_landing as
    | { candidate?: unknown }
    | undefined;
  if (
    !accept ||
    !landing ||
    JSON.stringify(landing.candidate) !== JSON.stringify(accept) ||
    typeof accept.candidate?.content !== 'string'
  )
    return fallback;
  return stripChapterFrontmatter(accept.candidate.content.replace(/\r\n/g, '\n'));
}
