import { RECOVERY_ASSET_CLASSES, type SourceRecoveryInventory } from '@closure/shared-contracts';

/** Presence is a limited observation, never proof of a complete or restorable backup. */
export function recoveryScopeSummary(
  inventory: SourceRecoveryInventory,
  t: (key: string) => string,
): string {
  const lines = RECOVERY_ASSET_CLASSES.map((assetClass) => {
    const assets = inventory.assets.filter((asset) => asset.assetClass === assetClass);
    const state = !assets.length
      ? 'unknown'
      : assets.some((asset) => asset.present)
        ? 'present'
        : 'notDetected';
    return `${t(`timeline.recoveryAssets.${assetClass}`)}：${t(`timeline.recoveryPresence.${state}`)}`;
  });
  return [
    t('timeline.recoveryPresenceLimit'),
    ...lines,
    t('timeline.recoveryFileBoundary'),
    t('timeline.recoveryDerivedBoundary'),
  ].join('\n');
}
