import { TAVERN_VIRTUAL_BRIDGE_ORIGIN } from './domainAllowlistGuard';
import { buildShimCoreRuntimeJs, buildShimFetchAndRpcJs } from './shimBootstrap';

/**
 * L2 Minimal Stable TavernHelper Shim & Isolated HTML Shell Generator.
 *
 * Security & compatibility boundaries (RFC §4.2, R1, R3, R8):
 * - Strict CSP with ZERO external CDN scripts/styles/fonts/connections (`connect-src 'none'`).
 * - ZERO `window.parent` cross-origin access, ZERO Node/Electron/Closure Preload globals,
 *   WebRTC constructors neutralized inside sandbox.
 * - Captures host transport function privately in bootstrap closure with a per-view 192-bit
 *   channel nonce before deleting `globalThis.__closureHostSend` so untrusted scripts cannot spoof IPC.
 */

export const TAVERN_SANDBOX_PROTOCOL = 'closure-tavern-sandbox';
export const TAVERN_SANDBOX_ENTRY_URL = `${TAVERN_SANDBOX_PROTOCOL}://sandbox/index.html`;

export const TAVERN_EVENTS = Object.freeze({
  CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
  CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
  GENERATION_STARTED: 'generation_started',
  GENERATION_ENDED: 'generation_ended',
  MESSAGE_RECEIVED: 'message_received',
  STREAM_TOKEN_RECEIVED: 'stream_token_received',
  STREAM_TOKEN_RECEIVED_FULLY: 'stream_token_received_fully',
  CHAT_CHANGED: 'chat_changed',
} as const);

export type TavernEventName = (typeof TAVERN_EVENTS)[keyof typeof TAVERN_EVENTS];

export interface TavernShimBootstrapConfig {
  readonly projectId: string;
  readonly laneId: string;
  readonly isIsolatedLane: boolean;
  /** Authoritative sole scriptId when `isIsolatedLane === true`. */
  readonly isolatedScriptId?: string;
  /** Per-view unguessable cryptographic nonce used for private console-bridge framing when no preload port is set. */
  readonly hostChannelNonce?: string;
  readonly virtualBridgeOrigin?: string;
  readonly initialContext?: {
    readonly chat?: readonly Record<string, unknown>[];
    readonly chatMetadata?: Record<string, unknown>;
    readonly chatCompletionSettings?: Record<string, unknown>;
    readonly isGenerating?: boolean;
  };
  /** Pre-hydrated storage keyed by `scriptId -> key -> value`. */
  readonly initialStorage?: Record<string, Record<string, string>>;
  readonly themeMode?: 'light' | 'dark';
}

export interface TavernSandboxHtmlOptions {
  readonly title?: string;
  readonly bootstrapJs?: string;
  readonly themeMode?: 'light' | 'dark';
}

/**
 * Defense-in-depth CSP for isolated tavern-compat sandboxes.
 */
export function buildTavernSandboxCsp(): string {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data:',
    "connect-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

function escapeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Generates the self-contained ES2022 bootstrap script executed inside the isolated sandbox
 * (or inside a Node `vm` context for deterministic unit testing).
 */
export function buildTavernHelperBootstrapJs(config: TavernShimBootstrapConfig): string {
  const safeConfig = escapeJsonForInlineScript({
    projectId: config.projectId,
    laneId: config.laneId,
    isIsolatedLane: config.isIsolatedLane,
    isolatedScriptId: config.isolatedScriptId ?? null,
    virtualBridgeOrigin: config.virtualBridgeOrigin ?? TAVERN_VIRTUAL_BRIDGE_ORIGIN,
    initialContext: {
      chat: config.initialContext?.chat ?? [],
      chatMetadata: config.initialContext?.chatMetadata ?? {},
      chatCompletionSettings: config.initialContext?.chatCompletionSettings ?? {},
      isGenerating: Boolean(config.initialContext?.isGenerating),
    },
    initialStorage: config.initialStorage ?? {},
  });
  const safeNonce = escapeJsonForInlineScript(config.hostChannelNonce ?? '');

  return `(function () {
  'use strict';
  if (globalThis.__closureTavernShim__) return;

  const CFG = ${safeConfig};
  const CHANNEL_NONCE = ${safeNonce};
  const BRIDGE_ORIGIN = CFG.virtualBridgeOrigin;
  const MAX_STORAGE_VALUE_CHARS = 262144;
  const MAX_STORAGE_KEYS_PER_SCRIPT = 512;
  const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  // Self-remove inline bootstrap <script> from DOM immediately so user scripts cannot read CHANNEL_NONCE.
  try { if (typeof document !== 'undefined' && document.currentScript && document.currentScript.parentNode) document.currentScript.parentNode.removeChild(document.currentScript); } catch (_) {}

  // Capture host bridge sender & serializers privately BEFORE any user script runs, then remove global hook.
  const injectedHostSend = typeof globalThis.__closureHostSend === 'function' ? globalThis.__closureHostSend : null;
  try { delete globalThis.__closureHostSend; } catch (_) {}
  const nativeConsoleLog = typeof console !== 'undefined' && typeof console.log === 'function' ? console.log.bind(console) : null;
  const nativeJsonStringify = JSON.stringify;
  const noncePrefix = CHANNEL_NONCE ? ('__CLOSURE_TAVERN_MSG_' + CHANNEL_NONCE + '__:') : '';

  // Defensive purge of any accidental host/Node/WebRTC globals (belt-and-suspenders over sandbox:true & session WebRTC policy)
  for (const forbidden of [
    'closureDesktop', 'require', 'module', 'exports', 'process',
    'RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection',
  ]) {
    try {
      if (forbidden in globalThis) {
        Object.defineProperty(globalThis, forbidden, { value: undefined, configurable: false, writable: false });
      }
    } catch (_) {}
  }

  function postToHost(msg) {
    if (injectedHostSend) {
      injectedHostSend(msg);
    } else if (noncePrefix && nativeConsoleLog) {
      nativeConsoleLog(noncePrefix + nativeJsonStringify(msg));
    }
  }

  let currentScriptId = CFG.isIsolatedLane && CFG.isolatedScriptId ? CFG.isolatedScriptId : 'shared-lane';
  let seqCounter = 0;
  function nextId(prefix) {
    seqCounter += 1;
    return prefix + '_' + CFG.laneId + '_' + seqCounter;
  }
${buildShimCoreRuntimeJs()}
${buildShimFetchAndRpcJs()}

  globalThis.__closureTavernShim__ = Object.freeze({
    projectId: CFG.projectId,
    laneId: CFG.laneId,
    isIsolatedLane: CFG.isIsolatedLane,
    getScriptStorage: (sid) => createScopedStorageProxy(sid),
    getLoadedScripts: () => [...loadedScripts],
    getRegisteredButtons: () => [...registeredButtons.values()],
    unloadScript,
  });

  postToHost({ type: 'sandbox:ready', projectId: CFG.projectId, laneId: CFG.laneId });
})();`;
}

/**
 * Generates the isolated HTML shell loaded into a sandboxed `WebContentsView`.
 * Zero external CDN assets; preserves native Chromium DOM + Canvas 2D and panel root.
 */
export function buildTavernSandboxHtml(options: TavernSandboxHtmlOptions): string {
  const csp = buildTavernSandboxCsp();
  const title = (options.title ?? 'Closure Tavern Sandbox').replace(/[<>&"]/g, '');
  const bg = options.themeMode === 'light' ? '#ffffff' : '#18181b';
  const fg = options.themeMode === 'light' ? '#18181b' : '#f4f4f5';
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<title>${title}</title>`,
    `<style>html,body{margin:0;padding:0;width:100%;height:100%;background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif;overflow:auto;}#send_textarea{position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;}</style>`,
    '</head>',
    '<body>',
    '<div id="tavern-sandbox-root"><div id="tavern-panel-host"></div></div>',
    '<textarea id="send_textarea" aria-hidden="true" tabindex="-1"></textarea>',
    ...(options.bootstrapJs ? [`<script>${options.bootstrapJs}</script>`] : []),
    '</body>',
    '</html>',
  ].join('\n');
}
