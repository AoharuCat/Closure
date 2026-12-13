import {
  Badge,
  Button,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  Switch,
} from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  isAgyFourXCustomAgentVersion,
  isAgyVersionOutdated,
} from '@closure/shared-contracts/renderer';
import { AgyCliUpgradeAdvisory } from './AgyCliUpgradeAdvisory';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useAgyBridgeStore } from '../../shared/store/agyBridgeStore';
import {
  fetchAgyBridgeStatus,
  revokeAgyBridge,
  setAgyBridgeConsent,
} from '../../shared/api/agyBridge';
import { discoverCliProvider } from '../../shared/api/cliBridge';
import { invalidateCliDiscoverySnapshotCache } from './useCliModelDiscovery';

/**
 * 设置页「MCP 工具桥」小节（09-12 子4 W6，design §4.4/§8 交付清单 2）。挂在模型
 * 设置页（存在 CLI 形态 key 时渲染——桥只服务 CLI 模型的对话车道）。
 *
 * - 状态机四态徽标（ok / missing-consent / conflict / declined）+ 冲突规则原文与指引
 *   （不代删用户规则）。Legacy status.homeRoot is not the current per-run profile location.
 * - 与外观页统一样式的 SettingsCard + 右侧 Fluent Switch 拨动开关：
 *   - missing-consent / declined 拨开：直写同意（allowed）；declined 态文案说明纯文本降级后果。
 *   - ok 态拨关：confirm（danger）→ revoke；取消或遇活动桥会话（'active-sessions'，释放
 *     条件为闲置超时自动回收，见 BRIDGE_SESSION_IDLE_TTL_MINUTES）时开关保持开启态且如实提示；
 *     成功 = 状态翻回未配置（真实全局零写入）。
 *   - conflict / 加载中 / 读取失败：开关禁用防误触，冲突或读取失败保留轻量次级「重新检测」钮。
 *
 * 独立组件本地 state（mirror UsageSettingsPage 形态：machine 级瞬态读面，不建 slice）。
 */
type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** Optional pre-detected Antigravity CLI version; when omitted, probed via `discoverCliProvider`. */
  cliVersion?: string;
};

/**
 * 桥会话 idle 回收阈值（分钟）——shell 侧常量 `BRIDGE_SESSION_IDLE_TTL_MS`
 *（`apps/desktop/client/shell/main/ipc/agyBridge.ts`，默认 30min，60s 清扫一次）的 UI 镜像：
 *「关闭工具桥」被活动会话拦下时，提示必须如实说出真正的释放条件（闲置超时自动回收），
 * 所以这个数只能跟着 TTL 走——改 TTL 时两处同步校准，不在文案里手抄数字。
 */
export const BRIDGE_SESSION_IDLE_TTL_MINUTES = 30;

export function AgyBridgeSection({ t, cliVersion: cliVersionProp }: Props) {
  const showToast = useToastStore((s) => s.showToast);
  const requestConfirm = useConfirmStore((s) => s.requestConfirm);
  const status = useAgyBridgeStore((s) => s.status);
  const setStatus = useAgyBridgeStore((s) => s.setStatus);
  const {
    agyAcpQuotaSaver,
    setAgyAcpQuotaSaver,
    agyAcpConservativeConcurrency,
    setAgyAcpConservativeConcurrency,
    savedAgyExecutable,
    savedAgyConfigRef,
  } = useAppStore(
    useShallow((s) => {
      const agyEntry = s.modelConfig.keys.find((k) => k.protocol === 'antigravity-cli');
      return {
        agyAcpQuotaSaver: s.agyAcpQuotaSaver,
        setAgyAcpQuotaSaver: s.setAgyAcpQuotaSaver,
        agyAcpConservativeConcurrency: s.agyAcpConservativeConcurrency,
        setAgyAcpConservativeConcurrency: s.setAgyAcpConservativeConcurrency,
        savedAgyExecutable: agyEntry?.cliExecutable?.trim() || undefined,
        savedAgyConfigRef: agyEntry?.cliConfigRef?.trim() || undefined,
      };
    }),
  );

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [probedCliVersion, setProbedCliVersion] = useState<string | undefined>(undefined);
  const probeVersionSeqRef = useRef(0);

  const probeCliVersion = useCallback(
    async (forceRefresh = false) => {
      if (cliVersionProp !== undefined) return;
      if (!window.closureDesktop?.models?.discoverCliProvider) {
        setProbedCliVersion(undefined);
        return;
      }
      const seq = ++probeVersionSeqRef.current;
      try {
        const result = await discoverCliProvider({
          protocol: 'antigravity-cli',
          ...(savedAgyExecutable ? { executable: savedAgyExecutable } : {}),
          ...(savedAgyConfigRef ? { configRef: savedAgyConfigRef } : {}),
          ...(forceRefresh ? { forceRefresh: true } : {}),
        });
        if (probeVersionSeqRef.current !== seq) return;
        setProbedCliVersion(result.status === 'not-installed' ? undefined : result.version);
      } catch {
        if (probeVersionSeqRef.current === seq) setProbedCliVersion(undefined);
      }
    },
    [cliVersionProp, savedAgyExecutable, savedAgyConfigRef],
  );

  useEffect(() => {
    void probeCliVersion(false);
    return () => {
      probeVersionSeqRef.current += 1;
    };
  }, [probeCliVersion]);

  const load = useCallback(
    async (forceRefresh = false) => {
      setLoading(true);
      try {
        if (forceRefresh) {
          invalidateCliDiscoverySnapshotCache('antigravity-cli', { forceRefresh: true });
        }
        const [view] = await Promise.all([
          fetchAgyBridgeStatus(),
          forceRefresh ? probeCliVersion(true) : Promise.resolve(),
        ]);
        if (view !== null) {
          setStatus(view);
        }
      } finally {
        setLoading(false);
      }
    },
    [probeCliVersion, setStatus],
  );

  useEffect(() => {
    void load();
  }, [load]);

  async function authorize() {
    if (busy || confirming) return;
    setBusy(true);
    try {
      const result = await setAgyBridgeConsent('allowed');
      if (result === null || !result.ok) {
        showToast(t('agyBridge.consentWriteFailed'), 'error');
        return;
      }
      setStatus(result.view);
      if (result.view.state === 'conflict') {
        showToast(t('agyBridge.conflictBlocked'), 'warning');
        return;
      }
      showToast(t('agyBridge.authorizeDone'), 'success');
    } finally {
      // CR-19（子3 CR 批）：busy 复位走 finally——写路径异常不得把开关永久钉死。
      setBusy(false);
    }
  }

  async function revoke() {
    if (busy || confirming) return;
    setConfirming(true);
    let confirmed = false;
    try {
      confirmed = await requestConfirm({
        title: t('agyBridge.revokeConfirmTitle'),
        message: t('agyBridge.revokeConfirmBody'),
        confirmLabel: t('agyBridge.revoke'),
        variant: 'danger',
      });
    } finally {
      setConfirming(false);
    }
    if (!confirmed) return;
    setBusy(true);
    try {
      const result = await revokeAgyBridge();
      if (result === null) {
        showToast(t('agyBridge.statusFailed'), 'error');
        return;
      }
      if (!result.ok && result.error === 'active-sessions') {
        // R11（dogfood F15）：释放条件是 idle TTL（会话闲置超时自动回收），不是「对话结束」——
        // 旧文案指引用户「先结束相关对话」，照做仍关不掉（真机复现）。文案如实说释放条件。
        showToast(
          t('agyBridge.revokeActiveSessions', {
            n: result.activeSessions.length,
            minutes: BRIDGE_SESSION_IDLE_TTL_MINUTES,
          }),
          'warning',
        );
        return;
      }
      if (!result.ok && result.error === 'operation-failed') {
        // CR-8（子4 CR 批）：存储错误与活动会话占用分流——独立提示（不误导去结束会话）。
        showToast(t('agyBridge.revokeFailed'), 'error');
        return;
      }
      if (!result.ok) {
        showToast(t('agyBridge.statusFailed'), 'error');
        return;
      }
      showToast(t('agyBridge.revoked'), 'info');
      await load();
    } finally {
      // CR-19（子3 CR 批）：busy 复位走 finally（同 authorize）。
      setBusy(false);
    }
  }

  function handleToggle(nextChecked: boolean) {
    if (busy || loading || confirming || status === null) return;
    if (nextChecked) {
      if (status.state === 'missing-consent' || status.state === 'declined') {
        void authorize();
      }
      return;
    }
    if (status.state === 'ok') {
      void revoke();
    }
  }

  const detectedCliVersion = cliVersionProp ?? probedCliVersion;
  const showFourXWarning =
    isAgyFourXCustomAgentVersion(detectedCliVersion) &&
    isAgyVersionOutdated(detectedCliVersion) &&
    !agyAcpQuotaSaver;

  const quotaControls = (
    <>
      <AgyCliUpgradeAdvisory version={detectedCliVersion} t={t} />

      {showFourXWarning && detectedCliVersion ? (
        <MessageBar
          intent="warning"
          layout="multiline"
          politeness="polite"
          className="agy-quota-version-warning"
          data-testid="agy-quota-version-warning"
        >
          <MessageBarBody>
            <MessageBarTitle>{t('agyBridge.quotaVersionWarningTitle')}</MessageBarTitle>{' '}
            {t('agyBridge.quotaVersionWarningBody', { version: detectedCliVersion })}
          </MessageBarBody>
          <MessageBarActions>
            <Button
              type="button"
              appearance="secondary"
              size="small"
              className="agy-quota-version-warning-action"
              onClick={() => setAgyAcpQuotaSaver(true)}
            >
              {t('agyBridge.quotaVersionWarningAction')}
            </Button>
          </MessageBarActions>
        </MessageBar>
      ) : null}

      <SettingsCard
        className="agy-quota-saver-card"
        icon={<FluentIcon name="flash" />}
        header={t('agyBridge.quotaSaverTitle')}
        description={t('agyBridge.quotaSaverDesc')}
        action={
          <Switch
            checked={agyAcpQuotaSaver}
            aria-label={t('agyBridge.quotaSaverTitle')}
            onChange={(_, data) => setAgyAcpQuotaSaver(data.checked)}
          />
        }
      />

      <SettingsCard
        className="agy-conservative-concurrency-card"
        icon={<FluentIcon name="shield" />}
        header={t('agyBridge.conservativeConcurrencyTitle')}
        description={t('agyBridge.conservativeConcurrencyDesc')}
        action={
          <Switch
            checked={agyAcpConservativeConcurrency}
            aria-label={t('agyBridge.conservativeConcurrencyTitle')}
            onChange={(_, data) => setAgyAcpConservativeConcurrency(data.checked)}
          />
        }
      />
    </>
  );

  if (loading && status === null) {
    return (
      <>
        <SettingsCard
          className="agy-bridge-section"
          icon={<FluentIcon name="key" />}
          header={t('agyBridge.sectionTitle')}
          description={
            <span className="agy-bridge-state-block">
              <Spinner size="tiny" />
              <span>{t('agyBridge.loading')}</span>
            </span>
          }
          action={<Switch checked={false} disabled aria-label={t('agyBridge.sectionTitle')} />}
        />
        {quotaControls}
      </>
    );
  }

  if (status === null) {
    return (
      <>
        <SettingsCard
          className="agy-bridge-section"
          icon={<FluentIcon name="key" />}
          header={t('agyBridge.sectionTitle')}
          description={t('agyBridge.sectionSubtitle')}
          action={<Switch checked={false} disabled aria-label={t('agyBridge.sectionTitle')} />}
        >
          <div className="agy-bridge-state-block" role="alert">
            <FluentIcon name="cloudOff" />
            <span>{t('agyBridge.statusFailed')}</span>
            <Button
              type="button"
              appearance="secondary"
              size="small"
              className="agy-bridge-recheck-button"
              disabled={loading}
              icon={<FluentIcon name="refresh" />}
              onClick={() => void load(true)}
            >
              {t('agyBridge.recheck')}
            </Button>
          </div>
        </SettingsCard>
        {quotaControls}
      </>
    );
  }

  const state = status.state;
  const checked = state === 'ok';
  const switchDisabled = busy || loading || confirming || state === 'conflict';

  return (
    <>
      <SettingsCard
        className="agy-bridge-section"
        icon={<FluentIcon name="key" />}
        header={
          state === 'conflict' ? (
            <span className="agy-bridge-head">
              <span>{t('agyBridge.sectionTitle')}</span>
              <Badge appearance="tint" color="danger" size="small">
                {t('agyBridge.stateConflict')}
              </Badge>
            </span>
          ) : (
            t('agyBridge.sectionTitle')
          )
        }
        description={t('agyBridge.sectionSubtitle')}
        action={
          <Switch
            checked={checked}
            disabled={switchDisabled}
            aria-label={t('agyBridge.sectionTitle')}
            onChange={(_, data) => handleToggle(data.checked)}
          />
        }
      >
        {state === 'conflict' && (
          <div className="agy-bridge-conflict" role="alert">
            <span className="agy-bridge-conflict-title">{t('agyBridge.conflictTitle')}</span>
            {status.conflicts.length > 0 ? (
              <ul className="agy-bridge-conflict-rules">
                {status.conflicts.map((rule) => (
                  <li key={rule}>
                    <code>{rule}</code>
                  </li>
                ))}
              </ul>
            ) : (
              // CR-19（子3 CR 批）：空 conflicts 如实展示「原因不可用」——不得伪造 ['mcp(*)']
              // 规则清单（假清单会误导用户去改一条可能根本不存在的规则）。
              <p className="agy-bridge-conflict-unavailable">
                {t('agyBridge.conflictReasonUnavailable')}
              </p>
            )}
            <span className="agy-bridge-hint">{t('agyBridge.conflictHint')}</span>
            <div className="agy-bridge-secondary-actions">
              <Button
                type="button"
                appearance="secondary"
                size="small"
                className="agy-bridge-recheck-button"
                disabled={busy || loading}
                icon={<FluentIcon name="refresh" />}
                onClick={() => void load()}
              >
                {t('agyBridge.recheck')}
              </Button>
            </div>
          </div>
        )}

        {state === 'declined' && <p className="agy-bridge-hint">{t('agyBridge.declinedNote')}</p>}
        {state === 'missing-consent' && (
          <p className="agy-bridge-hint">{t('agyBridge.missingConsentNote')}</p>
        )}
        {state === 'ok' && <p className="agy-bridge-hint">{t('agyBridge.okNote')}</p>}
      </SettingsCard>
      {quotaControls}
    </>
  );
}
