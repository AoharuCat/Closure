/**
 * Zero-internal-dep `atlasSourceRef` builder extracted from `atlas/qualification.ts`
 * (blueprint §2.2 G5 #42) so `narrativeTime/acceptedCognition.ts` has zero `atlas/` cycle.
 */
import type { SourceRef } from '@closure/shared-contracts/contracts/source-lifecycle';
import { cloneJson, type AuthorityRef } from '@closure/shared-contracts/atlas';

export const atlasSourceRef = (ref: SourceRef): AuthorityRef => ({
  authority: 'closure:source-lifecycle',
  id: ref.domain + ':' + ref.sourceId,
  ...(ref.revision === undefined ? {} : { revision: ref.revision }),
  payload: cloneJson(ref),
});
