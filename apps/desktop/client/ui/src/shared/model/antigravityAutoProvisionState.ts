import {
  MANAGED_LOCAL_DECISION_KEY_ID,
  type ApiKeyEntry,
  type ModelConfig,
} from '@closure/shared-contracts';
import {
  readTypedJsonStorage,
  removeTypedStorage,
  STORAGE_KEYS,
  writeTypedJsonStorage,
} from '../store/storage';

export const ANTIGRAVITY_AUTO_PROVISIONED_KEY_IDS_KEY =
  STORAGE_KEYS.antigravityAutoProvisionedKeyIds;

const memoryAutoProvisionedKeyIds = new Set<string>();

function readStoredAutoProvisionedKeyIds(): string[] {
  return readTypedJsonStorage<string[]>(ANTIGRAVITY_AUTO_PROVISIONED_KEY_IDS_KEY, [], {
    validate: (parsed) =>
      Array.isArray(parsed)
        ? parsed.filter(
            (item): item is string => typeof item === 'string' && item.trim().length > 0,
          )
        : null,
  });
}

function writeStoredAutoProvisionedKeyIds(ids: ReadonlySet<string>): void {
  if (ids.size === 0) {
    removeTypedStorage(ANTIGRAVITY_AUTO_PROVISIONED_KEY_IDS_KEY);
  } else {
    writeTypedJsonStorage(ANTIGRAVITY_AUTO_PROVISIONED_KEY_IDS_KEY, Array.from(ids));
  }
}

export function getAutoProvisionedAntigravityKeyIds(): string[] {
  const merged = new Set<string>(memoryAutoProvisionedKeyIds);
  for (const id of readStoredAutoProvisionedKeyIds()) {
    merged.add(id);
  }
  return Array.from(merged);
}

export function markAntigravityKeyAutoProvisioned(keyId: string): void {
  const trimmed = keyId.trim();
  if (!trimmed) return;
  const next = new Set<string>(getAutoProvisionedAntigravityKeyIds());
  next.add(trimmed);
  memoryAutoProvisionedKeyIds.add(trimmed);
  writeStoredAutoProvisionedKeyIds(next);
}

export function clearAntigravityKeyAutoProvisioned(keyId?: string): void {
  if (!keyId) {
    memoryAutoProvisionedKeyIds.clear();
    writeStoredAutoProvisionedKeyIds(new Set());
    return;
  }
  const trimmed = keyId.trim();
  if (!trimmed) return;
  const next = new Set<string>(getAutoProvisionedAntigravityKeyIds());
  next.delete(trimmed);
  memoryAutoProvisionedKeyIds.delete(trimmed);
  writeStoredAutoProvisionedKeyIds(next);
}

export function isAutoProvisionedAntigravityKey(
  key: Pick<ApiKeyEntry, 'id' | 'protocol'>,
): boolean {
  if (key.protocol !== 'antigravity-cli') return false;
  return getAutoProvisionedAntigravityKeyIds().includes(key.id);
}

/**
 * Returns true when `key` is a managed local auxiliary decision/routing key
 * (such as bundled H2O-Lightning-4B or any entry with a `decision` binding),
 * which must never be misclassified as a user-configured writing API channel.
 */
export function isManagedLocalDecisionKey(key: Pick<ApiKeyEntry, 'id' | 'decision'>): boolean {
  return Boolean(key.decision) || key.id === MANAGED_LOCAL_DECISION_KEY_ID;
}

/**
 * Returns true only when `modelConfig` contains at least one writing model provider key
 * configured by the user (ignoring keys automatically discovered & provisioned
 * by `tryAutoProvisionAntigravityCli` and managed local auxiliary decision keys).
 */
export function hasUserConfiguredModelKeys(modelConfig: ModelConfig | undefined): boolean {
  const keys = modelConfig?.keys ?? [];
  return keys.some(
    (key) => !isAutoProvisionedAntigravityKey(key) && !isManagedLocalDecisionKey(key),
  );
}
