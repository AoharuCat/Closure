import { z } from 'zod';
import {
  customColumnDefSchema,
  customTableCategorySchema,
  customTableModeSchema,
  customTableOpSchema,
  customTableRowSchema,
  customWorldTableDefSchema,
  inlineRenderSpecSchema,
  tableInvariantSchema,
} from '@closure/shared-contracts';
import type { ToolClass } from '../runtime/toolPolicy';
import type { ToolDefinition } from '../types';
import { remoteToolProxy } from './remote';

export const customTableInlineTriggerSchema = z.enum([
  'first_awakening_or_unlock',
  'major_breakthrough_or_upgrade',
  'structural_arc_boundary',
  'routine_delta',
]);

export const queryWorldTablesParamsSchema = z.object({
  tableId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional custom system table ID; omit to return summaries and HUD views for all project tables',
    ),
  atStoryTime: z
    .number()
    .int()
    .optional()
    .describe(
      'Optional story-time cutoff for causal slice projection (bounded by active reading scope)',
    ),
  renderMode: z
    .enum(['auto', 'full', 'compact'])
    .optional()
    .describe(
      'HUD rendering mode: full (complete panel for major milestones) or compact (1-2 line delta summary, default)',
    ),
  includeRadar: z
    .boolean()
    .optional()
    .describe('Include compact table digest for story radar context (default true)'),
});

export const worldTableDefineParamsSchema = z
  .object({
    schema: customWorldTableDefSchema
      .optional()
      .describe('Full custom system table definition object (recommended)'),
    tableDef: customWorldTableDefSchema.optional().describe('Alias for schema'),
    rows: z
      .array(customTableRowSchema)
      .optional()
      .describe('Optional initial rows seeded when creating or upgrading the table'),
    initialRows: z.array(customTableRowSchema).optional().describe('Alias for rows'),
    // 兼容扁平传参形态（与 shell worldTableDefineHandler 对齐）
    tableId: z.string().min(1).optional(),
    schemaVersion: z.number().int().positive().optional(),
    name: z.string().min(1).optional(),
    category: customTableCategorySchema.optional(),
    mode: customTableModeSchema.optional(),
    ownerSubjectId: z.string().min(1).optional(),
    primaryKeyColumn: z.string().min(1).optional(),
    columns: z.array(customColumnDefSchema).min(1).optional(),
    columnsShorthand: z
      .union([z.string().min(1), z.record(z.string(), z.string())])
      .optional()
      .describe(
        'Compact 6-type column shorthand string or key->spec map, e.g. "hp:num(0..@max_hp)=100 生命 | spirit_stones:num>=0[灵石]=100 灵石"',
      ),
    invariants: z.array(tableInvariantSchema).optional(),
    inlineRender: inlineRenderSpecSchema.optional(),
    promptTier: z.enum(['core', 'scene_brief', 'tool_only']).optional(),
    description: z.string().optional(),
  })
  .refine(
    (v) =>
      Boolean(
        v.schema ||
          v.tableDef ||
          (v.tableId &&
            v.name &&
            v.category &&
            v.mode &&
            (v.columns?.length ||
              (typeof v.columnsShorthand === 'string'
                ? v.columnsShorthand.trim().length > 0
                : v.columnsShorthand && Object.keys(v.columnsShorthand).length > 0))),
      ),
    {
      message:
        '必须提供 schema（或扁平 tableId + name + category + mode + columns/columnsShorthand）定义系统表结构',
    },
  );

export const worldTableMutateParamsSchema = z
  .object({
    tableId: z.string().min(1).describe('Target custom system table ID'),
    op: customTableOpSchema
      .optional()
      .describe('Single atomic numeric/state operation (provide op or ops)'),
    ops: z
      .array(customTableOpSchema)
      .min(1)
      .optional()
      .describe(
        'Batch of atomic numeric/state operations executed in order with formula and invariant checks',
      ),
    storyTime: z.number().int().optional().describe('Story time at which this mutation occurs'),
    chapterId: z.string().min(1).optional().describe('Associated chapter ID for timeline tracing'),
    episodeId: z
      .string()
      .min(1)
      .optional()
      .describe('Associated episode ID for projection and rollback reconciliation'),
    dryRun: z
      .boolean()
      .optional()
      .describe(
        'When true, simulate formulas, level-ups, cooldowns, and invariants and return a HUD preview without writing',
      ),
    allowDebt: z
      .boolean()
      .optional()
      .describe('Allow negative balance if the column permits overdraft'),
    allowHistoricalEdit: z
      .boolean()
      .optional()
      .describe('Explicitly allow backfilling a mutation earlier than the latest ledger entry'),
    strict: z
      .boolean()
      .optional()
      .describe(
        'When true, disable default tolerant_clamp (per-op isolation + numeric bound clamping) and reject the entire batch on any violation',
      ),
    trigger: customTableInlineTriggerSchema
      .optional()
      .describe(
        'Inline HUD trigger context: full HUD for first_awakening_or_unlock, major_breakthrough_or_upgrade, or structural_arc_boundary; compact delta for routine_delta',
      ),
  })
  .refine((v) => v.op !== undefined || (v.ops !== undefined && v.ops.length > 0), {
    message: '必须提供 op 或非空 ops 数组',
  });

export const queryWorldTablesTool = remoteToolProxy({
  id: 'query_world_tables',
  description:
    'Read current values or historical story-time slices of custom world system tables (stats panels, skills, quests, inventory ledgers, faction finances, sanity meters) along with full or compact inline HUD text.',
  parameters: queryWorldTablesParamsSchema,
});

/**
 * Recommended ToolClass for `world_table_define`: `'write'`.
 * Rationale: `worldTableDefineHandler` persists directly into SQLite `closure_world_custom_table`
 * (registered in shell `DIRECT_PARAMS_MUTATING_TOOLS`, mirroring `write_world_events` and
 * `configure_writing_style_and_rules`) rather than emitting a `project.yaml` `field_patch` envelope.
 */
export const worldTableDefineTool = remoteToolProxy({
  id: 'world_table_define',
  description:
    'Define or upgrade a project-specific custom world system table (singleton_kv panel, multi_row list, or append_ledger) with typed columns, safe derived formulas, experience leveling, and overdraft/cooldown constraints.',
  parameters: worldTableDefineParamsSchema,
});

export const worldTableMutateTool = remoteToolProxy({
  id: 'world_table_mutate',
  description:
    'Apply deterministic arithmetic and state mutations to a custom world system table (add, subtract, set, unlock, lock, complete_quest, advance_exp, tick_cooldown, upsert_row, remove_row, upgrade_schema). Always use this instead of mental math for stat panels; supports dryRun=true previews.',
  parameters: worldTableMutateParamsSchema,
});

export const worldTableTools: ToolDefinition<any>[] = [
  queryWorldTablesTool,
  worldTableDefineTool,
  worldTableMutateTool,
];

export const WORLD_TABLE_TOOL_IDS = [
  'query_world_tables',
  'world_table_define',
  'world_table_mutate',
] as const;

export const WORLD_TABLE_READ_TOOL_IDS = ['query_world_tables'] as const;

export const WORLD_TABLE_WRITE_TOOL_IDS = ['world_table_define', 'world_table_mutate'] as const;

/**
 * Step 2B `toolPolicy.ts` wiring map:
 * - `query_world_tables`: `'read'` (also included in `UNIFIED_RETRIEVAL_TOOL_IDS`)
 * - `world_table_define`: `'write'` (direct SQLite table schema/seed persistence, mirrors `write_world_events`)
 * - `world_table_mutate`: `'write'` (transactional SQLite row/delta mutation + `dryRun: true` simulation)
 */
export const WORLD_TABLE_TOOL_CLASSES: Readonly<
  Record<(typeof WORLD_TABLE_TOOL_IDS)[number], ToolClass>
> = {
  query_world_tables: 'read',
  world_table_define: 'write',
  world_table_mutate: 'write',
};
