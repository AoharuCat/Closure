import {
  IPC_CHANNEL_REGISTRY,
  type IpcFunctionalDomain,
} from '@closure/shared-contracts/ipc/channelRegistry';
import { registerLazyGuardedIpc, type GuardedIpcFramePolicy } from '../security/guardedIpc';
import type { ipcMain } from 'electron';

export type MainFeatureDisposePhase = 'begin-quit' | 'native-drain' | 'global-drain' | 'final-quit';

export type MainFeatureDisposer = () => void | Promise<void>;

export interface MainFeatureActivationContext {
  readonly registerDisposer: (phase: MainFeatureDisposePhase, fn: MainFeatureDisposer) => void;
}

export interface MainFeatureModule {
  readonly id: string;
  readonly domains?: readonly IpcFunctionalDomain[];
  readonly channelPrefixes?: readonly string[];
  readonly channels?: readonly string[];
  readonly excludeChannels?: readonly string[];
  readonly frame?: GuardedIpcFramePolicy;
  readonly channelFrames?: Readonly<Record<string, GuardedIpcFramePolicy>>;
  readonly activate: (ctx: MainFeatureActivationContext) => Promise<void>;
}

export interface MainFeatureRegistryOptions {
  readonly ipc?: Pick<typeof ipcMain, 'handle'> & Partial<Pick<typeof ipcMain, 'removeHandler'>>;
  readonly requireRegisteredChannel?: boolean;
  readonly onError?: (moduleId: string, err: unknown) => void;
}

interface RegisteredModuleEntry {
  readonly module: MainFeatureModule;
  readonly channels: readonly string[];
  readonly stubDisposers: Array<() => void>;
  readonly disposers: Map<MainFeatureDisposePhase, MainFeatureDisposer[]>;
  state: 'idle' | 'activating' | 'active' | 'failed';
  inflight: Promise<void> | undefined;
}

/** Define a typed lazy main-process feature module manifest. */
export function defineMainFeatureModule(manifest: MainFeatureModule): MainFeatureModule {
  return Object.freeze(manifest);
}

/** Derive deduplicated invoke channels from `IPC_CHANNEL_REGISTRY` plus explicit entries. */
export function resolveMainFeatureChannels(module: MainFeatureModule): readonly string[] {
  const excluded = new Set(module.excludeChannels ?? []);
  const domains = module.domains ? new Set(module.domains) : null;
  const prefixes = module.channelPrefixes ?? [];
  const resolved = new Set<string>();

  for (const entry of IPC_CHANNEL_REGISTRY) {
    if (entry.transport !== 'invoke') continue;
    const matchDomain = domains !== null && domains.has(entry.domain);
    if (matchDomain) {
      for (const ch of entry.channels) {
        if (!excluded.has(ch)) resolved.add(ch);
      }
      continue;
    }
    if (prefixes.length > 0) {
      for (const ch of entry.channels) {
        if (!excluded.has(ch) && prefixes.some((prefix) => ch.startsWith(prefix))) {
          resolved.add(ch);
        }
      }
    }
  }

  for (const ch of module.channels ?? []) {
    if (!excluded.has(ch)) resolved.add(ch);
  }

  return Object.freeze([...resolved].sort());
}

/**
 * Coordinates lazy-on-invoke IPC stub installation, single-flight module activation,
 * and zero-cost shutdown disposal (unactivated modules are 0ms no-ops on quit).
 */
export class MainFeatureRegistry {
  private readonly entries = new Map<string, RegisteredModuleEntry>();
  private readonly channelOwners = new Map<string, string>();
  private readonly options: MainFeatureRegistryOptions;

  constructor(options: MainFeatureRegistryOptions = {}) {
    this.options = options;
  }

  register(module: MainFeatureModule): void {
    if (this.entries.has(module.id)) {
      throw new Error(`MainFeatureRegistry: duplicate module id "${module.id}"`);
    }
    const channels = resolveMainFeatureChannels(module);
    for (const channel of channels) {
      const existingOwner = this.channelOwners.get(channel);
      if (existingOwner) {
        throw new Error(
          `MainFeatureRegistry: channel "${channel}" already claimed by "${existingOwner}" (conflict with "${module.id}")`,
        );
      }
    }

    const entry: RegisteredModuleEntry = {
      module,
      channels,
      stubDisposers: [],
      disposers: new Map(),
      state: 'idle',
      inflight: undefined,
    };

    for (const channel of channels) {
      this.channelOwners.set(channel, module.id);
      const frame = module.channelFrames?.[channel] ?? module.frame ?? 'main';
      entry.stubDisposers.push(
        registerLazyGuardedIpc(channel, {
          frame,
          ...(this.options.ipc ? { ipc: this.options.ipc } : {}),
          ...(this.options.requireRegisteredChannel !== undefined
            ? { requireRegisteredChannel: this.options.requireRegisteredChannel }
            : {}),
          activate: () => this.activate(module.id),
        }),
      );
    }

    this.entries.set(module.id, entry);
  }

  registerAll(modules: readonly MainFeatureModule[]): void {
    for (const mod of modules) this.register(mod);
  }

  isActivated(id: string): boolean {
    return this.entries.get(id)?.state === 'active';
  }

  getActivatedIds(): readonly string[] {
    const out: string[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.state === 'active' || entry.state === 'activating') out.push(id);
    }
    return out;
  }

  getRegisteredChannelCount(): number {
    return this.channelOwners.size;
  }

  activate(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) {
      return Promise.reject(new Error(`MainFeatureRegistry: unknown module "${id}"`));
    }
    if (entry.state === 'active') return Promise.resolve();
    if (entry.inflight) return entry.inflight;

    entry.state = 'activating';
    const ctx: MainFeatureActivationContext = {
      registerDisposer: (phase, fn) => {
        const list = entry.disposers.get(phase);
        if (list) list.push(fn);
        else entry.disposers.set(phase, [fn]);
      },
    };

    let flight: Promise<void>;
    try {
      flight = Promise.resolve(entry.module.activate(ctx));
    } catch (err) {
      entry.state = 'failed';
      entry.inflight = undefined;
      return Promise.reject(err);
    }

    const wrapped = flight.then(
      () => {
        entry.state = 'active';
        entry.inflight = undefined;
      },
      (err) => {
        entry.state = 'failed';
        entry.inflight = undefined;
        throw err;
      },
    );

    entry.inflight = wrapped;
    return wrapped;
  }

  /**
   * Run disposers for the given phase ONLY on modules that were activated (or mid-activation).
   * Unactivated modules are a 0ms no-op with zero dynamic `import()` calls.
   */
  async disposeActivated(phase: MainFeatureDisposePhase): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const [id, entry] of this.entries) {
      if (entry.state !== 'active' && entry.state !== 'activating') continue;
      const list = entry.disposers.get(phase);
      if (!list || list.length === 0) continue;
      const snapshot = list.splice(0);
      for (const fn of snapshot) {
        try {
          const result = fn();
          if (result !== undefined && typeof (result as PromiseLike<void>).then === 'function') {
            tasks.push(
              Promise.resolve(result).catch((err) => {
                if (this.options.onError) {
                  this.options.onError(id, err);
                }
              }),
            );
          }
        } catch (err) {
          if (this.options.onError) {
            this.options.onError(id, err);
          }
        }
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  /** Remove all still-unactivated lazy stubs synchronously (used in tests / teardown). */
  disposeStubs(): void {
    for (const entry of this.entries.values()) {
      for (const fn of entry.stubDisposers.splice(0)) fn();
    }
    this.channelOwners.clear();
  }
}
