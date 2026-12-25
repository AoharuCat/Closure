import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  formatCliBridgeConsentError,
  cliBridgeConsentValueSchema,
  type CliBridgeConsentValue,
  type CliBridgeConsentView,
  type CliProtocol,
} from '@closure/shared-contracts';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { getProductionAgyBridgeConsentStore } from '@closure/shell-core/core/agyBridgeConsentStore';
import {
  readAgySettingsFromDisk,
  resolveAgyBridgeConsentState,
  detectPreauthConflicts,
} from '@closure/shell-core/ipc/agyBridgeConsent';
import { BRIDGE_MCP_SERVER_NAME } from '@closure/model-protocols';
import { getLogger } from '@closure/shell-core/logger';

const pathOf = () => join(resolveClosureConfigDir(), 'cli-bridge', 'consents.json');
function readValues(): Partial<Record<CliProtocol, CliBridgeConsentValue>> {
  const file = pathOf();
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.version !== 1 || !parsed.values || typeof parsed.values !== 'object')
      throw new Error('cli-consent-shape-invalid');
    const values: Partial<Record<CliProtocol, CliBridgeConsentValue>> = {};
    for (const protocol of ['antigravity-cli', 'codex-cli', 'claude-code-cli'] as const) {
      if (parsed.values[protocol] !== undefined)
        values[protocol] = cliBridgeConsentValueSchema.parse(parsed.values[protocol]);
    }
    return values;
  } catch (error) {
    getLogger().warn(
      { err: error instanceof Error ? error.message : String(error) },
      'CLI consent unavailable; requiring fresh author consent',
    );
    return {};
  }
}
export function readCliBridgeConsent(protocol: CliProtocol): CliBridgeConsentView {
  if (protocol === 'antigravity-cli') {
    const storedValues = readValues();
    const cliValue = storedValues['antigravity-cli'];
    const agyStoreValue = getProductionAgyBridgeConsentStore().read();
    const effectiveConsent =
      agyStoreValue !== undefined
        ? agyStoreValue
        : cliValue === 'declined' || cliValue === 'revoked'
          ? 'declined'
          : cliValue === 'granted'
            ? 'allowed'
            : undefined;
    const parsed = readAgySettingsFromDisk(homedir());
    const settings = parsed.ok ? parsed.value : undefined;
    const legacy = resolveAgyBridgeConsentState({
      consent: effectiveConsent,
      settings,
      serverName: BRIDGE_MCP_SERVER_NAME,
    });
    return {
      protocol,
      state: legacy === 'declined' && cliValue === 'revoked' ? 'revoked' : legacy,
      conflicts: settings ? detectPreauthConflicts(settings, BRIDGE_MCP_SERVER_NAME) : [],
    };
  }
  const value = readValues()[protocol];
  return {
    protocol,
    state: value === 'granted' ? 'ok' : (value ?? 'missing-consent'),
    conflicts: [],
  };
}
export function setCliBridgeConsent(
  protocol: CliProtocol,
  value: CliBridgeConsentValue,
): CliBridgeConsentView {
  if (protocol === 'antigravity-cli')
    getProductionAgyBridgeConsentStore().set(value === 'granted' ? 'allowed' : 'declined');
  {
    const file = pathOf();
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteFileSync(
      file,
      JSON.stringify({ version: 1, values: { ...readValues(), [protocol]: value } }),
      'utf8',
    );
  }
  return readCliBridgeConsent(protocol);
}

export function resolveCliTurnMode(
  protocol: CliProtocol,
  hasTools: boolean,
  requested?: 'text-only' | 'closure-tools',
): 'text-only' | 'closure-tools' {
  if (!hasTools || requested === 'text-only') return 'text-only';
  const consent = readCliBridgeConsent(protocol);
  if (consent.state === 'ok') return 'closure-tools';
  if (consent.state === 'declined' || consent.state === 'revoked') return 'text-only';
  throw new Error(formatCliBridgeConsentError(consent));
}
