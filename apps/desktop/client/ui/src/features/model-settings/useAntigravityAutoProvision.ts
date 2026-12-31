import { useEffect, useRef } from 'react';
import type {
  ApiKeyEntry,
  CliDiscoveryResult,
  DiscoveredModel,
  ModelConfig,
} from '@closure/shared-contracts';
import { discoverCliProvider } from '../../shared/api/cliBridge';
import {
  ANTIGRAVITY_AUTO_PROVISIONED_KEY_IDS_KEY,
  clearAntigravityKeyAutoProvisioned,
  getAutoProvisionedAntigravityKeyIds,
  hasUserConfiguredModelKeys,
  isAutoProvisionedAntigravityKey,
  markAntigravityKeyAutoProvisioned,
} from '../../shared/model/antigravityAutoProvisionState';
import { useAppStore, type ProjectMeta } from '../../shared/store/appStore';
import {
  readTypedStorage,
  removeTypedStorage,
  STORAGE_KEYS,
  writeTypedStorage,
} from '../../shared/store/storage';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { shouldAutoEnableAntigravityModel } from './antigravityModelFilter';
import { autoFillBlankPrimaryTaskSlots } from './rolesModel';
import { nextKeyId } from './utils';
import { getDesktopNamespace } from '../../shared/api/callDesktop';

export {
  ANTIGRAVITY_AUTO_PROVISIONED_KEY_IDS_KEY,
  clearAntigravityKeyAutoProvisioned,
  getAutoProvisionedAntigravityKeyIds,
  hasUserConfiguredModelKeys,
  isAutoProvisionedAntigravityKey,
  markAntigravityKeyAutoProvisioned,
};

export const ANTIGRAVITY_AUTO_PROVISION_DISMISSED_KEY =
  STORAGE_KEYS.antigravityAutoProvisionDismissed;
const DEFAULT_PROVIDER_NAME = 'Antigravity CLI';

let inFlightAutoProvision: Promise<boolean> | null = null;

export function isAntigravityAutoProvisionDismissed(): boolean {
  const raw = readTypedStorage(ANTIGRAVITY_AUTO_PROVISION_DISMISSED_KEY);
  return raw === '1' || raw === 'true';
}

export function markAntigravityAutoProvisionDismissed(): void {
  writeTypedStorage(ANTIGRAVITY_AUTO_PROVISION_DISMISSED_KEY, '1');
}

export function clearAntigravityAutoProvisionDismissed(): void {
  removeTypedStorage(ANTIGRAVITY_AUTO_PROVISION_DISMISSED_KEY);
}

export function isShowcaseSandboxReadOnly(project?: ProjectMeta | null): boolean {
  const target = project !== undefined ? project : useAppStore.getState().currentProject;
  if (!target) return false;
  return isSandboxShowcaseMeta(target) || (target as { id?: string }).id === '00000';
}

export function buildAutoProvisionedAntigravityKey(
  existingKeys: ApiKeyEntry[],
  discovery: CliDiscoveryResult,
  providerName = DEFAULT_PROVIDER_NAME,
): ApiKeyEntry | null {
  if (
    discovery.protocol !== 'antigravity-cli' ||
    (discovery.status !== 'ready' && discovery.status !== 'catalog') ||
    !Array.isArray(discovery.models) ||
    discovery.models.length === 0
  ) {
    return null;
  }

  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  for (const item of discovery.models) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const alias = item.name.trim() || id;
    models.push({
      id,
      alias,
      capability: 'text',
      enabled: shouldAutoEnableAntigravityModel({ id, name: item.name, alias }),
    });
  }
  if (models.length === 0) return null;

  const executable = discovery.executable?.trim();
  return {
    id: nextKeyId(existingKeys),
    name: providerName.trim() || DEFAULT_PROVIDER_NAME,
    protocol: 'antigravity-cli',
    ...(executable ? { cliExecutable: executable } : {}),
    models,
  };
}

export interface TryAutoProvisionOptions {
  getLatestModelConfig: () => ModelConfig;
  setModelConfig: (config: ModelConfig) => Promise<void>;
  isReadOnly?: () => boolean;
  shouldCommit?: () => boolean;
  providerName?: string;
}

/**
 * Discovers an authenticated local Antigravity CLI installation and persists a
 * default provider entry (with 3B-1 High/XHigh non-GPT/non-Claude auto-enabling
 * and blank primary task-slot autofill). Deduplicated via a module-level
 * in-flight promise so concurrent startup and settings mounts never create duplicates.
 */
export function tryAutoProvisionAntigravityCli(options: TryAutoProvisionOptions): Promise<boolean> {
  if (inFlightAutoProvision) return inFlightAutoProvision;

  const checkReadOnly = options.isReadOnly ?? (() => isShowcaseSandboxReadOnly());
  if (isAntigravityAutoProvisionDismissed() || checkReadOnly()) {
    return Promise.resolve(false);
  }
  if (options.getLatestModelConfig().keys.some((key) => key.protocol === 'antigravity-cli')) {
    return Promise.resolve(false);
  }
  if (typeof window === 'undefined' || !getDesktopNamespace('models')?.discoverCliProvider) {
    return Promise.resolve(false);
  }

  const task = (async (): Promise<boolean> => {
    let discovery: CliDiscoveryResult;
    try {
      discovery = await discoverCliProvider({ protocol: 'antigravity-cli' });
    } catch {
      return false;
    }

    if (
      !discovery ||
      (discovery.status !== 'ready' && discovery.status !== 'catalog') ||
      !Array.isArray(discovery.models) ||
      discovery.models.length === 0
    ) {
      return false;
    }

    if (options.shouldCommit && !options.shouldCommit()) return false;
    if (isAntigravityAutoProvisionDismissed() || checkReadOnly()) return false;

    const latestConfig = options.getLatestModelConfig();
    if (latestConfig.keys.some((key) => key.protocol === 'antigravity-cli')) return false;

    const newKey = buildAutoProvisionedAntigravityKey(
      latestConfig.keys,
      discovery,
      options.providerName,
    );
    if (!newKey) return false;

    const updatedKeys = [...latestConfig.keys, newKey];
    const nextConfig = autoFillBlankPrimaryTaskSlots(
      { ...latestConfig, keys: updatedKeys },
      newKey,
      { cliReady: true, previousKeys: latestConfig.keys },
    );

    const wasMarkedAutoProvisioned = getAutoProvisionedAntigravityKeyIds().includes(newKey.id);
    // Mark BEFORE optimistic Zustand persistence so startup onboarding routing never
    // misclassifies an auto-discovered Antigravity CLI key as a legacy user upgrade.
    markAntigravityKeyAutoProvisioned(newKey.id);
    try {
      await options.setModelConfig(nextConfig);
      return true;
    } catch {
      if (!wasMarkedAutoProvisioned) {
        clearAntigravityKeyAutoProvisioned(newKey.id);
      }
      // Gracefully absorb read-only sandbox or transient persistence rejections.
      return false;
    }
  })().finally(() => {
    inFlightAutoProvision = null;
  });

  inFlightAutoProvision = task;
  return task;
}

export function __resetAntigravityAutoProvisionForTest(): void {
  inFlightAutoProvision = null;
  clearAntigravityKeyAutoProvisioned();
}

export interface UseAntigravityAutoProvisionOptions {
  enabled: boolean;
  modelConfig: ModelConfig;
  setModelConfig: (config: ModelConfig) => Promise<void>;
  getLatestModelConfig?: () => ModelConfig;
  isReadOnly?: () => boolean;
  providerName?: string;
  delayMs?: number;
}

export function useAntigravityAutoProvision({
  enabled,
  modelConfig,
  setModelConfig,
  getLatestModelConfig,
  isReadOnly,
  providerName,
  delayMs = 0,
}: UseAntigravityAutoProvisionOptions): void {
  const attemptedRef = useRef(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const latestConfigRef = useRef(modelConfig);
  latestConfigRef.current = modelConfig;
  const setModelConfigRef = useRef(setModelConfig);
  setModelConfigRef.current = setModelConfig;
  const getLatestConfigRef = useRef(getLatestModelConfig);
  getLatestConfigRef.current = getLatestModelConfig;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const providerNameRef = useRef(providerName);
  providerNameRef.current = providerName;

  const hasAntigravityKey = modelConfig.keys.some((key) => key.protocol === 'antigravity-cli');

  useEffect(() => {
    if (!enabled || hasAntigravityKey || attemptedRef.current) return;
    if (isAntigravityAutoProvisionDismissed()) return;

    let alive = true;
    const execute = () => {
      if (!alive || !enabledRef.current || attemptedRef.current) return;
      attemptedRef.current = true;
      void tryAutoProvisionAntigravityCli({
        getLatestModelConfig: () => getLatestConfigRef.current?.() ?? latestConfigRef.current,
        setModelConfig: (next) => setModelConfigRef.current(next),
        isReadOnly: () =>
          isReadOnlyRef.current ? isReadOnlyRef.current() : isShowcaseSandboxReadOnly(),
        shouldCommit: () => alive && enabledRef.current,
        providerName: providerNameRef.current,
      });
    };

    if (delayMs > 0) {
      const timer = setTimeout(execute, delayMs);
      return () => {
        alive = false;
        clearTimeout(timer);
      };
    }

    execute();
    return () => {
      alive = false;
    };
  }, [enabled, hasAntigravityKey, delayMs]);
}
