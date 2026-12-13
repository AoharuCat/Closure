import { sameSourceIdentity, sameSourceRevision, type SourceRef } from '@closure/shared-contracts';
import {
  rippleSourceSelectorSchema,
  rippleSourceImpactSchema,
  rippleSourceReadSchema,
} from '@closure/shared-contracts/agent-tools';
import { NarrativeReadScope } from './narrativeReadQualification';
import { latestPublishedWorldGeneration } from './worldStateRepository';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';

/** Existing readonly source qualification; the stored output is author-plan navigation only. */
export async function readRippleSourceChange(
  projectId: string,
  ctx: ToolHandlerContext,
  selector: SourceRef,
) {
  const source = rippleSourceSelectorSchema.parse(selector);
  const scope = await NarrativeReadScope.open(projectId, ctx);
  if (
    !scope.planning ||
    source.work.namespace !== 'project' ||
    source.work.registryId !== projectId ||
    source.work.workId !== scope.context.workId
  )
    throw new Error('ripple-source-plan-work-scope-unavailable');
  const row = latestPublishedWorldGeneration(projectId, source.sourceId);
  if (!row || source.revision !== `${row.generation}:published`)
    throw new Error('ripple-source-generation-not-current');
  const snapshot = JSON.stringify(row);
  if (!(await scope.qualifyRefs([source]))) throw new Error('ripple-source-basis-not-qualified');
  const parsed = rippleSourceImpactSchema.safeParse(row.rippleImpact);
  if (
    parsed.success &&
    (!sameSourceIdentity(parsed.data.after, source) ||
      !sameSourceRevision(parsed.data.after, source))
  )
    throw new Error('ripple-source-impact-revision-mismatch');
  const result = rippleSourceReadSchema.parse({
    source,
    impact: parsed.success ? parsed.data : null,
    reason: parsed.success ? parsed.data.reason : 'stored-source-impact-unavailable',
  });
  await scope.revalidate();
  scope.assertSourcesCurrent();
  if (JSON.stringify(latestPublishedWorldGeneration(projectId, source.sourceId)) !== snapshot)
    throw new Error('ripple-source-generation-changed');
  return result;
}
