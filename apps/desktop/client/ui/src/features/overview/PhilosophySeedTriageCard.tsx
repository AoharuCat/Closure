import type { MutableRefObject } from 'react';
import { Badge, Button, Field, FluentIcon, Input, Textarea } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import {
  TEXT_FIELD_LIMITS,
  TRIAGE_FIELD_LIMIT,
  TRIAGE_KEYS,
  type DraftFieldKey,
  type EditablePhilosophyTextKey,
  type TriageKey,
} from './creativePhilosophyModel';

export interface PhilosophySeedTriageCardProps {
  seedExpanded: boolean;
  seedTriageFilledCount: number;
  isSandboxShowcase: boolean;
  drafts: Record<DraftFieldKey, string>;
  focusedKeyRef: MutableRefObject<DraftFieldKey | null>;
  onToggleExpanded: () => void;
  onDraftChange: (key: DraftFieldKey, value: string) => void;
  onCommitTextField: (key: EditablePhilosophyTextKey, value: string) => void;
  onCommitTriageField: (key: TriageKey, value: string) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export function PhilosophySeedTriageCard({
  seedExpanded,
  seedTriageFilledCount,
  isSandboxShowcase,
  drafts,
  focusedKeyRef,
  onToggleExpanded,
  onDraftChange,
  onCommitTextField,
  onCommitTriageField,
  t,
}: PhilosophySeedTriageCardProps) {
  return (
    <div className="overview-philosophy__subcard" data-testid="philosophy-seed-triage-card">
      <div className="overview-philosophy__subcard-head">
        <div className="overview-philosophy__subcard-title-wrap">
          <span className="overview-contract-label">
            {t('overview.philosophy.seedTriageTitle')}
          </span>
          {seedTriageFilledCount > 0 && (
            <Badge
              size="small"
              appearance="tint"
              color="informative"
              data-testid="philosophy-seed-triage-badge"
            >
              {t('overview.philosophy.seedTriageFilledBadge', {
                count: seedTriageFilledCount,
              })}
            </Badge>
          )}
        </div>
        <Button
          size="small"
          appearance="subtle"
          data-testid="philosophy-seed-triage-toggle"
          aria-expanded={seedExpanded}
          aria-controls={seedExpanded ? 'overview-philosophy-seed-body' : undefined}
          icon={
            <FluentIcon
              name="chevronDown"
              className={`overview-chevron${seedExpanded ? ' is-open' : ''}`}
            />
          }
          iconPosition="after"
          onClick={onToggleExpanded}
        >
          {seedExpanded ? t('overview.philosophy.collapse') : t('overview.philosophy.expand')}
        </Button>
      </div>
      <SpringCollapse
        open={seedExpanded}
        id="overview-philosophy-seed-body"
        className="overview-collapse-host"
      >
        <div className="overview-philosophy__subcard-body">
          <p className="overview-philosophy__hint">{t('overview.philosophy.seedTriageHint')}</p>
          <Field label={t('overview.philosophy.rawColloquialSeedLabel')}>
            <Textarea
              size="small"
              rows={3}
              maxLength={TEXT_FIELD_LIMITS.rawColloquialSeed}
              disabled={isSandboxShowcase}
              data-testid="philosophy-raw-seed"
              aria-label={t('overview.philosophy.rawColloquialSeedLabel')}
              placeholder={t('overview.philosophy.rawColloquialSeedPlaceholder')}
              value={drafts.rawColloquialSeed}
              onFocus={() => {
                focusedKeyRef.current = 'rawColloquialSeed';
              }}
              onChange={(_, data) => onDraftChange('rawColloquialSeed', data.value)}
              onBlur={() => {
                focusedKeyRef.current = null;
                onCommitTextField('rawColloquialSeed', drafts.rawColloquialSeed);
              }}
            />
          </Field>
          <div className="overview-philosophy__triage-grid">
            {TRIAGE_KEYS.map((triageKey) => {
              const draftKey: DraftFieldKey = `triage_${triageKey}`;
              const cap = `${triageKey[0]!.toUpperCase()}${triageKey.slice(1)}`;
              const labelKey = `overview.philosophy.triage${cap}Label`;
              const placeholderKey = `overview.philosophy.triage${cap}Placeholder`;
              return (
                <Field key={triageKey} label={t(labelKey)}>
                  <Input
                    size="small"
                    maxLength={TRIAGE_FIELD_LIMIT}
                    disabled={isSandboxShowcase}
                    data-testid={`philosophy-triage-${triageKey}`}
                    aria-label={t(labelKey)}
                    placeholder={t(placeholderKey)}
                    value={drafts[draftKey]}
                    onFocus={() => {
                      focusedKeyRef.current = draftKey;
                    }}
                    onChange={(_, data) => onDraftChange(draftKey, data.value)}
                    onBlur={() => {
                      focusedKeyRef.current = null;
                      onCommitTriageField(triageKey, drafts[draftKey]);
                    }}
                  />
                </Field>
              );
            })}
          </div>
        </div>
      </SpringCollapse>
    </div>
  );
}
