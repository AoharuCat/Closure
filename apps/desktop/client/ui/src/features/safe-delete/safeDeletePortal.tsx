import { useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { normalizeThemePalette } from '@closure/shared-contracts';
import { FluentProvider } from '@fluentui/react-components';
import { useAppStore } from '../../shared/store/appStore';
import { closurePaletteThemes, resolveTheme } from '../../shared/themes/fluentTheme';
import { SafeDeleteModal } from './SafeDeleteModal';
import { TrashRestoreDrawer } from './TrashRestoreDrawer';
import { registerSafeDeletePortalEnsurer } from './safeDeleteStore';

let explicitHostCount = 0;
let portalRoot: Root | null = null;
let portalContainer: HTMLDivElement | null = null;

function PortalOverlayRoot() {
  const preference = useAppStore((s) => s.theme);
  const palette = useAppStore((s) => normalizeThemePalette(s.themePalette));
  const systemDark =
    typeof window !== 'undefined'
      ? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false)
      : false;
  const resolved = resolveTheme(preference, systemDark);

  return (
    <FluentProvider theme={closurePaletteThemes[palette][resolved]}>
      <SafeDeleteModal />
      <TrashRestoreDrawer />
    </FluentProvider>
  );
}

export function ensureSafeDeletePortalMounted(): void {
  if (explicitHostCount > 0) return;
  if (typeof document === 'undefined') return;
  if (portalRoot && portalContainer?.isConnected) return;

  portalContainer = document.createElement('div');
  portalContainer.setAttribute('data-safe-delete-portal-host', 'true');
  document.body.appendChild(portalContainer);
  portalRoot = createRoot(portalContainer);
  portalRoot.render(<PortalOverlayRoot />);
}

export function unmountSafeDeletePortal(): void {
  if (portalRoot) {
    portalRoot.unmount();
    portalRoot = null;
  }
  if (portalContainer) {
    portalContainer.remove();
    portalContainer = null;
  }
}

registerSafeDeletePortalEnsurer(ensureSafeDeletePortalMounted);

/**
 * Explicit mount host for pages or tests that render SafeDeleteModal + TrashRestoreDrawer
 * directly inside an existing FluentProvider tree. Suppresses the auto-portal while mounted.
 */
export function SafeDeleteHost() {
  useEffect(() => {
    explicitHostCount += 1;
    unmountSafeDeletePortal();
    return () => {
      explicitHostCount = Math.max(0, explicitHostCount - 1);
    };
  }, []);

  return (
    <>
      <SafeDeleteModal />
      <TrashRestoreDrawer />
    </>
  );
}
