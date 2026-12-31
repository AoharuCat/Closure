import { useMemo } from 'react';
import {
  isAssetCardLocked,
  validateDetailsAgainstCardSchema,
  type AssetCard,
  type CardSchemaSpec,
  type CustomFieldDef,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Link,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Slider,
} from '../../shared/components/fluent';
import { isKnownCardType } from './cardList';
import { typeLabelFor, type Translate } from './fieldSpec';
import { SettingFluentIcon } from './settingIcons';
import {
  FormBooleanControl,
  FormChipsControl,
  FormNumberControl,
  FormTextControl,
} from './formControls';
import { FieldError } from '../../shared/components/feedback';

export interface CandidateCardItem {
  id: string;
  name: string;
  type: string;
  customCategory?: string;
}

export interface CustomSchemaFieldsSectionProps {
  card: AssetCard;
  cardSchema: CardSchemaSpec;
  applicableFields: readonly CustomFieldDef[];
  allCards?: readonly CandidateCardItem[];
  readOnly?: boolean;
  onUpdateDetailField: (key: string, value: unknown) => void;
  onToggleFieldCoreLock?: (fieldKey: string, nextCoreLock: boolean) => void;
  onOpenCard?: (cardId: string) => void;
  onOpenSchemaDrawer?: () => void;
  t: Translate;
}

function matchesTargetCardTypes(
  candidate: CandidateCardItem,
  targetTypes: readonly string[] | undefined,
): boolean {
  if (!targetTypes || targetTypes.length === 0) return true;
  for (const raw of targetTypes) {
    const t = raw.trim();
    if (!t || t === 'all' || t === '*') return true;
    if (t === candidate.type) return true;
    if (
      candidate.customCategory &&
      (t === candidate.customCategory ||
        t === `category:${candidate.customCategory}` ||
        t === `custom:${candidate.customCategory}`)
    ) {
      return true;
    }
  }
  return false;
}

function extractGaugeNumber(raw: unknown, fallbackMin: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const cur = (raw as { current?: unknown }).current;
    if (typeof cur === 'number' && Number.isFinite(cur)) return cur;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMin;
}

function extractRefIds(raw: unknown, multi: boolean): string[] {
  if (Array.isArray(raw)) {
    const ids = raw
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim());
    return multi ? ids : ids.slice(0, 1);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return [raw.trim()];
  }
  return [];
}

export function CustomSchemaFieldsSection({
  card,
  cardSchema,
  applicableFields,
  allCards = [],
  readOnly = false,
  onUpdateDetailField,
  onToggleFieldCoreLock,
  onOpenCard,
  onOpenSchemaDrawer,
  t,
}: CustomSchemaFieldsSectionProps) {
  const isCardLocked = isAssetCardLocked(card);
  const detailsRecord: Record<string, unknown> =
    card.details && typeof card.details === 'object' && !Array.isArray(card.details)
      ? card.details
      : {};

  const cardById = useMemo(() => new Map(allCards.map((c) => [c.id, c])), [allCards]);

  const validationByKey = useMemo(() => {
    const existingForCheck = allCards.map((c) => ({
      id: c.id,
      type: c.type as AssetCard['type'],
      customCategory: c.customCategory,
    }));
    const res = validateDetailsAgainstCardSchema(cardSchema, card, existingForCheck);
    const map = new Map<string, string>();
    for (const issue of res.issues) {
      if (!map.has(issue.key)) map.set(issue.key, issue.message);
    }
    return map;
  }, [cardSchema, card, allCards]);

  const groupedFields = useMemo(() => {
    const defaultGroup = t('settingPage.customFieldsUi.defaultGroup');
    const order: string[] = [];
    const buckets = new Map<string, CustomFieldDef[]>();
    for (const def of applicableFields) {
      const grp = def.groupLabel?.trim() || defaultGroup;
      let list = buckets.get(grp);
      if (!list) {
        list = [];
        buckets.set(grp, list);
        order.push(grp);
      }
      list.push(def);
    }
    return order.map((groupTitle) => ({
      groupTitle,
      fields: buckets.get(groupTitle) ?? [],
    }));
  }, [applicableFields, t]);

  if (applicableFields.length === 0) return null;

  const renderCustomControl = (def: CustomFieldDef) => {
    const rawVal = detailsRecord[def.key];

    switch (def.control) {
      case 'text':
        return (
          <div
            className="card-form-custom-control-wrap"
            data-custom-control="text"
            data-custom-field-key={def.key}
          >
            <FormTextControl
              label={def.label}
              value={rawVal}
              disabled={readOnly}
              onCommit={(raw) => {
                const trimmed = raw.trim();
                onUpdateDetailField(def.key, trimmed ? trimmed : undefined);
              }}
            />
          </div>
        );

      case 'multiline':
        return (
          <div
            className="card-form-custom-control-wrap"
            data-custom-control="multiline"
            data-custom-field-key={def.key}
          >
            <FormTextControl
              multiline
              rows={3}
              label={def.label}
              value={rawVal}
              disabled={readOnly}
              onCommit={(raw) => {
                const trimmed = raw.trim();
                onUpdateDetailField(def.key, trimmed ? trimmed : undefined);
              }}
            />
          </div>
        );

      case 'number':
        return (
          <div
            className="card-form-custom-number-row"
            data-custom-control="number"
            data-custom-field-key={def.key}
          >
            <FormNumberControl
              label={def.label}
              value={rawVal}
              min={def.min}
              max={def.max}
              unit={def.unit?.trim() || undefined}
              disabled={readOnly}
              onCommit={(numVal) => {
                onUpdateDetailField(def.key, numVal);
              }}
            />
          </div>
        );

      case 'select': {
        const options = def.options ?? [];
        const currentStr = typeof rawVal === 'string' ? rawVal : '';
        return (
          <div
            className="card-form-pill-group"
            role="group"
            aria-label={def.label}
            data-custom-control="select"
            data-custom-field-key={def.key}
          >
            {options.map((opt) => {
              const selected = currentStr === opt;
              return (
                <button
                  key={opt}
                  type="button"
                  aria-pressed={selected}
                  disabled={readOnly}
                  className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                  data-custom-select-option={opt}
                  onClick={() => {
                    onUpdateDetailField(def.key, selected ? undefined : opt);
                  }}
                >
                  {opt}
                </button>
              );
            })}
            {currentStr && !readOnly && (
              <button
                type="button"
                className="card-form-pill-btn"
                data-custom-select-clear={def.key}
                onClick={() => {
                  onUpdateDetailField(def.key, undefined);
                }}
              >
                {t('settingPage.customFieldsUi.selectEmpty')}
              </button>
            )}
          </div>
        );
      }

      case 'chips': {
        const currentChips = Array.isArray(rawVal)
          ? rawVal.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        const chipSuggestions = def.options?.map((o) => ({ value: o, gloss: o }));
        return (
          <div data-custom-control="chips" data-custom-field-key={def.key}>
            <FormChipsControl
              label={def.label}
              value={currentChips}
              suggestions={chipSuggestions}
              disabled={readOnly}
              t={t}
              onAdd={(item) => {
                const trimmed = item.trim();
                if (!trimmed || currentChips.includes(trimmed)) return;
                onUpdateDetailField(def.key, [...currentChips, trimmed]);
              }}
              onRemove={(item) => {
                const next = currentChips.filter((x) => x !== item);
                onUpdateDetailField(def.key, next.length > 0 ? next : undefined);
              }}
            />
          </div>
        );
      }

      case 'boolean':
        return (
          <div data-custom-control="boolean" data-custom-field-key={def.key}>
            <FormBooleanControl
              label={def.label}
              value={rawVal === true}
              disabled={readOnly}
              onCommit={(nextBool) => {
                onUpdateDetailField(def.key, nextBool);
              }}
            />
          </div>
        );

      case 'gauge': {
        const min = def.min ?? 0;
        const max = def.max !== undefined && def.max > min ? def.max : Math.max(min + 100, 100);
        const numericVal = Math.min(max, Math.max(min, extractGaugeNumber(rawVal, min)));
        const hasExplicitVal = rawVal !== undefined && rawVal !== null;
        const span = max - min;
        const pct = span > 0 ? Math.round(((numericVal - min) / span) * 100) : 0;
        const unitText = def.unit?.trim() ? ` ${def.unit.trim()}` : '';

        return (
          <div
            className="card-form-gauge-control"
            data-custom-control="gauge"
            data-custom-field-key={def.key}
          >
            <div className="card-form-gauge-bar-row">
              <div
                className="card-form-gauge-track"
                role="progressbar"
                aria-label={def.label}
                aria-valuemin={min}
                aria-valuemax={max}
                aria-valuenow={numericVal}
              >
                <div className="card-form-gauge-fill" style={{ width: `${pct}%` }} />
              </div>
              <span className="card-form-gauge-readout" data-custom-gauge-readout={def.key}>
                {hasExplicitVal ? `${numericVal} / ${max}${unitText}` : `— / ${max}${unitText}`}
              </span>
            </div>
            <div className="card-form-gauge-inputs">
              <Slider
                size="small"
                className="card-form-gauge-slider"
                min={min}
                max={max}
                step={1}
                value={numericVal}
                aria-label={def.label}
                disabled={readOnly}
                data-custom-gauge-slider={def.key}
                onChange={(_, data) => {
                  if (Number.isFinite(data.value)) {
                    onUpdateDetailField(def.key, data.value);
                  }
                }}
              />
              {hasExplicitVal && !readOnly && (
                <button
                  type="button"
                  className="card-form-pill-btn"
                  data-custom-gauge-clear={def.key}
                  onClick={() => {
                    onUpdateDetailField(def.key, undefined);
                  }}
                >
                  {t('settingPage.customFieldsUi.cardRefClear')}
                </button>
              )}
            </div>
          </div>
        );
      }

      case 'card_ref': {
        const isMulti = def.multiRef === true;
        const selectedIds = extractRefIds(rawVal, isMulti);
        const candidates = allCards.filter(
          (c) => c.id !== card.id && matchesTargetCardTypes(c, def.targetCardTypes),
        );

        const handlePickRef = (refId: string) => {
          if (readOnly) return;
          if (isMulti) {
            if (selectedIds.includes(refId)) {
              const next = selectedIds.filter((x) => x !== refId);
              onUpdateDetailField(def.key, next.length > 0 ? next : undefined);
            } else {
              onUpdateDetailField(def.key, [...selectedIds, refId]);
            }
          } else {
            onUpdateDetailField(def.key, selectedIds[0] === refId ? undefined : refId);
          }
        };

        const handleRemoveRef = (refId: string) => {
          if (readOnly) return;
          if (isMulti) {
            const next = selectedIds.filter((x) => x !== refId);
            onUpdateDetailField(def.key, next.length > 0 ? next : undefined);
          } else {
            onUpdateDetailField(def.key, undefined);
          }
        };

        return (
          <div
            className="card-form-cardref-control"
            data-custom-control="card_ref"
            data-custom-field-key={def.key}
          >
            {selectedIds.length > 0 && (
              <div className="card-form-chips" data-custom-cardref-selected={def.key}>
                {selectedIds.map((refId) => {
                  const target = cardById.get(refId);
                  const displayLabel = target ? target.name : refId;
                  return (
                    <span key={refId} className="card-form-chip" data-custom-cardref-chip={refId}>
                      {target && onOpenCard ? (
                        <Link
                          as="button"
                          title={t('settingPage.customFieldsUi.cardRefJumpTitle', {
                            name: displayLabel,
                          })}
                          data-custom-cardref-jump={refId}
                          onClick={() => onOpenCard(refId)}
                        >
                          {displayLabel}
                        </Link>
                      ) : (
                        <span>{displayLabel}</span>
                      )}
                      {!readOnly && (
                        <button
                          type="button"
                          className="card-form-chip-remove"
                          aria-label={t('settingPage.chipRemoveAria', { item: displayLabel })}
                          data-custom-cardref-remove={refId}
                          onClick={() => handleRemoveRef(refId)}
                        >
                          ×
                        </button>
                      )}
                    </span>
                  );
                })}
              </div>
            )}

            {!readOnly && (
              <div className="card-form-cardref-picker-row">
                {candidates.length === 0 ? (
                  <span className="card-form-custom-hint">
                    {t('settingPage.customFieldsUi.cardRefEmpty')}
                  </span>
                ) : (
                  <Menu>
                    <MenuTrigger disableButtonEnhancement>
                      <Button
                        size="small"
                        appearance="secondary"
                        icon={<FluentIcon name="link" />}
                        data-custom-cardref-trigger={def.key}
                      >
                        {t('settingPage.customFieldsUi.cardRefPlaceholder')}
                      </Button>
                    </MenuTrigger>
                    <MenuPopover>
                      <MenuList aria-label={def.label}>
                        {candidates.map((cand) => {
                          const chosen = selectedIds.includes(cand.id);
                          return (
                            <MenuItem
                              key={cand.id}
                              icon={chosen ? <FluentIcon name="check" /> : undefined}
                              data-custom-cardref-option={cand.id}
                              onClick={() => handlePickRef(cand.id)}
                            >
                              {`${cand.name} (${isKnownCardType(cand.type) ? typeLabelFor(cand.type, t) : cand.type})`}
                            </MenuItem>
                          );
                        })}
                      </MenuList>
                    </MenuPopover>
                  </Menu>
                )}
              </div>
            )}
          </div>
        );
      }
    }
  };

  return (
    <section className="card-form-sect card-form-sect-custom-schema" data-card-form-custom-schema>
      <div className="card-form-custom-head">
        <div className="card-form-custom-title-wrap">
          <span className="card-form-sect-title">
            {t('settingPage.customFieldsUi.sectionTitle')}
          </span>
          <span className="card-form-rel-count">{applicableFields.length}</span>
        </div>
        {!readOnly && onOpenSchemaDrawer && (
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="settings" />}
            data-card-open-schema-drawer
            onClick={onOpenSchemaDrawer}
          >
            {t('settingPage.customCategoryUi.manageBtn')}
          </Button>
        )}
      </div>

      {groupedFields.map((grp) => (
        <div key={grp.groupTitle} className="card-form-custom-schema-group">
          <span className="card-form-custom-group-heading">{grp.groupTitle}</span>
          <div className="card-form-fields">
            {grp.fields.map((def) => {
              const isFullWidth =
                def.control === 'multiline' ||
                def.control === 'chips' ||
                def.control === 'gauge' ||
                def.control === 'card_ref';
              const isCorePolicy = def.lockPolicy === 'core_identity';
              const isFullPolicy = def.lockPolicy === 'full_card';
              const isLockActive = isFullPolicy || (isCorePolicy && isCardLocked);
              const validationError = validationByKey.get(def.key);

              return (
                <div
                  key={def.key}
                  className={`card-form-field${isFullWidth ? ' card-form-field--full' : ''}`}
                  data-custom-schema-field={def.key}
                >
                  <div className="card-form-custom-field-head">
                    <span className="card-form-field-label" title={def.description}>
                      {def.label}
                    </span>
                    <div className="card-form-custom-field-badges">
                      <span
                        className={`card-form-prompt-tier-badge is-${def.promptTier}`}
                        data-custom-field-prompt-tier={def.promptTier}
                      >
                        {t(`settingPage.customFieldsUi.promptTier.${def.promptTier}`)}
                      </span>
                      {def.secretScope === 'author_only' && (
                        <span
                          className="card-form-secret-scope-badge"
                          data-custom-field-secret="author_only"
                        >
                          {t('settingPage.customFieldsUi.secretAuthorOnly')}
                        </span>
                      )}
                      {(isCorePolicy || isFullPolicy || onToggleFieldCoreLock) &&
                        (onToggleFieldCoreLock && !readOnly && !isFullPolicy ? (
                          <button
                            type="button"
                            aria-pressed={isCorePolicy}
                            title={t(
                              isCorePolicy
                                ? isCardLocked
                                  ? 'settingPage.customFieldsUi.lockPolicy.coreActiveHint'
                                  : 'settingPage.customFieldsUi.lockPolicy.coreStandbyHint'
                                : 'settingPage.schemaDrawer.fields.toggleCoreLockTitle',
                            )}
                            className={`card-form-field-lock-pill${isCorePolicy ? ' is-configured' : ''}${isLockActive ? ' is-lock-active' : ''}`}
                            data-custom-field-lock-toggle={def.key}
                            data-custom-field-lock-policy={def.lockPolicy}
                            data-custom-field-lock-active={isLockActive ? 'true' : 'false'}
                            onClick={() => {
                              onToggleFieldCoreLock(def.key, !isCorePolicy);
                            }}
                          >
                            <SettingFluentIcon
                              name={isCorePolicy ? 'lock' : 'lockOpen'}
                              filled={isLockActive}
                              className="card-form-lock-inline-icon"
                            />
                            <span>
                              {t(`settingPage.customFieldsUi.lockPolicy.${def.lockPolicy}`)}
                            </span>
                          </button>
                        ) : isCorePolicy || isFullPolicy ? (
                          <span
                            className={`card-form-field-lock-pill is-configured${isLockActive ? ' is-lock-active' : ''}`}
                            title={t(
                              isFullPolicy
                                ? 'settingPage.customFieldsUi.lockPolicy.fullActiveHint'
                                : isCardLocked
                                  ? 'settingPage.customFieldsUi.lockPolicy.coreActiveHint'
                                  : 'settingPage.customFieldsUi.lockPolicy.coreStandbyHint',
                            )}
                            data-custom-field-lock-policy={def.lockPolicy}
                            data-custom-field-lock-active={isLockActive ? 'true' : 'false'}
                          >
                            <SettingFluentIcon
                              name="lock"
                              filled={isLockActive}
                              className="card-form-lock-inline-icon"
                            />
                            <span>
                              {t(`settingPage.customFieldsUi.lockPolicy.${def.lockPolicy}`)}
                            </span>
                          </span>
                        ) : null)}
                    </div>
                  </div>

                  {renderCustomControl(def)}

                  {validationError && (
                    <FieldError
                      className="card-form-rel-warning"
                      role="alert"
                      data-custom-field-error={def.key}
                    >
                      {validationError}
                    </FieldError>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </section>
  );
}
