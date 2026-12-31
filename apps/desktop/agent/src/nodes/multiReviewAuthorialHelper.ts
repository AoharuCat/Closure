import {
  QUALITY_REVIEW_PROMPT_VERSION,
  qualityReviewAnchors,
  sha256Canonical,
  verifySixGramEvidenceSupport,
  type QualityReviewAnchor,
  type QualityReviewArtifact,
  type QualityReviewDimension,
  type QualityReviewIssue,
} from './anchorQualityReview';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
const strOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function normCompact(s: string): string {
  return s.replace(/\s+/g, '');
}

function findBestReviewAnchor(
  anchors: readonly QualityReviewAnchor[],
  explicitId: string,
  quote: string,
  detail: string,
): QualityReviewAnchor | null {
  const idCand = (explicitId || detail.match(/\[?(p\d+(?:-\d+)?)\]?/i)?.[1] || '').toLowerCase();
  if (idCand) {
    const exact = anchors.find(
      (a) =>
        a.anchorId.toLowerCase() === idCand || a.anchorId.toLowerCase().startsWith(`${idCand}-`),
    );
    if (exact) return exact;
  }
  const needles = [
    quote,
    ...Array.from(detail.matchAll(/[「“"『]([^」”"』]{2,120})[」”"』]/g), (m) => m[1] ?? ''),
  ]
    .map(normCompact)
    .filter((n) => n.length >= 2);
  for (const needle of needles) {
    const hit = anchors.find((a) => {
      const aq = normCompact(a.quote);
      return aq.includes(needle) || (aq.length >= 4 && needle.includes(aq));
    });
    if (hit) return hit;
  }
  const query = normCompact(quote || detail);
  if (query.length < 2) return null;
  const qGrams = new Set<string>();
  for (let i = 0; i <= query.length - 2; i++) qGrams.add(query.slice(i, i + 2));
  let best: QualityReviewAnchor | null = null;
  let bestScore = 0;
  for (const a of anchors) {
    const aq = normCompact(a.quote);
    let hits = 0;
    for (let i = 0; i <= aq.length - 2; i++) if (qGrams.has(aq.slice(i, i + 2))) hits += 1;
    if (hits > bestScore) {
      bestScore = hits;
      best = a;
    }
  }
  return bestScore > 0 ? best : null;
}

export function buildAnchorQualityReviewArtifact(
  chapterText: string,
  reviewRec: Record<string, unknown> | undefined,
  modelId: string,
): QualityReviewArtifact {
  const anchors = qualityReviewAnchors(chapterText);
  const items: Array<{
    anchorId: string;
    quote: string;
    reason: string;
    suggestion: string;
    dimension: QualityReviewDimension;
  }> = [];
  if (Array.isArray(reviewRec?.dimensions)) {
    for (const dim of reviewRec.dimensions) {
      const findings = asRecord(dim)?.findings;
      if (!Array.isArray(findings)) continue;
      for (const f of findings) {
        const rec = asRecord(f);
        const reason = strOf(rec?.explanation) ?? strOf(rec?.detail) ?? '';
        if (!reason) continue;
        items.push({
          anchorId: strOf(rec?.anchorId) ?? '',
          quote: strOf(rec?.quote) ?? '',
          reason,
          suggestion: strOf(rec?.suggestion) || reason,
          dimension: 'continuity',
        });
      }
    }
  }
  if (items.length === 0 && Array.isArray(reviewRec?.reasons)) {
    for (const r of reviewRec.reasons) {
      const rec = asRecord(r);
      const reason =
        typeof r === 'string' ? r : (strOf(rec?.detail) ?? strOf(rec?.explanation) ?? '');
      if (!reason) continue;
      items.push({
        anchorId: strOf(rec?.anchorId) ?? '',
        quote: strOf(rec?.quote) ?? '',
        reason,
        suggestion: strOf(rec?.suggestion) || reason,
        dimension: 'voice',
      });
    }
  }
  const issues: QualityReviewIssue[] = [];
  let filteredUnsupportedCount = 0;
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx]!;
    const matched = findBestReviewAnchor(anchors, it.anchorId, it.quote, it.reason);
    const verify = matched
      ? verifySixGramEvidenceSupport(
          matched.quote,
          it.quote ? `${it.reason}「${it.quote}」` : it.reason,
          chapterText,
        )
      : undefined;
    if (!matched || !verify?.evidenceSupported) {
      filteredUnsupportedCount += 1;
      continue;
    }
    issues.push({
      id: `mr_${idx + 1}`,
      anchorId: matched.anchorId,
      dimension: it.dimension,
      confidence: 'suggestion',
      quote: matched.quote,
      start: matched.start,
      end: matched.end,
      paragraph: matched.paragraph,
      reason: it.reason,
      suggestion: it.suggestion,
      evidenceSupported: true,
      evidenceSupportRatio: verify.supportRatio,
      evidenceClaims: verify.checkedClaims,
    });
  }
  const body: Omit<QualityReviewArtifact, 'artifactHash'> = {
    version: 1,
    type: 'whole-chapter-quality-review',
    mode: 'quality',
    targetTextHash: sha256Canonical(chapterText),
    coverage: {
      kind: 'whole-input',
      start: 0,
      end: chapterText.length,
      utf16Length: chapterText.length,
      paragraphs: chapterText.split(/\n+/).filter((l) => l.trim()).length,
      requestHash: sha256Canonical({ chapterText, summary: reviewRec?.summary ?? '' }),
    },
    reviewer: {
      provider: 'closure',
      model: modelId,
      promptVersion: QUALITY_REVIEW_PROMPT_VERSION,
      correlatedJudge: true,
      generatorIdentity: null,
    },
    issues,
    filteredUnsupportedCount,
    summary: strOf(reviewRec?.summary) || 'Reader-Audit anchored review',
    strengths: [],
    createdAt: Date.now(),
  };
  return { ...body, artifactHash: sha256Canonical(body) };
}
