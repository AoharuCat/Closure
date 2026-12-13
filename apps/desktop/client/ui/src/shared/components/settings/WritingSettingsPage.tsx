import { useState } from 'react';
import {
  SaveRegular,
  TargetArrowRegular,
  TextGrammarCheckmarkRegular,
  TextIndentIncreaseLtrRegular,
  TextWordCountRegular,
  TimerRegular,
} from '@fluentui/react-icons';
import { Input, Switch, ToggleButton } from '../fluent';
import { SettingsCard, SettingsGroup, SettingsPageHeader } from './SettingsCard';

type Props = {
  t: (key: string) => string;
  paragraphIndent: boolean;
  setParagraphIndent: (value: boolean) => void;
  showWordCount: boolean;
  setShowWordCount: (value: boolean) => void;
  autoSaveEnabled: boolean;
  setAutoSaveEnabled: (value: boolean) => void;
  persistPreferences: () => void;
  autoSaveInterval: number;
  setAutoSaveInterval: (value: number) => void;
  spellCheck: boolean;
  setSpellCheck: (value: boolean) => void;
  wordCountGoal: number;
  setWordCountGoal: (value: number) => void;
};

const INTERVAL_OPTIONS: { value: number; key: string }[] = [
  { value: 1000, key: 'settings.interval1s' },
  { value: 1500, key: 'settings.interval1_5s' },
  { value: 3000, key: 'settings.interval3s' },
  { value: 5000, key: 'settings.interval5s' },
  { value: 10000, key: 'settings.interval10s' },
];

export function WritingSettingsPage({
  t,
  paragraphIndent,
  setParagraphIndent,
  showWordCount,
  setShowWordCount,
  autoSaveEnabled,
  setAutoSaveEnabled,
  persistPreferences,
  autoSaveInterval,
  setAutoSaveInterval,
  spellCheck,
  setSpellCheck,
  wordCountGoal,
  setWordCountGoal,
}: Props) {
  // Transient input ("-"/"1e"/empty) is invalid for Number(); committing it
  // rendered "NaN" and empty snapped to 0, blocking clearing to retype. Keep a
  // local draft, commit only parseable values, drop the draft on blur.
  const [goalDraft, setGoalDraft] = useState<string | null>(null);
  const handleAutoSaveToggle = (value: boolean) => {
    // autoSaveEnabled lives in autoSaveSlice; persist the snapshot explicitly.
    setAutoSaveEnabled(value);
    persistPreferences();
  };

  return (
    <div className="settings-page">
      <SettingsPageHeader title={t('settings.editorPreferences')} />

      <SettingsGroup title={t('settings.autoSave')}>
        <SettingsCard
          icon={<SaveRegular />}
          header={t('settings.autoSaveEnabled')}
          description={t('settings.autoSaveEnabledHint')}
          action={
            <Switch
              checked={autoSaveEnabled}
              aria-label={t('settings.autoSaveEnabled')}
              onChange={(_, data) => handleAutoSaveToggle(data.checked)}
            />
          }
        />
        <SettingsCard
          icon={<TimerRegular />}
          header={t('settings.autoSaveInterval')}
          layout="stacked"
          description={t('settings.autoSaveIntervalHint')}
          disabled={!autoSaveEnabled}
          action={
            <div
              className="form-field-options"
              role="group"
              aria-label={t('settings.autoSaveInterval')}
            >
              {INTERVAL_OPTIONS.map((opt) => (
                <ToggleButton
                  key={opt.value}
                  checked={autoSaveInterval === opt.value}
                  disabled={!autoSaveEnabled}
                  onClick={() => setAutoSaveInterval(opt.value)}
                >
                  {t(opt.key)}
                </ToggleButton>
              ))}
            </div>
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('settings.editor')}>
        <SettingsCard
          icon={<TextIndentIncreaseLtrRegular />}
          header={t('settings.paragraphIndent')}
          description={t('settings.paragraphIndentHint')}
          action={
            <Switch
              checked={paragraphIndent}
              aria-label={t('settings.paragraphIndent')}
              onChange={(_, data) => setParagraphIndent(data.checked)}
            />
          }
        />
        <SettingsCard
          icon={<TextWordCountRegular />}
          header={t('settings.showWordCount')}
          description={t('settings.showWordCountHint')}
          action={
            <Switch
              checked={showWordCount}
              aria-label={t('settings.showWordCount')}
              onChange={(_, data) => setShowWordCount(data.checked)}
            />
          }
        />
        <SettingsCard
          icon={<TextGrammarCheckmarkRegular />}
          header={t('settings.spellCheck')}
          description={t('settings.spellCheckHint')}
          action={
            <Switch
              checked={spellCheck}
              aria-label={t('settings.spellCheck')}
              onChange={(_, data) => setSpellCheck(data.checked)}
            />
          }
        />
        <SettingsCard
          icon={<TargetArrowRegular />}
          header={t('settings.wordCountGoal')}
          description={t('settings.wordCountGoalHint')}
          action={
            <Input
              type="number"
              min={0}
              aria-label={t('settings.wordCountGoal')}
              value={goalDraft ?? String(wordCountGoal)}
              onChange={(_, data) => {
                setGoalDraft(data.value);
                const parsed = Number(data.value);
                if (data.value.trim() !== '' && Number.isFinite(parsed)) {
                  setWordCountGoal(Math.max(0, parsed));
                }
              }}
              onBlur={() => setGoalDraft(null)}
              className="form-field-input form-field-input-narrow"
            />
          }
        />
      </SettingsGroup>
    </div>
  );
}
