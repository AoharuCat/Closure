import { z } from 'zod';
import type {
  AtlasCommand,
  AtlasWorkspace,
  Condition,
  JsonValue,
  StoryFieldChange,
  StoryPatch,
} from '../atlas/types';
import {
  cloneJson,
  isRecord,
  jsonDiagnostics,
  ownValue,
  stableStringify,
} from '../atlas/validation';
export {
  buildBootstrapAtlasCommand,
  buildBootstrapAtlasResult,
  buildBootstrapAtlasWorkspace,
  buildEmptyAtlasWorkspace,
  type BootstrapAtlasIds,
} from '../atlas/commands';
import { sourceRefSchema } from './source-lifecycle';
import { readOrdinalDomainRefSchema } from './read-context';
import {
  atlasSyncShaSchema,
  atlasSyncOperationSchema,
  atlasSyncOccurrenceSchema,
  atlasSyncToolResultLocatorSchema,
  atlasSyncProposalLocatorSchema,
  atlasSyncTargetSchema,
  type PiNativeAtlasSyncProposalLocator,
} from './spatial-world-issue';
export {
  atlasSyncShaSchema,
  atlasSyncOperationSchema,
  atlasSyncOccurrenceSchema,
  atlasSyncToolResultLocatorSchema,
  atlasSyncProposalLocatorSchema,
  atlasSyncTargetSchema,
} from './spatial-world-issue';
export type {
  AtlasSyncToolResultLocator,
  PiNativeAtlasSyncProposalLocator,
} from './spatial-world-issue';

const id = z.string().min(1).max(256);
const sha = atlasSyncShaSchema;
// A tool cannot know its result entry ID before the harness commits it. The
// next occurrence selects that exact call; Main resolves the completed entry.
export const atlasSyncProposalSelectionSchema = z
  .object({
    operation: atlasSyncOperationSchema,
    occurrence: atlasSyncOccurrenceSchema,
    commandSha256: sha,
    basisSha256: sha,
  })
  .strict();
export type AtlasSyncProposalSelection = z.infer<typeof atlasSyncProposalSelectionSchema>;
export const atlasSyncCompletedLocatorSchema = z
  .object({
    operation: atlasSyncOperationSchema,
    conversationId: id,
    requestId: id,
    answerEntryId: id,
  })
  .strict();
export type PiNativeCompletedAtlasSyncReviewLocator = z.infer<
  typeof atlasSyncCompletedLocatorSchema
>;
export interface PiNativeAtlasSyncReviewRequest {
  readonly proposal: PiNativeAtlasSyncProposalLocator;
}
const fieldSchema = z
  .object({
    field: z.object({ kind: z.enum(['field', 'property']), key: id }).strict(),
    before: z.discriminatedUnion('present', [
      z.object({ present: z.literal(false) }).strict(),
      z.object({ present: z.literal(true), value: z.json() }).strict(),
    ]),
  })
  .strict();
export const atlasSyncTargetPreimageSchema = atlasSyncTargetSchema
  .extend({
    version: z.number().int().nonnegative().nullable(),
    entitySha256: sha.nullable(),
    fields: z.array(fieldSchema).max(128),
  })
  .strict();
export const atlasSyncEventSchema = z
  .object({ episodeId: id, generation: z.number().int().positive(), annotationId: id, patchId: id })
  .strict();
export const atlasSyncSourceSelectionSchema = z
  .object({
    event: atlasSyncEventSchema,
    ordinalDomainRef: readOrdinalDomainRefSchema,
    point: z
      .string()
      .regex(/^-?\d+$/)
      .max(256),
    expectedSource: sourceRefSchema,
    locationObjectId: id,
    locationId: id,
  })
  .strict();
export type AtlasSyncSourceSelection = z.infer<typeof atlasSyncSourceSelectionSchema>;
export const atlasSyncEditParamsSchema = z
  .object({
    intent: z.literal('design_revision'),
    baseRevision: z.number().int().nonnegative(),
    preconditions: z
      .array(
        z
          .object({
            collection: z.enum(['objects', 'connections', 'features']),
            id,
            version: z.number().int().nonnegative().nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(32),
    deltas: z
      .array(
        z
          .object({
            op: z.literal('put'),
            collection: z.enum(['objects', 'connections', 'features']),
            id,
            value: z.record(z.string(), z.unknown()),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict()
  .refine((v) => jsonDiagnostics(v).length === 0);
export type AtlasSyncEditParams = z.infer<typeof atlasSyncEditParamsSchema>;
export const atlasSyncProposeParamsSchema = z
  .object({ selection: atlasSyncSourceSelectionSchema, edit: atlasSyncEditParamsSchema })
  .strict();
export type AtlasSyncProposeParams = z.infer<typeof atlasSyncProposeParamsSchema>;
export const atlasSyncCommandSchema = z.custom<AtlasCommand>(
  (value) => isRecord(value) && jsonDiagnostics(value).length === 0,
);
export const atlasSyncProposalSchema = z
  .object({
    kind: z.literal('atlas-sync-proposal'),
    version: z.literal(1),
    projectId: id,
    workId: id,
    command: atlasSyncCommandSchema,
    commandSha256: sha,
    basisSha256: sha,
    map: z.object({ revision: z.number().int().nonnegative(), rawSha256: sha }).strict(),
    selection: atlasSyncSourceSelectionSchema,
    accepted: z
      .object({
        event: atlasSyncEventSchema,
        ordinalDomainRef: readOrdinalDomainRefSchema,
        point: z
          .string()
          .regex(/^-?\d+$/)
          .max(256),
        publication: z
          .object({
            invocationKey: id,
            occurrenceKey: z.string().min(1).max(4096),
            paramsHash: sha,
            manifestRevision: z.string().min(1).max(4096),
            receipt: z.unknown(),
          })
          .strict(),
        chapterSource: sourceRefSchema,
        registrationSource: sourceRefSchema,
        worldPatch: z
          .object({
            sliceId: id,
            patchIndex: z.number().int().nonnegative(),
            inputSha256: sha,
            publishedSha256: sha,
            subjectId: id,
          })
          .strict(),
        location: z.object({ kind: z.literal('location'), id, source: sourceRefSchema }).strict(),
        worldSubjectSha256: sha,
        locationCardSha256: sha,
      })
      .strict(),
    targets: z.array(atlasSyncTargetPreimageSchema).min(1).max(32),
    sourceTransition: z
      .object({
        before: sourceRefSchema.nullable(),
        after: sourceRefSchema,
        sourceOccurrenceKey: z.string().min(1).max(4096),
      })
      .strict(),
  })
  .strict();
export type AtlasSyncProposal = z.infer<typeof atlasSyncProposalSchema>;
export const atlasSyncPlotMemberSchema = z
  .object({
    episodeId: id,
    chapterId: id,
    relativePath: z.string().min(1).max(4096),
    source: sourceRefSchema,
    fileSha256: sha,
    byteLength: z
      .number()
      .int()
      .nonnegative()
      .max(8 * 1024 * 1024),
  })
  .strict();
export const atlasSyncCoverageSchema = z
  .object({
    kind: z.literal('atlas-sync-whole-author'),
    projectSource: sourceRefSchema,
    acceptedSource: sourceRefSchema,
    members: z.array(atlasSyncPlotMemberSchema).max(128),
    coverageSha256: sha,
  })
  .strict();
export type AtlasSyncCoverage = z.infer<typeof atlasSyncCoverageSchema>;
export const atlasSyncFindingSchema = z
  .object({
    code: z.enum(['old-plot-conflict', 'spatial-conflict', 'source-ambiguity', 'review-uncertain']),
    target: atlasSyncTargetSchema,
    message: z.string().min(1).max(4096),
    anchors: z
      .array(
        z
          .object({
            chapterId: id,
            sourceSha256: sha,
            startByte: z.number().int().nonnegative(),
            endByte: z.number().int().nonnegative(),
            quoteSha256: sha,
          })
          .strict()
          .refine((v) => v.endByte > v.startByte),
      )
      .max(32),
  })
  .strict();
export const atlasSyncRawReviewSchema = z
  .object({
    version: z.literal(1),
    commandSha256: sha,
    basisSha256: sha,
    coverageSha256: sha,
    verdict: z.enum(['no-impact', 'impact', 'unknown']),
    degraded: z.boolean(),
    reviewed: z
      .array(
        z
          .object({
            chapterId: id,
            sourceSha256: sha,
            verdict: z.enum(['no-impact', 'impact', 'unknown']),
          })
          .strict(),
      )
      .max(128),
    findings: z.array(atlasSyncFindingSchema).max(64),
    summary: z.string().max(8192),
  })
  .strict();
export type AtlasSyncRawReview = z.infer<typeof atlasSyncRawReviewSchema>;
export const atlasSyncReviewEvidenceSchema = z
  .object({
    proposal: atlasSyncProposalLocatorSchema,
    child: atlasSyncCompletedLocatorSchema,
    commandSha256: sha,
    basisSha256: sha,
    coverageSha256: sha,
    bindingSha256: sha,
    answerSha256: sha,
    attemptsSha256: sha,
    physicalInputSha256: sha,
    sourceRefs: z.array(sourceRefSchema).max(132),
    raw: atlasSyncRawReviewSchema,
  })
  .strict();
export type AtlasSyncReviewEvidence = z.infer<typeof atlasSyncReviewEvidenceSchema>;
export const atlasSyncReviewResultSchema = z.discriminatedUnion('status', [
  z
    .object({ status: z.literal('qualified-no-impact'), evidence: atlasSyncReviewEvidenceSchema })
    .strict(),
  z
    .object({
      status: z.literal('impact'),
      coverage: z.enum(['complete', 'incomplete']),
      evidence: atlasSyncReviewEvidenceSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('unknown'),
      reason: z.enum([
        'native-parent-unavailable',
        'proposal-unavailable',
        'coverage-incomplete',
        'source-unqualified',
        'native-completion-unqualified',
        'physical-input-unqualified',
        'raw-result-invalid',
        'model-uncertain',
        'budget',
        'aborted',
      ]),
      diagnostic: z.string().min(1).max(8192),
    })
    .strict(),
]);
export type AtlasSyncReviewResult = z.infer<typeof atlasSyncReviewResultSchema>;
export const atlasSyncReviewedToolResultSchema = z
  .object({
    kind: z.literal('atlas-sync-review'),
    version: z.literal(1),
    proposal: atlasSyncProposalLocatorSchema,
    child: atlasSyncCompletedLocatorSchema.optional(),
    review: atlasSyncReviewResultSchema,
  })
  .strict();
export const atlasSyncApplySelectionSchema = z
  .object({
    proposal: atlasSyncProposalLocatorSchema,
    review: atlasSyncToolResultLocatorSchema,
    commandSha256: sha,
  })
  .strict();
export type AtlasSyncApplySelection = z.infer<typeof atlasSyncApplySelectionSchema>;

// ── M3 Story-Change Proposal Extensions (additive, keeps AtlasSyncEditParams 100% compatible) ──

export const atlasStoryChangeProposalKindSchema = z.enum([
  'update_object_state',
  'update_connection_condition',
  'destroy_or_seal',
  'update_territory_control',
]);
export type AtlasStoryChangeProposalKind = z.infer<typeof atlasStoryChangeProposalKindSchema>;

const storyJsonChangeSchema = z
  .object({
    before: z.json().optional(),
    after: z.json().optional(),
  })
  .strict()
  .refine((c) => c.before !== undefined || c.after !== undefined, {
    message: 'Story field change requires before or after value.',
  });

export const atlasStoryChangeDescriptorSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('update_object_state'),
      objectId: id,
      expectedVersion: z.number().int().nonnegative(),
      title: z
        .object({
          before: z.string().min(1).optional(),
          after: z.string().min(1),
        })
        .strict()
        .optional(),
      state: z.string().min(1).max(256).optional(),
      properties: z.record(id, storyJsonChangeSchema).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('update_connection_condition'),
      connectionId: id,
      expectedVersion: z.number().int().nonnegative(),
      afterCondition: z.json(),
      direction: z.enum(['forward', 'bidirectional']).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('destroy_or_seal'),
      targetCollection: z.enum(['objects', 'connections']),
      targetId: id,
      expectedVersion: z.number().int().nonnegative(),
      mode: z.enum(['destroy', 'seal']),
      reason: z.string().min(1).max(512).optional(),
      afterCondition: z.json().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('update_territory_control'),
      objectId: id,
      expectedVersion: z.number().int().nonnegative(),
      controllingFactionId: z.string().min(1).nullable(),
      controlStatus: z.enum(['controlled', 'contested', 'besieged', 'fallen', 'ruins']),
      territoryColor: z.string().max(32).optional(),
      reason: z.string().min(1).max(512).optional(),
    })
    .strict(),
]);
export type AtlasStoryChangeDescriptor = z.infer<typeof atlasStoryChangeDescriptorSchema>;

export const atlasSyncStoryChangeEditParamsSchema = z
  .object({
    intent: z.literal('story_change'),
    baseRevision: z.number().int().nonnegative(),
    descriptors: z.array(atlasStoryChangeDescriptorSchema).min(1).max(32),
  })
  .strict()
  .refine((v) => jsonDiagnostics(v).length === 0);
export type AtlasSyncStoryChangeEditParams = z.infer<typeof atlasSyncStoryChangeEditParamsSchema>;

export const atlasSyncExtendedEditParamsSchema = z.union([
  atlasSyncEditParamsSchema,
  atlasSyncStoryChangeEditParamsSchema,
]);
export type AtlasSyncExtendedEditParams = z.infer<typeof atlasSyncExtendedEditParamsSchema>;

export const atlasSyncExtendedProposeParamsSchema = z
  .object({
    selection: atlasSyncSourceSelectionSchema,
    edit: atlasSyncExtendedEditParamsSchema,
  })
  .strict();
export type AtlasSyncExtendedProposeParams = z.infer<typeof atlasSyncExtendedProposeParamsSchema>;

function makeFieldChange(
  record: Record<string, JsonValue> | undefined,
  key: string,
  hasAfter: boolean,
  afterVal: JsonValue | undefined,
): StoryFieldChange | undefined {
  const hasBefore = record !== undefined && Object.hasOwn(record, key);
  const beforeVal = hasBefore ? cloneJson(record[key]) : undefined;
  if (
    hasBefore === hasAfter &&
    stableStringify({ value: beforeVal }) === stableStringify({ value: afterVal })
  ) {
    return undefined;
  }
  const change: StoryFieldChange = {};
  if (hasBefore) change.before = beforeVal;
  if (hasAfter && afterVal !== undefined) change.after = cloneJson(afterVal);
  return Object.keys(change).length > 0 ? change : undefined;
}

/**
 * Projects a high-level M3 story-change descriptor (`update_object_state`,
 * `update_connection_condition`, or `destroy_or_seal`) into a validated
 * `StoryPatch[]` matching `applyStoryPatch` preimage rules against `workspace`.
 */
export function buildStoryPatchesFromDescriptor(
  workspace: AtlasWorkspace,
  descriptorInput: AtlasStoryChangeDescriptor,
): StoryPatch[] {
  const descriptor = atlasStoryChangeDescriptorSchema.parse(descriptorInput);

  switch (descriptor.kind) {
    case 'update_object_state': {
      const obj = ownValue(workspace.objects, descriptor.objectId);
      if (!obj) {
        throw new Error(`Atlas object not found: ${descriptor.objectId}`);
      }
      if (obj.version !== descriptor.expectedVersion) {
        throw new Error(
          `Atlas object ${descriptor.objectId} version mismatch: expected ${descriptor.expectedVersion}, got ${obj.version}`,
        );
      }
      const fields: Record<string, StoryFieldChange> = {};
      if (descriptor.title) {
        const titleChange = makeFieldChange(
          obj as unknown as Record<string, JsonValue>,
          'title',
          true,
          descriptor.title.after,
        );
        if (titleChange) fields.title = titleChange;
      }
      const propRecord = obj.properties ?? {};
      const properties: Record<string, StoryFieldChange> = {};
      if (descriptor.state !== undefined) {
        const ch = makeFieldChange(propRecord, 'storyState', true, descriptor.state);
        if (ch) properties.storyState = ch;
      }
      for (const [k, rawChange] of Object.entries(descriptor.properties ?? {})) {
        const ch = makeFieldChange(
          propRecord,
          k,
          rawChange.after !== undefined,
          rawChange.after as JsonValue | undefined,
        );
        if (ch) properties[k] = ch;
      }
      if (Object.keys(fields).length === 0 && Object.keys(properties).length === 0) {
        return [];
      }
      return [
        {
          collection: 'objects',
          id: obj.objectId,
          version: obj.version,
          fields,
          ...(Object.keys(properties).length > 0 ? { properties } : {}),
        },
      ];
    }

    case 'update_connection_condition': {
      const conn = ownValue(workspace.connections, descriptor.connectionId);
      if (!conn) {
        throw new Error(`Atlas connection not found: ${descriptor.connectionId}`);
      }
      if (conn.version !== descriptor.expectedVersion) {
        throw new Error(
          `Atlas connection ${descriptor.connectionId} version mismatch: expected ${descriptor.expectedVersion}, got ${conn.version}`,
        );
      }
      const fields: Record<string, StoryFieldChange> = {};
      const condChange = makeFieldChange(
        conn as unknown as Record<string, JsonValue>,
        'condition',
        true,
        descriptor.afterCondition as JsonValue,
      );
      if (condChange) fields.condition = condChange;
      if (descriptor.direction !== undefined) {
        const dirChange = makeFieldChange(
          conn as unknown as Record<string, JsonValue>,
          'direction',
          true,
          descriptor.direction,
        );
        if (dirChange) fields.direction = dirChange;
      }
      if (Object.keys(fields).length === 0) return [];
      return [
        {
          collection: 'connections',
          id: conn.connectionId,
          version: conn.version,
          fields,
        },
      ];
    }

    case 'destroy_or_seal': {
      const nextStatus = descriptor.mode === 'destroy' ? 'destroyed' : 'sealed';
      if (descriptor.targetCollection === 'objects') {
        const obj = ownValue(workspace.objects, descriptor.targetId);
        if (!obj) {
          throw new Error(`Atlas object not found: ${descriptor.targetId}`);
        }
        if (obj.version !== descriptor.expectedVersion) {
          throw new Error(
            `Atlas object ${descriptor.targetId} version mismatch: expected ${descriptor.expectedVersion}, got ${obj.version}`,
          );
        }
        const propRecord = obj.properties ?? {};
        const properties: Record<string, StoryFieldChange> = {};
        const statusChange = makeFieldChange(propRecord, 'storyState', true, nextStatus);
        if (statusChange) properties.storyState = statusChange;
        if (descriptor.reason !== undefined) {
          const reasonChange = makeFieldChange(propRecord, 'sealReason', true, descriptor.reason);
          if (reasonChange) properties.sealReason = reasonChange;
        }
        if (Object.keys(properties).length === 0) return [];
        return [
          {
            collection: 'objects',
            id: obj.objectId,
            version: obj.version,
            fields: {},
            properties,
          },
        ];
      }

      const conn = ownValue(workspace.connections, descriptor.targetId);
      if (!conn) {
        throw new Error(`Atlas connection not found: ${descriptor.targetId}`);
      }
      if (conn.version !== descriptor.expectedVersion) {
        throw new Error(
          `Atlas connection ${descriptor.targetId} version mismatch: expected ${descriptor.expectedVersion}, got ${conn.version}`,
        );
      }
      const sealedCondition: Condition = (descriptor.afterCondition as Condition | undefined) ?? {
        kind: 'constant',
        value: 'false',
      };
      const condChange = makeFieldChange(
        conn as unknown as Record<string, JsonValue>,
        'condition',
        true,
        sealedCondition as unknown as JsonValue,
      );
      if (!condChange) return [];
      return [
        {
          collection: 'connections',
          id: conn.connectionId,
          version: conn.version,
          fields: { condition: condChange },
        },
      ];
    }

    case 'update_territory_control': {
      const obj = ownValue(workspace.objects, descriptor.objectId);
      if (!obj) {
        throw new Error(`Atlas object not found: ${descriptor.objectId}`);
      }
      if (obj.version !== descriptor.expectedVersion) {
        throw new Error(
          `Atlas object ${descriptor.objectId} version mismatch: expected ${descriptor.expectedVersion}, got ${obj.version}`,
        );
      }
      const propRecord = obj.properties ?? {};
      const properties: Record<string, StoryFieldChange> = {};
      const factionChange = makeFieldChange(
        propRecord,
        'controllingFactionId',
        true,
        descriptor.controllingFactionId,
      );
      if (factionChange) properties.controllingFactionId = factionChange;
      const statusChange = makeFieldChange(
        propRecord,
        'controlStatus',
        true,
        descriptor.controlStatus,
      );
      if (statusChange) properties.controlStatus = statusChange;
      if (descriptor.territoryColor !== undefined) {
        const colorChange = makeFieldChange(
          propRecord,
          'territoryColor',
          true,
          descriptor.territoryColor,
        );
        if (colorChange) properties.territoryColor = colorChange;
      }
      if (descriptor.reason !== undefined) {
        const reasonChange = makeFieldChange(
          propRecord,
          'territoryChangeReason',
          true,
          descriptor.reason,
        );
        if (reasonChange) properties.territoryChangeReason = reasonChange;
      }
      if (Object.keys(properties).length === 0) return [];
      return [
        {
          collection: 'objects',
          id: obj.objectId,
          version: obj.version,
          fields: {},
          properties,
        },
      ];
    }
  }
}
