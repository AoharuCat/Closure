import { useCallback, useEffect, useRef, useState } from 'react';
import type { CliProtocol } from '@closure/shared-contracts';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { useAgyBridgeStore } from '../../shared/store/agyBridgeStore';
import { fetchAgyBridgeStatus, setAgyBridgeConsent } from '../../shared/api/agyBridge';
import { getCliBridgeConsent, setCliBridgeConsent } from '../../shared/api/cliBridge';
import { AgyTosRiskNote } from '../../shared/components/AgyTosRiskNote';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useRetainedOpenValue } from '../../shared/hooks/useDialogExitLifecycle';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { FieldError } from '../../shared/components/feedback';

/**
 * agy MCP 工具桥知情同意对话框（09-12 子4 W6，design §4.3/§8 交付清单 1）。
 *
 * 触发链：agent 对话流 lane rejected → error 事件（`agy_bridge_consent|state=...` 前缀）
 * → agentEvents 分发器解析 → agyBridgeStore.ask → App 层条件挂载本组件（mirror
 * StyleInputDialog 的 App 级 modal——对话流可能在任何视图触发，勿挂 AgentPanel）。
 *
 * 两态两路（dispatch 拍板：对话框只有「立即授权」/「暂不启用」两路，关闭 = 记住拒绝，
 * 无其他绕过面）：
 * - missing-consent：披露必要认证材料、临时隔离环境、
 *   生命周期/全局零写入）+ ToS 备注（共享组件 AgyTosRiskNote——文案单源
 *   settings.cliTosRiskNote，不立第二文案源）。「立即授权」= allowed（写后若用户
 *   deny/ask 规则压住 → 翻冲突态展示指引）；「暂不启用」/Esc/遮罩/X = declined
 *   （持久记住——AC6 纯文本降级 + 提示；重开只经设置页，无绕过面）。
 * - conflict：列冲突规则原文 + 指引用户自行调整（不代删用户规则）；仅「关闭」
 *   （纯收起，不持久化任何同意值——冲突不是同意问题的答案）。
 *
 * 同意后本次运行**不自动重试**（design §4.3——同意动作与生成动作解耦）：toast 指引
 * 用户重发；错误条的既有重试钮即重发入口。
 *
 * CR-11（子4 CR 批）：busy 期间（in-flight authorize/decline）Esc/遮罩/X 不得触发
 * declined 并发写——与 authorize 竞速会把用户刚点的「允许」翻成「拒绝」落盘。
 * 用 ref 守卫（React state 在同事件批内不即时可见，ref 同步置位零竞窗）。
 *
 * F5（09-27-fluent2-writing-reviews D2）：旧自制 overlay/useDialogA11y 退役，Fluent Dialog
 * 承载焦点/Escape/遮罩轻关闭；一切 dismiss 请求（Esc/遮罩/X）经 onOpenChange 收敛到
 * handleDismiss——busy 窗口 no-op（受控 open 态不动即不关），两态关闭语义不变。
 */
export function AgyBridgeConsentDialog() {
  const ask = useAgyBridgeStore((s) => s.ask);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const readVersion = useRef(0);

  const { open, value: visibleAsk, mounted } = useRetainedOpenValue(ask);
  const motion = useDialogMotion(open);
  const inConflict = visibleAsk?.state === 'conflict';
  const protocol = visibleAsk?.protocol ?? 'antigravity-cli';
  const legacy = protocol === 'antigravity-cli';
  const providerKeys: Record<CliProtocol, string> = {
    'antigravity-cli': 'settings.protocolAntigravityCli',
    'codex-cli': 'settings.protocolCodexCli',
    'claude-code-cli': 'settings.protocolClaudeCodeCli',
  };
  const title = legacy
    ? t('agyBridge.consentTitle')
    : t('settings.cliConsentTitle', { provider: t(providerKeys[protocol]) });

  const closeAsk = useAgyBridgeStore((s) => s.closeAsk);
  const openAsk = useAgyBridgeStore((s) => s.openAsk);
  const setStatus = useAgyBridgeStore((s) => s.setStatus);
  const setCliStatus = useAgyBridgeStore((s) => s.setCliStatus);

  /** 拒绝 = 持久记住（AC6）：对话框的一切「不走授权」出口（暂不启用钮/X/Esc/遮罩）都收敛到这。 */
  const decline = useCallback(async () => {
    const source = useAgyBridgeStore.getState().ask;
    if (busyRef.current || source === null) return;
    readVersion.current += 1;
    busyRef.current = true;
    setBusy(true);
    try {
      if (source.protocol !== undefined && source.protocol !== 'antigravity-cli') {
        const view = await setCliBridgeConsent(source.protocol, 'declined');
        setCliStatus(view);
        if (view.state !== 'declined') throw new Error('Consent was not declined');
      } else {
        const result = await setAgyBridgeConsent('declined');
        if (result === null || !result.ok) throw new Error('Consent write failed');
        setStatus(result.view);
        setCliStatus({
          protocol: 'antigravity-cli',
          state: result.view.state,
          conflicts: result.view.conflicts,
        });
      }
      if (useAgyBridgeStore.getState().ask !== source) return;
      showToast(
        t(legacy ? 'agyBridge.consentDeclinedDone' : 'settings.cliConsentDeclined'),
        'info',
      );
      closeAsk();
    } catch {
      showToast(t(legacy ? 'agyBridge.declineWriteFailed' : 'settings.cliConsentFailed'), 'error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [closeAsk, setStatus, setCliStatus, showToast, t, legacy]);

  /** 关闭语义二分：冲突态 = 纯收起（不持久化）；征询态 = 拒绝记住。busy 期间一律不吃（CR-11）。 */
  const handleDismiss = useCallback(() => {
    if (busyRef.current) return; // CR-11：in-flight authorize/decline 期间的 Esc/遮罩/X 零并发写
    const current = useAgyBridgeStore.getState().ask;
    if (current === null) return;
    if (current.state === 'conflict') {
      closeAsk();
      return;
    }
    void decline();
  }, [closeAsk, decline]);

  useModalStackRegistration('agy-bridge-consent-dialog', open, 'dialog', handleDismiss);

  // 打开时拉状态面（每次现读同 shell 语义）：副本根路径实显 + 冲突面即时刷新
  //（征询期间用户/外部改了 agy settings → conflict 即时反映；cancelled 防在途落到已关对话框）。
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const version = ++readVersion.current;
    if (legacy) {
      void fetchAgyBridgeStatus().then((view) => {
        if (cancelled || version !== readVersion.current || view === null) return;
        setStatus(view);
        setCliStatus({ protocol, state: view.state, conflicts: view.conflicts });
        if (view.state === 'conflict')
          openAsk({ protocol, state: 'conflict', conflicts: view.conflicts });
      });
    } else {
      void getCliBridgeConsent(protocol)
        .then((view) => {
          if (cancelled || version !== readVersion.current) return;
          setCliStatus(view);
          if (view.state === 'conflict')
            openAsk({ protocol, state: 'conflict', conflicts: [...view.conflicts] });
        })
        .catch(() => {
          if (!cancelled && version === readVersion.current)
            showToast(t('settings.cliConsentFailed'), 'error');
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, protocol, legacy, setStatus, setCliStatus, openAsk, showToast, t]);

  async function authorize() {
    const source = useAgyBridgeStore.getState().ask;
    if (busyRef.current || source === null) return;
    readVersion.current += 1;
    busyRef.current = true;
    setBusy(true);
    try {
      const view =
        source.protocol !== undefined && source.protocol !== 'antigravity-cli'
          ? await setCliBridgeConsent(source.protocol, 'granted')
          : await (async () => {
              const result = await setAgyBridgeConsent('allowed');
              if (result === null || !result.ok) throw new Error('Consent write failed');
              setStatus(result.view);
              return {
                protocol: 'antigravity-cli' as const,
                state: result.view.state,
                conflicts: result.view.conflicts,
              };
            })();
      setCliStatus(view);
      if (useAgyBridgeStore.getState().ask !== source) return;
      if (view.state === 'conflict') {
        openAsk({ protocol: view.protocol, state: 'conflict', conflicts: [...view.conflicts] });
        return;
      }
      if (view.state !== 'ok') throw new Error('Consent was not granted');
      showToast(
        t(legacy ? 'agyBridge.consentAuthorizeDone' : 'settings.cliConsentRetry'),
        'success',
      );
      closeAsk();
    } catch {
      showToast(t(legacy ? 'agyBridge.consentWriteFailed' : 'settings.cliConsentFailed'), 'error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  if (!mounted || visibleAsk === null) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(_, data) => {
        if (!data.open) handleDismiss();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--lg agybridge-consent-dialog"
        aria-label={title}
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle
            action={
              <Button
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                aria-label={t('agyBridge.close')}
                onClick={handleDismiss}
              />
            }
          >
            {title}
          </DialogTitle>
          <DialogContent>
            <p className="agybridge-consent-intro closure-dialog-description">
              {t(legacy ? 'agyBridge.consentIntro' : 'settings.cliConsentDisclosure')}
            </p>

            <div className="agybridge-consent-body">
              {inConflict ? (
                <FieldError className="agybridge-consent-conflict" role="alert">
                  <span className="agybridge-consent-conflict-title">
                    {t(legacy ? 'agyBridge.conflictTitle' : 'settings.cliConsentConflict')}
                  </span>
                  <ul className="agybridge-conflict-rules">
                    {visibleAsk.conflicts.map((rule) => (
                      <li key={rule}>
                        <code>{rule}</code>
                      </li>
                    ))}
                  </ul>
                  {visibleAsk.conflicts.length === 0 ? (
                    <span>{t('agyBridge.conflictReasonUnavailable')}</span>
                  ) : null}
                  <span className="agybridge-consent-hint">
                    {t(legacy ? 'agyBridge.conflictHint' : 'settings.cliConsentConflictHint')}
                  </span>
                </FieldError>
              ) : legacy ? (
                <>
                  <dl className="agybridge-disclosure">
                    <dt>{t('agyBridge.disclosureCopiesLabel')}</dt>
                    <dd>{t('agyBridge.disclosureCopies')}</dd>
                  </dl>
                  <dl className="agybridge-disclosure">
                    <dt>{t('agyBridge.disclosureWhereLabel')}</dt>
                    <dd>{t('agyBridge.disclosureWhere')}</dd>
                  </dl>
                  <dl className="agybridge-disclosure">
                    <dt>{t('agyBridge.disclosureLifecycleLabel')}</dt>
                    <dd>{t('agyBridge.disclosureLifecycle')}</dd>
                  </dl>
                  <dl className="agybridge-disclosure">
                    <dt>{t('agyBridge.disclosureNoGlobalWriteLabel')}</dt>
                    <dd>{t('agyBridge.disclosureNoGlobalWrite')}</dd>
                  </dl>
                  <AgyTosRiskNote t={t} className="agybridge-consent-tos" />
                  <p className="agybridge-consent-hint">{t('agyBridge.declineHint')}</p>
                </>
              ) : (
                <>
                  <p className="agybridge-consent-hint">{t('settings.cliConsentIsolationHint')}</p>
                  <p className="agybridge-consent-hint">{t('settings.cliConsentTextOnlyHint')}</p>
                </>
              )}
            </div>
          </DialogContent>
          <DialogActions className="agybridge-consent-footer">
            {inConflict ? (
              <Button disabled={busy} onClick={handleDismiss}>
                {t('agyBridge.close')}
              </Button>
            ) : (
              <>
                <Button disabled={busy} onClick={() => void decline()}>
                  {t(legacy ? 'agyBridge.decline' : 'settings.cliConsentTextOnly')}
                </Button>
                <Button appearance="primary" disabled={busy} onClick={() => void authorize()}>
                  {t(legacy ? 'agyBridge.authorize' : 'settings.cliConsentGrant')}
                </Button>
              </>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
