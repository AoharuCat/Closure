/** Status and explicit author action banner for the global material library. */
import type { RefObject } from 'react';
import type { GlobalMaterialLibraryStatus } from '@closure/shared-contracts';
import { InlineNotice } from '../../shared/components/feedback';
import { Button } from '../../shared/components/fluent';
import { ContentTransition } from '../../shared/components/motion';
import { PanelError, PanelLoading } from '../../shared/components/panel';

type Translate = (key: string, params?: Record<string, string | number>) => string;

export interface GlobalLibraryStatusBannerProps {
  status: GlobalMaterialLibraryStatus | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  busyAction?: 'initialize' | 'recover' | null;
  ready: boolean;
  regionRef: RefObject<HTMLElement | null>;
  onInitialize: () => void;
  onRecover: () => void;
  t: Translate;
}

export function GlobalLibraryStatusBanner({
  status,
  loading,
  error,
  busy,
  busyAction = null,
  ready,
  regionRef,
  onInitialize,
  onRecover,
  t,
}: GlobalLibraryStatusBannerProps) {
  const showInitializable = status?.state === 'initializable' || busyAction === 'initialize';
  const showRecovery = status?.state === 'recovery-required';

  return (
    <ContentTransition transitionKey="global-banner">
      <section
        className="materials-state"
        ref={regionRef}
        tabIndex={-1}
        aria-label={t('materials.library.title')}
        aria-busy={busy}
      >
        {loading && <PanelLoading rows={1} label={t('materials.library.loading')} />}
        {error !== null && <PanelError title={t('materials.library.failed', { message: error })} />}
        {showRecovery && (
          <>
            <PanelError title={t('materials.library.recovery', { message: status.message })} />
            <Button
              appearance="primary"
              disabled={busy || loading}
              disabledFocusable={busy}
              data-materials-recover-btn="true"
              onClick={onRecover}
            >
              {t(busy ? 'materials.library.recoverBusy' : 'materials.library.recoverAction')}
            </Button>
          </>
        )}
        {showInitializable && (
          <>
            <p>{t('materials.library.unavailable')}</p>
            <Button
              appearance="primary"
              disabled={busy || loading}
              disabledFocusable={busy}
              onClick={onInitialize}
            >
              {t(busy ? 'materials.library.busy' : 'materials.library.enable')}
            </Button>
          </>
        )}
        {ready && (
          <InlineNotice intent="success" role="status" compact animated={false}>
            {t('materials.library.ready')}
          </InlineNotice>
        )}
      </section>
    </ContentTransition>
  );
}
