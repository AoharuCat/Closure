import { z } from 'zod';
import {
  LEGACY_SCATTERED_READ_TOOL_IDS,
  buildWorldSnapshotRequestSchema,
  catalogEntriesRequestSchema,
  closureStoryQuerySchema,
  craftTermsReadInputSchema,
  deconCanonReadInputSchema,
  emotionCurveReadInputSchema,
  feedbackLedgerReadRequestSchema,
  getEntryRequestSchema,
  growthCurveReadInputSchema,
  pacingCurveReadInputSchema,
  queryArcRequestSchema,
  queryArcSummaryRequestSchema,
  queryChapterSummaryRequestSchema,
  queryMentionsRequestSchema,
  queryPromiseRequestSchema,
  scenePlanTimeQuerySchema,
} from '@closure/shared-contracts';
import { atlasReadTools } from './atlas-tools';
import { diagnoseImpactsTool } from './diagnose-impacts';
import { registry } from './registry';
import { remoteToolProxy } from './remote';

/**
 * W3A Phase 1: Hard-retired 38 legacy scattered read tools.
 *
 * These 38 legacy read tools are REMOVED from the LLM-facing public registry (`registry.all()` /
 * `registry.ids()` / `registry.getPublic()`) and replaced on every LLM surface by the 6 unified
 * readonly retrieval facades (`recall_story`, `read_chapters`, `inspect_world`, `inspect_plot`,
 * `inspect_atlas`, `search_craft`).
 *
 * They are registered strictly via `registry.registerInternalDelegate(...)` so internal chain
 * nodes (`nodes/**`) and the 6 unified facades can continue delegating to Shell handlers with
 * zero runtime breakage.
 */
export const RETIRED_LEGACY_READ_TOOL_IDS = LEGACY_SCATTERED_READ_TOOL_IDS;
export const RETIRED_LEGACY_READ_TOOL_COUNT = LEGACY_SCATTERED_READ_TOOL_IDS.length;

const INTERNAL_DELEGATE_DESC =
  'Internal-only retired legacy read delegate; superseded by the 6 unified readonly facades.';

export function registerInternalLegacyReadDelegates(): void {
  // Atlas 5 retired read tools
  for (const tool of atlasReadTools) {
    registry.registerInternalDelegate(tool);
  }

  // Local ripple diagnosis delegate (superseded by inspect_world(mode="impacts"))
  registry.registerInternalDelegate(diagnoseImpactsTool);

  // Remaining 32 shell-backed retired legacy read delegates
  const delegates = [
    // recall_story delegates (6)
    remoteToolProxy({
      id: 'query_story',
      description: INTERNAL_DELEGATE_DESC,
      parameters: closureStoryQuerySchema,
    }),
    remoteToolProxy({
      id: 'query_relations',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({
        seed_entry_id: z.string().min(1),
        depth: z.number().int().positive().optional(),
        budget: z.number().int().positive().optional(),
        relation_type: z.string().optional(),
        visibility: z.enum(['public', 'secret', 'one_sided']).optional(),
      }),
    }),
    remoteToolProxy({
      id: 'catalog_entries',
      description: INTERNAL_DELEGATE_DESC,
      parameters: catalogEntriesRequestSchema,
    }),
    remoteToolProxy({
      id: 'get_entry',
      description: INTERNAL_DELEGATE_DESC,
      parameters: getEntryRequestSchema,
    }),
    remoteToolProxy({
      id: 'query_mentions',
      description: INTERNAL_DELEGATE_DESC,
      parameters: queryMentionsRequestSchema,
    }),
    remoteToolProxy({
      id: 'memory_query',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({ query: z.string().optional() }),
    }),

    // read_chapters delegates (3)
    remoteToolProxy({
      id: 'chapter_list',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({}),
    }),
    remoteToolProxy({
      id: 'chapter_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({ chapterId: z.string() }),
    }),
    remoteToolProxy({
      id: 'query_chapter_summary',
      description: INTERNAL_DELEGATE_DESC,
      parameters: queryChapterSummaryRequestSchema,
    }),

    // inspect_world delegates (7; diagnose_impacts registered above)
    remoteToolProxy({
      id: 'query_world_state',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({
        subjectId: z.string().min(1),
        at: z.number().int().optional(),
        attrs: z.array(z.string().min(1)).optional(),
      }),
    }),
    remoteToolProxy({
      id: 'query_world_slice',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({
        subjectIds: z.array(z.string().min(1)).optional(),
        type: z.string().optional(),
        withPatches: z.boolean().optional(),
        at: z.number().int().optional(),
      }),
    }),
    remoteToolProxy({
      id: 'build_world_snapshot',
      description: INTERNAL_DELEGATE_DESC,
      parameters: buildWorldSnapshotRequestSchema,
    }),
    remoteToolProxy({
      id: 'find_world_refs',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({ subjectId: z.string().min(1) }),
    }),
    remoteToolProxy({
      id: 'query_cognition',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({
        characterSubjectId: z.string().min(1),
        at: z.number().int().optional(),
      }),
    }),
    remoteToolProxy({
      id: 'query_cognition_graph',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({ at: z.number().int().optional() }),
    }),
    remoteToolProxy({
      id: 'info_release_map_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({ sceneId: z.string().optional(), episodeId: z.string().optional() }),
    }),

    // inspect_plot delegates (10)
    remoteToolProxy({
      id: 'outline_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({}),
    }),
    remoteToolProxy({
      id: 'scene_graph_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({
        authorPlans: z.boolean().optional(),
        timeQuery: scenePlanTimeQuerySchema.optional(),
        planPreview: z.unknown().optional(),
        chapterTimeHorizon: z.boolean().optional(),
      }),
    }),
    remoteToolProxy({
      id: 'query_promise',
      description: INTERNAL_DELEGATE_DESC,
      parameters: queryPromiseRequestSchema,
    }),
    remoteToolProxy({
      id: 'query_arc',
      description: INTERNAL_DELEGATE_DESC,
      parameters: queryArcRequestSchema,
    }),
    remoteToolProxy({
      id: 'query_arc_summary',
      description: INTERNAL_DELEGATE_DESC,
      parameters: queryArcSummaryRequestSchema,
    }),
    remoteToolProxy({
      id: 'emotion_curve_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: emotionCurveReadInputSchema,
    }),
    remoteToolProxy({
      id: 'growth_curve_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: growthCurveReadInputSchema,
    }),
    remoteToolProxy({
      id: 'pacing_curve_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: pacingCurveReadInputSchema,
    }),
    remoteToolProxy({
      id: 'feedback_ledger_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: feedbackLedgerReadRequestSchema,
    }),
    remoteToolProxy({
      id: 'project_meta',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({}),
    }),

    // search_craft delegates (3)
    remoteToolProxy({
      id: 'query_craft',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({
        query: z.string(),
        craft_type: z.string().optional(),
        tags: z.array(z.string().min(1)).optional(),
        k: z.number().int().positive().optional(),
      }),
    }),
    remoteToolProxy({
      id: 'craft_terms_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: craftTermsReadInputSchema,
    }),
    remoteToolProxy({
      id: 'decon_canon_read',
      description: INTERNAL_DELEGATE_DESC,
      parameters: deconCanonReadInputSchema,
    }),

    // Raw filesystem read delegates (3)
    remoteToolProxy({
      id: 'read_file',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({
        filePath: z.string(),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().optional(),
      }),
    }),
    remoteToolProxy({
      id: 'list_files',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({
        dirPath: z.string().optional(),
        recursive: z.boolean().optional(),
      }),
    }),
    remoteToolProxy({
      id: 'search',
      description: INTERNAL_DELEGATE_DESC,
      parameters: z.object({
        query: z.string(),
        glob: z.string().optional(),
        maxResults: z.number().int().positive().optional(),
      }),
    }),
  ];

  for (const tool of delegates) {
    registry.registerInternalDelegate(tool);
  }
}
