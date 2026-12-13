import { lazy, Suspense } from 'react';
import { Spinner } from '../fluent';

// License originals are only loaded when the reader opens this secondary page.
const CreditsPage = lazy(() => import('./OpenSourceCreditsPage'));

export function OpenSourceCredits(props: { t: (key: string) => string; onBack: () => void }) {
  return (
    <Suspense fallback={<Spinner label={props.t('settings.creditsLoading')} />}>
      <CreditsPage {...props} />
    </Suspense>
  );
}
