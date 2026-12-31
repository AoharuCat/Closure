import type { KeyboardEvent } from 'react';
import { Button, Input } from '../../shared/components/fluent';
import { AutoGrowTextarea } from '../outline/AutoGrowTextarea';
import {
  COMMITMENT_TYPE_PRESETS,
  getContractEditorIds,
  type ContractKind,
} from './genreContractHelpers';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface GenreContractEditorFormProps {
  kind: ContractKind;
  mode: 'add' | 'edit';
  index?: number;
  typeValue: string;
  contentValue: string;
  onPatch: (patch: Partial<{ type: string; content: string }>) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => void;
  onCancel: () => void;
  onSave: () => void;
  t: Translate;
}

export function GenreContractEditorForm({
  kind,
  mode,
  index,
  typeValue,
  contentValue,
  onPatch,
  onKeyDown,
  onCancel,
  onSave,
  t,
}: GenreContractEditorFormProps) {
  const isAdd = mode === 'add';
  const isRule = kind === 'rule';
  const ids = getContractEditorIds(kind, mode, index);
  const disabled = !contentValue.trim() || (!isRule && !typeValue.trim());
  const submitLabel = isAdd
    ? t(isRule ? 'overview.contractWorldConstitutionAdd' : 'overview.contractCommitmentAdd')
    : t('overview.contractSave');
  const aria = isRule
    ? t(isAdd ? 'overview.contractWorldConstitutionAdd' : 'overview.contractWorldConstitution')
    : t('overview.contractCommitmentContentPlaceholder');
  const placeholder = isRule
    ? isAdd
      ? t('overview.contractWorldConstitutionHint')
      : undefined
    : t('overview.contractCommitmentContentPlaceholder');

  return (
    <div className={isAdd ? 'overview-contract-editor-card' : 'overview-contract-editor-inline'}>
      {!isRule && (
        <>
          <Input
            size="small"
            className="overview-contract-editor__type-input"
            data-testid={ids.typeId}
            aria-label={t('overview.contractCommitmentTypePlaceholder')}
            placeholder={t('overview.contractCommitmentTypePlaceholder')}
            value={typeValue}
            onChange={(_, d) => onPatch({ type: d.value })}
            onKeyDown={onKeyDown}
          />
          <div
            className="overview-contract-presets"
            role="group"
            aria-label={t('overview.contractTypePresetsLabel')}
          >
            <span className="overview-contract-presets__label">
              {t('overview.contractTypePresetsLabel')}
            </span>
            {COMMITMENT_TYPE_PRESETS.map((p) => {
              const label = t(p.labelKey);
              const active = typeValue.trim() === label;
              return (
                <Button
                  key={p.id}
                  size="small"
                  appearance={active ? 'secondary' : 'subtle'}
                  className={`overview-contract-preset-btn${active ? ' is-active' : ''}`}
                  data-testid={`overview-commitment-preset-${p.id}`}
                  onClick={() => onPatch({ type: label })}
                >
                  {label}
                </Button>
              );
            })}
          </div>
        </>
      )}
      <AutoGrowTextarea
        size="small"
        rows={2}
        autoFocus={isRule || !isAdd}
        className="overview-contract-editor__textarea"
        textareaTestId={ids.textId}
        aria-label={aria}
        placeholder={placeholder}
        value={contentValue}
        onChange={(_, d) => onPatch({ content: d.value })}
        onKeyDown={onKeyDown}
      />
      <div className="overview-contract-editor__actions">
        <span className="overview-contract-editor__hint">
          {t('overview.contractEditShortcutHint')}
        </span>
        <div className="overview-contract-editor__btns">
          <Button size="small" appearance="subtle" data-testid={ids.cancelId} onClick={onCancel}>
            {t('overview.contractCancel')}
          </Button>
          <Button
            size="small"
            appearance="primary"
            data-testid={ids.submitId}
            disabled={disabled}
            onClick={onSave}
          >
            {submitLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
