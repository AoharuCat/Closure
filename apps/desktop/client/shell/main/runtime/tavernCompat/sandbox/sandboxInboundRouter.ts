import type { TavernCompatPushEvent, TavernScriptButtonItem } from '@closure/shared-contracts';
import type { TavernDomainAllowlistGuard } from './domainAllowlistGuard';
import { resolveAuthoritativeScriptId, type ActiveLaneRecord } from './sandboxElectronFactory';
import {
  handleLaneDispatchResponseMsg,
  proxyAllowlistFetchForLane,
  streamBridgeUpstreamHopToLane,
} from './sandboxLaneBridge';

/**
 * Central host inbound router for messages emitted by an isolated sandbox lane.
 * Enforces authoritative `scriptId` attribution, storage prototype/quota guards, and crash-safe dispatch.
 */

const MAX_HOST_STORAGE_KEY_CHARS = 256;
const MAX_HOST_STORAGE_VALUE_CHARS = 262_144;
const FORBIDDEN_STORAGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface SandboxInboundCallbacks {
  readonly projectDir?: string;
  readonly allowlistGuard: TavernDomainAllowlistGuard;
  readonly onPushEvent?: (event: TavernCompatPushEvent) => void;
  readonly onStorageMutated?: (event: {
    projectId: string;
    scriptId: string;
    action: 'set' | 'remove' | 'clear';
    key?: string;
    value?: string;
  }) => void;
  readonly onSlashCommand?: (event: {
    projectId: string;
    scriptId: string;
    command: string;
  }) => void;
  readonly onPresetOverride?: (event: {
    projectId: string;
    projectDir?: string;
    scriptId: string;
    presetName: string;
    promptEnabledOverrides: Record<string, boolean>;
  }) => void;
  readonly onVariablesSync?: (event: {
    projectId: string;
    projectDir?: string;
    scriptId: string;
    variables: Record<string, unknown>;
  }) => void;
}

export function dispatchSandboxInboundMessage(
  lane: ActiveLaneRecord,
  msg: Record<string, unknown>,
  callbacks: SandboxInboundCallbacks,
): void {
  const type = typeof msg.type === 'string' ? msg.type : '';
  if (type === 'rpc:reply' && typeof msg.rpcId === 'string') {
    const pending = lane.pendingRpcs.get(msg.rpcId);
    if (pending) {
      clearTimeout(pending.timer);
      lane.pendingRpcs.delete(msg.rpcId);
      pending.resolve(msg);
    }
    return;
  }
  if (type === 'buttons:changed' && Array.isArray(msg.buttons)) {
    const grouped = new Map<string, TavernScriptButtonItem[]>();
    for (const raw of msg.buttons as Array<{ scriptId?: string; name?: string }>) {
      if (!raw?.name) continue;
      const authSid = resolveAuthoritativeScriptId(lane, raw.scriptId);
      const arr = grouped.get(authSid) ?? [];
      arr.push({ name: raw.name, visible: true });
      grouped.set(authSid, arr);
    }
    lane.buttonsByScript.clear();
    for (const [sid, list] of grouped.entries()) {
      lane.buttonsByScript.set(sid, list);
      callbacks.onPushEvent?.({
        type: 'script_buttons_changed',
        projectId: lane.projectId,
        scriptId: sid,
        buttons: list,
      });
    }
    return;
  }
  if (type === 'toastr:notify' && typeof msg.message === 'string') {
    const level =
      msg.level === 'success' || msg.level === 'warning' || msg.level === 'error'
        ? msg.level
        : 'info';
    callbacks.onPushEvent?.({
      type: 'sandbox_toast',
      projectId: lane.projectId,
      scriptId: resolveAuthoritativeScriptId(lane, msg.scriptId),
      level,
      ...(typeof msg.title === 'string' ? { title: msg.title } : {}),
      message: msg.message || ' ',
    });
    return;
  }
  if (type === 'storage:set' || type === 'storage:remove' || type === 'storage:clear') {
    const authSid = resolveAuthoritativeScriptId(lane, msg.scriptId);
    const key = typeof msg.key === 'string' ? msg.key : undefined;
    const value = typeof msg.value === 'string' ? msg.value : undefined;
    if (
      key !== undefined &&
      (FORBIDDEN_STORAGE_KEYS.has(key) ||
        key.length === 0 ||
        key.length > MAX_HOST_STORAGE_KEY_CHARS)
    ) {
      return;
    }
    if (value !== undefined && value.length > MAX_HOST_STORAGE_VALUE_CHARS) return;
    try {
      callbacks.onStorageMutated?.({
        projectId: lane.projectId,
        scriptId: authSid,
        action: type === 'storage:set' ? 'set' : type === 'storage:remove' ? 'remove' : 'clear',
        ...(key !== undefined ? { key } : {}),
        ...(value !== undefined ? { value } : {}),
      });
    } catch {
      /* never let untrusted storage callback errors crash main process */
    }
    return;
  }
  if (type === 'slash:execute' && typeof msg.command === 'string') {
    callbacks.onSlashCommand?.({
      projectId: lane.projectId,
      scriptId: resolveAuthoritativeScriptId(lane, msg.scriptId),
      command: msg.command,
    });
    return;
  }
  if (
    type === 'preset:override' &&
    msg.promptEnabledOverrides &&
    typeof msg.promptEnabledOverrides === 'object' &&
    !Array.isArray(msg.promptEnabledOverrides)
  ) {
    const cleanOverrides: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(msg.promptEnabledOverrides as Record<string, unknown>)) {
      if (k && !FORBIDDEN_STORAGE_KEYS.has(k) && typeof v === 'boolean') {
        cleanOverrides[k] = v;
      }
    }
    try {
      callbacks.onPresetOverride?.({
        projectId: lane.projectId,
        ...(callbacks.projectDir ? { projectDir: callbacks.projectDir } : {}),
        scriptId: resolveAuthoritativeScriptId(lane, msg.scriptId),
        presetName: typeof msg.presetName === 'string' ? msg.presetName : 'in_use',
        promptEnabledOverrides: cleanOverrides,
      });
    } catch {
      /* never let untrusted preset override callback crash main process */
    }
    return;
  }
  if (
    type === 'variables:sync' &&
    msg.variables &&
    typeof msg.variables === 'object' &&
    !Array.isArray(msg.variables)
  ) {
    const cleanVars: Record<string, unknown> = Object.create(null);
    const publicVars: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(msg.variables as Record<string, unknown>)) {
      if (k && !FORBIDDEN_STORAGE_KEYS.has(k) && k.length <= MAX_HOST_STORAGE_KEY_CHARS) {
        cleanVars[k] = v;
        publicVars[k] = v;
      }
    }
    lane.variables = cleanVars;
    try {
      callbacks.onVariablesSync?.({
        projectId: lane.projectId,
        ...(callbacks.projectDir ? { projectDir: callbacks.projectDir } : {}),
        scriptId: resolveAuthoritativeScriptId(lane, msg.scriptId),
        variables: publicVars,
      });
    } catch {
      /* never let untrusted variable sync callback errors crash main process */
    }
    return;
  }
  if (type === 'allowlist:fetch') {
    void proxyAllowlistFetchForLane(lane, callbacks.projectDir, callbacks.allowlistGuard, msg);
    return;
  }
  if (type === 'bridge:upstreamFetch') {
    void streamBridgeUpstreamHopToLane(lane, msg);
    return;
  }
  if (type === 'bridge:upstreamCancel' && typeof msg.callId === 'string') {
    lane.activeUpstreamCancels.get(msg.callId)?.abort();
    lane.activeUpstreamCancels.delete(msg.callId);
    return;
  }
  handleLaneDispatchResponseMsg(lane, type, msg);
}
