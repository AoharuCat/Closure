import { createHash } from 'node:crypto';
import {
  sameSourceIdentity,
  sameSourceRevision,
  type NarrativeAssertion,
  type ReadContextT,
  type SdkNwmChunk,
  type SdkNwmProjection,
} from '@closure/shared-contracts';
import { sdkNwmProjectionSchema } from '@closure/shared-contracts/server';
import {
  narrativeAssertionPoint,
  narrativeAssertionOutsideTime,
} from '@closure/shared-contracts/agent-tools';

/** S3 supplies prequalified chunks and publication-bound assertions. This pure
 * adapter never reads author cards, combines descriptions, or resolves aliases.
 * Identity and projection IDs remain separate across sources and revisions. */
export function buildNarrativeSdkProjection(input: {
  chunks: readonly SdkNwmChunk[];
  assertions: readonly NarrativeAssertion[];
  time: ReadContextT;
}): { projection: SdkNwmProjection; evidenceOnly: string[] } {
  const chunks = [...input.chunks];
  const entities: SdkNwmProjection['entities'] = [],
    relations: SdkNwmProjection['relations'] = [];
  const evidenceOnly: string[] = [];
  for (const assertion of input.assertions) {
    if (narrativeAssertionOutsideTime(assertion, input.time)) continue;
    const evidence = assertion.evidence;
    const supporting = chunks.filter(
      (chunk) =>
        sameSourceIdentity(chunk.source, evidence.sourceRef) &&
        sameSourceRevision(chunk.source, evidence.sourceRef) &&
        chunk.span.start <= evidence.span.fullStart &&
        chunk.span.end >= evidence.span.fullEnd &&
        chunk.text.length === chunk.span.end - chunk.span.start &&
        createHash('sha256')
          .update(
            chunk.text.slice(
              evidence.span.fullStart - chunk.span.start,
              evidence.span.fullEnd - chunk.span.start,
            ),
          )
          .digest('hex') === evidence.span.spanSha256,
    );
    if (!supporting.length)
      throw new Error(`narrative-projection-evidence-missing:${assertion.id}`);
    const chunkIds = supporting.map((chunk) => chunk.id);
    const point = narrativeAssertionPoint(assertion, input.time);
    if (point === undefined) evidenceOnly.push(assertion.id);
    // Unknown time can provide qualified source evidence, but no current-state claim.
    const id = `assertion:${assertion.id}`;
    entities.push({
      id,
      subjectId: assertion.subjectId,
      kind: assertion.subjectType,
      name: assertion.label ?? assertion.subjectId,
      description: JSON.stringify({
        domain: assertion.domain,
        path: assertion.patch.path,
        op: assertion.patch.op,
        value: assertion.patch.value,
        stateQualification: point === undefined ? 'evidence-only' : 'within-time-bound',
        time: assertion.time ?? null,
        direction: assertion.direction,
        perspectiveSubjectId: assertion.perspectiveSubjectId,
        generation: assertion.generation,
        recipeId: assertion.recipeId,
      }),
      chunkIds,
    });
    for (const [index, participant] of assertion.participants.entries()) {
      if (participant === assertion.subjectId) continue;
      const participantId = `${id}:participant:${index}`;
      entities.push({
        id: participantId,
        subjectId: participant,
        kind: 'entity',
        name: participant,
        description: '',
        chunkIds,
      });
      relations.push({
        id: `${id}:relation:${index}`,
        from: id,
        to: participantId,
        predicate: assertion.predicate ?? 'participates',
        description: JSON.stringify({
          domain: assertion.domain,
          direction: assertion.direction,
          perspectiveSubjectId: assertion.perspectiveSubjectId,
          changeEventId: assertion.changeEventId,
        }),
        chunkIds,
      });
    }
  }
  return {
    projection: sdkNwmProjectionSchema.parse({ chunks, entities, relations }),
    evidenceOnly,
  };
}
