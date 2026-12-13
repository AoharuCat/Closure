import { z } from 'zod';
import {
  assetCardTypeSchema,
  cardSchemaActionSchema,
  relationshipEdgeSchema,
} from '@closure/shared-contracts';
import type { ToolClass } from '../runtime/toolPolicy';
import type { ToolDefinition } from '../types';
import { remoteToolProxy } from './remote';

/**
 * Wraps a `remoteToolProxy` so `isRemoteProxyTool(tool)` remains `true` for bridge/registry
 * invariants, while stripping gateway-injected `autoApply` flags when `classifyTool` marks
 * the tool as `'diff'` and the shell handler schema uses `.strict()`.
 */
function strictCleanRemoteToolProxy<T>(def: {
  id: string;
  description: string;
  parameters: z.ZodType<T>;
}): ToolDefinition<T> {
  const proxy = remoteToolProxy(def);
  const baseExecute = proxy.execute.bind(proxy);
  proxy.execute = async (params, ctx) => {
    if (
      params !== null &&
      typeof params === 'object' &&
      !Array.isArray(params) &&
      'autoApply' in (params as Record<string, unknown>)
    ) {
      const { autoApply: _ignoredAutoApply, ...cleanParams } = params as Record<string, unknown>;
      return baseExecute(cleanParams as T, ctx);
    }
    return baseExecute(params, ctx);
  };
  return proxy;
}

export const cardSchemaReadParamsSchema = z.object({
  cardType: assetCardTypeSchema
    .optional()
    .describe(
      'Optional base card type filter (e.g. character, location, faction, item, world_rule, golden_finger)',
    ),
  customCategory: z.string().min(1).optional().describe('Optional custom subcategory ID filter'),
  includePresets: z
    .boolean()
    .optional()
    .describe('Include available built-in genre card preset packs (default true)'),
});

export const cardSchemaUpdateParamsSchema = z.object({
  actions: z
    .array(cardSchemaActionSchema)
    .min(1)
    .max(64)
    .describe(
      'Bounded custom card schema update actions (apply_preset, add_category, upsert_category, remove_category, add_field, upsert_field, remove_field)',
    ),
});

const relationshipGraphNodePatchSchema = z.object({
  label: z.string().min(1).optional(),
  type: assetCardTypeSchema.optional(),
  locked: z.boolean().optional(),
});

const relationshipGraphEdgePatchSchema = z.object({
  relationType: relationshipEdgeSchema.shape.relationType.optional(),
  label: z.string().nullable().optional(),
  strength: relationshipEdgeSchema.shape.strength.nullable().optional(),
  polarity: relationshipEdgeSchema.shape.polarity.nullable().optional(),
  visibility: relationshipEdgeSchema.shape.visibility.nullable().optional(),
  sourceRefs: z.array(z.string()).optional(),
  originalRelationType: z.string().nullable().optional(),
  direction: relationshipEdgeSchema.shape.direction.nullable().optional(),
  assertionKind: relationshipEdgeSchema.shape.assertionKind.nullable().optional(),
  perspectiveCardId: z.string().min(1).nullable().optional(),
});

const relationshipGraphAddEdgePayloadSchema = z
  .object({
    id: z.string().min(1).optional(),
    from: z
      .string()
      .min(1)
      .optional()
      .describe('Source node ID or setting card ID (provide from or fromCardId)'),
    to: z
      .string()
      .min(1)
      .optional()
      .describe('Target node ID or setting card ID (provide to or toCardId)'),
    fromCardId: z
      .string()
      .min(1)
      .optional()
      .describe('Source setting card ID (auto-creates node if missing)'),
    toCardId: z
      .string()
      .min(1)
      .optional()
      .describe('Target setting card ID (auto-creates node if missing)'),
    relationType: relationshipEdgeSchema.shape.relationType,
    label: z.string().optional(),
    strength: relationshipEdgeSchema.shape.strength.optional(),
    polarity: relationshipEdgeSchema.shape.polarity.optional(),
    visibility: relationshipEdgeSchema.shape.visibility.optional(),
    sourceRefs: z.array(z.string()).optional(),
    originalRelationType: z.string().optional(),
    direction: relationshipEdgeSchema.shape.direction.optional(),
    assertionKind: relationshipEdgeSchema.shape.assertionKind.optional(),
    perspectiveCardId: z.string().min(1).optional(),
  })
  .refine((v) => Boolean((v.from || v.fromCardId) && (v.to || v.toCardId)), {
    message: 'add_edge 必须同时提供起点（from 或 fromCardId）与终点（to 或 toCardId）',
  });

const relationshipGraphAddNodePayloadSchema = z.object({
  id: z.string().min(1).optional(),
  assetCardId: z.string().min(1).describe('Associated setting card ID'),
  label: z.string().min(1).optional(),
  type: assetCardTypeSchema.optional(),
  locked: z.boolean().optional(),
});

export const relationshipGraphActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_node'), node: relationshipGraphAddNodePayloadSchema }),
  z.object({
    op: z.literal('update_node'),
    nodeId: z.string().min(1),
    patch: relationshipGraphNodePatchSchema,
  }),
  z.object({ op: z.literal('remove_node'), nodeId: z.string().min(1) }),
  z.object({ op: z.literal('add_edge'), edge: relationshipGraphAddEdgePayloadSchema }),
  z.object({
    op: z.literal('update_edge'),
    edgeId: z.string().min(1),
    patch: relationshipGraphEdgePatchSchema,
  }),
  z.object({ op: z.literal('remove_edge'), edgeId: z.string().min(1) }),
]);

export const relationshipGraphUpdateParamsSchema = z.object({
  actions: z
    .array(relationshipGraphActionSchema)
    .min(1)
    .max(64)
    .describe(
      'Bounded character/faction relationship graph actions (add_node, update_node, remove_node, add_edge, update_edge, remove_edge)',
    ),
  reason: z
    .string()
    .min(1)
    .max(400)
    .optional()
    .describe('Story or setting rationale for this relationship update'),
});

export const cardSchemaReadTool = remoteToolProxy({
  id: 'card_schema_read',
  description:
    'Read the project custom setting card schema, including enabled genre presets, custom subcategories, structured field definitions, and available built-in presets. Check this before creating specialized genre setting cards.',
  parameters: cardSchemaReadParamsSchema,
});

export const cardSchemaUpdateTool = strictCleanRemoteToolProxy({
  id: 'card_schema_update',
  description:
    'Update the project custom setting card schema by applying built-in genre preset packs or adding, editing, and removing custom categories and structured field definitions with lock and prompt visibility settings.',
  parameters: cardSchemaUpdateParamsSchema,
});

export const relationshipGraphUpdateTool = strictCleanRemoteToolProxy({
  id: 'relationship_graph_update',
  description:
    'Apply bounded updates to the project character and faction relationship graph: auto-create missing nodes from setting card IDs and add, edit, or remove edges (polarity, strength, direction, subjective perspective, and visibility) while respecting card lock protections.',
  parameters: relationshipGraphUpdateParamsSchema,
});

export const cardSchemaTools: ToolDefinition<any>[] = [
  cardSchemaReadTool,
  cardSchemaUpdateTool,
  relationshipGraphUpdateTool,
];

export const CARD_SCHEMA_TOOL_IDS = [
  'card_schema_read',
  'card_schema_update',
  'relationship_graph_update',
] as const;

export const CARD_SCHEMA_READ_TOOL_IDS = ['card_schema_read'] as const;

export const CARD_SCHEMA_DIFF_TOOL_IDS = [
  'card_schema_update',
  'relationship_graph_update',
] as const;

export const CARD_SCHEMA_TOOL_CLASSES: Readonly<
  Record<(typeof CARD_SCHEMA_TOOL_IDS)[number], ToolClass>
> = {
  card_schema_read: 'read',
  card_schema_update: 'diff',
  relationship_graph_update: 'diff',
};
