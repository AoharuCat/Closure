import {
  assetCardsSchema,
  nativeReadContextSchema,
  type AssetCard,
  type NativeReadContext,
  type SceneNode,
} from '@closure/shared-contracts';
import { logger } from '../logger';

export const RELATION_ADVANCE_CAP_AUDIT_RULE =
  '若分场 relationAdvanceCap 为 hold/probe_only/leave_door_ajar，须核验正文是否提前泄压、强行告白或越级突破关系防线；违例须在 scene-craft-fidelity 维报 subClass="SceneCraft.relation_advance_cap_breach"。';

export interface SceneRelationAdvanceCapAuditItem {
  sceneId: string;
  title?: string;
  relationAdvanceCap: string;
  note?: string;
}

export function collectRelationAdvanceCapsForAudit(
  chapterScenes: readonly SceneNode[],
): SceneRelationAdvanceCapAuditItem[] {
  const out: SceneRelationAdvanceCapAuditItem[] = [];
  for (const sc of chapterScenes) {
    const cap = sc.craftBlueprint?.relationAdvanceCap;
    if (!cap) continue;
    out.push({
      sceneId: sc.id,
      ...(sc.title?.trim() ? { title: sc.title.trim() } : {}),
      relationAdvanceCap: cap,
      ...(sc.craftBlueprint?.relationAdvanceCapNote?.trim()
        ? { note: sc.craftBlueprint.relationAdvanceCapNote.trim() }
        : {}),
    });
  }
  return out;
}

/** Clamp `sycophancy-and-dumb-down` findings to warn so soft reminders do not hard-block. */
export function clampSycophancySeverity<
  T extends {
    dimensions: Array<{
      name: string;
      findings: Array<{ subClass?: string; severity: 'block' | 'warn' | 'info' }>;
    }>;
  },
>(review: T, nodeId = 'multi-review-agent'): T {
  let downgraded = false;
  for (const dim of review.dimensions) {
    for (const finding of dim.findings) {
      if (finding.subClass?.trim() !== 'sycophancy-and-dumb-down') continue;
      if (finding.severity === 'block') {
        finding.severity = 'warn';
        downgraded = true;
      }
    }
  }
  if (downgraded) {
    logger.warn(
      { nodeId },
      'reader-audit: sycophancy-and-dumb-down severity block -> clamped to warn',
    );
  }
  return review;
}

export function readReviewReadContext(
  artifacts: Record<string, unknown>,
): NativeReadContext | undefined {
  const raw = artifacts['read_context'];
  const candidate =
    raw && typeof raw === 'object' && !Array.isArray(raw) && 'context' in raw
      ? (raw as { context?: unknown }).context
      : raw;
  const parsed = nativeReadContextSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

export function readAssetCardsForReview(artifacts: Record<string, unknown>): AssetCard[] {
  const basis = artifacts['native_chapter_source_basis'];
  const project =
    basis && typeof basis === 'object' && !Array.isArray(basis)
      ? (basis as { project?: unknown }).project
      : undefined;
  const projectCards =
    project && typeof project === 'object' && !Array.isArray(project)
      ? (project as { asset_cards?: unknown }).asset_cards
      : undefined;
  const parsed = assetCardsSchema.safeParse(artifacts['asset_cards'] ?? projectCards);
  return parsed.success ? parsed.data : [];
}
