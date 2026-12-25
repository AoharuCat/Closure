import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TavernPresetPromptEntry, TavernPromptRole } from '@closure/shared-contracts';
import { Button, Field, Input, SpinButton, Switch, Textarea } from '../../shared/components/fluent';
import { FieldError, InlineNotice } from '../../shared/components/feedback';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useRetainedItem } from '../../shared/components/detail-pane';
import { AppDrawer, requestConfirm } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import {
  isBuiltinTavernMarker,
  TAVERN_MODAL_IDS,
  TAVERN_PROMPT_ROLES,
} from './tavernCompatConstants';
import { getTavernMarkerMappingLabel } from './tavernCompatI18n';

export interface TavernPromptEditDrawerProps {
  open: boolean;
  entry: TavernPresetPromptEntry | null;
  isNew: boolean;
  existingIdentifiers: readonly string[];
  disabled?: boolean;
  onSave: (entry: TavernPresetPromptEntry, isNew: boolean) => Promise<void> | void;
  onClose: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

interface PromptDraft {
  name: string;
  identifier: string;
  role: TavernPromptRole;
  injection_position: 0 | 1;
  injection_depth: number;
  injection_order: number;
  injection_trigger: string;
  forbid_overrides: boolean;
  marker: boolean;
  content: string;
}

const MACRO_REGEX = /\{\{[^{}]{1,80}\}\}/g;
const EJS_REGEX = /<%[\s\S]*?%>/;
const MAX_MACRO_CHIPS = 16;

function entryToDraft(entry: TavernPresetPromptEntry | null): PromptDraft {
  return {
    name: entry?.name ?? '',
    identifier: entry?.identifier ?? '',
    role: entry?.role ?? 'system',
    injection_position: entry?.injection_position === 1 ? 1 : 0,
    injection_depth: typeof entry?.injection_depth === 'number' ? entry.injection_depth : 4,
    injection_order: typeof entry?.injection_order === 'number' ? entry.injection_order : 100,
    injection_trigger: Array.isArray(entry?.injection_trigger)
      ? entry.injection_trigger.join(', ')
      : '',
    forbid_overrides: Boolean(entry?.forbid_overrides),
    marker: Boolean(entry?.marker),
    content: entry?.content ?? '',
  };
}

function isSameDraft(a: PromptDraft, b: PromptDraft): boolean {
  return (
    a.name === b.name &&
    a.identifier === b.identifier &&
    a.role === b.role &&
    a.injection_position === b.injection_position &&
    a.injection_depth === b.injection_depth &&
    a.injection_order === b.injection_order &&
    a.injection_trigger === b.injection_trigger &&
    a.forbid_overrides === b.forbid_overrides &&
    a.marker === b.marker &&
    a.content === b.content
  );
}

function extractMacros(content: string): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const match of content.matchAll(MACRO_REGEX)) {
    const token = match[0];
    if (!seen.has(token)) {
      seen.add(token);
      list.push(token);
      if (list.length >= MAX_MACRO_CHIPS) break;
    }
  }
  return list;
}

export function TavernPromptEditDrawer({
  open,
  entry,
  isNew,
  existingIdentifiers,
  disabled = false,
  onSave,
  onClose,
  onDirtyChange,
}: TavernPromptEditDrawerProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const { display: retainedEntry } = useRetainedItem<TavernPresetPromptEntry>(open ? entry : null);

  const initialDraft = useMemo(() => entryToDraft(retainedEntry), [retainedEntry]);
  const [draft, setDraft] = useState<PromptDraft>(initialDraft);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(entryToDraft(entry));
      setValidationError(null);
    }
  }, [entry, open]);

  const dirty = useMemo(
    () => open && !isSameDraft(draft, initialDraft),
    [draft, initialDraft, open],
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const isReadOnlyIdentifier = !isNew && (draft.marker || isBuiltinTavernMarker(draft.identifier));
  const macros = useMemo(() => extractMacros(draft.content), [draft.content]);
  const hasEjs = useMemo(() => EJS_REGEX.test(draft.content), [draft.content]);

  const roleOptions = useMemo(
    () =>
      TAVERN_PROMPT_ROLES.map((role) => ({
        value: role,
        label:
          role === 'system'
            ? t('tavernCompat.presets.roleSystem')
            : role === 'user'
              ? t('tavernCompat.presets.roleUser')
              : t('tavernCompat.presets.roleAssistant'),
      })),
    [t],
  );

  const positionOptions = useMemo(
    () => [
      { value: '0' as const, label: t('tavernCompat.presets.positionRelative') },
      { value: '1' as const, label: t('tavernCompat.presets.positionInChat') },
    ],
    [t],
  );

  const handleRequestClose = useCallback(() => {
    if (!dirty || saving) {
      onClose();
      return;
    }
    void requestConfirm({
      title: t('tavernCompat.workbench.unsavedTitle'),
      message: t('tavernCompat.workbench.unsavedDesc'),
      confirmLabel: t('tavernCompat.workbench.unsavedDiscard'),
      cancelLabel: t('tavernCompat.workbench.unsavedKeepEditing'),
      variant: 'warning',
    }).then((confirmed) => {
      if (confirmed) onClose();
    });
  }, [dirty, onClose, saving, t]);

  const handleSave = useCallback(async () => {
    if (disabled || saving) return;
    const trimmedName = draft.name.trim();
    const trimmedId = draft.identifier.trim();
    if (!trimmedName || !trimmedId) {
      setValidationError(t('tavernCompat.presets.fieldRequiredError'));
      return;
    }
    const originalId = retainedEntry?.identifier ?? '';
    const isRenamed = isNew || trimmedId !== originalId;
    if (isRenamed && existingIdentifiers.includes(trimmedId)) {
      setValidationError(t('tavernCompat.presets.duplicateIdentifierError'));
      return;
    }
    setValidationError(null);
    setSaving(true);
    try {
      const triggers = draft.injection_trigger
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      const nextEntry: TavernPresetPromptEntry = {
        ...(retainedEntry ?? {}),
        identifier: trimmedId,
        name: trimmedName,
        role: draft.role,
        content: draft.content,
        marker: draft.marker,
        injection_position: draft.injection_position,
        injection_depth:
          draft.injection_position === 1
            ? draft.injection_depth
            : (retainedEntry?.injection_depth ?? 4),
        injection_order:
          draft.injection_position === 1
            ? draft.injection_order
            : (retainedEntry?.injection_order ?? 100),
        injection_trigger: triggers,
        forbid_overrides: draft.forbid_overrides,
      };
      await onSave(nextEntry, isNew);
      onClose();
    } finally {
      setSaving(false);
    }
  }, [disabled, draft, existingIdentifiers, isNew, onClose, onSave, retainedEntry, saving, t]);

  const drawerTitle = isNew
    ? t('tavernCompat.presets.drawerCreateTitle')
    : t('tavernCompat.presets.drawerEditTitle', { name: draft.name || draft.identifier });

  const markerMappingText = isBuiltinTavernMarker(draft.identifier)
    ? getTavernMarkerMappingLabel(t, draft.identifier)
    : t('tavernCompat.presets.markers.generic');

  return (
    <AppDrawer
      modalId={TAVERN_MODAL_IDS.promptEditDrawer}
      open={open}
      onClose={handleRequestClose}
      title={drawerTitle}
      iconName="edit"
      side="right"
      size="lg"
      priority="dialog"
      data-testid="tavern-prompt-edit-drawer"
      footer={
        <>
          <Button appearance="secondary" onClick={handleRequestClose} disabled={saving}>
            {t('tavernCompat.presets.cancel')}
          </Button>
          <Button
            appearance="primary"
            onClick={() => void handleSave()}
            disabled={disabled || saving}
            data-testid="tavern-prompt-save-btn"
          >
            {t('tavernCompat.presets.saveEntry')}
          </Button>
        </>
      }
    >
      <div className="tavern-drawer-form">
        <FieldError>{validationError}</FieldError>

        <div className="tavern-form-grid-2">
          <Field label={t('tavernCompat.presets.fieldName')} required>
            <Input
              value={draft.name}
              disabled={disabled}
              onChange={(_, data) => setDraft((prev) => ({ ...prev, name: data.value }))}
              data-testid="tavern-prompt-name-input"
            />
          </Field>

          <Field label={t('tavernCompat.presets.fieldIdentifier')} required>
            <Input
              className="closure-mono"
              value={draft.identifier}
              disabled={disabled || isReadOnlyIdentifier}
              onChange={(_, data) => setDraft((prev) => ({ ...prev, identifier: data.value }))}
              data-testid="tavern-prompt-id-input"
            />
          </Field>
        </div>

        <div className="tavern-form-grid-2">
          <Field label={t('tavernCompat.presets.fieldRole')}>
            <SegmentedControl
              variant="compact"
              size="sm"
              options={roleOptions}
              value={draft.role}
              disabled={disabled}
              onChange={(role) => setDraft((prev) => ({ ...prev, role }))}
            />
          </Field>

          <Field label={t('tavernCompat.presets.fieldPosition')}>
            <SegmentedControl
              variant="compact"
              size="sm"
              options={positionOptions}
              value={draft.injection_position === 1 ? '1' : '0'}
              disabled={disabled}
              onChange={(val) =>
                setDraft((prev) => ({ ...prev, injection_position: val === '1' ? 1 : 0 }))
              }
            />
          </Field>
        </div>

        {draft.injection_position === 1 ? (
          <div className="tavern-form-grid-2">
            <Field label={t('tavernCompat.presets.fieldDepth')}>
              <SpinButton
                min={0}
                max={999}
                value={draft.injection_depth}
                disabled={disabled}
                onChange={(_, data) => {
                  const next =
                    typeof data.value === 'number' ? data.value : Number(data.displayValue);
                  if (Number.isFinite(next)) {
                    setDraft((prev) => ({
                      ...prev,
                      injection_depth: Math.max(0, Math.min(999, Math.round(next))),
                    }));
                  }
                }}
              />
            </Field>

            <Field label={t('tavernCompat.presets.fieldOrder')}>
              <SpinButton
                min={-9999}
                max={9999}
                value={draft.injection_order}
                disabled={disabled}
                onChange={(_, data) => {
                  const next =
                    typeof data.value === 'number' ? data.value : Number(data.displayValue);
                  if (Number.isFinite(next)) {
                    setDraft((prev) => ({
                      ...prev,
                      injection_order: Math.max(-9999, Math.min(9999, Math.round(next))),
                    }));
                  }
                }}
              />
            </Field>
          </div>
        ) : null}

        <div className="tavern-form-grid-2">
          <Field
            label={t('tavernCompat.presets.fieldTriggers')}
            hint={t('tavernCompat.presets.fieldTriggersHint')}
          >
            <Input
              value={draft.injection_trigger}
              placeholder="normal, continue, regenerate, swipe, impersonate, quiet"
              disabled={disabled}
              onChange={(_, data) =>
                setDraft((prev) => ({ ...prev, injection_trigger: data.value }))
              }
            />
          </Field>

          <Field
            label={t('tavernCompat.presets.fieldForbidOverrides')}
            hint={t('tavernCompat.presets.fieldForbidOverridesHint')}
          >
            <Switch
              checked={draft.forbid_overrides}
              disabled={disabled}
              onChange={(_, data) =>
                setDraft((prev) => ({ ...prev, forbid_overrides: data.checked }))
              }
            />
          </Field>
        </div>

        {draft.marker ? (
          <div
            className="closure-surface--subtle tavern-marker-preview"
            data-testid="tavern-marker-preview"
          >
            <div className="tavern-marker-preview__title">
              {t('tavernCompat.presets.markerMappingTitle')}
            </div>
            <div className="tavern-marker-preview__desc">
              {t('tavernCompat.presets.markerMappingSubtitle')}
            </div>
            <div className="tavern-marker-preview__desc">{markerMappingText}</div>
          </div>
        ) : null}

        <Field label={t('tavernCompat.presets.fieldContent')}>
          <Textarea
            disableTypingReveal
            resize="vertical"
            rows={14}
            className="tavern-mono-textarea"
            value={draft.content}
            disabled={disabled}
            onChange={(_, data) => setDraft((prev) => ({ ...prev, content: data.value }))}
            data-testid="tavern-prompt-content-input"
          />
        </Field>

        <div className="closure-row--between">
          <span className="closure-muted closure-mono">
            {t('tavernCompat.presets.charsCount', { chars: draft.content.length })}
          </span>
          <span className="closure-muted">
            {macros.length > 0
              ? t('tavernCompat.presets.macrosDetectedLabel', { count: macros.length })
              : t('tavernCompat.presets.macrosNone')}
          </span>
        </div>

        {macros.length > 0 ? (
          <div className="tavern-macro-chips">
            {macros.map((token) => (
              <span key={token} className="closure-chip closure-mono">
                {token}
              </span>
            ))}
          </div>
        ) : null}

        {hasEjs ? (
          <InlineNotice intent="warning" compact animated={false} data-testid="tavern-ejs-notice">
            {t('tavernCompat.presets.ejsNotice')}
          </InlineNotice>
        ) : null}
      </div>
    </AppDrawer>
  );
}
