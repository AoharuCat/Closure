import type {
  SourceLifecycleReadPort,
  SourceQualification,
  SourceRef,
} from '@closure/shared-contracts/contracts/source-lifecycle';
import {
  sourceQualificationSchema,
  derivedQualificationSchema,
} from '@closure/shared-contracts/contracts/source-lifecycle';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { Json } from '@closure/shared-contracts';
const digest = (value: unknown) => canonicalJsonHash(value as Json);
/** One bounded output read. Source refs and the author's candidate status remain untouched. */
export function createWorkbenchSourceProjection(
  projectPath: string,
  port: SourceLifecycleReadPort | undefined,
  now: () => number,
) {
  const cache = new Map<string, Promise<SourceQualification>>();
  const qualify = (ref: SourceRef): Promise<SourceQualification> => {
    const key = digest(ref);
    const previous = cache.get(key);
    if (previous) return previous;
    const unknown = (detail: string): SourceQualification => ({
      status: 'unverified',
      reason: 'no-qualified-observation',
      detail,
      expected: ref,
      checkedAtMs: now(),
    });
    if (!port) return Promise.resolve(unknown('Source qualification service is unavailable.'));
    if (cache.size >= 200)
      return Promise.resolve(
        unknown(
          'Source qualification page limit reached; read the exact draft to qualify its complete references.',
        ),
      );
    const pending = (async () => {
      try {
        let result = sourceQualificationSchema.parse(
          await port.qualifySource({ projectPath, ref }),
        );
        if (result.expected === undefined || digest(result.expected) !== key)
          throw new Error('workbench-source-qualification-reference-mismatch');
        if (
          result.status === 'current' &&
          (ref.domain === 'world-generation' || ref.domain === 'chapter-summary')
        ) {
          const product = { work: ref.work, domain: ref.domain, sourceId: ref.sourceId };
          const derived = derivedQualificationSchema.parse(
            await port.qualifyDerived({ projectPath, product }),
          );
          if (digest(derived.product) !== digest(product))
            throw new Error('workbench-source-derived-reference-mismatch');
          if (derived.status !== 'current')
            result = sourceQualificationSchema.parse({
              status: derived.status,
              reason: derived.reason,
              detail: derived.detail,
              expected: ref,
              observed: derived.observed,
              checkedAtMs: derived.checkedAtMs,
            });
        }
        return result;
      } catch (error) {
        return {
          status: 'unavailable',
          reason: 'observation-failed',
          detail: error instanceof Error ? error.message : 'Source qualification failed.',
          expected: ref,
          checkedAtMs: now(),
        } as const;
      }
    })();
    cache.set(key, pending);
    return pending;
  };
  return async <T extends { readonly sourceRefs?: readonly SourceRef[] }>(
    draft: T,
  ): Promise<T & { readonly sourceQualifications: readonly SourceQualification[] }> => ({
    ...draft,
    sourceQualifications: await Promise.all((draft.sourceRefs ?? []).map(qualify)),
  });
}
