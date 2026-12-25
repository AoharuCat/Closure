import { useEffect, useRef, useState } from 'react';
import {
  GOOGLE_SAFETY_CATEGORIES,
  googleSafetyThresholdSchema,
  studioNativeQualificationSchema,
  resolveModelInfo,
  googleCredentialSelectionSchema,
  type GoogleConnection,
  type RequestTimeoutPolicy,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { RequestTimeoutField } from './RequestTimeoutField';
import { emptyModelDefaults, emptyModelPricing, type KeyDraft } from './utils';
import { selectGoogleCredential } from '../../shared/api/google';
import { resolveSecretVaultErrorMessage } from '../../shared/utils/secretVaultError';
import { FieldError, InlineNotice } from '../../shared/components/feedback';

type Props = {
  draft: KeyDraft;
  onChange: (change: Partial<KeyDraft>) => void;
  requestTimeoutPolicy?: RequestTimeoutPolicy;
  t: (key: string, vars?: Record<string, string | number>) => string;
};
export function GoogleConnectionSection({ draft, onChange, requestTimeoutPolicy, t }: Props) {
  const [error, setError] = useState('');
  const [modelId, setModelId] = useState('');
  const [importing, setImporting] = useState(false);
  const currentDraft = useRef(draft);
  currentDraft.current = draft;
  const mounted = useRef(false);
  const importAttempt = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const channel =
    draft.protocol === 'google-vertex'
      ? 'vertex'
      : draft.protocol === 'google-studio'
        ? 'studio-web'
        : 'gemini-developer';
  const google: GoogleConnection =
    draft.google?.channel === channel
      ? draft.google
      : channel === 'vertex'
        ? { channel, identity: '', project: '', location: 'global', credentialRef: '' }
        : { channel, identity: '' };
  const update = (value: Partial<GoogleConnection>) =>
    onChange({ google: { ...google, ...value } as GoogleConnection });
  const field = (label: string, value: string, change: (value: string) => void) => (
    <SettingsCard
      icon={<FluentIcon name="edit" />}
      header={t(label)}
      layout="stacked"
      action={
        <Input
          aria-label={t(label)}
          className="provider-field provider-field--wide"
          value={value}
          onChange={(event) => change(event.target.value)}
        />
      }
    />
  );
  const importCredential = async () => {
    const attempt = ++importAttempt.current;
    const current = () =>
      mounted.current && importAttempt.current === attempt && currentDraft.current === draft;
    try {
      setError('');
      setImporting(true);
      if (google.channel !== 'vertex') return;
      const selected = await selectGoogleCredential({
        identity: google.identity,
        project: google.project,
        location: google.location,
      });
      if (selected && current())
        onChange({
          apiKey: '',
          google: {
            channel: 'vertex',
            credentialRef: selected.credentialRef,
            identity: selected.identity,
            project: selected.project,
            location: selected.location,
            safety: google.safety,
          },
        });
    } catch (err) {
      if (current())
        setError(
          resolveSecretVaultErrorMessage(err, t) ?? t('settings.googleCredentialImportFailed'),
        );
    } finally {
      if (mounted.current && importAttempt.current === attempt) setImporting(false);
    }
  };
  return (
    <>
      <InlineNotice intent="neutral" compact animated={false} role="status">
        {t(
          channel === 'vertex'
            ? 'settings.googleVertexNote'
            : channel === 'studio-web'
              ? 'settings.googleStudioNote'
              : 'settings.googleDeveloperNote',
        )}
      </InlineNotice>
      {field('settings.googleIdentity', google.identity, (identity) => update({ identity }))}
      {google.channel === 'vertex' ? (
        <>
          {field('settings.googleProject', google.project, (project) => update({ project }))}
          {field('settings.googleLocation', google.location, (location) => update({ location }))}
          <SettingsCard
            icon={<FluentIcon name="key" />}
            header={t('settings.googleCredential')}
            action={
              <Button
                disabled={
                  importing ||
                  !googleCredentialSelectionSchema.safeParse({
                    identity: google.identity,
                    project: google.project,
                    location: google.location,
                  }).success
                }
                onClick={() => void importCredential()}
              >
                {t('settings.googleImportCredential')}
              </Button>
            }
          >
            <p>{google.credentialRef || t('settings.googleCredentialMissing')}</p>
          </SettingsCard>
        </>
      ) : (
        <>
          {google.channel === 'studio-web'
            ? field('settings.baseUrl', draft.baseUrl, (baseUrl) => onChange({ baseUrl }))
            : null}
          <SettingsCard
            icon={<FluentIcon name="key" />}
            header={t(
              google.channel === 'studio-web' ? 'settings.googleProxyKey' : 'settings.apiKey',
            )}
            action={
              <Input
                aria-label={t('settings.apiKey')}
                type="password"
                value={draft.apiKey}
                onChange={(event) => onChange({ apiKey: event.target.value })}
              />
            }
          />
        </>
      )}
      <SettingsCard icon={<FluentIcon name="settings" />} header={t('settings.googleSafety')}>
        <p>{t('settings.googleSafetyNote')}</p>
        <Select
          aria-label={t('settings.googleSafety')}
          value={google.safety ? 'explicit' : 'default'}
          onChange={(event) =>
            update({
              safety:
                event.target.value === 'default'
                  ? undefined
                  : {
                      HARM_CATEGORY_HARASSMENT: 'BLOCK_MEDIUM_AND_ABOVE',
                      HARM_CATEGORY_HATE_SPEECH: 'BLOCK_MEDIUM_AND_ABOVE',
                      HARM_CATEGORY_SEXUALLY_EXPLICIT: 'BLOCK_MEDIUM_AND_ABOVE',
                      HARM_CATEGORY_DANGEROUS_CONTENT: 'BLOCK_MEDIUM_AND_ABOVE',
                    },
            })
          }
        >
          <option value="default">{t('settings.googleSafetyDefault')}</option>
          <option value="explicit">{t('settings.googleSafetyExplicit')}</option>
        </Select>
        {google.safety
          ? GOOGLE_SAFETY_CATEGORIES.map((category) => (
              <label key={category}>
                {t(`settings.googleCategory.${category}`)}
                <Select
                  aria-label={t(`settings.googleCategory.${category}`)}
                  value={google.safety![category]}
                  onChange={(event) =>
                    update({
                      safety: {
                        ...google.safety!,
                        [category]: googleSafetyThresholdSchema.parse(event.target.value),
                      },
                    })
                  }
                >
                  {googleSafetyThresholdSchema.options.map((threshold) => (
                    <option key={threshold} value={threshold}>
                      {threshold}
                    </option>
                  ))}
                </Select>
              </label>
            ))
          : null}
      </SettingsCard>
      {google.channel === 'studio-web' ? (
        <SettingsCard
          icon={<FluentIcon name="info" />}
          header={t('settings.googleStudioQualification')}
          layout="stacked"
        >
          <p>{t('settings.googleStudioQualificationNote')}</p>
          <textarea
            aria-label={t('settings.googleStudioQualification')}
            value={
              draft.googleQualification ??
              (google.qualification ? JSON.stringify(google.qualification, null, 2) : '')
            }
            onChange={(event) => {
              const text = event.target.value;
              let qualification: typeof google.qualification;
              try {
                qualification = text.trim()
                  ? studioNativeQualificationSchema.parse(JSON.parse(text))
                  : undefined;
                setError('');
              } catch {
                setError(t('settings.googleStudioQualificationInvalid'));
              }
              onChange({ googleQualification: text, google: { ...google, qualification } });
            }}
          />
        </SettingsCard>
      ) : null}
      {error ? <FieldError role="alert">{error}</FieldError> : null}
      <RequestTimeoutField
        draft={draft}
        onChange={onChange}
        requestTimeoutPolicy={requestTimeoutPolicy}
        t={t}
        showIcon
      />
      <SettingsCard
        icon={<FluentIcon name="edit" />}
        header={t('settings.googleAddModel')}
        action={
          <>
            <Input
              aria-label={t('settings.googleModelId')}
              value={modelId}
              onChange={(event) => setModelId(event.target.value)}
            />
            <Button
              disabled={
                !modelId.trim() || draft.models.some((model) => model.id === modelId.trim())
              }
              onClick={() => {
                const id = modelId.trim();
                const info = resolveModelInfo(id);
                onChange({
                  models: [
                    ...draft.models,
                    {
                      id,
                      alias: info.alias,
                      capability: info.capability,
                      enabled: true,
                      defaults: emptyModelDefaults(),
                      extraBody: '',
                      pricing: emptyModelPricing(),
                    },
                  ],
                });
                setModelId('');
              }}
            >
              {t('settings.googleAddModel')}
            </Button>
          </>
        }
      />
    </>
  );
}
