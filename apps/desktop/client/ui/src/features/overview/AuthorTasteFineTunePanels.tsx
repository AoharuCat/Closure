import { useState, type KeyboardEvent } from 'react';
import {
  RATING_SCOPE_TAGS,
  SUGGESTED_INDULGENCE_KIND_EXAMPLES,
  TABOO_ENFORCEMENTS,
  type AuthorObsessionItem,
  type AuthorTabooEntry,
  type RatingScopeTag,
  type TabooEnforcement,
} from '@closure/shared-contracts';
import { Badge, Button, Field, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface TasteEntityOption {
  id: string;
  name: string;
  type: string;
}

const CUSTOM_KIND_VALUE = '__custom__';
const DEFAULT_CUSTOM_KIND = 'custom_obsession';
const MAX_TARGET_ENTITIES = 32;
const MAX_ANCHOR_KEYWORDS = 32;
const MAX_ANCHOR_KEYWORD_LEN = 40;
const MAX_RELAX_HINTS = 16;
const MAX_RELAX_HINT_LEN = 80;
const MAX_KIND_LEN = 64;

const SUGGESTED_KIND_SET = new Set<string>(SUGGESTED_INDULGENCE_KIND_EXAMPLES);

function splitTokenList(raw: string, maxLen: number): string[] {
  return raw
    .split(/[,，\n]+/)
    .map((part) => part.trim().slice(0, maxLen))
    .filter((part) => part.length > 0);
}

function appendUniqueCapped(
  current: readonly string[] | undefined,
  additions: readonly string[],
  maxItems: number,
): string[] {
  const next = Array.isArray(current) ? [...current] : [];
  for (const val of additions) {
    if (!val || next.includes(val)) continue;
    if (next.length >= maxItems) break;
    next.push(val);
  }
  return next;
}

const panelStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 'var(--space-sm)',
  paddingTop: 'var(--space-sm)',
  marginTop: 'var(--space-xs)',
  borderTop: '1px solid var(--border-subtle)',
};

const chipRowStyle = {
  display: 'flex',
  flexWrap: 'wrap' as const,
  gap: 'var(--space-2xs)',
  alignItems: 'center',
};

const inlineAddRowStyle = {
  display: 'flex',
  gap: 'var(--space-xs)',
  alignItems: 'center',
};

export interface ObsessionFineTunePanelProps {
  item: AuthorObsessionItem;
  entityOptions: readonly TasteEntityOption[];
  entityNameById: ReadonlyMap<string, string>;
  allowAdult: boolean;
  isSandboxShowcase: boolean;
  onPatch: (patch: Partial<AuthorObsessionItem>) => void;
  t: Translate;
}

export function ObsessionFineTunePanel({
  item,
  entityOptions,
  entityNameById,
  allowAdult,
  isSandboxShowcase,
  onPatch,
  t,
}: ObsessionFineTunePanelProps) {
  const [keywordDraft, setKeywordDraft] = useState('');
  const [relaxHintDraft, setRelaxHintDraft] = useState('');
  const isPresetKind = SUGGESTED_KIND_SET.has(item.kind);
  const displayCustomKind = isPresetKind || item.kind === DEFAULT_CUSTOM_KIND ? '' : item.kind;
  const [customMode, setCustomMode] = useState(!isPresetKind);
  const [kindDraft, setKindDraft] = useState(displayCustomKind);

  const boundEntityIds = Array.isArray(item.targetEntityIds) ? item.targetEntityIds : [];
  const availableEntities = entityOptions.filter((opt) => !boundEntityIds.includes(opt.id));
  const anchorKeywords = Array.isArray(item.anchorKeywords) ? item.anchorKeywords : [];
  const relaxHints = Array.isArray(item.staticProbeRelaxHints) ? item.staticProbeRelaxHints : [];

  const handleKindSelect = (value: string) => {
    if (value === CUSTOM_KIND_VALUE) {
      setCustomMode(true);
      setKindDraft(displayCustomKind);
      return;
    }
    setCustomMode(false);
    onPatch({ kind: value });
  };

  const commitCustomKind = () => {
    const trimmed = kindDraft.trim().slice(0, MAX_KIND_LEN);
    if (!trimmed) {
      setKindDraft(displayCustomKind);
      return;
    }
    if (trimmed !== item.kind) onPatch({ kind: trimmed });
  };

  const handleBindEntity = (entityId: string) => {
    if (!entityId) return;
    const next = appendUniqueCapped(boundEntityIds, [entityId], MAX_TARGET_ENTITIES);
    onPatch({ targetEntityIds: next.length > 0 ? next : undefined });
  };

  const handleUnbindEntity = (entityId: string) => {
    const next = boundEntityIds.filter((id) => id !== entityId);
    onPatch({ targetEntityIds: next.length > 0 ? next : undefined });
  };

  const handleAddKeywords = () => {
    const tokens = splitTokenList(keywordDraft, MAX_ANCHOR_KEYWORD_LEN);
    if (tokens.length === 0) return;
    const next = appendUniqueCapped(anchorKeywords, tokens, MAX_ANCHOR_KEYWORDS);
    onPatch({ anchorKeywords: next.length > 0 ? next : undefined });
    setKeywordDraft('');
  };

  const handleRemoveKeyword = (kw: string) => {
    const next = anchorKeywords.filter((k) => k !== kw);
    onPatch({ anchorKeywords: next.length > 0 ? next : undefined });
  };

  const handleAddRelaxHint = () => {
    const trimmed = relaxHintDraft.trim().slice(0, MAX_RELAX_HINT_LEN);
    if (!trimmed) return;
    const next = appendUniqueCapped(relaxHints, [trimmed], MAX_RELAX_HINTS);
    onPatch({ staticProbeRelaxHints: next.length > 0 ? next : undefined });
    setRelaxHintDraft('');
  };

  const handleRemoveRelaxHint = (hint: string) => {
    const next = relaxHints.filter((h) => h !== hint);
    onPatch({ staticProbeRelaxHints: next.length > 0 ? next : undefined });
  };

  const handleTokenKeyDown = (e: KeyboardEvent<HTMLInputElement>, commit: () => void) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault();
      commit();
    }
  };

  return (
    <div style={panelStyle} data-testid={`author-obsession-details-${item.id}`}>
      <Field label={t('overview.philosophy.taste.kindLabel')}>
        <Select
          size="small"
          disabled={isSandboxShowcase}
          data-testid={`author-obsession-kind-select-${item.id}`}
          value={customMode ? CUSTOM_KIND_VALUE : item.kind}
          onChange={(_, d) => handleKindSelect(d.value)}
        >
          {SUGGESTED_INDULGENCE_KIND_EXAMPLES.map((k) => (
            <option key={k} value={k}>
              {t(`overview.philosophy.taste.kind_${k}`)}
            </option>
          ))}
          <option value={CUSTOM_KIND_VALUE}>{t('overview.philosophy.taste.kind_custom')}</option>
        </Select>
        {customMode && (
          <Input
            size="small"
            maxLength={MAX_KIND_LEN}
            disabled={isSandboxShowcase}
            data-testid={`author-obsession-kind-custom-${item.id}`}
            placeholder={t('overview.philosophy.taste.kindCustomPlaceholder')}
            value={kindDraft}
            onChange={(_, d) => setKindDraft(d.value)}
            onBlur={commitCustomKind}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                commitCustomKind();
              }
            }}
          />
        )}
      </Field>

      <Field label={t('overview.philosophy.taste.targetEntitiesLabel')}>
        {boundEntityIds.length > 0 && (
          <div style={chipRowStyle}>
            {boundEntityIds.map((entityId) => {
              const name = entityNameById.get(entityId) ?? entityId;
              return (
                <Badge
                  key={entityId}
                  size="small"
                  appearance="tint"
                  color="informative"
                  data-testid={`author-obsession-entity-chip-${item.id}-${entityId}`}
                >
                  <span>{name}</span>
                  {!isSandboxShowcase && (
                    <Button
                      size="small"
                      appearance="transparent"
                      icon={<FluentIcon name="close" />}
                      aria-label={t('overview.philosophy.taste.removeEntityAria', { name })}
                      data-testid={`author-obsession-entity-remove-${item.id}-${entityId}`}
                      onClick={() => handleUnbindEntity(entityId)}
                    />
                  )}
                </Badge>
              );
            })}
          </div>
        )}
        {!isSandboxShowcase &&
          (availableEntities.length > 0 ? (
            <Select
              size="small"
              data-testid={`author-obsession-entity-select-${item.id}`}
              value=""
              disabled={boundEntityIds.length >= MAX_TARGET_ENTITIES}
              onChange={(_, d) => handleBindEntity(d.value)}
            >
              <option value="">{t('overview.philosophy.taste.targetEntitiesPlaceholder')}</option>
              {availableEntities.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.name}
                </option>
              ))}
            </Select>
          ) : boundEntityIds.length === 0 ? (
            <span className="overview-philosophy__hint">
              {t('overview.philosophy.taste.targetEntitiesEmpty')}
            </span>
          ) : null)}
      </Field>

      <Field label={t('overview.philosophy.taste.anchorKeywordsLabel')}>
        {anchorKeywords.length > 0 && (
          <div style={chipRowStyle}>
            {anchorKeywords.map((kw) => (
              <Badge
                key={kw}
                size="small"
                appearance="outline"
                color="subtle"
                data-testid={`author-obsession-keyword-chip-${item.id}-${kw}`}
              >
                <span>{kw}</span>
                {!isSandboxShowcase && (
                  <Button
                    size="small"
                    appearance="transparent"
                    icon={<FluentIcon name="close" />}
                    aria-label={t('overview.philosophy.taste.removeKeywordAria', { keyword: kw })}
                    onClick={() => handleRemoveKeyword(kw)}
                  />
                )}
              </Badge>
            ))}
          </div>
        )}
        {!isSandboxShowcase && (
          <div style={inlineAddRowStyle}>
            <Input
              size="small"
              maxLength={MAX_ANCHOR_KEYWORD_LEN * 2}
              disabled={anchorKeywords.length >= MAX_ANCHOR_KEYWORDS}
              data-testid={`author-obsession-keyword-input-${item.id}`}
              placeholder={t('overview.philosophy.taste.anchorKeywordsPlaceholder')}
              value={keywordDraft}
              onChange={(_, d) => setKeywordDraft(d.value)}
              onKeyDown={(e) => handleTokenKeyDown(e, handleAddKeywords)}
            />
            <Button
              size="small"
              appearance="secondary"
              disabled={!keywordDraft.trim() || anchorKeywords.length >= MAX_ANCHOR_KEYWORDS}
              data-testid={`author-obsession-keyword-add-${item.id}`}
              onClick={handleAddKeywords}
            >
              {t('overview.philosophy.taste.anchorKeywordsAddBtn')}
            </Button>
          </div>
        )}
      </Field>

      <Field label={t('overview.philosophy.taste.relaxHintsLabel')}>
        {relaxHints.length > 0 && (
          <div style={chipRowStyle}>
            {relaxHints.map((hint) => (
              <Badge
                key={hint}
                size="small"
                appearance="outline"
                color="subtle"
                data-testid={`author-obsession-relax-chip-${item.id}`}
              >
                <span>{hint}</span>
                {!isSandboxShowcase && (
                  <Button
                    size="small"
                    appearance="transparent"
                    icon={<FluentIcon name="close" />}
                    aria-label={t('overview.philosophy.taste.removeRelaxHintAria', { hint })}
                    onClick={() => handleRemoveRelaxHint(hint)}
                  />
                )}
              </Badge>
            ))}
          </div>
        )}
        {!isSandboxShowcase && (
          <div style={inlineAddRowStyle}>
            <Input
              size="small"
              maxLength={MAX_RELAX_HINT_LEN}
              disabled={relaxHints.length >= MAX_RELAX_HINTS}
              data-testid={`author-obsession-relax-input-${item.id}`}
              placeholder={t('overview.philosophy.taste.relaxHintsPlaceholder')}
              value={relaxHintDraft}
              onChange={(_, d) => setRelaxHintDraft(d.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddRelaxHint();
                }
              }}
            />
            <Button
              size="small"
              appearance="secondary"
              disabled={!relaxHintDraft.trim() || relaxHints.length >= MAX_RELAX_HINTS}
              data-testid={`author-obsession-relax-add-${item.id}`}
              onClick={handleAddRelaxHint}
            >
              {t('overview.philosophy.taste.relaxHintsAddBtn')}
            </Button>
          </div>
        )}
      </Field>

      {allowAdult && (
        <Field label={t('overview.philosophy.taste.ratingScopeLabel')}>
          <SegmentedControl
            size="sm"
            aria-label={t('overview.philosophy.taste.ratingScopeLabel')}
            value={item.ratingScope}
            onChange={(val) => onPatch({ ratingScope: val as RatingScopeTag })}
            options={RATING_SCOPE_TAGS.map((scope) => ({
              value: scope,
              disabled: isSandboxShowcase,
              label: t(`overview.philosophy.taste.ratingScope_${scope}`),
              testId: `author-obsession-scope-${item.id}-${scope}`,
            }))}
          />
        </Field>
      )}
    </div>
  );
}

export interface TabooFineTunePanelProps {
  entry: AuthorTabooEntry;
  allowAdult: boolean;
  isSandboxShowcase: boolean;
  onPatch: (patch: Partial<AuthorTabooEntry>) => void;
  t: Translate;
}

export function TabooFineTunePanel({
  entry,
  allowAdult,
  isSandboxShowcase,
  onPatch,
  t,
}: TabooFineTunePanelProps) {
  return (
    <div style={panelStyle} data-testid={`author-taboo-details-${entry.id}`}>
      <Field label={t('overview.philosophy.taste.enforcementLabel')}>
        <Select
          size="small"
          disabled={isSandboxShowcase}
          data-testid={`author-taboo-enforcement-select-${entry.id}`}
          value={entry.enforcement}
          onChange={(_, d) => onPatch({ enforcement: d.value as TabooEnforcement })}
        >
          {TABOO_ENFORCEMENTS.map((mode) => (
            <option key={mode} value={mode}>
              {t(`overview.philosophy.taste.enforcement_${mode}`)}
            </option>
          ))}
        </Select>
      </Field>

      {allowAdult && (
        <Field label={t('overview.philosophy.taste.ratingScopeLabel')}>
          <SegmentedControl
            size="sm"
            aria-label={t('overview.philosophy.taste.ratingScopeLabel')}
            value={entry.ratingScope}
            onChange={(val) => onPatch({ ratingScope: val as RatingScopeTag })}
            options={RATING_SCOPE_TAGS.map((scope) => ({
              value: scope,
              disabled: isSandboxShowcase,
              label: t(`overview.philosophy.taste.ratingScope_${scope}`),
              testId: `author-taboo-scope-${entry.id}-${scope}`,
            }))}
          />
        </Field>
      )}
    </div>
  );
}
