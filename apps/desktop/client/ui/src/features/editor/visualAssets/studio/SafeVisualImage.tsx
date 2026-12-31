import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { VisualContentRail } from '@closure/shared-contracts';
import { Button, FluentIcon, Tooltip } from '../../../../shared/components/fluent';
import { useAppStore } from '../../../../shared/store/appStore';
import { useVisualStudioStore } from '../../../../shared/store/visualStudioStore';
import { useI18n } from '../../../../shared/i18n/useI18n';

export type VisualBackdropMode = 'checker' | 'light' | 'dark';

let manualBossKeyActive = false;
const bossKeyListeners = new Set<() => void>();

function subscribeBossKey(listener: () => void): () => void {
  bossKeyListeners.add(listener);
  return () => {
    bossKeyListeners.delete(listener);
  };
}

function getBossKeySnapshot(): boolean {
  return manualBossKeyActive;
}

export function setManualBossBlurActive(active: boolean): void {
  if (manualBossKeyActive === active) return;
  manualBossKeyActive = active;
  bossKeyListeners.forEach((fn) => fn());
}

export function resetManualBossBlurActive(): void {
  setManualBossBlurActive(false);
}

export interface SafeVisualImageProps {
  src: string | null | undefined;
  alt: string;
  /** Explicit per-instance blur override (takes highest precedence when defined). */
  blurred?: boolean;
  /** Content rail classification; defaults to `'general'` (SFW renders directly unless boss-key / force_blur). */
  rail?: VisualContentRail;
  /** Asset-level privacy policy override. */
  blurOverride?: 'auto' | 'force_blur' | 'force_clear';
  /** Changing this key automatically re-locks any temporary per-image reveal. */
  scopeKey?: string;
  backdrop?: VisualBackdropMode;
  className?: string;
  imgClassName?: string;
  /** Compact thumbnail mode: renders icon-only shield without nested button (safe inside clickable cards). */
  compact?: boolean;
  /** Optional custom empty-state node rendered when `src` is absent and image is not shielded. */
  emptyState?: ReactNode;
  t?: (key: string) => string;
  testId?: string;
}

/**
 * Zero `<img src>` leak privacy-aware image surface.
 *
 * Security & privacy semantics (aligned with `AssetsDetailPane`):
 * - Masks when `blurred === true`, global manual boss-key is active, `blurOverride === 'force_blur'`,
 *   or (`blurOverride !== 'force_clear'` && `visualSafeBlurShieldEnabled` && `rail === 'adult_only'`).
 * - Normal `general`-rail SFW artwork renders directly by default without obstructing the workspace.
 * - While shielded (`effectiveBlurred && !revealed`), NEVER mounts `<img src>` in the DOM.
 * - Hovering never unveils; requires an explicit click on the unveil control.
 * - Re-locks automatically when `scopeKey`, `src`, or blur state turns on.
 */
export function SafeVisualImage({
  src,
  alt,
  blurred,
  rail = 'general',
  blurOverride = 'auto',
  scopeKey,
  backdrop = 'checker',
  className,
  imgClassName,
  compact = false,
  emptyState,
  t,
  testId,
}: SafeVisualImageProps) {
  const globalShield = useVisualStudioStore((s) => s.visualSafeBlurShieldEnabled);
  const bossKeyOn = useSyncExternalStore(subscribeBossKey, getBossKeySnapshot, getBossKeySnapshot);

  const effectiveBlurred =
    blurred !== undefined
      ? blurred
      : bossKeyOn
        ? true
        : blurOverride === 'force_blur'
          ? true
          : blurOverride === 'force_clear'
            ? false
            : globalShield && rail === 'adult_only';

  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    setRevealed(false);
  }, [scopeKey, src, effectiveBlurred]);

  const resolvedLocale = useAppStore((s) => s.resolvedLocale) ?? 'zh-CN';
  const { t: fallbackT } = useI18n(resolvedLocale);
  const label = (key: string) => {
    if (t) {
      const translated = t(key);
      if (translated && translated !== key) return translated;
    }
    return fallbackT(key);
  };
  const backdropClass =
    backdrop === 'light'
      ? 'vs-safe-image--light'
      : backdrop === 'dark'
        ? 'vs-safe-image--dark'
        : 'vs-safe-image--checker';

  const shielded = effectiveBlurred && !revealed;

  return (
    <div
      className={['vs-safe-image', backdropClass, className].filter(Boolean).join(' ')}
      data-safe-visual-shield={shielded ? 'blurred' : 'revealed'}
      data-testid={testId}
    >
      {shielded ? (
        compact ? (
          <div
            className="vs-safe-image__shield vs-safe-image__shield--compact"
            role="img"
            aria-label={label('imageStudio.workbench.bossBlur.shieldTitle')}
          >
            <FluentIcon name="shield" />
          </div>
        ) : (
          <div
            className="vs-safe-image__shield"
            role="group"
            aria-label={label('imageStudio.workbench.bossBlur.shieldTitle')}
          >
            <FluentIcon name="shield" />
            <strong>{label('imageStudio.workbench.bossBlur.shieldTitle')}</strong>
            <p className="vs-muted">{label('imageStudio.workbench.bossBlur.shieldHint')}</p>
            <Button
              size="small"
              appearance="secondary"
              data-safe-visual-reveal="true"
              onClick={() => setRevealed(true)}
            >
              {label('imageStudio.workbench.bossBlur.revealOnce')}
            </Button>
          </div>
        )
      ) : src ? (
        <>
          <img
            src={src}
            alt={alt}
            loading="lazy"
            decoding="async"
            draggable={false}
            className={['vs-safe-image__img', imgClassName].filter(Boolean).join(' ')}
          />
          {effectiveBlurred && !compact && (
            <Button
              size="small"
              appearance="subtle"
              className="vs-safe-image__rehide"
              data-safe-visual-rehide="true"
              onClick={() => setRevealed(false)}
            >
              {label('imageStudio.workbench.bossBlur.hideAgain')}
            </Button>
          )}
        </>
      ) : emptyState ? (
        <div className="vs-safe-image__empty">{emptyState}</div>
      ) : (
        <div className="vs-compare-placeholder">
          <FluentIcon name="image" />
          <span>{alt}</span>
        </div>
      )}
    </div>
  );
}

export function BossBlurToggleButton({
  t,
  compact = false,
}: {
  t: (key: string) => string;
  compact?: boolean;
}) {
  const bossKeyOn = useSyncExternalStore(subscribeBossKey, getBossKeySnapshot, getBossKeySnapshot);
  const setGlobalShield = useVisualStudioStore((s) => s.setVisualSafeBlurShieldEnabled);
  const labelText = t(
    bossKeyOn ? 'imageStudio.workbench.bossBlur.on' : 'imageStudio.workbench.bossBlur.off',
  );
  const button = (
    <Button
      size="small"
      appearance={bossKeyOn ? 'primary' : 'subtle'}
      icon={compact ? <FluentIcon name="shield" /> : undefined}
      aria-label={compact ? labelText : undefined}
      title={compact ? labelText : undefined}
      aria-pressed={bossKeyOn}
      className={compact ? 'vs-topbar-icon-btn' : undefined}
      data-testid="vs-boss-blur-toggle"
      onClick={() => {
        const next = !bossKeyOn;
        setManualBossBlurActive(next);
        if (next) {
          setGlobalShield?.(true);
        }
      }}
    >
      {compact ? null : labelText}
    </Button>
  );
  return compact ? <Tooltip label={labelText}>{button}</Tooltip> : button;
}
