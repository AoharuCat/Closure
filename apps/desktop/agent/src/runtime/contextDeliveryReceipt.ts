import type { StyleExemplarDeliverySummary } from '@closure/shared-contracts';

export type ContextBlockDeliveryStatus = 'selected' | 'compressed' | 'dropped' | 'missing_required';

export interface ContextDeliveryBlockReceipt {
  readonly blockId: string;
  readonly status: ContextBlockDeliveryStatus;
  readonly required: boolean;
  readonly estimatedTokens: number;
  readonly charLength: number;
  readonly reason?: string;
  readonly preview?: string;
}

export interface ContextDeliveryReceipt {
  readonly schemaVersion: 1;
  readonly episodeId: string;
  readonly effectiveEpisodeIds: readonly string[];
  readonly totalEstimatedTokens: number;
  readonly selectedCount: number;
  readonly compressedCount: number;
  readonly droppedCount: number;
  readonly missingRequiredCount: number;
  readonly mutedClosureSlots: readonly string[];
  readonly blocks: readonly ContextDeliveryBlockReceipt[];
}

export interface BuildContextDeliveryReceiptInput {
  readonly episodeId: string;
  readonly effectiveEpisodeIds: readonly string[];
  readonly chapterNodes: readonly unknown[];
  readonly spatialAndWorldSimContext: string;
  readonly writingRulesAndContractContext: string;
  readonly climaxDirectiveContext: string;
  readonly activeDecisions: readonly unknown[];
  readonly mutedClosureSlots?: readonly string[];
  readonly styleExemplarDelivery?: StyleExemplarDeliverySummary;
  readonly initialArtifacts?: Record<string, unknown>;
  readonly requiredBlocks?: readonly string[];
}

const CJK_CHAR_RE = /[\u3000-\u303F\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g;
const CORE_BLOCK_IDS = new Set([
  'chapter_nodes',
  'spatial_world_sim',
  'writing_rules_contract',
  'climax_directive',
  'active_decisions',
]);

/** Deterministic CJK-aware token estimate for compiled context blocks. */
export function estimateContextBlockTokens(text: string | null | undefined): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  const cjkCount = trimmed.match(CJK_CHAR_RE)?.length ?? 0;
  return Math.max(1, Math.ceil(cjkCount * 0.75 + (trimmed.length - cjkCount) / 4));
}

const isTruncated = (text: string, boundary: number) => text.length >= boundary;

function serializeItems(items: readonly unknown[]): string {
  if (items.length === 0) return '';
  try {
    return JSON.stringify(items);
  } catch {
    return String(items.length);
  }
}

function hasArtifactValue(artifacts: Record<string, unknown> | undefined, key: string): boolean {
  if (!artifacts || !(key in artifacts)) return false;
  const v = artifacts[key];
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v as Record<string, unknown>).length > 0;
  return true;
}

function textBlockReceipt(opts: {
  blockId: string;
  text: string;
  required: boolean;
  truncateAt?: number;
  truncateReason?: string;
  emptyReason: string;
}): ContextDeliveryBlockReceipt {
  if (opts.text.length > 0) {
    const compressed = opts.truncateAt !== undefined && isTruncated(opts.text, opts.truncateAt);
    return Object.freeze({
      blockId: opts.blockId,
      status: compressed ? 'compressed' : 'selected',
      required: opts.required,
      estimatedTokens: estimateContextBlockTokens(opts.text),
      charLength: opts.text.length,
      ...(compressed && opts.truncateReason ? { reason: opts.truncateReason } : {}),
    });
  }
  return Object.freeze({
    blockId: opts.blockId,
    status: opts.required ? 'missing_required' : 'dropped',
    required: opts.required,
    estimatedTokens: 0,
    charLength: 0,
    reason: opts.emptyReason,
  });
}

function resolveRequiredSet(input: BuildContextDeliveryReceiptInput): ReadonlySet<string> {
  const fromArtifacts = Array.isArray(input.initialArtifacts?.['required_context_blocks'])
    ? (input.initialArtifacts?.['required_context_blocks'] as unknown[]).filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
    : [];
  return new Set([
    'chapter_nodes',
    'writing_rules_contract',
    ...(input.requiredBlocks ?? []).map((s) => s.trim()),
    ...fromArtifacts.map((s) => s.trim()),
  ]);
}

function readStyleExemplarDeliveryFromArtifacts(
  artifacts: Record<string, unknown> | undefined,
): StyleExemplarDeliverySummary | undefined {
  const raw = artifacts?.['style_exemplar_delivery_summary'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Partial<StyleExemplarDeliverySummary>;
  if (
    typeof rec.densityTier !== 'string' ||
    typeof rec.pinnedCount !== 'number' ||
    typeof rec.pinnedChars !== 'number' ||
    typeof rec.dynamicCount !== 'number' ||
    typeof rec.dynamicChars !== 'number' ||
    typeof rec.abstractStyleMuted !== 'boolean' ||
    !Array.isArray(rec.deliveredTitles)
  ) {
    return undefined;
  }
  return rec as StyleExemplarDeliverySummary;
}

/** Build a deeply frozen, read-only delivery receipt for the compiled story context. */
export function buildContextDeliveryReceipt(
  input: BuildContextDeliveryReceiptInput,
): ContextDeliveryReceipt {
  const required = resolveRequiredSet(input);
  const rawDecisionsCount = Array.isArray(input.initialArtifacts?.['story_decisions'])
    ? (input.initialArtifacts?.['story_decisions'] as unknown[]).length
    : input.activeDecisions.length;
  const decisionsText = serializeItems(input.activeDecisions);
  const decisionsCompressed =
    input.activeDecisions.length > 0 && rawDecisionsCount > input.activeDecisions.length;

  const blocks: ContextDeliveryBlockReceipt[] = [
    textBlockReceipt({
      blockId: 'chapter_nodes',
      text: serializeItems(input.chapterNodes),
      required: required.has('chapter_nodes'),
      emptyReason: 'no_matching_scene_nodes',
    }),
    textBlockReceipt({
      blockId: 'spatial_world_sim',
      text: input.spatialAndWorldSimContext,
      required: required.has('spatial_world_sim'),
      truncateAt: 2195,
      truncateReason: 'truncated_to_2200_chars',
      emptyReason: 'no_spatial_or_world_sim_data',
    }),
    textBlockReceipt({
      blockId: 'writing_rules_contract',
      text: input.writingRulesAndContractContext,
      required: required.has('writing_rules_contract'),
      truncateAt: 1195,
      truncateReason: 'truncated_to_1200_chars',
      emptyReason: 'missing_writing_rules_and_contract',
    }),
    textBlockReceipt({
      blockId: 'climax_directive',
      text: input.climaxDirectiveContext,
      required: required.has('climax_directive'),
      emptyReason: 'climax_not_triggered',
    }),
    Object.freeze(
      input.activeDecisions.length > 0
        ? {
            blockId: 'active_decisions',
            status: decisionsCompressed ? ('compressed' as const) : ('selected' as const),
            required: required.has('active_decisions'),
            estimatedTokens: estimateContextBlockTokens(decisionsText),
            charLength: decisionsText.length,
            ...(decisionsCompressed ? { reason: 'capped_active_decisions' } : {}),
          }
        : {
            blockId: 'active_decisions',
            status: required.has('active_decisions')
              ? ('missing_required' as const)
              : ('dropped' as const),
            required: required.has('active_decisions'),
            estimatedTokens: 0,
            charLength: 0,
            reason: 'no_active_decisions',
          },
    ),
  ];

  const mutedSlots = Array.from(new Set((input.mutedClosureSlots ?? []).filter(Boolean)));
  for (const slot of mutedSlots) {
    blocks.push(
      Object.freeze({
        blockId: `muted_slot:${slot}`,
        status: 'dropped' as const,
        required: false,
        estimatedTokens: 0,
        charLength: 0,
        reason: 'muted_by_sovereignty',
      }),
    );
  }

  const exemplarDelivery =
    input.styleExemplarDelivery ?? readStyleExemplarDeliveryFromArtifacts(input.initialArtifacts);
  if (exemplarDelivery) {
    const pinnedTitles = exemplarDelivery.deliveredTitles
      .filter((t) => t.slot === 'pinned')
      .map((t) => t.title);
    const dynamicTitles = exemplarDelivery.deliveredTitles
      .filter((t) => t.slot === 'dynamic')
      .map((t) => t.title);
    blocks.push(
      Object.freeze({
        blockId: 'style_exemplars_pinned',
        status: exemplarDelivery.pinnedCount > 0 ? ('selected' as const) : ('dropped' as const),
        required: false,
        estimatedTokens:
          exemplarDelivery.pinnedChars > 0
            ? Math.max(1, Math.ceil(exemplarDelivery.pinnedChars * 0.75))
            : 0,
        charLength: exemplarDelivery.pinnedChars,
        reason: `density=${exemplarDelivery.densityTier};count=${exemplarDelivery.pinnedCount}`,
        ...(pinnedTitles.length > 0
          ? {
              preview: `常驻 ${exemplarDelivery.pinnedCount} 段（${exemplarDelivery.pinnedChars} 字 · ${exemplarDelivery.densityTier}）：${pinnedTitles.join('、')}`,
            }
          : {}),
      }),
      Object.freeze({
        blockId: 'style_exemplars_dynamic',
        status: exemplarDelivery.dynamicCount > 0 ? ('selected' as const) : ('dropped' as const),
        required: false,
        estimatedTokens:
          exemplarDelivery.dynamicChars > 0
            ? Math.max(1, Math.ceil(exemplarDelivery.dynamicChars * 0.75))
            : 0,
        charLength: exemplarDelivery.dynamicChars,
        reason: `density=${exemplarDelivery.densityTier};count=${exemplarDelivery.dynamicCount}`,
        ...(dynamicTitles.length > 0
          ? {
              preview: `动态 ${exemplarDelivery.dynamicCount} 段（${exemplarDelivery.dynamicChars} 字 · ${exemplarDelivery.densityTier}）：${dynamicTitles.join('、')}`,
            }
          : {}),
      }),
    );
    if (exemplarDelivery.abstractStyleMuted && !mutedSlots.includes('abstract_style_prose')) {
      blocks.push(
        Object.freeze({
          blockId: 'muted_slot:abstract_style_prose',
          status: 'dropped' as const,
          required: false,
          estimatedTokens: 0,
          charLength: 0,
          reason: 'muted_by_style_exemplars',
        }),
      );
    }
  }

  for (const extraReq of required) {
    if (CORE_BLOCK_IDS.has(extraReq)) continue;
    const present = hasArtifactValue(input.initialArtifacts, extraReq);
    const val = input.initialArtifacts?.[extraReq];
    const rawText = !present ? '' : typeof val === 'string' ? val : serializeItems([val]);
    blocks.push(
      textBlockReceipt({
        blockId: extraReq,
        text: rawText,
        required: true,
        emptyReason: 'required_artifact_missing',
      }),
    );
  }

  let totalEstimatedTokens = 0;
  let selectedCount = 0;
  let compressedCount = 0;
  let droppedCount = 0;
  let missingRequiredCount = 0;
  for (const block of blocks) {
    totalEstimatedTokens += block.estimatedTokens;
    if (block.status === 'selected') selectedCount += 1;
    else if (block.status === 'compressed') compressedCount += 1;
    else if (block.status === 'dropped') droppedCount += 1;
    else missingRequiredCount += 1;
  }

  return Object.freeze({
    schemaVersion: 1 as const,
    episodeId: input.episodeId,
    effectiveEpisodeIds: Object.freeze([...input.effectiveEpisodeIds]),
    totalEstimatedTokens,
    selectedCount,
    compressedCount,
    droppedCount,
    missingRequiredCount,
    mutedClosureSlots: Object.freeze(mutedSlots),
    blocks: Object.freeze(blocks),
  });
}
