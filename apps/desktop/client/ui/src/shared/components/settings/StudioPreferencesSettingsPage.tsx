import { useId, useMemo, useState } from 'react';
import { Button, FluentIcon, Input, MessageBar, MessageBarBody, Select, Switch } from '../fluent';
import { useAppStore } from '../../store/appStore';
import {
  readTypedStorage,
  STORAGE_KEYS,
  writeTypedJsonStorage,
  writeTypedStorage,
} from '../../store/storage';
import { MODEL_CAPS, MODEL_ORDER } from '@closure/novelai-core/params';
import { SettingsCard, SettingsGroup, SettingsPageHeader } from './SettingsCard';

const PREFERENCES_STORAGE_KEY = STORAGE_KEYS.studioPreferences;
const DEPRECATED_NOVELAI_MODEL_IDS = new Set(['nai-diffusion-3', 'nai-diffusion-furry-3']);

export type StudioPreferencesState = {
  blankModel: string;
  continuous: boolean;
  agentMode: 'confirm' | 'direct';
  limitEnabled: boolean;
  dailyLimit: string;
  dailyImageLimit: string;
  aiModelRef: string;
};

const DEFAULT_PREFERENCES: StudioPreferencesState = {
  blankModel: 'nai-diffusion-5-full',
  continuous: false,
  agentMode: 'confirm',
  limitEnabled: true,
  dailyLimit: '200',
  dailyImageLimit: '20',
  aiModelRef: 'auto',
};

function readPreferences(): StudioPreferencesState {
  try {
    const raw = readTypedStorage(PREFERENCES_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFERENCES;
    const merged = {
      ...DEFAULT_PREFERENCES,
      ...(JSON.parse(raw) as Partial<StudioPreferencesState>),
    };
    if (DEPRECATED_NOVELAI_MODEL_IDS.has(merged.blankModel)) {
      merged.blankModel = DEFAULT_PREFERENCES.blankModel;
    }
    return merged;
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

async function sendStudioGlobalCommand(name: string, input: unknown = {}): Promise<void> {
  try {
    const api = (
      window as unknown as {
        closureDesktop?: {
          imageStudio?: {
            request?: (req: unknown) => Promise<unknown>;
          };
        };
      }
    ).closureDesktop?.imageStudio;
    if (typeof api?.request === 'function') {
      await api.request({ action: 'global-command', name, input });
    }
  } catch {
    // Ignore when main host is not attached
  }
}

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
};

export function StudioPreferencesSettingsPage({ t }: Props) {
  const modelConfig = useAppStore((s) => s.modelConfig);
  const [prefs, setPrefs] = useState<StudioPreferencesState>(readPreferences);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const blankModelId = useId();
  const continuousId = useId();
  const agentModeId = useId();
  const limitEnabledId = useId();
  const dailyLimitId = useId();
  const dailyImageLimitId = useId();
  const aiModelRefId = useId();

  const enabledTextModels = useMemo(() => {
    const list: Array<{ value: string; label: string }> = [];
    for (const key of modelConfig.keys) {
      for (const model of key.models) {
        if (model.enabled && model.capability === 'text') {
          list.push({
            value: `${key.id}::${model.id}`,
            label: `${key.name} · ${model.alias?.trim() || model.id}`,
          });
        }
      }
    }
    return list;
  }, [modelConfig.keys]);

  const updatePrefs = (patch: Partial<StudioPreferencesState>) => {
    setSavedNotice(null);
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      writeTypedJsonStorage(PREFERENCES_STORAGE_KEY, next);
      if (patch.blankModel) {
        writeTypedStorage(STORAGE_KEYS.studioBlankModel, patch.blankModel);
      }
      return next;
    });
  };

  const handleSaveAll = async () => {
    writeTypedJsonStorage(PREFERENCES_STORAGE_KEY, prefs);
    writeTypedStorage(STORAGE_KEYS.studioBlankModel, prefs.blankModel);
    await sendStudioGlobalCommand('settings.preferences.save', {
      blankModel: prefs.blankModel,
      continuous: prefs.continuous,
      agentMode: prefs.agentMode,
      limitEnabled: prefs.limitEnabled,
      dailyLimit: Number(prefs.dailyLimit) || 200,
      dailyImageLimit: Number(prefs.dailyImageLimit) || 20,
      aiModelRef: prefs.aiModelRef,
    });
    setSavedNotice(t('settings.studioPreferencesSavedNotice'));
  };

  return (
    <div className="settings-page">
      <SettingsPageHeader
        title={t('settings.studioPreferences')}
        description={t('settings.studioPreferencesSubtitle')}
        actions={
          <Button type="button" appearance="primary" onClick={() => void handleSaveAll()}>
            {t('settings.applyChanges')}
          </Button>
        }
      />

      {savedNotice ? (
        <MessageBar intent="success" role="status">
          <MessageBarBody>{savedNotice}</MessageBarBody>
        </MessageBar>
      ) : null}

      <SettingsGroup
        title={t('settings.studioDefaultParamsGroup')}
        description={t('settings.studioDefaultParamsGroupDesc')}
      >
        <SettingsCard
          icon={<FluentIcon name="sparkle" />}
          header={t('settings.studioBlankModelLabel')}
          description={t('settings.studioBlankModelDesc')}
          labelFor={blankModelId}
          action={
            <Select
              id={blankModelId}
              className="settings-select"
              value={prefs.blankModel}
              onChange={(e) => updatePrefs({ blankModel: e.target.value })}
            >
              <option value="last">{t('settings.studioBlankModelLast')}</option>
              {MODEL_ORDER.map((id) => (
                <option key={id} value={id}>
                  NovelAI Diffusion {MODEL_CAPS[id].name}
                </option>
              ))}
            </Select>
          }
        />

        <SettingsCard
          header={t('settings.studioContinuousLabel')}
          description={t('settings.studioContinuousDesc')}
          labelFor={continuousId}
          action={
            <Switch
              id={continuousId}
              checked={prefs.continuous}
              onChange={(_, data) => updatePrefs({ continuous: data.checked })}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.studioAgentGuardrailsGroup')}
        description={t('settings.studioAgentGuardrailsGroupDesc')}
      >
        <SettingsCard
          icon={<FluentIcon name="bot" />}
          header={t('settings.studioAgentModeLabel')}
          description={t('settings.studioAgentModeDesc')}
          labelFor={agentModeId}
          action={
            <Select
              id={agentModeId}
              className="settings-select"
              value={prefs.agentMode}
              onChange={(e) => updatePrefs({ agentMode: e.target.value as 'confirm' | 'direct' })}
            >
              <option value="confirm">{t('settings.studioAgentModeConfirm')}</option>
              <option value="direct">{t('settings.studioAgentModeDirect')}</option>
            </Select>
          }
        />

        <SettingsCard
          header={t('settings.studioLimitEnabledLabel')}
          description={t('settings.studioLimitEnabledDesc')}
          labelFor={limitEnabledId}
          action={
            <Switch
              id={limitEnabledId}
              checked={prefs.limitEnabled}
              onChange={(_, data) => updatePrefs({ limitEnabled: data.checked })}
            />
          }
        />

        {prefs.limitEnabled ? (
          <>
            <SettingsCard
              header={t('settings.studioDailyAnlasLimitLabel')}
              description={t('settings.studioDailyAnlasLimitDesc')}
              labelFor={dailyLimitId}
              action={
                <Input
                  id={dailyLimitId}
                  inputMode="numeric"
                  value={prefs.dailyLimit}
                  placeholder="200"
                  onChange={(_, data) => updatePrefs({ dailyLimit: data.value })}
                />
              }
            />
            <SettingsCard
              header={t('settings.studioDailyImageLimitLabel')}
              description={t('settings.studioDailyImageLimitDesc')}
              labelFor={dailyImageLimitId}
              action={
                <Input
                  id={dailyImageLimitId}
                  inputMode="numeric"
                  value={prefs.dailyImageLimit}
                  placeholder="20"
                  onChange={(_, data) => updatePrefs({ dailyImageLimit: data.value })}
                />
              }
            />
          </>
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.studioAiRoutingGroup')}
        description={t('settings.studioAiRoutingBridgeNotice')}
      >
        <SettingsCard
          icon={<FluentIcon name="chat" />}
          header={t('settings.studioAiModelSelectLabel')}
          description={t('settings.studioAiModelSelectDesc')}
          labelFor={aiModelRefId}
          action={
            <Select
              id={aiModelRefId}
              className="settings-select"
              value={prefs.aiModelRef}
              onChange={(e) => updatePrefs({ aiModelRef: e.target.value })}
            >
              <option value="auto">{t('settings.studioAiModelAuto')}</option>
              {enabledTextModels.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </Select>
          }
        />
      </SettingsGroup>
    </div>
  );
}
