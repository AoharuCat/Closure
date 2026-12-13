import {
  AGY_RECOMMENDED_MIN_VERSION,
  isAgyVersionOutdated,
} from '@closure/shared-contracts/renderer';
import { InlineNotice } from '../../shared/components/feedback';

interface AgyCliUpgradeAdvisoryProps {
  version?: string;
  protocol?: string;
  discovery?: { status?: string; version?: string } | null;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/** Non-blocking advisory shown when the detected Antigravity CLI version is below 1.5.30. */
export function AgyCliUpgradeAdvisory({
  version,
  protocol,
  discovery,
  t,
}: AgyCliUpgradeAdvisoryProps) {
  if (protocol && protocol !== 'antigravity-cli') return null;
  if (discovery?.status === 'not-installed') return null;
  const resolvedVersion = version ?? discovery?.version;
  if (!resolvedVersion || !isAgyVersionOutdated(resolvedVersion)) return null;
  return (
    <InlineNotice
      intent="warning"
      iconName="info"
      compact
      animated={false}
      data-testid="agy-cli-upgrade-advisory"
    >
      {t('settings.agyCliUpgradeAdvisory', {
        version: resolvedVersion,
        recommended: AGY_RECOMMENDED_MIN_VERSION,
      })}
    </InlineNotice>
  );
}
