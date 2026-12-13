import type { Dispatch, SetStateAction } from 'react';
import type { TavernRegexScript } from '@closure/shared-contracts';
import {
  Button,
  Checkbox,
  Field,
  Input,
  Select,
  Switch,
  Textarea,
} from '../../shared/components/fluent';
import { FieldError } from '../../shared/components/feedback';
import { AppDrawer } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import {
  TAVERN_MODAL_IDS,
  TAVERN_REGEX_PLACEMENTS,
  TAVERN_SUBSTITUTE_REGEX_MODES,
  type TavernSubstituteRegexMode,
} from './tavernCompatConstants';
import { getTavernRegexPlacementLabel, getTavernSubstituteRegexLabel } from './tavernCompatI18n';
import type { RegexEditTarget } from './tavernRegexHelpers';

export interface TavernRegexEditDrawerProps {
  open: boolean;
  retainedTarget: RegexEditTarget | null;
  activeDraft: TavernRegexScript | null;
  trimText: string;
  formError: string | null;
  drawerReadOnly: boolean;
  saving: boolean;
  onDraftChange: Dispatch<SetStateAction<TavernRegexScript | null>>;
  onTrimTextChange: (value: string) => void;
  onClose: () => void;
  onSave: () => Promise<void> | void;
}

export function TavernRegexEditDrawer({
  open,
  retainedTarget,
  activeDraft,
  trimText,
  formError,
  drawerReadOnly,
  saving,
  onDraftChange,
  onTrimTextChange,
  onClose,
  onSave,
}: TavernRegexEditDrawerProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  return (
    <AppDrawer
      modalId={TAVERN_MODAL_IDS.regexEditDrawer}
      open={open}
      onClose={onClose}
      title={
        retainedTarget?.isNew
          ? t('tavernCompat.regex.drawerCreateTitle')
          : t('tavernCompat.regex.drawerEditTitle')
      }
      iconName="code"
      side="right"
      size="lg"
      priority="dialog"
      data-testid="tavern-regex-edit-drawer"
      footer={
        <>
          <Button appearance="secondary" onClick={onClose}>
            {t('tavernCompat.presets.cancel')}
          </Button>
          {!drawerReadOnly ? (
            <Button appearance="primary" disabled={saving} onClick={() => void onSave()}>
              {t('tavernCompat.regex.saveRegex')}
            </Button>
          ) : null}
        </>
      }
    >
      {activeDraft ? (
        <div className="tavern-drawer-form">
          <FieldError>{formError}</FieldError>
          <Field label={t('tavernCompat.regex.fieldScriptName')}>
            <Input
              value={activeDraft.scriptName}
              disabled={drawerReadOnly}
              onChange={(_, d) => onDraftChange((p) => (p ? { ...p, scriptName: d.value } : p))}
            />
          </Field>
          <Field label={t('tavernCompat.regex.fieldFindRegex')} required>
            <Input
              className="closure-mono"
              value={activeDraft.findRegex}
              disabled={drawerReadOnly}
              onChange={(_, d) => onDraftChange((p) => (p ? { ...p, findRegex: d.value } : p))}
            />
          </Field>
          <Field label={t('tavernCompat.regex.fieldReplaceString')}>
            <Textarea
              disableTypingReveal
              rows={3}
              className="tavern-mono-textarea"
              value={activeDraft.replaceString}
              disabled={drawerReadOnly}
              onChange={(_, d) => onDraftChange((p) => (p ? { ...p, replaceString: d.value } : p))}
            />
          </Field>
          <Field label={t('tavernCompat.regex.fieldTrimStrings')}>
            <Textarea
              disableTypingReveal
              rows={2}
              className="tavern-mono-textarea"
              value={trimText}
              disabled={drawerReadOnly}
              onChange={(_, d) => onTrimTextChange(d.value)}
            />
          </Field>
          <Field label={t('tavernCompat.regex.fieldPlacement')}>
            <div className="closure-row--wrap">
              {TAVERN_REGEX_PLACEMENTS.map((p) => (
                <Checkbox
                  key={p}
                  label={getTavernRegexPlacementLabel(t, p)}
                  checked={activeDraft.placement.includes(p)}
                  disabled={drawerReadOnly}
                  onChange={(_, d) =>
                    onDraftChange((prev) =>
                      !prev
                        ? prev
                        : {
                            ...prev,
                            placement: d.checked
                              ? [...new Set([...prev.placement, p])]
                              : prev.placement.filter((x) => x !== p),
                          },
                    )
                  }
                />
              ))}
            </div>
          </Field>
          <Field label={t('tavernCompat.regex.fieldSubstituteRegex')}>
            <Select
              size="small"
              value={String(activeDraft.substituteRegex ?? 0)}
              disabled={drawerReadOnly}
              onChange={(_, d) =>
                onDraftChange((p) =>
                  p ? { ...p, substituteRegex: Number(d.value) as TavernSubstituteRegexMode } : p,
                )
              }
            >
              {TAVERN_SUBSTITUTE_REGEX_MODES.map((m) => (
                <option key={m} value={String(m)}>
                  {getTavernSubstituteRegexLabel(t, m)}
                </option>
              ))}
            </Select>
          </Field>
          <div className="closure-stack--tight">
            <Switch
              label={t('tavernCompat.regex.fieldMarkdownOnly')}
              checked={activeDraft.markdownOnly}
              disabled={drawerReadOnly}
              onChange={(_, d) => onDraftChange((p) => (p ? { ...p, markdownOnly: d.checked } : p))}
            />
            <Switch
              label={t('tavernCompat.regex.fieldPromptOnly')}
              checked={activeDraft.promptOnly}
              disabled={drawerReadOnly}
              onChange={(_, d) => onDraftChange((p) => (p ? { ...p, promptOnly: d.checked } : p))}
            />
            <Switch
              label={t('tavernCompat.regex.fieldRunOnEdit')}
              checked={activeDraft.runOnEdit}
              disabled={drawerReadOnly}
              onChange={(_, d) => onDraftChange((p) => (p ? { ...p, runOnEdit: d.checked } : p))}
            />
          </div>
        </div>
      ) : null}
    </AppDrawer>
  );
}
