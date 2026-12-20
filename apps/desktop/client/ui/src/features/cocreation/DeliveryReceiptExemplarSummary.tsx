import { Badge, FluentIcon } from '../../shared/components/fluent';
import type { FinalContextSnapshotDto } from '../../shared/api/cocreationKernel';
import '../writing-rules/exemplars/styleExemplars.css';

interface DeliveryBlockLike {
  readonly blockId: string;
  readonly status: string;
  readonly charLength?: number;
  readonly reason?: string;
  readonly preview?: string;
}

interface DeliveryReceiptLike {
  readonly blocks?: readonly DeliveryBlockLike[];
}

export interface ParsedExemplarReceiptSummary {
  readonly densityTier: string;
  readonly pinnedCount: number;
  readonly pinnedChars: number;
  readonly dynamicCount: number;
  readonly dynamicChars: number;
  readonly abstractStyleMuted: boolean;
  readonly pinnedTitles: readonly string[];
  readonly dynamicTitles: readonly string[];
}

function parseReasonField(reason: string | undefined, field: string): string | undefined {
  if (!reason) return undefined;
  const match = new RegExp(`(?:^|;)\\s*${field}=([^;]+)`).exec(reason);
  return match ? match[1]?.trim() : undefined;
}

function parseCount(reason: string | undefined): number {
  const raw = parseReasonField(reason, 'count');
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : 0;
}

function parseTitlesFromPreview(preview: string | undefined): string[] {
  if (!preview) return [];
  const idx = preview.search(/[：:]/);
  if (idx < 0) return [];
  const tail = preview.slice(idx + 1).trim();
  if (!tail) return [];
  return tail
    .split(/[、,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function extractExemplarReceiptSummary(
  slot: FinalContextSnapshotDto | null | undefined,
): ParsedExemplarReceiptSummary | null {
  if (!slot || typeof slot !== 'object') return null;
  const receipt = (slot as { deliveryReceipt?: DeliveryReceiptLike }).deliveryReceipt;
  const blocks = receipt?.blocks;
  if (!Array.isArray(blocks)) return null;

  const pinned = blocks.find((b) => b.blockId === 'style_exemplars_pinned');
  const dynamic = blocks.find((b) => b.blockId === 'style_exemplars_dynamic');
  if (!pinned && !dynamic) return null;

  const abstractMuted = blocks.some(
    (b) =>
      b.blockId === 'muted_slot:abstract_style_prose' && b.reason === 'muted_by_style_exemplars',
  );
  const densityTier =
    parseReasonField(pinned?.reason, 'density') ??
    parseReasonField(dynamic?.reason, 'density') ??
    'deep';

  return {
    densityTier,
    pinnedCount: parseCount(pinned?.reason),
    pinnedChars: typeof pinned?.charLength === 'number' ? pinned.charLength : 0,
    dynamicCount: parseCount(dynamic?.reason),
    dynamicChars: typeof dynamic?.charLength === 'number' ? dynamic.charLength : 0,
    abstractStyleMuted: abstractMuted,
    pinnedTitles: parseTitlesFromPreview(pinned?.preview),
    dynamicTitles: parseTitlesFromPreview(dynamic?.preview),
  };
}

export interface DeliveryReceiptExemplarSummaryProps {
  slot: FinalContextSnapshotDto | null | undefined;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function DeliveryReceiptExemplarSummary({ slot, t }: DeliveryReceiptExemplarSummaryProps) {
  const summary = extractExemplarReceiptSummary(slot);
  if (!summary) return null;

  const tierKey = `writingRulesStudio.exemplars.density.${summary.densityTier}`;
  const localizedTier = t(tierKey);
  const tierLabel = localizedTier !== tierKey ? localizedTier : summary.densityTier;

  return (
    <section className="cc-surface-card" data-testid="delivery-receipt-exemplar-summary">
      <div className="cc-section-header">
        <h3 className="cc-section-title">
          <FluentIcon name="book" />
          {t('cocreation.inspector.exemplars.title')}
        </h3>
        <div className="cc-row">
          <Badge size="small" shape="rounded" appearance="tint" color="informative">
            {t('cocreation.inspector.exemplars.densityBadge', { tier: tierLabel })}
          </Badge>
          {summary.abstractStyleMuted && (
            <Badge size="small" shape="rounded" appearance="tint" color="success">
              {t('cocreation.inspector.exemplars.abstractMutedBadge')}
            </Badge>
          )}
        </div>
      </div>

      <div className="se-receipt-row">
        <span>
          {t('cocreation.inspector.exemplars.pinnedStat', {
            count: summary.pinnedCount,
            chars: summary.pinnedChars.toLocaleString(),
          })}
        </span>
        <span>·</span>
        <span>
          {t('cocreation.inspector.exemplars.dynamicStat', {
            count: summary.dynamicCount,
            chars: summary.dynamicChars.toLocaleString(),
          })}
        </span>
      </div>

      {(summary.pinnedTitles.length > 0 || summary.dynamicTitles.length > 0) && (
        <ul className="se-receipt-titles">
          {summary.pinnedTitles.map((title, idx) => (
            <li key={`p-${idx}`} className="se-receipt-title-item">
              <span>{title}</span>
              <Badge size="small" shape="rounded" appearance="outline">
                {t('cocreation.inspector.exemplars.slotPinned')}
              </Badge>
            </li>
          ))}
          {summary.dynamicTitles.map((title, idx) => (
            <li key={`d-${idx}`} className="se-receipt-title-item">
              <span>{title}</span>
              <Badge size="small" shape="rounded" appearance="outline">
                {t('cocreation.inspector.exemplars.slotDynamic')}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
