import type { PiNativeToolSpec } from '@closure/shared-contracts';

export type PostWriteDerivedToolId =
  'materialize_chapter_summary' | 'record_episode_mentions' | 'feedback_ledger_write';

const FULL_5AXIS_DERIVED_NODE_BY_TOOL: Readonly<Record<PostWriteDerivedToolId, string>> = {
  materialize_chapter_summary: 'chapter-summary-node',
  record_episode_mentions: 'mention-ledger-node',
  feedback_ledger_write: 'feedback-ledger-node',
};

/**
 * Single-source Fail-Closed resolver for the exact chain node ID authorized to invoke a
 * post-write derived tool under the checkpoint's recorded `post_write_mode`:
 * - `'compact_budgeted'` → strictly `'post-write-settle'`
 * - otherwise (`'full_5axis'` or historical absent) → strictly the dedicated E-stage node.
 */
export function resolveExpectedPostWriteNodeId(
  toolId: PostWriteDerivedToolId,
  artifacts: Readonly<Record<string, unknown>> | undefined,
): string {
  return artifacts?.post_write_mode === 'compact_budgeted'
    ? 'post-write-settle'
    : FULL_5AXIS_DERIVED_NODE_BY_TOOL[toolId];
}

export function isPostWriteDerivedNodeId(
  toolId: PostWriteDerivedToolId,
  nodeId: string | null | undefined,
): nodeId is string {
  return nodeId === FULL_5AXIS_DERIVED_NODE_BY_TOOL[toolId] || nodeId === 'post-write-settle';
}

/** Session identifiers are literal operands, never regular-expression syntax. */
export function isNativeMentionInvocation(
  executionKey: string,
  invocationKey: string,
  artifacts?: Readonly<Record<string, unknown>>,
  attempt?: number,
): boolean {
  const expectedNodeId = resolveExpectedPostWriteNodeId('record_episode_mentions', artifacts);
  const prefix =
    attempt === undefined
      ? `chain:${executionKey}:node:${expectedNodeId}:`
      : `chain:${executionKey}:node:${expectedNodeId}:revision:${attempt}:tool:`;
  const tailPattern =
    attempt === undefined
      ? /^revision:[1-9][0-9]*:tool:[1-9][0-9]*:record_episode_mentions$/
      : /^[1-9][0-9]*:record_episode_mentions$/;
  return invocationKey.startsWith(prefix) && tailPattern.test(invocationKey.slice(prefix.length));
}

/** Original host manifest validator, shared unchanged with detached readers. */
export function captureNativeToolManifest(
  specs: readonly PiNativeToolSpec[],
): readonly PiNativeToolSpec[] {
  if (!Array.isArray(specs)) throw new Error('tool-refresh-manifest-invalid');
  const names = new Set<string>();
  for (const spec of specs) {
    if (
      spec === null ||
      typeof spec !== 'object' ||
      typeof spec.id !== 'string' ||
      spec.id.length === 0 ||
      typeof spec.description !== 'string' ||
      spec.parametersJson === null ||
      typeof spec.parametersJson !== 'object' ||
      Array.isArray(spec.parametersJson) ||
      (spec.manifestRevision !== undefined && typeof spec.manifestRevision !== 'string')
    ) {
      throw new Error('tool-refresh-manifest-invalid');
    }
    if (names.has(spec.id)) throw new Error(`tool-refresh-duplicate: ${spec.id}`);
    names.add(spec.id);
  }
  return JSON.parse(JSON.stringify(specs)) as PiNativeToolSpec[];
}
