import {
  canonicalSourceRefJson,
  type NativeReadContext,
  type NarrativeReadUsage,
  type SourceRef,
} from '@closure/shared-contracts';
import type { NarrativeReadScope } from '../db/narrativeReadQualification';
import type { SdkNwmStoryChannel } from './query';

export function narrativeReadUsage(
  kind: NarrativeReadUsage['kind'],
  context: NativeReadContext | undefined,
  outcome: Omit<NarrativeReadUsage, 'version' | 'kind' | 'scope' | 'actualTime'> & {
    actualTime?: NarrativeReadUsage['actualTime'];
  },
): NarrativeReadUsage {
  return {
    version: 1,
    kind,
    ...outcome,
    ...(context
      ? {
          scope: {
            workId: context.workId,
            contextSha256: context.contextSha256,
            h: context.h,
            t: context.t,
            pov: context.pov,
          },
        }
      : {}),
    actualTime:
      context?.t.kind === 'actual-ordinal-bound'
        ? (outcome.actualTime ?? 'unverified')
        : 'unverified',
    gaps: [...new Set(outcome.gaps)],
  };
}

export const unavailableNarrativeReadUsage = (
  kind: NarrativeReadUsage['kind'],
  reason: string,
  context?: NativeReadContext,
) =>
  narrativeReadUsage(kind, context, {
    status: 'unavailable',
    sourceCount: 0,
    assertionCount: 0,
    gaps: [reason],
  });

export const narrativeSourceCount = (sources: readonly SourceRef[]) =>
  new Set(sources.map(canonicalSourceRefJson)).size;

/** Called inside final evidence assembly, after qualification and wire trimming.
 * Intersect SDK provenance with delivered entries; readiness is not evidence. */
export function storyNarrativeReadUsage(
  scope: NarrativeReadScope,
  channel: SdkNwmStoryChannel | undefined,
  deliveredIds: readonly string[],
  gaps: readonly string[],
): NarrativeReadUsage {
  const sourceKeys = new Set<string>();
  const qualifiedIds = new Set<string>();
  const missingSources: string[] = [];
  for (const id of deliveredIds) {
    const proof = scope.proofs.get(id);
    if (proof?.byteStatus !== 'verified-current' || (!proof.sourceRef && !proof.sourceInput)) {
      missingSources.push('delivered-source-unverified');
      continue;
    }
    qualifiedIds.add(id);
    if (proof.sourceRef) sourceKeys.add(canonicalSourceRefJson(proof.sourceRef));
    else if (proof.sourceInput) sourceKeys.add(JSON.stringify(proof.sourceInput.settingFile));
  }
  const sdk = channel?.status;
  const sdkIds = new Set(
    channel?.selection?.channels.flatMap((row) => row.chunks.map((chunk) => chunk.id)) ?? [],
  );
  const sdkUsage: NarrativeReadUsage['sdk'] =
    sdk?.state === 'ready'
      ? {
          state: 'ready',
          candidates: { ...sdk.candidates },
          deliveredHitCount: [...qualifiedIds].filter((id) => sdkIds.has(id)).length,
        }
      : sdk;
  const allGaps = [
    ...gaps,
    ...Object.keys(scope.diagnostics.exclusions),
    ...missingSources,
    ...(sdk?.state === 'index-required' || sdk?.state === 'unavailable'
      ? [`sdk-${sdk.state}:${sdk.reason}`]
      : []),
  ];
  return narrativeReadUsage('story', scope.context, {
    status: allGaps.length ? 'partial' : 'available',
    ...(sdkUsage ? { sdk: sdkUsage } : {}),
    ...(!missingSources.length ? { sourceCount: sourceKeys.size } : {}),
    gaps: allGaps,
  });
}
