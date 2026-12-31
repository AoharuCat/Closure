import type {
  TavernProjectBinding,
  TavernRoleArchetype,
  TavernStyleSovereignty,
} from '@closure/shared-contracts';

export {
  buildPureProseDraftRetryPrompt,
  buildPureProsePhase2FormatLines,
  parsePureProsePhase2Output,
  rewritePureProseOutputDirectiveInPrefix,
  type ParsedPureProsePhase2Output,
  type TavernPureProseSideNote,
} from './tavernPureProseParser';

/** Artifact key carrying runtime tavern-compat sovereignty options across chapter chain nodes. */
export const TAVERN_SOVEREIGNTY_ARTIFACT_KEY = 'tavern_sovereignty_runtime' as const;
/** Artifact key storing stripped non-prose widget blocks (<think>, <scene_status>, etc.) for sidebar notes. */
export const DRAFT_SIDE_NOTES_ARTIFACT_KEY = 'draft.side_notes' as const;
/** Optional standalone artifact key for relaxed audit dimensions when full runtime object is omitted. */
export const TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY =
  'tavern_relaxed_audit_dimensions' as const;

export const TAVERN_CAMERA_DIMENSION_SLOTS = [
  'camera.D1',
  'camera.D2',
  'camera.D3',
  'camera.D4',
  'camera.D5',
  'camera.D6',
  'camera.D7',
  'camera.D8',
] as const;

export type TavernCameraDimensionSlot = (typeof TAVERN_CAMERA_DIMENSION_SLOTS)[number];

/** Negotiable Closure prose_writer slots that may be zero-byte muted under `tavern_auto_yield` (RFC §5.1). */
export const TAVERN_PROSE_NEGOTIABLE_SLOTS = [
  ...TAVERN_CAMERA_DIMENSION_SLOTS,
  'anti_ai_slop',
  'intimacy_subpack',
  'length_budget',
  'cot_blocking',
  'prose_order',
] as const;

export type TavernNegotiableSlotId = (typeof TAVERN_PROSE_NEGOTIABLE_SLOTS)[number];

/** Hard Closure invariants that MUST NEVER be muted or replaced regardless of preset/user config (RFC §5.1). */
export const TAVERN_PROTECTED_CORE_SLOTS = [
  'protected_core',
  'canon_truth',
  'epistemic_fog',
  'cognition_isolation',
  'plot_outline_goal',
  'address_matrix',
  'chapter_author_notes',
  'author_taste_profile',
  'author_pulse',
  'depiction_memory_coordinates',
  'tool_protocol',
  'json_schema_contract',
  'phase1_self_check_protocol',
  'phase25_cast_declaration_protocol',
  'hard_fact_audit',
  'ooc_audit',
  'timeline_audit',
  'foreshadow_audit',
] as const;

export type TavernProtectedCoreSlotId = (typeof TAVERN_PROTECTED_CORE_SLOTS)[number];

export const TAVERN_NEGOTIABLE_SLOTS_BY_ROLE: Readonly<
  Record<TavernRoleArchetype, readonly string[]>
> = Object.freeze({
  prose_writer: TAVERN_PROSE_NEGOTIABLE_SLOTS,
  leader: ['collab_tone', 'character_bone_bias', 'conflict_tension_bias'],
  planner_director: ['conflict_intensity_bias', 'antagonist_agency_bias', 'adult_premise_baseline'],
  deep_researcher: ['dark_adult_analysis_baseline', 'motive_causality_lens'],
  review_auditor: [
    'prose_style_yield',
    'paragraph_length_yield',
    'pov_yield',
    'intimacy_scale_yield',
  ],
  writer_research: ['adult_premise_baseline'],
  structured_extractor: ['objective_fiction_archive_baseline'],
});

export interface TavernSovereigntyRuntimeOptions {
  enabled: boolean;
  styleSovereignty: TavernStyleSovereignty;
  replacedSlots: readonly string[];
  relaxedAuditDimensions: readonly string[];
  pureProsePhase2: boolean;
  role?: TavernRoleArchetype;
  /** Optional reference to project binding style policy for diagnostics. */
  bindingStyleSovereignty?: TavernProjectBinding['styleSovereignty'];
}

const PROTECTED_CORE_SET: ReadonlySet<string> = new Set(TAVERN_PROTECTED_CORE_SLOTS);
const NEGOTIABLE_SLOT_SET: ReadonlySet<string> = new Set(TAVERN_PROSE_NEGOTIABLE_SLOTS);

const SLOT_ALIAS_MAP: Readonly<Record<string, TavernNegotiableSlotId>> = Object.freeze({
  'camera.d1': 'camera.D1',
  camera_d1: 'camera.D1',
  d1: 'camera.D1',
  'camera.d2': 'camera.D2',
  camera_d2: 'camera.D2',
  d2: 'camera.D2',
  'camera.d3': 'camera.D3',
  camera_d3: 'camera.D3',
  d3: 'camera.D3',
  'camera.d4': 'camera.D4',
  camera_d4: 'camera.D4',
  d4: 'camera.D4',
  'camera.d5': 'camera.D5',
  camera_d5: 'camera.D5',
  d5: 'camera.D5',
  'camera.d6': 'camera.D6',
  camera_d6: 'camera.D6',
  d6: 'camera.D6',
  'camera.d7': 'camera.D7',
  camera_d7: 'camera.D7',
  d7: 'camera.D7',
  'camera.d8': 'camera.D8',
  camera_d8: 'camera.D8',
  d8: 'camera.D8',
  anti_ai_slop: 'anti_ai_slop',
  'anti-ai-slop': 'anti_ai_slop',
  anti_ai: 'anti_ai_slop',
  anti_ai_workshop: 'anti_ai_slop',
  intimacy_subpack: 'intimacy_subpack',
  'intimacy-subpack': 'intimacy_subpack',
  intimacy: 'intimacy_subpack',
  adult_intimacy: 'intimacy_subpack',
  length_budget: 'length_budget',
  'length-budget': 'length_budget',
  word_count_budget: 'length_budget',
  cot_blocking: 'cot_blocking',
  'cot-blocking': 'cot_blocking',
  phase1_think_block: 'cot_blocking',
  prose_order: 'prose_order',
  'prose-order': 'prose_order',
  prose_style: 'prose_order',
  prose_narrative: 'prose_order',
});

const AUDIT_DIMENSION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'camera.D1': '视角与视距规范（camera.D1）',
  'camera.D2': '心理描写与内省方式（camera.D2）',
  'camera.D3': '叙事推进速度与收尾句式（camera.D3）',
  'camera.D4': '对白比例与语气词约束（camera.D4）',
  'camera.D5': '生活化落地与描写密度（camera.D5）',
  'camera.D6': '修辞去油与语体标尺（camera.D6）',
  'camera.D7': '句法基底与局部风格子包（camera.D7）',
  'camera.D8': '行前节奏与句式防顺拐（camera.D8）',
  anti_ai_slop: '去 AI 味/高频套话标尺（anti_ai_slop）',
  intimacy_subpack: '亲密尺度与感官描写偏好（intimacy_subpack）',
  length_budget: '段长与篇幅展开节奏（length_budget）',
  cot_blocking: '思考过程展示格式（cot_blocking）',
  prose_order: '文风基底与书面条理排序（prose_order）',
  prose_style: '文风与修辞风格（prose_style）',
  paragraph_length: '段落长度与换行节奏（paragraph_length）',
  pov: '叙事视点偏好（pov）',
  intimacy_scale: '亲密描写尺度（intimacy_scale）',
  'drama-quality': '过门戏剧强度豁免（drama-quality）',
  pacing: '节奏推进效率豁免（pacing）',
  redundancy: '偏爱重复描写豁免（redundancy，转审新细节递进）',
  static_exposition_stall: '静态思辨停滞豁免（static_exposition_stall，转审观点交锋）',
  polarity_turn: '强极性反转豁免（polarity_turn）',
  seam_indulgence: '主干缝隙私货豁免（seam_indulgence）',
  efficiency: '双重要效率剪刀豁免（efficiency）',
  word_budget: '双重要字数上限豁免（word_budget）',
  climax_beat_indulgence: '双重要后半拍倾泻豁免（climax_beat_indulgence）',
});

const PROSE_AUDIT_RELAX_TRIGGERS: ReadonlySet<string> = new Set([
  'camera.D1',
  'camera.D3',
  'camera.D4',
  'camera.D5',
  'camera.D6',
  'camera.D7',
  'anti_ai_slop',
  'intimacy_subpack',
  'length_budget',
  'prose_order',
  'prose_style',
  'paragraph_length',
  'pov',
  'intimacy_scale',
  'prose_scale',
  'prose_style_yield',
  'paragraph_length_yield',
  'pov_yield',
  'intimacy_scale_yield',
  'drama-quality',
  'pacing',
  'redundancy',
  'static_exposition_stall',
  'polarity_turn',
  'seam_indulgence',
  'efficiency',
  'word_budget',
  'climax_beat_indulgence',
]);

/** Returns true if a slot identifier targets an immutable Closure `protected_core` invariant. */
export function isProtectedCoreSlot(slot: string): boolean {
  const normalized = slot.trim().toLowerCase();
  if (!normalized) return false;
  if (PROTECTED_CORE_SET.has(normalized)) return true;
  if (normalized.startsWith('protected_core') || normalized.startsWith('protected.')) return true;
  return false;
}

/** Normalize a raw slot token into a canonical negotiable Closure slot, or null if protected/unknown. */
export function normalizeNegotiableClosureSlot(raw: string): TavernNegotiableSlotId | null {
  const trimmed = raw.trim();
  if (!trimmed || isProtectedCoreSlot(trimmed)) return null;
  if (NEGOTIABLE_SLOT_SET.has(trimmed)) return trimmed as TavernNegotiableSlotId;
  const mapped = SLOT_ALIAS_MAP[trimmed.toLowerCase()];
  return mapped ?? null;
}

/** Normalize an iterable/array/set of raw muted slot names into a canonical Set, excluding protected_core. */
export function normalizeMutedClosureSlotsInput(
  rawSlots?: ReadonlySet<string> | readonly string[] | null,
): ReadonlySet<TavernNegotiableSlotId> {
  const result = new Set<TavernNegotiableSlotId>();
  if (!rawSlots) return result;
  for (const raw of rawSlots) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizeNegotiableClosureSlot(raw);
    if (normalized) result.add(normalized);
  }
  return result;
}

/**
 * Resolve which Closure negotiable slots should be zero-byte muted for this run:
 * - `enabled === false` OR `styleSovereignty === 'closure_sovereign'` OR `'full_stack'` => empty Set.
 * - `styleSovereignty === 'tavern_auto_yield'` => canonical negotiable slots mapped from `replacedSlots`.
 * - `protected_core` invariants are NEVER included in the returned Set.
 */
export function resolveMutedClosureSlots(
  options?: TavernSovereigntyRuntimeOptions | null,
): ReadonlySet<TavernNegotiableSlotId> {
  if (!options || !options.enabled || options.styleSovereignty !== 'tavern_auto_yield') {
    return new Set<TavernNegotiableSlotId>();
  }
  return normalizeMutedClosureSlotsInput(options.replacedSlots);
}

/** Returns true when writer Phase 2 should switch from forced JSON to pure-prose direct output. */
export function isPureProsePhase2Active(options?: TavernSovereigntyRuntimeOptions | null): boolean {
  return Boolean(options?.enabled && options.pureProsePhase2);
}

/** Resolve effective relaxed audit dimensions for dual independent review under current sovereignty mode. */
export function resolveEffectiveRelaxedAuditDimensions(
  options?: TavernSovereigntyRuntimeOptions | null,
): string[] {
  if (!options || !options.enabled || options.styleSovereignty !== 'tavern_auto_yield') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of options.relaxedAuditDimensions ?? []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || isProtectedCoreSlot(trimmed)) continue;
    const canonical = normalizeNegotiableClosureSlot(trimmed) ?? trimmed;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

function isValidStyleSovereignty(value: unknown): value is TavernStyleSovereignty {
  return value === 'tavern_auto_yield' || value === 'closure_sovereign' || value === 'full_stack';
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/** Gracefully read runtime tavern sovereignty options from `run.artifacts`. */
export function readTavernSovereigntyFromArtifacts(
  artifacts?: Readonly<Record<string, unknown>> | null,
): TavernSovereigntyRuntimeOptions | undefined {
  if (!artifacts) return undefined;
  const raw = artifacts[TAVERN_SOVEREIGNTY_ARTIFACT_KEY] ?? artifacts['tavernSovereignty'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const enabled = rec.enabled === true;
  const styleSovereignty: TavernStyleSovereignty = isValidStyleSovereignty(rec.styleSovereignty)
    ? rec.styleSovereignty
    : 'tavern_auto_yield';
  return {
    enabled,
    styleSovereignty,
    replacedSlots: toStringList(rec.replacedSlots),
    relaxedAuditDimensions: toStringList(rec.relaxedAuditDimensions),
    pureProsePhase2: rec.pureProsePhase2 === true,
    ...(typeof rec.role === 'string' ? { role: rec.role as TavernRoleArchetype } : {}),
  };
}

/** Resolve relaxed audit dimensions from `run.artifacts`, merging sovereignty yield and standalone authorial dims. */
export function resolveRelaxedAuditDimensionsFromArtifacts(
  artifacts?: Readonly<Record<string, unknown>> | null,
): string[] {
  if (!artifacts) return [];
  const runtime = readTavernSovereigntyFromArtifacts(artifacts);
  const direct = artifacts[TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || isProtectedCoreSlot(trimmed)) return;
    const canonical = normalizeNegotiableClosureSlot(trimmed) ?? trimmed;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  };
  if (runtime) {
    for (const dim of resolveEffectiveRelaxedAuditDimensions(runtime)) push(dim);
  }
  if (Array.isArray(direct)) {
    for (const item of direct) push(item);
  }
  return out;
}

/** Returns true if any relaxed audit dimension yields prose-scale judgment to the tavern preset. */
export function hasRelaxedProseScaleDimensions(
  relaxedAuditDimensions?: readonly string[] | null,
): boolean {
  if (!relaxedAuditDimensions || relaxedAuditDimensions.length === 0) return false;
  return relaxedAuditDimensions.some((dim) => {
    const trimmed = dim.trim();
    if (!trimmed || isProtectedCoreSlot(trimmed)) return false;
    const canonical = normalizeNegotiableClosureSlot(trimmed) ?? trimmed;
    return (
      PROSE_AUDIT_RELAX_TRIGGERS.has(canonical) ||
      PROSE_AUDIT_RELAX_TRIGGERS.has(trimmed.toLowerCase())
    );
  });
}

/**
 * Build dual-review style-yield directive when tavern preset holds style sovereignty (RFC §5.1).
 * Returns empty string (`""`) when `relaxedAuditDimensions` is empty.
 */
export function buildStyleYieldAuditNotice(
  relaxedAuditDimensions?: readonly string[] | null,
): string {
  if (!relaxedAuditDimensions || relaxedAuditDimensions.length === 0) return '';
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const raw of relaxedAuditDimensions) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || isProtectedCoreSlot(trimmed)) continue;
    const canonical = normalizeNegotiableClosureSlot(trimmed) ?? trimmed;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    labels.push(AUDIT_DIMENSION_LABELS[canonical] ?? canonical);
  }
  if (labels.length === 0) return '';

  return [
    '【酒馆文风主权礼让态（审稿标尺声明）】',
    `- 本章已启用酒馆预设文风主权，以下文风/表现维度由酒馆预设接管：${labels.join('、')}。`,
    '- 对上述被酒馆预设接管的文风、段长、视点偏好或亲密尺度维度：**一律不扣分、不判 block、不以此退稿或要求返工**（仅可作中性 info 记录）。',
    '- **硬红线绝不放松**：你仍须继续严格核查**剧情逻辑、世界观与设定吃书、时间线因果、伏笔承诺兑现、角色 OOC、称呼矩阵与出场设定/认知隔离边界**；凡命中上述硬事实或连续性冲突，照常严格拦截。',
  ].join('\n');
}
