import { useState } from 'react';
import {
  isCliProtocol,
  type ModelCapabilityProbeOutcome,
  type ModelCapabilityProbeProfile,
  type ModelProtocol,
  type ProbeModelCapabilitiesErrorCode,
} from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod } from '../../shared/api/callDesktop';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { Badge, Button, FluentIcon, Spinner } from '../../shared/components/fluent';
import { isLocalOnlyProject } from '../../shared/model/localOnlyReadiness';
import { useAppStore } from '../../shared/store/appStore';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { formatTime } from '../usage/usageFormatters';
import { isKeylessLocalHttp } from './localLoopback';

type Props = {
  savedKeyId: string | null;
  dirty: boolean;
  protocol: ModelProtocol;
  baseUrl: string;
  localService?: boolean;
  modelId: string;
  profile: ModelCapabilityProbeProfile | null;
  onProfileUpdated: (profile: ModelCapabilityProbeProfile) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

const OUTCOME_BADGE_COLOR: Record<
  ModelCapabilityProbeOutcome,
  'success' | 'danger' | 'warning' | 'subtle'
> = {
  supported: 'success',
  unsupported: 'danger',
  inconclusive: 'warning',
  skipped: 'subtle',
};

const OUTCOME_LABEL_KEY: Record<ModelCapabilityProbeOutcome, string> = {
  supported: 'modelRoles.capabilityProbe.outcomeSupported',
  unsupported: 'modelRoles.capabilityProbe.outcomeUnsupported',
  inconclusive: 'modelRoles.capabilityProbe.outcomeInconclusive',
  skipped: 'modelRoles.capabilityProbe.outcomeSkipped',
};

const ERROR_CODE_KEY: Record<ProbeModelCapabilitiesErrorCode, string> = {
  'explicit-trigger-required': 'modelRoles.capabilityProbe.errorExplicitOnly',
  'token-budget-exceeded': 'modelRoles.capabilityProbe.errorBudgetExceeded',
  'sandbox-denied': 'modelRoles.capabilityProbe.sandboxBlocked',
  'local-only-denied': 'modelRoles.capabilityProbe.localOnlyBlocked',
  'not-found': 'modelRoles.capabilityProbe.errorNotFound',
  'unsupported-protocol': 'modelRoles.capabilityProbe.unsupportedProtocol',
  'probe-failed': 'modelRoles.capabilityProbe.errorFailed',
};

function formatProbedTime(iso: string): string {
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? formatTime(ts) : iso;
}

function resolveFriendlyError(code: ProbeModelCapabilitiesErrorCode, t: Props['t']): string {
  return t(ERROR_CODE_KEY[code] ?? 'modelRoles.capabilityProbe.errorFailed');
}

/** Manual fail-closed capability probe control for text model rows (structured output & thinking off). */
export function ModelCapabilityProbeControl({
  savedKeyId,
  dirty,
  protocol,
  baseUrl,
  localService,
  modelId,
  profile,
  onProfileUpdated,
  t,
}: Props) {
  const isSandbox = useAppStore(
    (s) => isSandboxShowcaseMeta(s.currentProject) || s.currentProject?.projectId === '00000',
  );
  const localOnlyActive = useAppStore((s) => isLocalOnlyProject(s.creativeFields));
  const [probing, setProbing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isLocalConnection = isKeylessLocalHttp(protocol, baseUrl, localService);
  const draftUnsaved = !savedKeyId || dirty;
  const unsupportedProtocol = isCliProtocol(protocol);
  const blockedByLocalOnly = localOnlyActive && !isLocalConnection;

  const disableReasonKey = isSandbox
    ? 'modelRoles.capabilityProbe.sandboxBlocked'
    : draftUnsaved
      ? 'modelRoles.capabilityProbe.saveFirst'
      : unsupportedProtocol
        ? 'modelRoles.capabilityProbe.unsupportedProtocol'
        : blockedByLocalOnly
          ? 'modelRoles.capabilityProbe.localOnlyBlocked'
          : null;

  const disabled = probing || disableReasonKey !== null;

  const handleProbe = async () => {
    if (disabled || !savedKeyId) return;
    if (!hasDesktopMethod('models', 'probeCapabilities')) {
      setErrorMsg(t('modelRoles.capabilityProbe.errorUnavailable'));
      return;
    }
    setProbing(true);
    setErrorMsg(null);
    try {
      const result = await callDesktop('models', 'probeCapabilities', {
        explicitTrigger: true,
        keyId: savedKeyId,
        modelId,
      });
      if (result.ok) {
        onProfileUpdated(result.profile);
      } else {
        setErrorMsg(resolveFriendlyError(result.code, t));
      }
    } catch {
      setErrorMsg(t('modelRoles.capabilityProbe.errorFailed'));
    } finally {
      setProbing(false);
    }
  };

  return (
    <div
      className="provider-param-field"
      data-testid="model-capability-probe-control"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--space-xs)',
        paddingTop: 'var(--space-sm)',
        marginTop: 'var(--space-xs)',
        borderTop: '1px solid var(--border-subtle)',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 'var(--space-xs)',
        }}
      >
        <Button
          type="button"
          appearance="secondary"
          size="small"
          icon={probing ? <Spinner size="tiny" /> : <FluentIcon name="flash" />}
          data-testid="model-capability-probe-btn"
          disabled={disabled}
          onClick={() => void handleProbe()}
        >
          {probing
            ? t('modelRoles.capabilityProbe.probing')
            : t('modelRoles.capabilityProbe.action')}
        </Button>

        {profile ? (
          <>
            <Badge
              appearance="tint"
              color={OUTCOME_BADGE_COLOR[profile.jsonOutput]}
              size="small"
              data-testid="model-capability-probe-json-badge"
            >
              {`${t('modelRoles.capabilityProbe.jsonOutput')}: ${t(OUTCOME_LABEL_KEY[profile.jsonOutput])}`}
            </Badge>
            <Badge
              appearance="tint"
              color={OUTCOME_BADGE_COLOR[profile.thinkingOff]}
              size="small"
              data-testid="model-capability-probe-thinking-badge"
            >
              {`${t('modelRoles.capabilityProbe.thinkingOff')}: ${t(OUTCOME_LABEL_KEY[profile.thinkingOff])}`}
            </Badge>
            <span
              className="provider-param-hint"
              data-testid="model-capability-probe-time"
              style={{ margin: 0, fontVariantNumeric: 'tabular-nums' }}
            >
              {t('modelRoles.capabilityProbe.probedAt', {
                time: formatProbedTime(profile.probedAt),
              })}
            </span>
          </>
        ) : null}
      </div>

      <p className="provider-param-hint" style={{ margin: 0 }}>
        {t('modelRoles.capabilityProbe.hint')}
      </p>

      {blockedByLocalOnly ? (
        <InlineNotice intent="warning" compact data-testid="model-capability-probe-local-notice">
          {t('modelRoles.capabilityProbe.localOnlyBlocked')}
        </InlineNotice>
      ) : disableReasonKey ? (
        <InlineNotice intent="neutral" compact data-testid="model-capability-probe-blocked-notice">
          {t(disableReasonKey)}
        </InlineNotice>
      ) : null}

      {errorMsg ? (
        <AlertBanner
          intent="error"
          compact
          data-testid="model-capability-probe-error"
          onDismiss={() => setErrorMsg(null)}
        >
          {errorMsg}
        </AlertBanner>
      ) : null}
    </div>
  );
}
