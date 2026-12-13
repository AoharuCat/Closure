import type { ModelRef, ResolvedModel } from '@closure/shared-contracts';

/** Metadata for a finite offline model directory; never an authority or hard-bound issuer. */
export function finiteHttpModelResolver(
  refs: readonly ModelRef[],
): (ref: ModelRef) => ResolvedModel {
  const directory = new Map(
    refs.map((ref) => [`${ref.keyId}\0${ref.modelId}`, Object.freeze({ ...ref })]),
  );
  if (directory.size !== refs.length) throw new Error('duplicate offline fixture model');
  return (ref) => {
    const selected = directory.get(`${ref.keyId}\0${ref.modelId}`);
    if (!selected)
      throw new Error(`offline fixture model unavailable: ${ref.keyId}/${ref.modelId}`);
    return {
      ...selected,
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1/never',
      apiKey: 'synthetic-fixture-only',
      capability: 'text',
    };
  };
}
