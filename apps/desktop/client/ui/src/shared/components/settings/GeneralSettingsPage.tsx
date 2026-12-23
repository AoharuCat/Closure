import { useId } from 'react';
import {
  ArrowSyncCircleRegular,
  DismissSquareRegular,
  GaugeRegular,
  InfoRegular,
  LocalLanguageRegular,
  ShieldRegular,
  WindowRegular,
} from '@fluentui/react-icons';
import {
  CLOSE_BEHAVIOR_DEFAULT,
  SHOW_TRAY_ICON_DEFAULT,
  type CloseBehavior,
} from '@closure/shared-contracts';
import {
  LOCALE_REGISTRY,
  detectSystemLocale,
  getLocaleMeta,
  normalizeLocaleTag,
} from '../../i18n/useI18n';
import type { DefaultWorkbenchModePreference, LocaleSetting } from '../../store/types';
import { Button, Select, Slider, Switch } from '../fluent';
import { SettingsCard, SettingsGroup, SettingsPageHeader } from './SettingsCard';

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  locale: LocaleSetting;
  setLocale: (locale: LocaleSetting) => void;
  autoCheckUpdates: boolean;
  setAutoCheckUpdates: (value: boolean) => void;
  appVersion: string;
  onCheckForUpdate: () => void;
  /** 压缩红线（50–100，默认 95）——thinking adapters task design §3.2。 */
  contextRedlinePercent: number;
  setContextRedlinePercent: (value: number) => void;
  showTrayIcon?: boolean;
  setShowTrayIcon?: (value: boolean) => void;
  closeBehavior?: CloseBehavior;
  setCloseBehavior?: (value: CloseBehavior) => void;
  defaultWorkbenchMode?: DefaultWorkbenchModePreference;
  setDefaultWorkbenchMode?: (value: DefaultWorkbenchModePreference) => void;
};

/** 红线滑杆界（含两端）；setter（slice 内）负责钳制。 */
const REDLINE_MIN = 50;
const REDLINE_MAX = 100;

export function GeneralSettingsPage({
  t,
  locale,
  setLocale,
  autoCheckUpdates,
  setAutoCheckUpdates,
  appVersion,
  onCheckForUpdate,
  contextRedlinePercent,
  setContextRedlinePercent,
  showTrayIcon = SHOW_TRAY_ICON_DEFAULT,
  setShowTrayIcon,
  closeBehavior = CLOSE_BEHAVIOR_DEFAULT,
  setCloseBehavior,
  defaultWorkbenchMode = 'remember',
  setDefaultWorkbenchMode,
}: Props) {
  const languageSelectId = useId();
  const closeBehaviorSelectId = useId();
  const defaultWorkbenchModeSelectId = useId();
  const systemMeta = getLocaleMeta(detectSystemLocale());
  const selectedLocaleValue = locale === 'system' ? 'system' : normalizeLocaleTag(locale);

  return (
    <div className="settings-page">
      <SettingsPageHeader title={t('settings.general')} />

      <SettingsGroup>
        <SettingsCard
          icon={<LocalLanguageRegular />}
          header={t('settings.language')}
          description={t('settings.languageDesc')}
          labelFor={languageSelectId}
          action={
            <Select
              id={languageSelectId}
              className="general-language-select"
              aria-label={t('settings.language')}
              value={selectedLocaleValue}
              onChange={(_, data) => setLocale(data.value as LocaleSetting)}
            >
              <option value="system">
                {t('settings.languageSystemWithDetected', { language: systemMeta.nativeName })}
              </option>
              {LOCALE_REGISTRY.map((entry) => (
                <option key={entry.code} value={entry.code}>
                  {entry.nativeName}
                </option>
              ))}
            </Select>
          }
        />
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.defaultWorkbenchModeGroup')}
        description={t('settings.defaultWorkbenchModeGroupDesc')}
      >
        <SettingsCard
          icon={<ShieldRegular />}
          header={t('settings.defaultWorkbenchMode')}
          description={t('settings.defaultWorkbenchModeDesc')}
          labelFor={defaultWorkbenchModeSelectId}
          action={
            <Select
              id={defaultWorkbenchModeSelectId}
              className="general-language-select"
              aria-label={t('settings.defaultWorkbenchMode')}
              value={defaultWorkbenchMode}
              onChange={(_, data) =>
                setDefaultWorkbenchMode?.(data.value as DefaultWorkbenchModePreference)
              }
            >
              <option value="remember">{t('settings.defaultWorkbenchModeRemember')}</option>
              <option value="execution">{t('settings.defaultWorkbenchModeExecution')}</option>
              <option value="discussion">{t('settings.defaultWorkbenchModeDiscussion')}</option>
            </Select>
          }
        />
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.windowAndTray')}
        description={t('settings.windowAndTrayDesc')}
      >
        <SettingsCard
          icon={<WindowRegular />}
          header={t('settings.showTrayIcon')}
          description={t('settings.showTrayIconDesc')}
          action={
            <Switch
              aria-label={t('settings.showTrayIcon')}
              checked={showTrayIcon}
              onChange={(_, data) => setShowTrayIcon?.(data.checked)}
            />
          }
        />
        <SettingsCard
          icon={<DismissSquareRegular />}
          header={t('settings.closeBehavior')}
          description={
            showTrayIcon ? t('settings.closeBehaviorDesc') : t('settings.closeBehaviorDisabledDesc')
          }
          disabled={!showTrayIcon}
          labelFor={closeBehaviorSelectId}
          action={
            <Select
              id={closeBehaviorSelectId}
              className="general-language-select"
              aria-label={t('settings.closeBehavior')}
              disabled={!showTrayIcon}
              value={closeBehavior}
              onChange={(_, data) => setCloseBehavior?.(data.value as CloseBehavior)}
            >
              <option value="ask">{t('settings.closeBehaviorAsk')}</option>
              <option value="minimize-to-tray">{t('settings.closeBehaviorMinimizeToTray')}</option>
              <option value="quit">{t('settings.closeBehaviorQuit')}</option>
            </Select>
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('settings.updates')} description={t('settings.updatesDesc')}>
        <SettingsCard
          icon={<ArrowSyncCircleRegular />}
          header={t('settings.autoCheckUpdates')}
          action={
            // Constant accessible name — a state-dependent on/off label renames the
            // control with every toggle (a11y anti-pattern; the switch role already
            // conveys state).
            <Switch
              aria-label={t('settings.autoCheckUpdates')}
              checked={autoCheckUpdates}
              onChange={(_, data) => setAutoCheckUpdates(data.checked)}
            />
          }
        />
        <SettingsCard
          icon={<InfoRegular />}
          header={
            <>
              {t('settings.currentVersion')}
              {appVersion && <span className="form-field-version"> v{appVersion}</span>}
            </>
          }
          action={
            <Button appearance="secondary" onClick={onCheckForUpdate}>
              {t('topbar.checkForUpdate')}
            </Button>
          }
        />
      </SettingsGroup>

      {/* thinking adapters task（design §3.2）：对话上下文压缩三触发之「红线」设置。 */}
      <SettingsGroup
        title={t('settings.contextTitle')}
        description={t('settings.contextCompactionDesc')}
      >
        <SettingsCard
          icon={<GaugeRegular />}
          header={t('settings.contextRedline')}
          layout="stacked"
          description={t('settings.contextRedlineHint')}
          action={
            <div className="context-redline-control">
              <Slider
                className="context-redline-control__slider"
                min={REDLINE_MIN}
                max={REDLINE_MAX}
                step={1}
                aria-label={t('settings.contextRedline')}
                aria-valuetext={`${contextRedlinePercent}%`}
                value={contextRedlinePercent}
                onChange={(_, data) => setContextRedlinePercent(data.value)}
              />
              <span className="context-redline-control__value" aria-hidden="true">
                {contextRedlinePercent}%
              </span>
              <div className="context-redline-control__scale" aria-hidden="true">
                <span>{REDLINE_MIN}%</span>
                <span>{(REDLINE_MIN + REDLINE_MAX) / 2}%</span>
                <span>{REDLINE_MAX}%</span>
              </div>
            </div>
          }
        />
      </SettingsGroup>
    </div>
  );
}
