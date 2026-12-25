import { useId } from 'react';
import {
  DEFAULT_REQUEST_TIMEOUT_POLICY,
  REQUEST_TIMEOUT_POLICY_DEFAULTS,
  type RequestTimeoutPolicy,
} from '@closure/shared-contracts';
import { FluentIcon, Input } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import type { KeyDraft } from './utils';

type Props = {
  draft: KeyDraft;
  onChange: (values: Partial<KeyDraft>) => void;
  requestTimeoutPolicy?: RequestTimeoutPolicy;
  t: (key: string, vars?: Record<string, string | number>) => string;
  showIcon?: boolean;
};

/**
 * Reusable per-provider timeout override card shared across HTTP, Decision,
 * Google, and ChatGPT provider forms.
 */
export function RequestTimeoutField({
  draft,
  onChange,
  requestTimeoutPolicy = DEFAULT_REQUEST_TIMEOUT_POLICY,
  t,
  showIcon = false,
}: Props) {
  const id = useId();
  const isUnlimited = requestTimeoutPolicy === 'unlimited';
  const defaultSeconds = isUnlimited
    ? undefined
    : Math.round(
        REQUEST_TIMEOUT_POLICY_DEFAULTS[requestTimeoutPolicy].interactiveFirstEventMs / 1000,
      );

  return (
    <SettingsCard
      icon={showIcon ? <FluentIcon name="history" /> : undefined}
      header={t('settings.keyTimeoutSeconds')}
      labelFor={id}
      description={
        isUnlimited
          ? t('settings.keyTimeoutSecondsOverriddenHint')
          : t('settings.keyTimeoutSecondsDesc', { seconds: defaultSeconds! })
      }
      action={
        <Input
          id={id}
          className="provider-field provider-field--narrow"
          inputMode="numeric"
          value={draft.timeoutSeconds}
          placeholder={defaultSeconds !== undefined ? String(defaultSeconds) : undefined}
          disabled={isUnlimited}
          onChange={(e) => onChange({ timeoutSeconds: e.target.value })}
        />
      }
    />
  );
}
