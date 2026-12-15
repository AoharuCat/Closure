import type {
  DocParserV2Mode,
  MineruResourceProgressPhase,
  MineruResourceState,
  MineruResourceStatus,
} from '@closure/shared-contracts';

export type MineruRuntimeTranslate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export interface UnsupportedPlatformConfig {
  guidanceTestId: string;
  actionsTestId: string;
  titleKey: string;
  bodyKey: string;
  primary: { mode: DocParserV2Mode; testId: string; labelKey: string };
  secondary: { mode: DocParserV2Mode; testId: string; labelKey: string };
}

export function stateFromMineruPhase(
  phase: MineruResourceProgressPhase,
): MineruResourceState | null {
  if (phase === 'runtime' || phase === 'weights') return 'downloading';
  if (phase === 'extracting') return 'extracting';
  if (phase === 'verifying' || phase === 'activating') return 'verifying';
  return null;
}

export function resolveMineruPhaseLabel(
  phase: MineruResourceProgressPhase | null,
  state: MineruResourceState,
  version: string,
  t: MineruRuntimeTranslate,
): string {
  if (phase === 'runtime') return t('researchSettings.mineruPhase_runtime', { version });
  if (phase === 'extracting' || state === 'extracting')
    return t('researchSettings.mineruPhase_extracting');
  if (phase === 'weights') return t('researchSettings.mineruPhase_weights');
  if (phase === 'activating') return t('researchSettings.mineruPhase_activating');
  if (phase === 'verifying' || state === 'verifying')
    return t('researchSettings.mineruPhase_verifying');
  return t('researchSettings.mineruPhase_runtime', { version });
}

export function resolveMineruUnsupportedConfig(platform: string): UnsupportedPlatformConfig {
  if (platform === 'darwin') {
    return {
      guidanceTestId: 'mineru-macos-guidance',
      actionsTestId: 'mineru-macos-local-actions',
      titleKey: 'researchSettings.mineruMacosNoticeTitle',
      bodyKey: 'researchSettings.mineruMacosNoticeBody',
      primary: {
        mode: 'online',
        testId: 'mineru-macos-switch-online-btn',
        labelKey: 'researchSettings.mineruMacosSwitchOnlineBtn',
      },
      secondary: {
        mode: 'self_hosted',
        testId: 'mineru-macos-switch-self-hosted-btn',
        labelKey: 'researchSettings.mineruMacosSwitchSelfHostedBtn',
      },
    };
  }
  if (platform === 'linux') {
    return {
      guidanceTestId: 'mineru-linux-guidance',
      actionsTestId: 'mineru-linux-local-actions',
      titleKey: 'researchSettings.mineruLinuxNoticeTitle',
      bodyKey: 'researchSettings.mineruLinuxNoticeBody',
      primary: {
        mode: 'self_hosted',
        testId: 'mineru-linux-switch-self-hosted-btn',
        labelKey: 'researchSettings.mineruLinuxSwitchSelfHostedBtn',
      },
      secondary: {
        mode: 'online',
        testId: 'mineru-linux-switch-online-btn',
        labelKey: 'researchSettings.mineruMacosSwitchOnlineBtn',
      },
    };
  }
  return {
    guidanceTestId: 'mineru-unsupported-guidance',
    actionsTestId: 'mineru-unsupported-local-actions',
    titleKey: 'researchSettings.mineruUnsupportedTitle',
    bodyKey: 'researchSettings.mineruUnsupportedBody',
    primary: {
      mode: 'online',
      testId: 'mineru-unsupported-switch-online-btn',
      labelKey: 'researchSettings.mineruMacosSwitchOnlineBtn',
    },
    secondary: {
      mode: 'self_hosted',
      testId: 'mineru-unsupported-switch-self-hosted-btn',
      labelKey: 'researchSettings.mineruMacosSwitchSelfHostedBtn',
    },
  };
}

export function resolveMineruBadgeSpec(
  state: MineruResourceState,
  source: MineruResourceStatus['source'] | undefined,
  platform: string,
  t: MineruRuntimeTranslate,
) {
  if (state === 'ready') {
    const key =
      source === 'bundled'
        ? 'researchSettings.mineruState_ready_bundled'
        : source === 'user_installed'
          ? 'researchSettings.mineruState_ready_installed'
          : 'researchSettings.mineruState_ready';
    return { color: 'success' as const, label: t(key) };
  }
  if (state === 'downloading' || state === 'verifying' || state === 'extracting') {
    return { color: 'informative' as const, label: t(`researchSettings.mineruState_${state}`) };
  }
  if (state === 'uncalibrated') {
    return { color: 'warning' as const, label: t('researchSettings.mineruState_uncalibrated') };
  }
  if (state === 'unsupported') {
    return {
      color: 'warning' as const,
      label:
        platform === 'darwin'
          ? t('researchSettings.mineruMacosBadge')
          : t('researchSettings.mineruState_unsupported'),
    };
  }
  if (state === 'error') {
    return { color: 'danger' as const, label: t('researchSettings.mineruState_error') };
  }
  return { color: 'subtle' as const, label: t('researchSettings.mineruState_not_installed') };
}
