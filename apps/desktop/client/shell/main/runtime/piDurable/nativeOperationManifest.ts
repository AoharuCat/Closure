import type { PiNativeToolSpec } from '@closure/shared-contracts';

/** Session identifiers are literal operands, never regular-expression syntax. */
export function isNativeMentionInvocation(executionKey: string, invocationKey: string): boolean {
  const prefix = `chain:${executionKey}:node:mention-ledger-node:`;
  return (
    invocationKey.startsWith(prefix) &&
    /^revision:[1-9][0-9]*:tool:[1-9][0-9]*:record_episode_mentions$/.test(
      invocationKey.slice(prefix.length),
    )
  );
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
