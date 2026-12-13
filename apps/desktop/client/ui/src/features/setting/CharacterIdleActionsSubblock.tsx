import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CharacterIdleActions } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, type FluentIconName } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { labelFor, type Translate } from './fieldSpec';
import { FormTextControl } from './formControls';
import './characterIdleActions.css';

export type IdleActionSlotKey = keyof CharacterIdleActions;

interface IdleActionSlotMeta {
  key: IdleActionSlotKey;
  path: `appearance.idleActions.${IdleActionSlotKey}`;
  icon: FluentIconName;
  placeholderKey: string;
  toneClass: string;
}

const IDLE_ACTION_SLOTS: readonly IdleActionSlotMeta[] = [
  {
    key: 'relaxed',
    path: 'appearance.idleActions.relaxed',
    icon: 'home',
    placeholderKey: 'settingLocksTimeline.characterCraft.idleRelaxedPlaceholder',
    toneClass: 'idle-actions-slot--relaxed',
  },
  {
    key: 'tenseOrLying',
    path: 'appearance.idleActions.tenseOrLying',
    icon: 'shield',
    placeholderKey: 'settingLocksTimeline.characterCraft.idleTensePlaceholder',
    toneClass: 'idle-actions-slot--tense',
  },
  {
    key: 'combatResolve',
    path: 'appearance.idleActions.combatResolve',
    icon: 'flash',
    placeholderKey: 'settingLocksTimeline.characterCraft.idleCombatPlaceholder',
    toneClass: 'idle-actions-slot--combat',
  },
];

function cleanOptionalText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function coerceCharacterIdleActions(raw: unknown): CharacterIdleActions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: CharacterIdleActions = {};
  const relaxed = cleanOptionalText(rec.relaxed);
  if (relaxed) out.relaxed = relaxed;
  const tenseOrLying = cleanOptionalText(rec.tenseOrLying);
  if (tenseOrLying) out.tenseOrLying = tenseOrLying;
  const combatResolve = cleanOptionalText(rec.combatResolve);
  if (combatResolve) out.combatResolve = combatResolve;
  return out;
}

export function normalizeIdleActionsForEmit(
  draft: CharacterIdleActions,
): CharacterIdleActions | undefined {
  const cleaned = coerceCharacterIdleActions(draft);
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function countIdleActionFields(actions: CharacterIdleActions): number {
  let count = 0;
  if (actions.relaxed) count += 1;
  if (actions.tenseOrLying) count += 1;
  if (actions.combatResolve) count += 1;
  return count;
}

export interface CharacterIdleActionsSubblockProps {
  idleActions: unknown;
  cardId: string;
  readOnly?: boolean;
  isPathAiUpdated?: (path: string) => boolean;
  onChange: (next: CharacterIdleActions | undefined) => void;
  t: Translate;
}

export function CharacterIdleActionsSubblock({
  idleActions: rawIdleActions,
  cardId,
  readOnly = false,
  isPathAiUpdated,
  onChange,
  t,
}: CharacterIdleActionsSubblockProps) {
  const normalized = useMemo(() => coerceCharacterIdleActions(rawIdleActions), [rawIdleActions]);
  const filledCount = countIdleActionFields(normalized);
  const hasAnyData = filledCount > 0;
  const hasAnyAiUpdate = Boolean(
    isPathAiUpdated?.('appearance.idleActions') ||
      IDLE_ACTION_SLOTS.some((slot) => isPathAiUpdated?.(slot.path)),
  );

  const [expanded, setExpanded] = useState<boolean>(() => hasAnyData || hasAnyAiUpdate);
  const prevFilledRef = useRef<number>(filledCount);
  const bodyId = `${useId()}-idle-actions-body`;

  useEffect(() => {
    setExpanded(hasAnyData || hasAnyAiUpdate);
    prevFilledRef.current = filledCount;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardId]);

  useEffect(() => {
    if ((filledCount > 0 && prevFilledRef.current === 0) || hasAnyAiUpdate) {
      setExpanded(true);
    }
    prevFilledRef.current = filledCount;
  }, [filledCount, hasAnyAiUpdate]);

  const commitSlot = (slotKey: IdleActionSlotKey, rawValue: string) => {
    if (readOnly) return;
    const trimmed = rawValue.trim();
    const prevVal = normalized[slotKey];
    if (trimmed === '' && prevVal === undefined) {
      // Strip pre-existing empty `{}` shell if touched without creating new content.
      if (rawIdleActions !== undefined && !hasAnyData) {
        onChange(undefined);
      }
      return;
    }
    if (trimmed === prevVal) return;
    const nextDraft: CharacterIdleActions = { ...normalized };
    if (trimmed === '') {
      delete nextDraft[slotKey];
    } else {
      nextDraft[slotKey] = trimmed;
    }
    onChange(normalizeIdleActionsForEmit(nextDraft));
  };

  const summaryBits = IDLE_ACTION_SLOTS.map((slot) => normalized[slot.key]).filter(
    (v): v is string => Boolean(v),
  );

  return (
    <div
      className={`idle-actions-subblock${hasAnyAiUpdate ? ' is-ai-updated' : ''}`}
      data-card-form-idle-actions
      data-ai-updated-field={hasAnyAiUpdate ? 'appearance.idleActions' : undefined}
    >
      <div className="idle-actions-header-row">
        <button
          type="button"
          className={`idle-actions-toggle${expanded ? ' is-open' : ''}`}
          aria-expanded={expanded}
          aria-controls={expanded ? bodyId : undefined}
          data-idle-actions-toggle
          onClick={() => setExpanded((prev) => !prev)}
        >
          <FluentIcon name="chevronRight" className="idle-actions-chevron" />
          <FluentIcon name="eye" width={14} height={14} className="idle-actions-title-icon" />
          <span className="idle-actions-title">
            {t('settingLocksTimeline.characterCraft.idleActionsTitle')}
          </span>
          {hasAnyData && (
            <Badge size="small" appearance="outline" color="subtle" data-idle-actions-count>
              {t('settingLocksTimeline.characterCraft.idleActionsCount', { count: filledCount })}
            </Badge>
          )}
          {hasAnyAiUpdate && (
            <span className="card-form-ai-field-tag">
              {t('settingLocksTimeline.aiSupplement.fieldUpdatedTag')}
            </span>
          )}
          {!expanded && summaryBits.length > 0 && (
            <span className="idle-actions-header-summary" data-idle-actions-summary>
              {summaryBits.join(' · ')}
            </span>
          )}
        </button>
      </div>

      {!expanded && !hasAnyData && (
        <div className="idle-actions-empty-strip" data-idle-actions-empty>
          <p className="idle-actions-empty-hint">
            {t('settingLocksTimeline.characterCraft.idleActionsEmptyHint')}
          </p>
          {!readOnly && (
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="add" />}
              data-idle-actions-init
              onClick={() => setExpanded(true)}
            >
              {t('settingLocksTimeline.characterCraft.idleActionsAddCta')}
            </Button>
          )}
        </div>
      )}

      <CollapseMotion visible={expanded}>
        <div id={bodyId} className="card-form-collapse-motion">
          <div className="idle-actions-surface" data-idle-actions-body>
            <div className="idle-actions-grid">
              {IDLE_ACTION_SLOTS.map((slot) => {
                const label = labelFor('character', slot.path, t);
                const slotAiUpdated = Boolean(isPathAiUpdated?.(slot.path));
                return (
                  <div
                    key={slot.key}
                    className={`idle-actions-slot ${slot.toneClass}${slotAiUpdated ? ' is-ai-updated' : ''}`}
                    data-idle-action-slot={slot.key}
                    data-ai-updated-field={slotAiUpdated ? slot.path : undefined}
                  >
                    <div className="idle-actions-slot-head">
                      <span className="idle-actions-slot-label">
                        <FluentIcon
                          name={slot.icon}
                          width={13}
                          height={13}
                          className="idle-actions-slot-icon"
                        />
                        <span>{label}</span>
                      </span>
                      {slotAiUpdated && (
                        <span className="card-form-ai-field-tag">
                          {t('settingLocksTimeline.aiSupplement.fieldUpdatedTag')}
                        </span>
                      )}
                    </div>
                    <FormTextControl
                      multiline
                      rows={2}
                      label={label}
                      placeholder={t(slot.placeholderKey)}
                      value={normalized[slot.key]}
                      disabled={readOnly}
                      className="idle-actions-textarea"
                      onCommit={(raw) => commitSlot(slot.key, raw)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </CollapseMotion>
    </div>
  );
}
