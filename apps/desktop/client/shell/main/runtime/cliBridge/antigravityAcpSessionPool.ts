import type {
  CliGenerationMessage,
  CliTurnInput,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import type { AcpMultiplexSessionHandle } from './antigravityAcpClient';
import {
  acpSha256Hex as sha256Hex,
  areAcpToolFacesEqual,
  canonicalAcpStringify as canonicalStringify,
  computeAcpSessionBaseConfigSignature,
  computeAcpSessionConfigSignature,
  isSafeNonSecurityToolShrink,
  normalizeAcpPathKey as normalizePathKey,
  type AcpSessionConfigSignatureInput,
} from './antigravityAcpSessionPolicy';
import type { AntigravityAcpMcpTurnBinding } from './antigravityAcpMcpHttp';

export {
  areAcpToolFacesEqual,
  computeAcpSessionBaseConfigSignature,
  computeAcpSessionConfigSignature,
  isSafeNonSecurityToolShrink,
  type AcpSessionConfigSignatureInput,
};

export const DEFAULT_ACP_SESSION_POOL_IDLE_TTL_MS = 10 * 60_000;
export const DEFAULT_ACP_SESSION_POOL_MAX_ENTRIES = 8;
export const DEFAULT_ACP_RECENT_REFUSAL_TTL_MS = 15 * 60_000;

export function createAcpRecentRefusalTracker(
  ttlMs = DEFAULT_ACP_RECENT_REFUSAL_TTL_MS,
  nowFn: () => number = Date.now,
  maxEntries = 256,
) {
  const safeTtlMs = Math.max(1, ttlMs);
  const entries = new Map<string, number>();
  return {
    has(key: string): boolean {
      const ts = entries.get(key);
      if (ts === undefined) return false;
      if (nowFn() - ts > safeTtlMs) {
        entries.delete(key);
        return false;
      }
      return true;
    },
    record(key: string): void {
      entries.delete(key);
      entries.set(key, nowFn());
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
  };
}

function canonicalizeToolArguments(rawArgs: string): string {
  try {
    return `json:${canonicalStringify(JSON.parse(rawArgs))}`;
  } catch {
    return `raw:${rawArgs}`;
  }
}

/**
 * Computes a deterministic SHA-256 semantic hash over model-visible fields of a
 * `CliGenerationMessage` only, ignoring non-prompt Pi metadata (e.g. timestamps,
 * entry IDs, stopReason, reasoning annotations).
 */
export function hashCliGenerationMessage(message: CliGenerationMessage): string {
  const content =
    typeof message.content === 'string'
      ? { kind: 'string', text: message.content }
      : {
          kind: 'parts',
          items: message.content.map((part) =>
            part.type === 'text'
              ? { type: 'text', text: part.text }
              : {
                  type: 'image',
                  mimeType: part.image.mimeType,
                  sha256: sha256Hex(part.image.b64Json),
                },
          ),
        };

  const toolCalls =
    'toolCalls' in message && Array.isArray(message.toolCalls) && message.toolCalls.length > 0
      ? message.toolCalls.map((call) => ({
          id: call.id,
          name: call.name,
          canonicalArgs: canonicalizeToolArguments(call.arguments),
        }))
      : null;

  const toolCallId =
    'toolCallId' in message && typeof message.toolCallId === 'string' ? message.toolCallId : null;

  const isError = message.role === 'tool' ? Boolean(message.isError) : false;

  // `mapTranscriptToWire(..., { preserveToolFacts: true })` always populates
  // `parts: [{ type: 'text', text: output }]` on `ToolResultMessage`, whereas
  // `turnCommittedMessages` omits `parts` for text-only replies. Normalize pure
  // text-mirror `parts` whose concatenated text equals `message.content` to `null`
  // while still hashing any image part or divergent text parts verbatim.
  const isTextMirrorParts =
    Array.isArray(message.parts) &&
    message.parts.length > 0 &&
    typeof message.content === 'string' &&
    message.parts.every((part) => part.type === 'text') &&
    message.parts.map((part) => part.text).join('') === message.content;

  const parts =
    Array.isArray(message.parts) && message.parts.length > 0 && !isTextMirrorParts
      ? message.parts.map((part) =>
          part.type === 'text'
            ? { type: 'text', text: part.text }
            : {
                type: 'image',
                mimeType: part.mimeType,
                sha256: sha256Hex(part.data),
              },
        )
      : null;

  return sha256Hex(
    canonicalStringify({
      role: message.role,
      content,
      toolCalls,
      toolCallId,
      isError,
      parts,
    }),
  );
}

export function hashCliGenerationMessages(
  messages: readonly CliGenerationMessage[],
): readonly string[] {
  return messages.map(hashCliGenerationMessage);
}

export interface AcpSessionAffinityInput {
  readonly projectPath: string;
  readonly nativeReference?: CliTurnInput['nativeReference'];
}

/**
 * Derives a stable cross-turn affinity key `(projectPath, conversationId)`.
 * Never uses per-turn `input.sessionId`. Regular PiDurable generation turns carry
 * an increasing `nativeReference.entryId = String(carrier.cutoff)`, so `entryId`
 * must NOT disqualify reuse; compaction-summary turns are filtered explicitly by
 * the adapter and historical edits/forks/compaction are guarded by prefix hashes.
 */
export function buildAcpSessionAffinityKey(input: AcpSessionAffinityInput): string | null {
  const conversationId = input.nativeReference?.conversationId?.trim();
  if (!conversationId || !input.projectPath) return null;
  return `${normalizePathKey(input.projectPath)}\0${conversationId}`;
}

export interface PoolableAcpMcpHttp {
  readonly serverUrl: string;
  rebindTurn(next: AntigravityAcpMcpTurnBinding | null): void;
  abortPending(): void;
  close(): Promise<void>;
}

export interface AcpSessionResourceBundle {
  readonly handle: AcpMultiplexSessionHandle;
  readonly mcpHttp?: PoolableAcpMcpHttp;
  readonly expectedMcpServerName: string | null;
  readonly bridgeId: string;
  readonly revokeBridgeSession: () => void;
}

/**
 * Idempotent fail-closed cleanup for a warm ACP session and its bound MCP HTTP server & bridge record:
 * 1. Synchronously disarms `mcpHttp.rebindTurn(null)` and `handle.rebindCallbacks(null)`.
 * 2. Retires the ACP session handle (triggers `onRetireStart` / `session/close`).
 * 3. Closes the loopback HTTP MCP listener.
 * 4. Revokes the bridge session record.
 */
export function createAcpSessionCleanup(
  bundle: AcpSessionResourceBundle,
): (reason?: unknown) => Promise<void> {
  let cleanupPromise: Promise<void> | undefined;
  return (reason?: unknown) => {
    if (cleanupPromise) return cleanupPromise;
    try {
      bundle.mcpHttp?.rebindTurn(null);
    } catch {
      // Best-effort disarm before async teardown.
    }
    try {
      bundle.handle.rebindCallbacks(null);
    } catch {
      // Best-effort disarm before async teardown.
    }
    cleanupPromise = (async () => {
      try {
        await bundle.handle.retire(reason).catch(() => {});
      } finally {
        try {
          await bundle.mcpHttp?.close().catch(() => {});
        } finally {
          try {
            bundle.revokeBridgeSession();
          } catch {
            // Best-effort registry revocation.
          }
        }
      }
    })();
    return cleanupPromise;
  };
}

export interface AcpSessionCheckoutRequest {
  readonly projectPath: string;
  readonly nativeReference?: CliTurnInput['nativeReference'];
  readonly configSignature: string;
  readonly baseConfigSignature?: string;
  readonly tools?: readonly PiNativeToolSpec[];
  readonly messages: readonly CliGenerationMessage[];
}

export interface CheckedOutAcpSession extends AcpSessionResourceBundle {
  readonly affinityKey: string;
  readonly configSignature: string;
  readonly exposedTools?: readonly PiNativeToolSpec[];
  readonly prefixLength: number;
  readonly suffixMessages: readonly CliGenerationMessage[];
  readonly lastOccupancy?: number;
  readonly warmedUp?: boolean;
  cleanup(reason?: unknown): Promise<void>;
}

export interface ParkAcpSessionInput extends AcpSessionResourceBundle {
  readonly projectPath: string;
  readonly nativeReference?: CliTurnInput['nativeReference'];
  readonly configSignature: string;
  readonly baseConfigSignature?: string;
  readonly exposedTools?: readonly PiNativeToolSpec[];
  readonly committedMessages: readonly CliGenerationMessage[];
  readonly lastOccupancy?: number;
  readonly warmedUp?: boolean;
}

export interface AntigravityAcpSessionPoolOptions {
  readonly idleTtlMs?: number;
  readonly maxEntries?: number;
}

interface ParkedSessionEntry extends AcpSessionResourceBundle {
  readonly affinityKey: string;
  readonly configSignature: string;
  readonly baseConfigSignature?: string;
  readonly exposedTools?: readonly PiNativeToolSpec[];
  readonly committedPrefixHashes: readonly string[];
  readonly lastOccupancy?: number;
  readonly warmedUp?: boolean;
  readonly cleanup: (reason?: unknown) => Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  detachAbortListener?: () => void;
}

export interface AntigravityAcpSessionPool {
  readonly size: number;
  checkout(request: AcpSessionCheckoutRequest): Promise<CheckedOutAcpSession | null>;
  park(input: ParkAcpSessionInput): Promise<boolean>;
  evict(affinityKey: string, reason?: unknown): Promise<void>;
  disposeAll(reason?: unknown): Promise<void>;
}

export function createAntigravityAcpSessionPool(
  options: AntigravityAcpSessionPoolOptions = {},
): AntigravityAcpSessionPool {
  const idleTtlMs = Math.max(1, options.idleTtlMs ?? DEFAULT_ACP_SESSION_POOL_IDLE_TTL_MS);
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_ACP_SESSION_POOL_MAX_ENTRIES);
  const parked = new Map<string, ParkedSessionEntry>();
  let disposed = false;

  const detachTimersAndListeners = (entry: ParkedSessionEntry): void => {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.detachAbortListener?.();
    entry.detachAbortListener = undefined;
  };

  const removeAndCleanup = async (entry: ParkedSessionEntry, reason?: unknown): Promise<void> => {
    if (parked.get(entry.affinityKey) === entry) {
      parked.delete(entry.affinityKey);
    }
    detachTimersAndListeners(entry);
    await entry.cleanup(reason);
  };

  const pool: AntigravityAcpSessionPool = {
    get size() {
      return parked.size;
    },

    async checkout(request: AcpSessionCheckoutRequest): Promise<CheckedOutAcpSession | null> {
      if (disposed) return null;
      const affinityKey = buildAcpSessionAffinityKey(request);
      if (!affinityKey) return null;

      const entry = parked.get(affinityKey);
      if (!entry) return null;

      // Remove immediately to guarantee exclusive ownership (no concurrent double-checkout).
      parked.delete(affinityKey);
      detachTimersAndListeners(entry);

      if (entry.handle.signal.aborted) {
        await entry.cleanup(entry.handle.signal.reason ?? new Error('cli-acp-session-aborted'));
        return null;
      }

      if (entry.configSignature !== request.configSignature) {
        const safeToolShrinkReuse =
          entry.baseConfigSignature !== undefined &&
          request.baseConfigSignature !== undefined &&
          entry.baseConfigSignature === request.baseConfigSignature &&
          entry.exposedTools !== undefined &&
          request.tools !== undefined &&
          (areAcpToolFacesEqual(entry.exposedTools, request.tools) ||
            isSafeNonSecurityToolShrink(entry.exposedTools, request.tools));
        if (!safeToolShrinkReuse) {
          await entry.cleanup(new Error('cli-acp-session-config-mismatch'));
          return null;
        }
      }

      const prefixLength = entry.committedPrefixHashes.length;
      if (prefixLength === 0 || request.messages.length <= prefixLength) {
        await entry.cleanup(new Error('cli-acp-session-prefix-mismatch'));
        return null;
      }

      for (let i = 0; i < prefixLength; i++) {
        if (hashCliGenerationMessage(request.messages[i]!) !== entry.committedPrefixHashes[i]) {
          await entry.cleanup(new Error('cli-acp-session-prefix-mismatch'));
          return null;
        }
      }

      return {
        affinityKey,
        configSignature: entry.configSignature,
        ...(entry.exposedTools !== undefined ? { exposedTools: entry.exposedTools } : {}),
        handle: entry.handle,
        mcpHttp: entry.mcpHttp,
        expectedMcpServerName: entry.expectedMcpServerName,
        bridgeId: entry.bridgeId,
        revokeBridgeSession: entry.revokeBridgeSession,
        prefixLength,
        suffixMessages: request.messages.slice(prefixLength),
        ...(entry.lastOccupancy !== undefined ? { lastOccupancy: entry.lastOccupancy } : {}),
        ...(entry.warmedUp === true ? { warmedUp: true } : {}),
        cleanup: entry.cleanup,
      };
    },

    async park(input: ParkAcpSessionInput): Promise<boolean> {
      const cleanup = createAcpSessionCleanup(input);
      // Immediately disarm callbacks and MCP turn dispatch on entry to parked state.
      try {
        input.mcpHttp?.rebindTurn(null);
      } catch {
        // Ignore disarm errors; fail-closed cleanup handles teardown if needed.
      }
      try {
        input.handle.rebindCallbacks(null);
      } catch {
        // Ignore disarm errors.
      }

      const affinityKey = buildAcpSessionAffinityKey(input);
      if (
        disposed ||
        !affinityKey ||
        input.handle.signal.aborted ||
        input.committedMessages.length === 0
      ) {
        await cleanup(
          disposed
            ? new DOMException('ACP session pool disposed', 'AbortError')
            : input.handle.signal.aborted
              ? input.handle.signal.reason
              : undefined,
        );
        return false;
      }

      // Loop to drain any concurrent same-key park() insertions so no entry is
      // ever silently overwritten in the map without running cleanup().
      while (parked.has(affinityKey)) {
        const existing = parked.get(affinityKey);
        if (!existing) break;
        await removeAndCleanup(existing, new Error('cli-acp-session-replaced'));
      }

      // Re-check after awaiting previous eviction in case pool disposed or handle aborted concurrently.
      if (disposed || input.handle.signal.aborted) {
        await cleanup(
          disposed
            ? new DOMException('ACP session pool disposed', 'AbortError')
            : input.handle.signal.reason,
        );
        return false;
      }

      const entry: ParkedSessionEntry = {
        affinityKey,
        configSignature: input.configSignature,
        ...(input.baseConfigSignature !== undefined
          ? { baseConfigSignature: input.baseConfigSignature }
          : {}),
        ...(input.exposedTools !== undefined
          ? { exposedTools: structuredClone(input.exposedTools) }
          : {}),
        committedPrefixHashes: hashCliGenerationMessages(input.committedMessages),
        ...(input.lastOccupancy !== undefined ? { lastOccupancy: input.lastOccupancy } : {}),
        ...(input.warmedUp === true ? { warmedUp: true } : {}),
        handle: input.handle,
        mcpHttp: input.mcpHttp,
        expectedMcpServerName: input.expectedMcpServerName,
        bridgeId: input.bridgeId,
        revokeBridgeSession: input.revokeBridgeSession,
        cleanup,
      };

      const onHandleAbort = () => {
        void removeAndCleanup(
          entry,
          entry.handle.signal.reason ?? new Error('cli-acp-session-aborted'),
        );
      };
      entry.handle.signal.addEventListener('abort', onHandleAbort, { once: true });
      entry.detachAbortListener = () => {
        entry.handle.signal.removeEventListener('abort', onHandleAbort);
      };

      const timer = setTimeout(() => {
        entry.idleTimer = undefined;
        void removeAndCleanup(
          entry,
          new DOMException('ACP parked session idle timeout', 'AbortError'),
        );
      }, idleTtlMs);
      timer.unref?.();
      entry.idleTimer = timer;

      parked.set(affinityKey, entry);

      // Enforce LRU bound: evict oldest parked sessions beyond maxEntries.
      while (parked.size > maxEntries) {
        const oldestKey = parked.keys().next().value;
        if (oldestKey === undefined || oldestKey === affinityKey) break;
        const oldest = parked.get(oldestKey);
        if (oldest) {
          await removeAndCleanup(oldest, new Error('cli-acp-session-lru-evicted'));
        } else {
          parked.delete(oldestKey);
        }
      }

      return true;
    },

    async evict(affinityKey: string, reason?: unknown): Promise<void> {
      const entry = parked.get(affinityKey);
      if (!entry) return;
      await removeAndCleanup(entry, reason);
    },

    async disposeAll(reason?: unknown): Promise<void> {
      disposed = true;
      const snapshot = [...parked.values()];
      parked.clear();
      const abortReason = reason ?? new DOMException('ACP session pool disposed', 'AbortError');
      await Promise.allSettled(
        snapshot.map((entry) => {
          detachTimersAndListeners(entry);
          return entry.cleanup(abortReason);
        }),
      );
    },
  };

  return pool;
}
