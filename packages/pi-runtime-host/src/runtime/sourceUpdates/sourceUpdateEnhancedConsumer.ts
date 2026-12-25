import {
  worldPatchAxisSchema,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';

export const SOURCE_UPDATE_ENHANCED_FIELDS: PiNativeEnhancedGoalRunInput['fields'] = Object.freeze(
  worldPatchAxisSchema.options.map((name) => Object.freeze({ name, type: 'object' as const })),
);

export type SourceUpdateEnhancedConsumerDeps = Pick<
  PiNativeEnhancedGoalConsumer,
  | 'executeTool'
  | 'readMaterial'
  | 'publish'
  | 'validatePublished'
  | 'reconcilePublication'
  | 'preparePublishedRevision'
> & {
  /** Host-owned five-axis execution under the original operation and budget.
   * The returned operation is its actual decision member, never a fabricated root. */
  readonly runAxisNormal: PiNativeEnhancedGoalConsumer['normal'];
};

type Data = Parameters<PiNativeEnhancedGoalConsumer['publish']>[0]['data'];

/** Completeness only. The existing host producer still owns parseAxisExtraction,
 * annotation/source qualification, effect CAS and semantic goal validation.
 * Explicit empty arrays are valid; a missing axis or array is not an empty result. */
function hasCompleteAxisObjects(data: Data): boolean {
  return (
    Object.keys(data).length === worldPatchAxisSchema.options.length &&
    worldPatchAxisSchema.options.every((axis) => {
      const value = data[axis];
      return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        typeof value.storyTime === 'number' &&
        Number.isInteger(value.storyTime) &&
        typeof value.title === 'string' &&
        value.title.length > 0 &&
        Array.isArray(value.subjects) &&
        Array.isArray(value.patches)
      );
    })
  );
}

/** Consumes native closures only. The host prepares/persists the ref, original
 * input, materials and cold-restoration locator before running this consumer.
 * Candidate Data never manufactures the five original answer-entry receipts. */
export function createSourceUpdateEnhancedConsumer(
  deps: SourceUpdateEnhancedConsumerDeps,
): PiNativeEnhancedGoalConsumer {
  return {
    async normal(input) {
      const result = await deps.runAxisNormal(input);
      if (result.kind === 'failed' || !hasCompleteAxisObjects(result.data))
        return { kind: 'failed' };
      return result;
    },
    executeTool: deps.executeTool,
    ...(deps.readMaterial === undefined ? {} : { readMaterial: deps.readMaterial }),
    async publish(input) {
      if (!hasCompleteAxisObjects(input.data))
        throw new Error('source-update-enhanced:incomplete-axis-data');
      return deps.publish(input);
    },
    async validatePublished(input) {
      return hasCompleteAxisObjects(input.data) && deps.validatePublished(input);
    },
    ...(deps.reconcilePublication === undefined
      ? {}
      : {
          async reconcilePublication(
            input: Parameters<NonNullable<PiNativeEnhancedGoalConsumer['reconcilePublication']>>[0],
          ) {
            if (!hasCompleteAxisObjects(input.data))
              throw new Error('source-update-enhanced:incomplete-axis-data');
            return deps.reconcilePublication!(input);
          },
        }),
    ...(deps.preparePublishedRevision === undefined
      ? {}
      : {
          async preparePublishedRevision(
            input: Parameters<
              NonNullable<PiNativeEnhancedGoalConsumer['preparePublishedRevision']>
            >[0],
          ) {
            return hasCompleteAxisObjects(input.data) && deps.preparePublishedRevision!(input);
          },
        }),
  };
}
