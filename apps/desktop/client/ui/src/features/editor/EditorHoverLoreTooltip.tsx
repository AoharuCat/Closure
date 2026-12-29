import { forwardRef } from 'react';
import type { CharacterNamingTier } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import {
  computeLoreTooltipPosition,
  type CharacterLoreCognitionOverlay,
  type CharacterLoreEntry,
} from './characterLoreHoverExtension';
import './editorHoverLoreTooltip.css';

export interface EditorHoverLoreTooltipProps {
  entry: CharacterLoreEntry;
  x: number;
  y: number;
  matchedTerm?: string;
  matchedHiddenMasquerade?: boolean;
  cognition?: CharacterLoreCognitionOverlay;
  onClose: () => void;
  onOpenCard?: (cardId: string) => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const MAX_TOOLTIP_ADDRESS_ROWS = 3;
const MAX_TOOLTIP_FALLBACK_ALIASES = 4;

function tierBadgeColor(
  tier: CharacterNamingTier,
): 'brand' | 'important' | 'informative' | 'subtle' {
  switch (tier) {
    case 'S':
      return 'brand';
    case 'A':
      return 'important';
    case 'B':
      return 'informative';
    case 'C':
    default:
      return 'subtle';
  }
}

export const EditorHoverLoreTooltip = forwardRef<HTMLDivElement, EditorHoverLoreTooltipProps>(
  function EditorHoverLoreTooltip(
    {
      entry,
      x,
      y,
      matchedTerm,
      matchedHiddenMasquerade = false,
      cognition: cognitionProp,
      onClose,
      onOpenCard,
      onMouseEnter,
      onMouseLeave,
      t,
    },
    ref,
  ) {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    const pos = computeLoreTooltipPosition(x, y, vw, vh);

    const np = entry.namingProfile;
    const subtitleParts = [np?.paradigm, np?.cultureLock].filter(Boolean);
    const closedSetText = [np?.closedSetName, np?.closedSetSeat].filter(Boolean).join(' · ');
    const deprecatedNames = np?.deprecatedNames ?? [];
    const addressMatrix = np?.addressMatrix ?? [];
    const visibleAddressRows = addressMatrix.slice(0, MAX_TOOLTIP_ADDRESS_ROWS);
    const remainingAddressCount = Math.max(0, addressMatrix.length - visibleAddressRows.length);

    const hasNamingLoreBody = Boolean(
      np?.destinyAnchor ||
        np?.etymology ||
        closedSetText ||
        deprecatedNames.length > 0 ||
        visibleAddressRows.length > 0,
    );

    const roleBits = [entry.occupation, entry.faction].filter(Boolean);
    const visibleAliases = entry.aliases.slice(0, MAX_TOOLTIP_FALLBACK_ALIASES);
    const cognition = cognitionProp ?? entry.cognition;
    const blindspots = cognition?.blindspots?.slice(0, 2) ?? [];
    const subtextTension = cognition?.subtextTension?.trim() || '';
    const knownFact = cognition?.knownFacts?.[0]?.trim() || '';
    const hasCognition = Boolean(blindspots.length > 0 || subtextTension || knownFact);

    return (
      <div
        ref={ref}
        className="closure-acrylic closure-hover-lore-card"
        role="region"
        aria-label={t('writing.characterLore.cardAriaLabel', { name: entry.name })}
        data-testid="editor-character-lore-tooltip"
        data-card-id={entry.cardId}
        data-placement={pos.placement}
        style={{
          left: `${pos.left}px`,
          top: `${pos.top}px`,
        }}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
      >
        <div className="closure-hover-lore-card__head">
          <div className="closure-hover-lore-card__identity">
            <div className="closure-hover-lore-card__title-row">
              <strong className="closure-hover-lore-card__name" title={entry.name}>
                {entry.name}
              </strong>
              {entry.tier && (
                <Badge
                  size="small"
                  appearance="tint"
                  color={tierBadgeColor(entry.tier)}
                  data-testid="editor-character-lore-tier"
                >
                  {entry.tier}
                </Badge>
              )}
              {np?.originLanguageName && (
                <span
                  className="closure-hover-lore-card__origin"
                  title={np.originLanguageName}
                  data-testid="editor-character-lore-origin"
                >
                  {np.originLanguageName}
                </span>
              )}
            </div>
            {subtitleParts.length > 0 && (
              <p className="closure-hover-lore-card__subtitle" title={subtitleParts.join(' · ')}>
                {subtitleParts.join(' · ')}
              </p>
            )}
          </div>
          <Button
            size="small"
            appearance="subtle"
            className="closure-hover-lore-card__close"
            icon={<FluentIcon name="close" width={12} height={12} />}
            aria-label={t('writing.characterLore.closeAria')}
            data-testid="editor-character-lore-close"
            onClick={onClose}
          />
        </div>

        {hasNamingLoreBody ? (
          <>
            {np?.destinyAnchor && (
              <blockquote
                className="closure-hover-lore-card__destiny"
                data-testid="editor-character-lore-destiny"
              >
                {np.destinyAnchor}
              </blockquote>
            )}

            {np?.etymology && (
              <p
                className="closure-hover-lore-card__etymology"
                data-testid="editor-character-lore-etymology"
              >
                {np.etymology}
              </p>
            )}

            {closedSetText && (
              <div
                className="closure-hover-lore-card__meta-row"
                data-testid="editor-character-lore-closed-set"
              >
                <FluentIcon
                  name="grid"
                  width={13}
                  height={13}
                  className="closure-hover-lore-card__meta-icon"
                />
                <span className="closure-hover-lore-card__meta-text" title={closedSetText}>
                  {closedSetText}
                </span>
              </div>
            )}

            {deprecatedNames.length > 0 && (
              <div
                className="closure-hover-lore-card__section"
                data-testid="editor-character-lore-deprecated"
              >
                <span className="closure-hover-lore-card__section-label">
                  {t('writing.characterLore.deprecatedLabel')}
                </span>
                <div className="closure-hover-lore-card__chips">
                  {deprecatedNames.map((name) => (
                    <span key={name} className="closure-hover-lore-card__deprecated-chip">
                      {name}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {visibleAddressRows.length > 0 && (
              <div
                className="closure-hover-lore-card__section"
                data-testid="editor-character-lore-address-matrix"
              >
                <span className="closure-hover-lore-card__section-label">
                  {t('writing.characterLore.addressMatrixLabel')}
                </span>
                <ul className="closure-hover-lore-card__matrix">
                  {visibleAddressRows.map((row, idx) => (
                    <li
                      key={`${row.speakerLabel}-${row.address}-${idx}`}
                      className="closure-hover-lore-card__matrix-item"
                    >
                      <span className="closure-hover-lore-card__matrix-speaker">
                        {row.speakerLabel}
                      </span>
                      <span className="closure-hover-lore-card__matrix-arrow" aria-hidden="true">
                        →
                      </span>
                      <span className="closure-hover-lore-card__matrix-address">{row.address}</span>
                      {row.context && (
                        <span className="closure-hover-lore-card__matrix-ctx" title={row.context}>
                          · {row.context}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                {remainingAddressCount > 0 && (
                  <span className="closure-hover-lore-card__subtitle">
                    {t('writing.characterLore.addressMoreCount', { count: remainingAddressCount })}
                  </span>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            {roleBits.length > 0 && (
              <div
                className="closure-hover-lore-card__meta-row"
                data-testid="editor-character-lore-fallback-role"
              >
                <FluentIcon
                  name="people"
                  width={13}
                  height={13}
                  className="closure-hover-lore-card__meta-icon"
                />
                <span className="closure-hover-lore-card__meta-text">{roleBits.join(' · ')}</span>
              </div>
            )}

            {entry.summary ? (
              <p
                className="closure-hover-lore-card__etymology"
                data-testid="editor-character-lore-fallback-summary"
              >
                {entry.summary}
              </p>
            ) : (
              <p
                className="closure-hover-lore-card__subtitle"
                data-testid="editor-character-lore-fallback-empty"
              >
                {t('writing.characterLore.fallbackEmptyDesc')}
              </p>
            )}

            {visibleAliases.length > 0 && (
              <div
                className="closure-hover-lore-card__section"
                data-testid="editor-character-lore-fallback-aliases"
              >
                <span className="closure-hover-lore-card__section-label">
                  {t('writing.characterLore.aliasesLabel')}
                </span>
                <div className="closure-hover-lore-card__chips">
                  {visibleAliases.map((alias) => (
                    <span key={alias} className="closure-hover-lore-card__alias-chip">
                      {alias}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {hasCognition && (
          <div
            className="closure-hover-lore-card__section"
            data-testid="editor-character-lore-cognition"
          >
            {blindspots.length > 0 && (
              <p className="closure-hover-lore-card__subtitle">
                <span className="closure-hover-lore-card__section-label">
                  {t('writingPage.directorRef.hoverBlindspotLabel')}
                </span>{' '}
                {blindspots.join(' · ')}
              </p>
            )}
            {subtextTension ? (
              <p className="closure-hover-lore-card__subtitle">
                <span className="closure-hover-lore-card__section-label">
                  {t('writingPage.directorRef.hoverTensionLabel')}
                </span>{' '}
                {subtextTension}
              </p>
            ) : (
              knownFact && (
                <p className="closure-hover-lore-card__subtitle">
                  <span className="closure-hover-lore-card__section-label">
                    {t('writingPage.directorRef.hoverKnownLabel')}
                  </span>{' '}
                  {knownFact}
                </p>
              )
            )}
          </div>
        )}

        {entry.hiddenMasquerades.length > 0 && (
          <div
            className="closure-hover-lore-card__masquerade"
            data-testid="editor-character-lore-masquerade"
          >
            <div className="closure-hover-lore-card__masquerade-head">
              <FluentIcon name="eye" width={13} height={13} />
              <Badge size="small" appearance="tint" color="warning">
                {t('writing.characterLore.authorHiddenIdentityBadge')}
              </Badge>
            </div>
            {matchedHiddenMasquerade && matchedTerm && (
              <span className="closure-hover-lore-card__subtitle">
                {t('writing.characterLore.matchedHiddenAliasNote', { alias: matchedTerm })}
              </span>
            )}
            <div className="closure-hover-lore-card__masquerade-list">
              {entry.hiddenMasquerades.map((m) => (
                <span key={m.codename} className="closure-hover-lore-card__masquerade-item">
                  {m.codename}
                </span>
              ))}
            </div>
          </div>
        )}

        {onOpenCard && (
          <div className="closure-hover-lore-card__footer">
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="openInNew" width={13} height={13} />}
              iconPosition="after"
              data-testid="editor-character-lore-open-card"
              onClick={() => onOpenCard(entry.cardId)}
            >
              {t('writing.characterLore.openCardBtn')}
            </Button>
          </div>
        )}
      </div>
    );
  },
);
