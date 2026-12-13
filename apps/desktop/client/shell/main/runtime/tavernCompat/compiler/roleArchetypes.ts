import {
  TAVERN_ROLE_ARCHETYPES,
  type TavernBlockAction,
  type TavernRoleArchetype,
} from '@closure/shared-contracts';

export type HighConflictBias =
  | 'prefer_replace'
  | 'conservative_skip'
  | 'inherit_writer_yield'
  | 'forbid_replace';

export interface RoleArchetypeSpec {
  readonly role: TavernRoleArchetype;
  readonly label: string;
  readonly summary: string;
  /** Hard structural skeleton that must NEVER be replaced by any tavern block. */
  readonly protectedCore: readonly string[];
  /** Explicit whitelist of soft slots eligible for replacement (or overlay on forbid_replace roles). */
  readonly negotiableSlots: readonly string[];
  /** Hard invariant: writer_research and structured_extractor strictly lock allowReplace = false. */
  readonly allowReplace: boolean;
  readonly highConflictBias: HighConflictBias;
  readonly defaultHighConflictAction: TavernBlockAction;
}

/**
 * Canonical negotiable slots for prose_writer aligned 1:1 with cameraDisciplineCompiler.ts
 * (D1-D8) plus prose-level writing-rules subpacks.
 */
export const PROSE_WRITER_NEGOTIABLE_SLOTS = [
  'camera.D1',
  'camera.D2',
  'camera.D3',
  'camera.D4',
  'camera.D5',
  'camera.D6',
  'camera.D7',
  'camera.D8',
  'anti_ai_slop',
  'intimacy_subpack',
  'length_budget',
  'cot_blocking',
  'prose_order',
] as const;

export type ProseWriterNegotiableSlot = (typeof PROSE_WRITER_NEGOTIABLE_SLOTS)[number];

/**
 * Seven Closure role archetypes with explicit protected_core vs negotiable_slots boundaries
 * (RFC v1.4 §5.1).
 */
export const ROLE_ARCHETYPE_SPECS: Readonly<Record<TavernRoleArchetype, RoleArchetypeSpec>> =
  Object.freeze({
    prose_writer: Object.freeze({
      role: 'prose_writer',
      label: 'Prose Writer',
      summary:
        'Chapter drafting (Phase 2), revision optimization, inline AI edit, and variant drawing.',
      protectedCore: Object.freeze([
        'canon_world_setting',
        'fog_of_war_cognition_lock',
        'chapter_outline_plot_goals',
        'character_address_matrix',
        'chapter_author_handwritten_notes',
      ]),
      negotiableSlots: PROSE_WRITER_NEGOTIABLE_SLOTS,
      allowReplace: true,
      highConflictBias: 'prefer_replace',
      defaultHighConflictAction: 'replace',
    }),
    leader: Object.freeze({
      role: 'leader',
      label: 'Leader Workbench',
      summary: 'Main author co-creation workbench coordinating Wave 6 facades and 30 L1 tools.',
      protectedCore: Object.freeze([
        'wave6_six_facades_protocol',
        'l1_thirty_tools_protocol',
        'methodology_write_gate',
        'five_state_capability_permissions',
      ]),
      negotiableSlots: Object.freeze([
        'collab_tone',
        'character_bone_bias',
        'conflict_tension_bias',
      ]),
      allowReplace: true,
      highConflictBias: 'conservative_skip',
      defaultHighConflictAction: 'skip',
    }),
    planner_director: Object.freeze({
      role: 'planner_director',
      label: 'Planner & Director',
      summary:
        'Story/episode planning, chapter tasking, director, council, world-sim tick, ripple diagnosis.',
      protectedCore: Object.freeze([
        'outline_scene_node_json_schema',
        'timeline_plan_state_conservation',
        'planner_tool_writeback_protocol',
      ]),
      negotiableSlots: Object.freeze([
        'conflict_intensity_bias',
        'antagonist_agency_bias',
        'adult_premise_baseline',
      ]),
      allowReplace: true,
      highConflictBias: 'conservative_skip',
      defaultHighConflictAction: 'skip',
    }),
    deep_researcher: Object.freeze({
      role: 'deep_researcher',
      label: 'Deep Researcher',
      summary: 'Evidence-backed research, search boost, and DeepInquiry branches.',
      protectedCore: Object.freeze([
        'objective_evidence_chain',
        'no_fabrication_rule',
        'readonly_shadow_branch_boundary',
      ]),
      negotiableSlots: Object.freeze(['dark_adult_analysis_baseline', 'motive_causality_lens']),
      allowReplace: true,
      highConflictBias: 'conservative_skip',
      defaultHighConflictAction: 'skip',
    }),
    review_auditor: Object.freeze({
      role: 'review_auditor',
      label: 'Review & Auditor',
      summary:
        'Multi-review, prose/reader/arc/world-sim/completeness audit, adjudication, routing, style analysis.',
      protectedCore: Object.freeze([
        'review_audit_json_schema',
        'adjudicator_zero_tool_single_turn',
        'hard_canon_timeline_foreshadow_ooc_checks',
      ]),
      negotiableSlots: Object.freeze([
        'camera.D1',
        'camera.D2',
        'camera.D3',
        'camera.D4',
        'camera.D5',
        'camera.D6',
        'camera.D7',
        'camera.D8',
        'anti_ai_slop',
        'intimacy_subpack',
        'length_budget',
        'prose_order',
      ]),
      allowReplace: true,
      highConflictBias: 'inherit_writer_yield',
      defaultHighConflictAction: 'skip',
    }),
    writer_research: Object.freeze({
      role: 'writer_research',
      label: 'Writer Research (Phase 1 & 2.5)',
      summary: 'Draft-writer Phase 1 read-only self-check and Phase 2.5 cast declaration.',
      protectedCore: Object.freeze([
        'readonly_selfcheck_tools',
        'research_brief_ready_marker',
        'cast_declaration_json_schema',
      ]),
      negotiableSlots: Object.freeze(['adult_premise_baseline']),
      allowReplace: false,
      highConflictBias: 'forbid_replace',
      defaultHighConflictAction: 'skip',
    }),
    structured_extractor: Object.freeze({
      role: 'structured_extractor',
      label: 'Structured Extractor',
      summary:
        '5 event extractors, post-write extraction, continuity memory, world amender, emergence, intake, asset loader.',
      protectedCore: Object.freeze([
        'strict_extractor_json_schema',
        'field_type_and_grounding_constraints',
      ]),
      negotiableSlots: Object.freeze(['objective_fiction_archive_baseline']),
      allowReplace: false,
      highConflictBias: 'forbid_replace',
      defaultHighConflictAction: 'skip',
    }),
  });

/**
 * Exact 1:1 mapping for all 36 `apps/desktop/agent/prompts/*.yaml` agent IDs
 * (verified against on-disk prompt YAML files).
 */
export const YAML_PROMPT_ROLE_MAP: Readonly<Record<string, TavernRoleArchetype>> = Object.freeze({
  'adjudicator-agent': 'review_auditor',
  'arc-audit-agent': 'review_auditor',
  'arc-emergence-agent': 'structured_extractor',
  'asset-loader-agent': 'structured_extractor',
  'atlas-sync-review-agent': 'review_auditor',
  'brief-reviewer-agent': 'review_auditor',
  'chapter-task-agent': 'planner_director',
  'completeness-verify-agent': 'review_auditor',
  'continuity-memory-agent': 'structured_extractor',
  'council-member-agent': 'planner_director',
  'director-agent': 'planner_director',
  'draft-writer-agent': 'prose_writer',
  'episode-batch-reviewer-agent': 'review_auditor',
  'episode-planner-agent': 'planner_director',
  'event-extractor-cognitive': 'structured_extractor',
  'event-extractor-emotional': 'structured_extractor',
  'event-extractor-factional': 'structured_extractor',
  'event-extractor-physical': 'structured_extractor',
  'event-extractor-relational': 'structured_extractor',
  'intake-agent': 'structured_extractor',
  'multi-review-agent': 'review_auditor',
  'promise-emergence-agent': 'structured_extractor',
  'reader-audit': 'review_auditor',
  'researcher-agent': 'deep_researcher',
  'retrieval-agent': 'review_auditor',
  'revision-guard-agent': 'review_auditor',
  'revision-optimizer-agent': 'prose_writer',
  'ripple-diagnosis-agent': 'planner_director',
  'route-agent': 'review_auditor',
  'search-boost-searcher-agent': 'deep_researcher',
  'search-boost-summarizer-agent': 'deep_researcher',
  'story-planner-agent': 'planner_director',
  'style-analyzer-agent': 'review_auditor',
  'world-amender-agent': 'structured_extractor',
  'world-sim-auditor-agent': 'review_auditor',
  'world-sim-tick-agent': 'planner_director',
});

/**
 * Additional non-YAML runtime entrypoints, task-model slots, phase IDs, and scene keys
 * (aligned with taskModelRouting.ts and RFC §5.1).
 */
const EXTRA_RUNTIME_ROLE_MAP: Readonly<Record<string, TavernRoleArchetype>> = Object.freeze({
  // Direct archetype names
  prose_writer: 'prose_writer',
  leader: 'leader',
  planner_director: 'planner_director',
  deep_researcher: 'deep_researcher',
  review_auditor: 'review_auditor',
  writer_research: 'writer_research',
  structured_extractor: 'structured_extractor',

  // Prose writer entrypoints & slots
  'draft-writer': 'prose_writer',
  'draft-writer-phase2': 'prose_writer',
  'writer-draft': 'prose_writer',
  'revision-optimizer': 'prose_writer',
  inlineAiEdit: 'prose_writer',
  'inline-ai-edit': 'prose_writer',
  inline_ai_edit: 'prose_writer',
  drawVariants: 'prose_writer',
  'draw-variants': 'prose_writer',
  draw_variants: 'prose_writer',
  chapter_draft: 'prose_writer',
  chapter_revision: 'prose_writer',
  batch_write: 'prose_writer',

  // Leader workbench entrypoints
  'leader-chat': 'leader',
  leader_chat: 'leader',
  'leader-workbench': 'leader',
  'workbench-leader': 'leader',

  // Planner / Director aliases & slot
  'story-planner': 'planner_director',
  'episode-planner': 'planner_director',
  director: 'planner_director',
  'council-member': 'planner_director',
  'chapter-task': 'planner_director',
  'world-sim-tick': 'planner_director',
  'ripple-diagnosis': 'planner_director',
  dispatch: 'planner_director',

  // Deep researcher & DeepInquiry
  researcher: 'deep_researcher',
  'search-boost-searcher': 'deep_researcher',
  'search-boost-summarizer': 'deep_researcher',
  'deep-inquiry': 'deep_researcher',
  deep_inquiry: 'deep_researcher',
  deepInquiry: 'deep_researcher',
  'deep-inquiry-branch': 'deep_researcher',
  'deep-inquiry-sister': 'deep_researcher',

  // Review / Auditor aliases & slots (including screenwriting-prose-auditor from taskModelRouting.ts)
  adjudicator: 'review_auditor',
  'arc-audit': 'review_auditor',
  'atlas-sync-review': 'review_auditor',
  'brief-reviewer': 'review_auditor',
  'completeness-verify': 'review_auditor',
  'episode-batch-reviewer': 'review_auditor',
  'multi-review': 'review_auditor',
  'reader-audit-agent': 'review_auditor',
  retrieval: 'review_auditor',
  'revision-guard': 'review_auditor',
  route: 'review_auditor',
  'route-judge': 'review_auditor',
  'screenwriting-prose-auditor': 'review_auditor',
  'style-analyzer': 'review_auditor',
  'world-sim-auditor': 'review_auditor',
  'review-judge': 'review_auditor',
  'plan-review': 'review_auditor',

  // Writer Phase 1 self-check & Phase 2.5 cast declaration
  'draft-writer-phase1': 'writer_research',
  'draft-writer-phase2.5': 'writer_research',
  'draft-writer-selfcheck': 'writer_research',
  'draft-writer-cast-declaration': 'writer_research',
  'writer-selfcheck': 'writer_research',
  'cast-declaration': 'writer_research',

  // Structured extractors & post-write aliases
  'post-write-extract': 'structured_extractor',
  'post-write-extractor': 'structured_extractor',
  'continuity-memory': 'structured_extractor',
  'world-amender': 'structured_extractor',
  'arc-emergence': 'structured_extractor',
  'promise-emergence': 'structured_extractor',
  intake: 'structured_extractor',
  'asset-loader': 'structured_extractor',
});

const NORMALIZED_ROLE_LOOKUP: ReadonlyMap<string, TavernRoleArchetype> = (() => {
  const map = new Map<string, TavernRoleArchetype>();
  for (const [key, role] of Object.entries(YAML_PROMPT_ROLE_MAP)) {
    map.set(key.toLowerCase(), role);
  }
  for (const [key, role] of Object.entries(EXTRA_RUNTIME_ROLE_MAP)) {
    map.set(key.toLowerCase(), role);
  }
  return map;
})();

/**
 * Resolve any Closure agent prompt filename/ID, task-model slot, scene key, or archetype ID
 * into one of the 7 canonical `TavernRoleArchetype` values.
 * Returns `undefined` for unknown identifiers (never silently inherits an unrelated role).
 */
export function resolveRoleArchetype(agentOrSlotId: string): TavernRoleArchetype | undefined {
  const trimmed = agentOrSlotId.trim();
  if (!trimmed) return undefined;
  const withoutYaml = trimmed.replace(/\.ya?ml$/i, '');
  if (Object.hasOwn(YAML_PROMPT_ROLE_MAP, withoutYaml)) {
    return YAML_PROMPT_ROLE_MAP[withoutYaml];
  }
  if (Object.hasOwn(EXTRA_RUNTIME_ROLE_MAP, withoutYaml)) {
    return EXTRA_RUNTIME_ROLE_MAP[withoutYaml];
  }
  return NORMALIZED_ROLE_LOOKUP.get(withoutYaml.toLowerCase());
}

export function getRoleArchetypeSpec(role: TavernRoleArchetype): RoleArchetypeSpec {
  return ROLE_ARCHETYPE_SPECS[role];
}

export function isSlotNegotiableForRole(role: TavernRoleArchetype, slotId: string): boolean {
  return ROLE_ARCHETYPE_SPECS[role].negotiableSlots.includes(slotId);
}

/**
 * Strictly clamp candidate slot IDs to the target role's `negotiableSlots` whitelist,
 * preserving deterministic order and deduplicating.
 */
export function filterNegotiableSlots(
  role: TavernRoleArchetype,
  candidateSlots: readonly string[],
): string[] {
  const allowed = new Set(ROLE_ARCHETYPE_SPECS[role].negotiableSlots);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidateSlots) {
    const slot = raw.trim();
    if (!slot || !allowed.has(slot) || seen.has(slot)) continue;
    seen.add(slot);
    out.push(slot);
  }
  return out;
}

const AUDIT_YIELDABLE_SLOTS = new Set<string>(ROLE_ARCHETYPE_SPECS.review_auditor.negotiableSlots);

/**
 * Derive `review_auditor` relaxed audit dimensions from `prose_writer`'s replaced slots
 * (RFC §5.1 & §5.2: keeps review auditor aligned in style-yielding state without relaxing
 * hard canon/timeline/foreshadow/OOC checks).
 */
export function deriveRelaxedAuditDimensions(
  proseWriterReplacedSlots: readonly string[],
): string[] {
  const seen = new Set<string>();
  const relaxed: string[] = [];
  for (const slot of proseWriterReplacedSlots) {
    if (!AUDIT_YIELDABLE_SLOTS.has(slot) || seen.has(slot)) continue;
    seen.add(slot);
    relaxed.push(slot);
  }
  return relaxed;
}

export function listAllRoleArchetypes(): readonly TavernRoleArchetype[] {
  return TAVERN_ROLE_ARCHETYPES;
}
