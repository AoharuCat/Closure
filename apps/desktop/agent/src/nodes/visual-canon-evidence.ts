import {
  estimateTextTokens,
  type CanonicalVisualEvidence,
  type CanonicalVisualEvidenceImage,
  type CanonicalVisualEvidenceScope,
} from '@closure/shared-contracts';
import {
  CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES,
  CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS,
  CANONICAL_VISUAL_EVIDENCE_SCOPES,
  canonicalVisualEvidenceImageSchema,
  canonicalVisualEvidenceSchema,
} from '@closure/shared-contracts/agent-tools';
import type { SessionInlineImage } from '../types';
import { logger } from '../logger';

const SCOPE_PRIORITY: Readonly<Record<CanonicalVisualEvidenceScope, number>> = {
  character: 0,
  scene: 1,
  location: 2,
  item: 3,
  cover: 4,
};

const SCOPE_LABEL_ZH: Readonly<Record<CanonicalVisualEvidenceScope, string>> = {
  character: '角色定妆',
  scene: '场景分镜',
  location: '地点概念',
  item: '关键道具',
  cover: '书封参考',
};

const MAX_FALLBACK_SUMMARY_CHARS = 7800;

export interface CanonicalVisualEvidenceSanitizeOptions {
  /** Caller may tighten the image ceiling, never raise it above CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES (3). */
  maxImages?: number;
  /** Caller may tighten the token ceiling, never raise it above CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS (7500). */
  maxTokens?: number;
  /**
   * When explicitly false, forces graceful degradation from `multimodal` to `text_anchor_fallback`
   * (stripping binary preparedImage payloads and retaining deterministic text anchors).
   */
  modelSupportsVision?: boolean;
  /** Expected story-time horizon; images with numeric asOfStoryTime > expected are dropped as spoilers. */
  expectedAsOfStoryTime?: string | number | null;
  /** Expected narrative horizon tag for diagnostic traceability. */
  expectedAsOfHorizon?: string | null;
  /** Expected POV character ID (null = author omniscient). */
  expectedViewpointCharacterId?: string | null;
  /**
   * Character IDs currently operating under an active unrevealed masquerade.
   * Any character image for these IDs without `disguiseRedacted: true` is dropped fail-closed.
   */
  activeMasqueradeCharacterIds?: ReadonlySet<string>;
  /** Optional scope allow-list. */
  allowedScopes?: readonly CanonicalVisualEvidenceScope[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseFiniteNumericStoryTime(
  value: string | number | null | undefined,
): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  const prefixed = trimmed.match(/^(?:t|day|ep|ch|ordinal)[=:\-_#]?(\d+(?:\.\d+)?)$/i);
  if (prefixed) {
    const n = Number(prefixed[1]);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function clampString(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

function formatAnchorLine(img: CanonicalVisualEvidenceImage): string {
  const scopeZh = SCOPE_LABEL_ZH[img.scope] ?? img.scope;
  const tags: string[] = [scopeZh, img.slot];
  if (img.resolvedStageId) tags.push(`阶段:${img.resolvedStageId}`);
  if (img.resolvedPersonaId) tags.push(`马甲:${img.resolvedPersonaId}`);
  if (img.disguiseRedacted) tags.push('活跃马甲公开伪装态·防剧透已脱敏');
  if (img.asOfStoryTime) tags.push(`as-of:${img.asOfStoryTime}`);
  return `- [${tags.join(' | ')}] ${img.subjectName}（${img.subjectId}）：${img.visualSummaryAnchor.trim()}`;
}

function stripPreparedImage(img: CanonicalVisualEvidenceImage): CanonicalVisualEvidenceImage {
  const { preparedImage: _omit, ...rest } = img;
  void _omit;
  return rest;
}

/**
 * Resolves explicit or artifact-level vision capability flag.
 * Returns `false` when the target model is explicitly declared non-vision, `true` when declared vision,
 * and `undefined` when caller did not override (respecting `evidence.mode`).
 */
export function resolveModelSupportsVision(
  artifacts: Record<string, unknown> | undefined,
  explicit?: boolean,
): boolean | undefined {
  if (typeof explicit === 'boolean') return explicit;
  if (!artifacts) return undefined;
  if (typeof artifacts['model_supports_vision'] === 'boolean') {
    return artifacts['model_supports_vision'];
  }
  if (typeof artifacts['modelSupportsVision'] === 'boolean') {
    return artifacts['modelSupportsVision'];
  }
  return undefined;
}

/**
 * Normalizes, validates, spoiler-checks, and physically clamps raw `CanonicalVisualEvidence`:
 * - Fail-closed when `spoilerFirewallApplied !== true` (returns `null`).
 * - Drops images from future `asOfStoryTime` or unredacted active masquerades.
 * - Strictly enforces physical ceiling `images.length <= 3` and `totalEstimatedTokens <= 7500`.
 * - Gracefully downgrades to `text_anchor_fallback` (zero binary payloads, non-empty text anchor summary)
 *   when `modelSupportsVision === false`, `mode === 'text_anchor_fallback'`, or no binary image fits budget.
 */
export function normalizeCanonicalVisualEvidence(
  raw: unknown,
  options?: CanonicalVisualEvidenceSanitizeOptions,
): CanonicalVisualEvidence | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  // Fail-closed spoiler firewall gate: never inject un-firewalled visual assets.
  if (rec.spoilerFirewallApplied !== true) {
    logger.warn(
      { projectId: typeof rec.projectId === 'string' ? rec.projectId : undefined },
      'visual-canon-evidence: rejected payload without spoilerFirewallApplied=true (fail-closed)',
    );
    return null;
  }

  const projectId =
    typeof rec.projectId === 'string' && rec.projectId.trim().length > 0
      ? rec.projectId.trim()
      : null;
  if (!projectId) return null;
  if (rec.version !== 1) return null;

  const rawMode = rec.mode;
  if (rawMode !== 'multimodal' && rawMode !== 'text_anchor_fallback' && rawMode !== 'disabled') {
    return null;
  }

  const asOfHorizon =
    typeof rec.asOfHorizon === 'string' && rec.asOfHorizon.trim().length > 0
      ? rec.asOfHorizon.trim()
      : (options?.expectedAsOfHorizon ?? null);
  const asOfStoryTime =
    typeof rec.asOfStoryTime === 'string' && rec.asOfStoryTime.trim().length > 0
      ? rec.asOfStoryTime.trim()
      : typeof options?.expectedAsOfStoryTime === 'string' &&
          options.expectedAsOfStoryTime.trim().length > 0
        ? options.expectedAsOfStoryTime.trim()
        : typeof options?.expectedAsOfStoryTime === 'number'
          ? String(options.expectedAsOfStoryTime)
          : null;
  const viewpointCharacterId =
    typeof rec.viewpointCharacterId === 'string' && rec.viewpointCharacterId.trim().length > 0
      ? rec.viewpointCharacterId.trim()
      : (options?.expectedViewpointCharacterId ?? null);

  if (rawMode === 'disabled') {
    const disabledParsed = canonicalVisualEvidenceSchema.safeParse({
      version: 1,
      projectId,
      mode: 'disabled',
      ...(typeof rec.scope === 'string' &&
      (CANONICAL_VISUAL_EVIDENCE_SCOPES as readonly string[]).includes(rec.scope)
        ? { scope: rec.scope }
        : {}),
      scopesIncluded: [],
      asOfHorizon,
      asOfStoryTime,
      viewpointCharacterId,
      images: [],
      fallbackTextSummary: '',
      totalEstimatedTokens: 0,
      omittedCount:
        typeof rec.omittedCount === 'number' &&
        Number.isInteger(rec.omittedCount) &&
        rec.omittedCount >= 0
          ? rec.omittedCount
          : 0,
      spoilerFirewallApplied: true,
    });
    return disabledParsed.success ? disabledParsed.data : null;
  }

  const maxImages = Math.min(
    CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES,
    Math.max(0, Math.floor(options?.maxImages ?? CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES)),
  );
  const maxTokens = Math.min(
    CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS,
    Math.max(0, Math.floor(options?.maxTokens ?? CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS)),
  );
  const allowedScopeSet = options?.allowedScopes ? new Set(options.allowedScopes) : null;
  const expectedStoryTimeNum = parseFiniteNumericStoryTime(options?.expectedAsOfStoryTime);
  const activeMasquerades = options?.activeMasqueradeCharacterIds;

  const rawImages = Array.isArray(rec.images) ? rec.images : [];
  let omittedCount =
    typeof rec.omittedCount === 'number' &&
    Number.isInteger(rec.omittedCount) &&
    rec.omittedCount >= 0
      ? rec.omittedCount
      : 0;

  const validCandidates: Array<{ img: CanonicalVisualEvidenceImage; originalIndex: number }> = [];
  const omittedAnchorLines: string[] = [];

  for (let i = 0; i < rawImages.length; i += 1) {
    const parsedImg = canonicalVisualEvidenceImageSchema.safeParse(rawImages[i]);
    if (!parsedImg.success) {
      omittedCount += 1;
      continue;
    }
    const img = parsedImg.data;
    if (allowedScopeSet && !allowedScopeSet.has(img.scope)) {
      omittedCount += 1;
      continue;
    }
    // as-of-T future spoiler check
    if (expectedStoryTimeNum !== undefined) {
      const imgTimeNum = parseFiniteNumericStoryTime(img.asOfStoryTime);
      if (imgTimeNum !== undefined && imgTimeNum > expectedStoryTimeNum) {
        omittedCount += 1;
        logger.warn(
          { assetId: img.assetId, subjectId: img.subjectId, imgTimeNum, expectedStoryTimeNum },
          'visual-canon-evidence: dropped future as-of-T visual image to prevent spoiler leak',
        );
        continue;
      }
    }
    // Active masquerade firewall: never expose unredacted true-form image for masked characters
    if (
      activeMasquerades &&
      activeMasquerades.size > 0 &&
      img.scope === 'character' &&
      activeMasquerades.has(img.subjectId) &&
      img.disguiseRedacted !== true
    ) {
      omittedCount += 1;
      logger.warn(
        { assetId: img.assetId, subjectId: img.subjectId },
        'visual-canon-evidence: dropped unredacted character image for active masquerade holder',
      );
      continue;
    }
    validCandidates.push({ img, originalIndex: i });
  }

  validCandidates.sort((a, b) => {
    const prioDelta = (SCOPE_PRIORITY[a.img.scope] ?? 99) - (SCOPE_PRIORITY[b.img.scope] ?? 99);
    return prioDelta !== 0 ? prioDelta : a.originalIndex - b.originalIndex;
  });

  const forceTextFallback =
    options?.modelSupportsVision === false || rawMode === 'text_anchor_fallback';
  const keptImages: CanonicalVisualEvidenceImage[] = [];
  let usedImageTokens = 0;

  for (const { img } of validCandidates) {
    if (keptImages.length >= maxImages) {
      omittedCount += 1;
      omittedAnchorLines.push(formatAnchorLine(img));
      continue;
    }
    if (forceTextFallback) {
      keptImages.push(stripPreparedImage(img));
      continue;
    }
    if (img.preparedImage) {
      const imgTokens = img.preparedImage.estimatedTokens;
      if (usedImageTokens + imgTokens <= maxTokens) {
        keptImages.push(img);
        usedImageTokens += imgTokens;
      } else {
        // Exceeds token ceiling: drop binary payload into text fallback summary rather than busting budget
        omittedCount += 1;
        omittedAnchorLines.push(formatAnchorLine(img));
      }
    } else {
      keptImages.push(img);
    }
  }

  const hasMultimodalPayload =
    !forceTextFallback && keptImages.some((item) => item.preparedImage !== undefined);
  const finalMode: 'multimodal' | 'text_anchor_fallback' | 'disabled' = hasMultimodalPayload
    ? 'multimodal'
    : 'text_anchor_fallback';

  const finalImages =
    finalMode === 'text_anchor_fallback' ? keptImages.map(stripPreparedImage) : keptImages;

  const baseFallbackSummary =
    typeof rec.fallbackTextSummary === 'string' ? rec.fallbackTextSummary.trim() : '';
  const summaryParts: string[] = [];
  if (baseFallbackSummary) {
    summaryParts.push(baseFallbackSummary);
  }
  if (finalMode === 'text_anchor_fallback') {
    for (const img of finalImages) {
      const line = formatAnchorLine(img);
      if (!summaryParts.some((p) => p.includes(img.visualSummaryAnchor.trim()))) {
        summaryParts.push(line);
      }
    }
  }
  if (omittedAnchorLines.length > 0) {
    summaryParts.push(
      `（已按上限裁剪 ${omittedAnchorLines.length} 项附加视觉锚点，以纯文本保留参考）`,
    );
    for (const line of omittedAnchorLines) {
      summaryParts.push(line);
    }
  }

  let fallbackTextSummary = clampString(summaryParts.join('\n').trim(), MAX_FALLBACK_SUMMARY_CHARS);
  if (finalMode === 'text_anchor_fallback' && fallbackTextSummary.length === 0) {
    // Nothing usable at all -> cleanly represent as disabled rather than failing schema
    if (finalImages.length === 0) {
      const disabledParsed = canonicalVisualEvidenceSchema.safeParse({
        version: 1,
        projectId,
        mode: 'disabled',
        scopesIncluded: [],
        asOfHorizon,
        asOfStoryTime,
        viewpointCharacterId,
        images: [],
        fallbackTextSummary: '',
        totalEstimatedTokens: 0,
        omittedCount,
        spoilerFirewallApplied: true,
      });
      return disabledParsed.success ? disabledParsed.data : null;
    }
    fallbackTextSummary = finalImages.map(formatAnchorLine).join('\n');
  }

  const textSummaryTokens =
    fallbackTextSummary.length > 0 ? estimateTextTokens(fallbackTextSummary) : 0;
  const finalImageTokens = finalMode === 'multimodal' ? usedImageTokens : 0;
  const totalEstimatedTokens = Math.min(
    CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS,
    Math.max(finalImageTokens, Math.min(maxTokens, finalImageTokens + textSummaryTokens)),
  );

  const scopesIncluded = Array.from(new Set(finalImages.map((img) => img.scope))).slice(
    0,
    CANONICAL_VISUAL_EVIDENCE_SCOPES.length,
  );

  const parsed = canonicalVisualEvidenceSchema.safeParse({
    version: 1,
    projectId,
    mode: finalMode,
    ...(typeof rec.scope === 'string' &&
    (CANONICAL_VISUAL_EVIDENCE_SCOPES as readonly string[]).includes(rec.scope)
      ? { scope: rec.scope }
      : {}),
    scopesIncluded,
    asOfHorizon,
    asOfStoryTime,
    viewpointCharacterId,
    images: finalImages,
    fallbackTextSummary,
    totalEstimatedTokens,
    omittedCount,
    spoilerFirewallApplied: true,
  });

  if (!parsed.success) {
    logger.warn(
      { issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') },
      'visual-canon-evidence: normalized payload failed schema validation → returning null',
    );
    return null;
  }
  return parsed.data;
}

/**
 * Extracts bounded inline image payloads (strictly <= 3 images and <= 7500 tokens)
 * ready for multimodal `SessionMessage.inlineImages`.
 * Returns `[]` whenever vision is disabled, unsupported, or mode is `text_anchor_fallback`.
 */
export function buildVisualEvidenceInlineImages(
  evidence: CanonicalVisualEvidence | null | undefined,
  options?: { modelSupportsVision?: boolean },
): SessionInlineImage[] {
  if (!evidence) return [];
  if (evidence.spoilerFirewallApplied !== true) return [];
  if (evidence.mode !== 'multimodal') return [];
  if (options?.modelSupportsVision === false) return [];

  const out: SessionInlineImage[] = [];
  let tokenSum = 0;
  for (const img of evidence.images) {
    if (out.length >= CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES) break;
    if (!img.preparedImage) continue;
    const est = img.preparedImage.estimatedTokens;
    if (tokenSum + est > CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS) continue;
    tokenSum += est;
    out.push({
      b64Json: img.preparedImage.b64Json,
      mimeType: img.preparedImage.mimeType,
      label: `${img.subjectName} (${img.slot})`,
      visualSummaryAnchor: img.visualSummaryAnchor,
      estimatedTokens: est,
    });
  }
  return out;
}

/**
 * Wire-boundary hard clamp for `SessionMessage.inlineImages` (defense in depth).
 */
export function clampSessionInlineImages(
  images: readonly SessionInlineImage[] | undefined,
  options?: { maxImages?: number; maxTokens?: number },
): { kept: SessionInlineImage[]; omitted: SessionInlineImage[] } {
  if (!images || images.length === 0) return { kept: [], omitted: [] };
  const maxImages = Math.min(
    CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES,
    Math.max(0, Math.floor(options?.maxImages ?? CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES)),
  );
  const maxTokens = Math.min(
    CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS,
    Math.max(0, Math.floor(options?.maxTokens ?? CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS)),
  );
  const kept: SessionInlineImage[] = [];
  const omitted: SessionInlineImage[] = [];
  let tokenSum = 0;
  for (const img of images) {
    if (!img || typeof img.b64Json !== 'string' || img.b64Json.length === 0) {
      continue;
    }
    const est =
      typeof img.estimatedTokens === 'number' &&
      Number.isFinite(img.estimatedTokens) &&
      img.estimatedTokens > 0
        ? Math.floor(img.estimatedTokens)
        : 1000;
    if (kept.length >= maxImages || tokenSum + est > maxTokens) {
      omitted.push(img);
      continue;
    }
    tokenSum += est;
    kept.push(img);
  }
  return { kept, omitted };
}

/**
 * Formats a compact, zero-prose-pollution text anchor block for brief/writer/reviewer prompts.
 * Returns empty string when evidence is absent, disabled, or carries no usable details.
 */
export function formatCanonicalVisualEvidenceTextBlock(
  evidence: CanonicalVisualEvidence | null | undefined,
  role: 'brief' | 'writer' | 'review',
): string {
  if (!evidence || evidence.mode === 'disabled' || evidence.spoilerFirewallApplied !== true) {
    return '';
  }
  const lines: string[] = [];
  const modeLabel =
    evidence.mode === 'multimodal'
      ? `多模态看图模式（附 ${evidence.images.filter((i) => Boolean(i.preparedImage)).length}/${CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES} 张受控正典参考图）`
      : '纯文本锚点降级模式（当前模型无视觉输入或已降级为文本锚点）';

  const headerMeta: string[] = [modeLabel];
  if (evidence.asOfStoryTime) headerMeta.push(`as-of-T=${evidence.asOfStoryTime}`);
  if (evidence.viewpointCharacterId) headerMeta.push(`POV=${evidence.viewpointCharacterId}`);
  headerMeta.push('防剧透防火墙=已生效');

  lines.push(`【受控视觉正典参考（${headerMeta.join(' · ')}）】`);
  if (role === 'review') {
    lines.push(
      '审校纪律：请对照下方已采纳的视觉正典锚点（及随附参考图）核查正文外貌、发色瞳色、服饰配饰、场景格局与活跃马甲伪装状态是否穿帮（Factual.appearance / World-building.geographical）；严禁泄露未揭晓的马甲真容或未来形态。',
    );
  } else {
    lines.push(
      '写作纪律：以下视觉正典仅用于保持角色外貌、服饰细节、器物形制与场景氛围的一致性，严禁在小说正文中插入任何 Markdown 图片语法（如 `![](...)`）、本地文件路径或 URL，保持正文纯文字纯净。',
    );
  }

  for (const img of evidence.images) {
    lines.push(formatAnchorLine(img));
  }

  const trimmedSummary = evidence.fallbackTextSummary.trim();
  if (trimmedSummary) {
    const alreadyCovered =
      evidence.images.length > 0 &&
      evidence.images.every((img) => trimmedSummary.includes(img.visualSummaryAnchor.trim()));
    if (!alreadyCovered || evidence.images.length === 0) {
      lines.push(`视觉锚点摘要：\n${trimmedSummary}`);
    } else if (evidence.omittedCount > 0) {
      lines.push(`补充锚点摘要：\n${trimmedSummary}`);
    }
  }

  if (evidence.omittedCount > 0) {
    lines.push(
      `（注：其余 ${evidence.omittedCount} 张候选图已按物理上限与预算裁剪，未注入模型图像槽。）`,
    );
  }

  return lines.join('\n');
}
