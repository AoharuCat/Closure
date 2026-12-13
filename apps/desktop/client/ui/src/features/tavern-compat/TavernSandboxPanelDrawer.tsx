import { useCallback, useEffect, useRef, useState } from 'react';
import type { TavernSandboxPanelBounds } from '@closure/shared-contracts';
import { tavernSandboxPanel } from '../../shared/api/tavernCompatApi';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { isReducedMotion } from '../../shared/components/motion';
import { PanelLoading } from '../../shared/components/panel/PanelStates';
import { AppDrawer } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useModalStackStore } from '../../shared/store/modalStackStore';
import { TAVERN_MODAL_IDS } from './tavernCompatConstants';
import { getTavernErrorMessage } from './tavernCompatI18n';

export interface TavernSandboxPanelDrawerProps {
  open: boolean;
  projectPath: string | null;
  scriptId: string | null;
  scriptName: string;
  isolatedLane: boolean;
  isSandboxShowcase: boolean;
  onClose: () => void;
}

const STABILITY_MAX_FRAMES = 18;

/**
 * Reads positive rounded CSS px bounds directly from `getBoundingClientRect()`.
 * Main process multiplies by `event.sender.getZoomFactor()` so renderer NEVER multiplies scale.
 */
function measureCssBounds(el: HTMLElement | null): TavernSandboxPanelBounds | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  const rect = el.getBoundingClientRect();
  const x = Math.round(rect.left);
  const y = Math.round(rect.top);
  const width = Math.round(rect.width);
  const height = Math.round(rect.height);
  if (!Number.isFinite(x) || !Number.isFinite(y) || width <= 0 || height <= 0) {
    return null;
  }
  return { x, y, width, height };
}

export function TavernSandboxPanelDrawer({
  open,
  projectPath,
  scriptId,
  scriptName,
  isolatedLane,
  isSandboxShowcase,
  onClose,
}: TavernSandboxPanelDrawerProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const interfaceScale = useAppStore((s) => s.interfaceScale);
  const projectOpenEpoch = useAppStore((s) => s.projectOpenEpoch);
  const isTopModal = useModalStackStore((s) => s.isTopModal(TAVERN_MODAL_IDS.sandboxPanelDrawer));
  const { t } = useI18n(locale);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const retainedNameRef = useRef(scriptName);
  if (scriptName) {
    retainedNameRef.current = scriptName;
  }
  const retainedIsolatedRef = useRef(isolatedLane);
  if (open) {
    retainedIsolatedRef.current = isolatedLane;
  }

  const [status, setStatus] = useState<'loading' | 'ready' | 'suspended' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [resolvedIsolatedLane, setResolvedIsolatedLane] = useState(isolatedLane);
  const [reloadNonce, setReloadNonce] = useState(0);

  const openedTargetRef = useRef<{ projectPath: string; scriptId: string } | null>(null);
  const lastBoundsKeyRef = useRef<string | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const interfaceScaleRef = useRef(interfaceScale);
  interfaceScaleRef.current = interfaceScale;

  const closeNativeView = useCallback(() => {
    const active = openedTargetRef.current;
    openedTargetRef.current = null;
    lastBoundsKeyRef.current = null;
    if (!active) return;
    void tavernSandboxPanel({
      action: 'close',
      projectPath: active.projectPath,
      scriptId: active.scriptId,
    });
  }, []);

  const canAttachNative = open && Boolean(projectPath) && Boolean(scriptId) && !isSandboxShowcase;

  // Handle opening, slide-in stability wait, upper-modal suspension, and absolute cleanup.
  useEffect(() => {
    if (!canAttachNative || !projectPath || !scriptId) {
      closeNativeView();
      setStatus('loading');
      setErrorMessage(null);
      return;
    }

    if (!isTopModal) {
      closeNativeView();
      setStatus('suspended');
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;
    let prevLeft: number | null = null;
    let stableFrames = 0;
    let frameCount = 0;
    setStatus('loading');
    setErrorMessage(null);

    const openWithBounds = async () => {
      if (cancelled) return;
      const bounds = measureCssBounds(hostRef.current);
      if (!bounds) {
        if (frameCount < STABILITY_MAX_FRAMES && typeof requestAnimationFrame === 'function') {
          frameCount += 1;
          rafId = requestAnimationFrame(() => {
            void openWithBounds();
          });
        }
        return;
      }

      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}@${interfaceScaleRef.current}`;
      const res = await tavernSandboxPanel({
        action: 'open',
        projectPath,
        scriptId,
        bounds,
      });
      if (cancelled) {
        if (res.ok) {
          void tavernSandboxPanel({ action: 'close', projectPath, scriptId });
        }
        return;
      }
      if (!res.ok) {
        setStatus('error');
        setErrorMessage(getTavernErrorMessage(t, res.code, res.error));
        return;
      }
      openedTargetRef.current = { projectPath, scriptId };
      lastBoundsKeyRef.current = key;
      setResolvedIsolatedLane(res.isolatedLane);
      setStatus('ready');
    };

    const waitForSlideStability = () => {
      if (cancelled) return;
      if (isReducedMotion() || typeof requestAnimationFrame !== 'function') {
        void openWithBounds();
        return;
      }
      const el = hostRef.current;
      const rect = el?.getBoundingClientRect();
      frameCount += 1;
      if (rect && rect.width > 0 && rect.height > 0) {
        const roundedLeft = Math.round(rect.left);
        if (prevLeft !== null && Math.abs(roundedLeft - prevLeft) <= 1) {
          stableFrames += 1;
        } else {
          stableFrames = 0;
        }
        prevLeft = roundedLeft;
        if (stableFrames >= 2 || frameCount >= STABILITY_MAX_FRAMES) {
          void openWithBounds();
          return;
        }
      } else if (frameCount >= STABILITY_MAX_FRAMES) {
        void openWithBounds();
        return;
      }
      rafId = requestAnimationFrame(waitForSlideStability);
    };

    waitForSlideStability();

    return () => {
      cancelled = true;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      closeNativeView();
    };
    // Re-sync cleanly on open, modal top transitions, project switch, epoch change, or reload.
  }, [
    canAttachNative,
    closeNativeView,
    isTopModal,
    projectOpenEpoch,
    projectPath,
    reloadNonce,
    scriptId,
    t,
  ]);

  // Runtime ResizeObserver / window resize / capture scroll + interfaceScale re-measure sync.
  useEffect(() => {
    if (!canAttachNative || !isTopModal || status !== 'ready' || !projectPath || !scriptId) {
      return;
    }

    const pushResize = () => {
      resizeRafRef.current = null;
      const active = openedTargetRef.current;
      if (!active || active.projectPath !== projectPath || active.scriptId !== scriptId) return;
      const bounds = measureCssBounds(hostRef.current);
      if (!bounds) return;
      const nextKey = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}@${interfaceScale}`;
      if (nextKey === lastBoundsKeyRef.current) return;
      lastBoundsKeyRef.current = nextKey;
      void tavernSandboxPanel({
        action: 'resize',
        projectPath,
        scriptId,
        bounds,
      });
    };

    const scheduleResize = () => {
      if (resizeRafRef.current !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        resizeRafRef.current = requestAnimationFrame(pushResize);
      } else {
        pushResize();
      }
    };

    // Immediately re-measure whenever interfaceScale changes so main process re-multiplies zoomFactor.
    scheduleResize();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && hostRef.current) {
      ro = new ResizeObserver(scheduleResize);
      ro.observe(hostRef.current);
    }
    window.addEventListener('resize', scheduleResize);
    window.addEventListener('scroll', scheduleResize, true);

    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', scheduleResize);
      window.removeEventListener('scroll', scheduleResize, true);
      if (resizeRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
    };
  }, [canAttachNative, interfaceScale, isTopModal, projectPath, scriptId, status]);

  const handleReload = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const displayName = scriptName || retainedNameRef.current;
  const showIsolated = open ? resolvedIsolatedLane : retainedIsolatedRef.current;

  return (
    <AppDrawer
      modalId={TAVERN_MODAL_IDS.sandboxPanelDrawer}
      open={open}
      onClose={onClose}
      title={t('tavernCompat.sandboxPanel.drawerTitle', { name: displayName })}
      closeLabel={t('tavernCompat.sandboxPanel.closeBtn')}
      iconName="settings"
      side="right"
      size="xl"
      priority="dialog"
      closeOnBackdropClick
      bodyClassName="tavern-sandbox-drawer-body"
      data-testid="tavern-sandbox-panel-drawer"
      headerActions={
        <>
          <Badge appearance="tint" color={showIsolated ? 'brand' : 'informative'} size="small">
            {showIsolated
              ? t('tavernCompat.sandboxPanel.modeIsolated')
              : t('tavernCompat.sandboxPanel.modeShared')}
          </Badge>
          <Button
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="refresh" />}
            aria-label={t('tavernCompat.sandboxPanel.reloadBtn')}
            disabled={!canAttachNative || !isTopModal}
            onClick={handleReload}
          />
        </>
      }
    >
      <div
        ref={hostRef}
        className="tavern-sandbox-viewport-host"
        data-testid="tavern-sandbox-viewport-host"
        data-sandbox-status={status}
      >
        {status === 'suspended' ? (
          <InlineNotice intent="info" iconName="info" animated={false}>
            {t('tavernCompat.sandboxPanel.suspendedNotice')}
          </InlineNotice>
        ) : status === 'error' ? (
          <AlertBanner
            intent="error"
            compact
            animated={false}
            action={{
              label: t('tavernCompat.sandboxPanel.reloadBtn'),
              onClick: handleReload,
            }}
          >
            {errorMessage ?? t('tavernCompat.sandboxPanel.unavailable')}
          </AlertBanner>
        ) : status === 'loading' ? (
          <PanelLoading rows={5} label={t('tavernCompat.sandboxPanel.loading')} />
        ) : null}
      </div>
    </AppDrawer>
  );
}
