import { useId } from 'react';
import { LOCAL_MODEL_PROTOCOLS } from '@closure/shared-contracts';
import { Switch } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import type { KeyDraft } from './utils';

export function LocalServiceSetting({
  draft,
  onChange,
  t,
}: {
  draft: KeyDraft;
  onChange: (values: Partial<KeyDraft>) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const id = useId();
  if (!LOCAL_MODEL_PROTOCOLS.has(draft.protocol)) return null;
  return (
    <SettingsCard
      header={t('settings.localServiceLabel')}
      labelFor={id}
      description={t('settings.localServiceHint')}
      action={
        <Switch
          id={id}
          checked={draft.localService === true}
          onChange={(_, data) => onChange({ localService: data.checked })}
        />
      }
    />
  );
}
