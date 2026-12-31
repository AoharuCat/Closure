import { useCallback, useEffect, useState } from 'react';
import { SubtractRegular, SquareRegular, SquareMultipleRegular } from '@fluentui/react-icons';
import { Button, FluentIcon } from './fluent';
import { useAppStore } from '../store/appStore';
import { useI18n } from '../i18n/useI18n';
import { isMacPlatform } from '../platform/macosShortcuts';
import { callDesktopOptional, getDesktopNamespace } from '../api/callDesktop';

type WindowSystemApi = NonNullable<Window['closureDesktop']>['system'] & {
  onMaximizedChanged?: (cb: (maximized: boolean) => void) => () => void;
};

function detectIsMac() {
  return isMacPlatform();
}

function detectIsLinux() {
  if (typeof window === 'undefined') return false;
  return getDesktopNamespace('system')?.platform === 'linux';
}

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  const isMac = isMacPlatform();
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);

  useEffect(() => {
    if (isMac) return;
    let active = true;
    let receivedPush = false;
    const sys = getDesktopNamespace('system') as WindowSystemApi | undefined;
    const unsubscribe = sys?.onMaximizedChanged?.((next) => {
      receivedPush = true;
      if (active) setMaximized(Boolean(next));
    });
    sys
      ?.isMaximized?.()
      .then((val) => {
        if (active && !receivedPush) setMaximized(Boolean(val));
      })
      .catch(() => {});
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [isMac]);

  const handleMinimize = useCallback(() => callDesktopOptional('system', 'minimize'), []);
  const handleMaximize = useCallback(() => {
    const sys = getDesktopNamespace('system') as WindowSystemApi | undefined;
    sys?.maximize();
    if (typeof sys?.onMaximizedChanged !== 'function') {
      setMaximized((v) => !v);
    }
  }, []);
  const handleClose = useCallback(() => callDesktopOptional('system', 'close'), []);

  if (isMac) return null;

  // CR-09-27-fluent2-shell-19：Fluent Button 内建的 medium 高度（32px）以运行时
  // Griffel 注入压过 topbar.css 的 height:100% 覆盖（同特异性、更晚注入），32px
  // 按钮浮在 38px 顶栏中间显得未适配。内联几何让标题钮自适应顶栏实际高度并取
  // 直角（Windows 标题钮惯例，hover 高亮整格填充）；容器同步撑满，按钮的
  // height:100% 才有 38px 可解析。最小化/最大化/关闭行为不变。
  const captionControlStyle = { height: '100%', borderRadius: 0 } as const;

  return (
    <div className="window-controls" style={{ height: '100%' }}>
      <Button
        appearance="subtle"
        className="window-control"
        style={captionControlStyle}
        icon={<SubtractRegular />}
        aria-label={t('topbar.minimizeWindow')}
        onClick={handleMinimize}
      />
      <Button
        appearance="subtle"
        className="window-control"
        style={captionControlStyle}
        icon={maximized ? <SquareMultipleRegular /> : <SquareRegular />}
        aria-label={t(maximized ? 'topbar.restoreWindow' : 'topbar.maximizeWindow')}
        onClick={handleMaximize}
      />
      <Button
        appearance="subtle"
        className="window-control window-control-close"
        style={captionControlStyle}
        icon={<FluentIcon name="close" />}
        aria-label={t('topbar.closeWindow')}
        onClick={handleClose}
      />
    </div>
  );
}

export { detectIsMac, detectIsLinux };
