import { z } from 'zod';
import {
  WORKBENCH_SOURCE_UPDATE_STAGES,
  workbenchSourceUpdateLastResultSchema,
  workbenchSourceUpdateStageRunResultSchema,
  type WorkbenchSourceUpdateLastResult,
  type WorkbenchSourceUpdatePacket,
} from '@closure/shared-contracts';
import type { SourceUpdateStageRunResult } from '../sourceUpdates/sourceUpdateProducer';
import type { SourceUpdateResultFact } from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';

const nativeQualificationSchema = z.strictObject({
  status: workbenchSourceUpdateStageRunResultSchema.shape.qualification.unwrap().shape.status,
  reason: z.string().optional(),
  detail: z.string().optional(),
});
const nativeStageSchema = workbenchSourceUpdateStageRunResultSchema
  .omit({ chapterId: true })
  .extend({
    episodeId: z.string().min(1).max(256),
    detail: z.string().optional(),
    qualification: nativeQualificationSchema.optional(),
  });
const bounded = (text: string, max: number) =>
  text.length <= max ? text : text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';

/** The input is the actual producer type, so a new outcome/stage cannot silently
 * escape the canonical readonly contract. Text is bounded display detail only;
 * the unchanged full native entry remains available through the facts reader. */
function projectStage(
  row: SourceUpdateStageRunResult & { qualification?: z.infer<typeof nativeQualificationSchema> },
  chapterId: string,
): WorkbenchSourceUpdateLastResult['stages'][number] {
  return {
    chapterId,
    stage: row.stage,
    outcome: row.outcome,
    ...(row.detail === undefined ? {} : { detail: bounded(row.detail, 4096) }),
    ...(row.qualification === undefined
      ? {}
      : {
          qualification: {
            status: row.qualification.status,
            ...(row.qualification.reason === undefined
              ? {}
              : { reason: bounded(row.qualification.reason, 256) }),
            ...(row.qualification.detail === undefined
              ? {}
              : { detail: bounded(row.qualification.detail, 4096) }),
          },
        }),
  };
}

/** Only the exact same-conversation/nonce-closed fact from the native history
 * parser may enter this projection. No catalog reads, inference of absent work,
 * host opening, writes, or new execution authority. */
export function projectSourceUpdateLastResult(
  packet: WorkbenchSourceUpdatePacket,
  fact: SourceUpdateResultFact | undefined,
): WorkbenchSourceUpdateLastResult | undefined {
  if (!fact) return undefined;
  const rows =
    fact.data.results === null
      ? []
      : z
          .array(nativeStageSchema)
          .max(128 * WORKBENCH_SOURCE_UPDATE_STAGES.length)
          .parse(fact.data.results);
  const stages = rows.map((row) => {
    const selected = packet.selections.find((selection) => selection.episodeId === row.episodeId);
    if (!selected || !packet.stages.includes(row.stage))
      throw new Error('native-source-update-result-stage-mismatch');
    return projectStage(row, selected.chapterId);
  });
  return workbenchSourceUpdateLastResultSchema.parse({
    actionId: fact.kind === 'initial' ? packet.actionId : fact.data.resumeActionId,
    entryId: String(fact.id),
    kind: fact.kind,
    state: fact.data.state,
    stages,
  });
}
