import { useId, useState, type ReactNode } from 'react';
import { Badge, FluentIcon, type FluentIconName } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';

export type LocalModelStatusTone = 'subtle' | 'informative' | 'brand' | 'success' | 'danger';

export type LocalModelCardProps = {
  icon: FluentIconName;
  name: string;
  roleTag: string;
  statusLabel: string;
  statusTone: LocalModelStatusTone;
  /** Right-aligned primary action button (Download / Cancel / Load / Release VRAM / Retry). */
  primaryAction?: ReactNode;
  /** Row 1 (12px): lifecycle policy copy (auto-ready / on-demand cold start / idle release). */
  lifecycleLine: ReactNode;
  /** Row 2 (12px): plain-text effective routing or assignment summary (zero pill walls). */
  routingLine: ReactNode;
  /** Optional subtle inline action appended at end of Row 2 (e.g. H2O "Set as default judge"). */
  routingAction?: ReactNode;
  /** Progress bar block rendered ONLY during active download / load / retire transitions. */
  progressSlot?: ReactNode;
  /** Single alert or feedback MessageBar rendered ONLY on error / corruption / explicit feedback. */
  alertSlot?: ReactNode;
  /** Left-side subtle footer actions (e.g. Import local .gguf, Model roles ->). */
  footerLeftActions?: ReactNode;
  /** Accessible label for the collapsible diagnostics toggle and expanded group. */
  detailsLabel: string;
  /** Collapsible diagnostics metadata and repair/verify controls. */
  detailsContent?: ReactNode;
  className?: string;
  'data-testid'?: string;
};

/**
 * Unified local-model settings card shared by EmbeddingGemma 2, GTE Multilingual Reranker,
 * and H2O-Lightning-4B so all three local offline engines present 100% symmetric visual grammar:
 *
 * - Top row: [20px FluentIcon] + Name + Role tag + Single mutually exclusive status badge | Primary action
 * - Body: 2 compact 12px lines (lifecycle + plain-text active routing) + conditional progress / alert
 * - Footer: Left light actions + Right collapsible "Advanced diagnostics & details" drawer
 */
export function LocalModelCard({
  icon,
  name,
  roleTag,
  statusLabel,
  statusTone,
  primaryAction,
  lifecycleLine,
  routingLine,
  routingAction,
  progressSlot,
  alertSlot,
  footerLeftActions,
  detailsLabel,
  detailsContent,
  className,
  'data-testid': testId,
}: LocalModelCardProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const hasFooter = Boolean(footerLeftActions || detailsContent);

  return (
    <div
      className={['closure-settings-card', 'local-model-card', className].filter(Boolean).join(' ')}
      data-testid={testId}
      data-details-expanded={detailsOpen ? 'true' : 'false'}
    >
      <div className="local-model-card__top">
        <div className="local-model-card__identity">
          <span className="closure-settings-card__icon local-model-card__icon" aria-hidden="true">
            <FluentIcon name={icon} />
          </span>
          <div className="local-model-card__title-group">
            <span className="local-model-card__name">{name}</span>
            <span className="local-model-card__role">{roleTag}</span>
            <span className="local-model-card__status" role="status" aria-live="polite">
              {statusTone === 'subtle' ? (
                <span className="local-model-card__status-text">{statusLabel}</span>
              ) : (
                <Badge appearance="tint" color={statusTone}>
                  {statusLabel}
                </Badge>
              )}
            </span>
          </div>
        </div>
        {primaryAction ? (
          <div className="local-model-card__primary-action">{primaryAction}</div>
        ) : null}
      </div>

      <div className="local-model-card__body">
        <div className="local-model-card__lines">
          <p className="local-model-card__line">{lifecycleLine}</p>
          <div className="local-model-card__line local-model-card__line--routing">
            <span className="local-model-card__routing-text">{routingLine}</span>
            {routingAction ? (
              <span className="local-model-card__routing-action">{routingAction}</span>
            ) : null}
          </div>
        </div>

        {progressSlot ? <div className="local-model-card__progress">{progressSlot}</div> : null}
        {alertSlot ? <div className="local-model-card__alerts">{alertSlot}</div> : null}
      </div>

      {hasFooter ? (
        <div className="local-model-card__footer">
          <div className="local-model-card__footer-left">{footerLeftActions}</div>
          {detailsContent ? (
            <button
              type="button"
              className="local-model-card__details-toggle"
              aria-expanded={detailsOpen}
              aria-controls={detailsOpen ? detailsId : undefined}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              <span>{detailsLabel}</span>
              <FluentIcon name="chevronDown" className="local-model-card__details-chevron" />
            </button>
          ) : null}
        </div>
      ) : null}

      {detailsContent ? (
        <CollapseMotion visible={detailsOpen}>
          <div
            id={detailsId}
            className="local-model-card__details-body"
            role="group"
            aria-label={detailsLabel}
          >
            {detailsContent}
          </div>
        </CollapseMotion>
      ) : null}
    </div>
  );
}
