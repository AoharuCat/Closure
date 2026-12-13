import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  ChatGPTActionResult,
  ChatGPTAuthRef,
  ChatGPTCatalog,
  ChatGPTConnection,
  ChatGPTDesktopApi,
  ChatGPTLoginAttempt,
  ChatGPTLoginInput,
  ChatGPTSnapshot,
  ChatGPTRevocation,
  ModelRef,
} from '@closure/shared-contracts';
import {
  chatGPTLoginInputSchema,
  chatGPTConnectionInputSchema,
  chatGPTCancelInputSchema,
  chatGPTAuthRefSchema,
} from '@closure/shared-contracts/contracts/chatgpt';
import { ChatGPTStore } from './store';
import {
  ChatGPTFault,
  checkAbort,
  publicError,
  reportChatGPTFailure,
  type ChatGPTFailurePhase,
} from './errors';
import {
  AUTH_ORIGIN,
  DIRECT_SCOPE,
  RESOURCE,
  USAGE_URL,
  type ChatGPTCredential,
  type ChatGPTRegistration,
} from './types';
import type { ChatGPTOIDCVerifier } from './oidc';
import type { ChatGPTOAuthDriver } from './piOAuth';
import { fetchChatGPT, readChatGPTJSON, responseError } from './transport';

const catalogSchema = z.object({
  models: z
    .array(
      z.object({
        slug: z.string().min(1).max(256),
        display_name: z.string().min(1).max(256),
        visibility: z.string(),
      }),
    )
    .max(1000),
});
const CATALOG_MAX_BYTES = 1024 * 1024;
type Attempt = {
  owner: string;
  connectionId?: string;
  view: ChatGPTLoginAttempt;
  controller: AbortController;
};
export interface ChatGPTRequestLease {
  connectionId: string;
  registrationId: string;
  generation: number;
  accessToken: string;
  signal: AbortSignal;
  assertCurrent(): void;
  fetch: typeof fetch;
}
export interface ChatGPTModelCatalogReceipt {
  readonly connectionId: string;
  readonly registrationId: string;
  readonly models: readonly { readonly slug: string; readonly visibility: string }[];
}
export interface ChatGPTServiceOptions {
  store: ChatGPTStore;
  oauth: ChatGPTOAuthDriver;
  oidc: ChatGPTOIDCVerifier;
  fetch: typeof fetch;
  openExternal(url: string): Promise<void>;
  now?: () => number;
}

/** Main-only connection authority. No renderer, Agent loop, database or API-key fallback. */
export class ChatGPTService {
  private readonly now: () => number;
  private activeAttempt?: Attempt;
  private readonly loginWork = new Set<Promise<void>>();
  private readonly attempts = new Map<string, ChatGPTLoginAttempt>();
  private catalog: ChatGPTCatalog = { status: 'idle', models: [] };
  private catalogReceipt?: ChatGPTModelCatalogReceipt;
  private catalogRefresh?: {
    connectionId: string;
    epoch: number;
    connectionEpoch: number;
    promise: Promise<void>;
  };
  private readonly requests = new Map<string, Set<AbortController>>();
  private readonly requestWork = new Set<Promise<unknown>>();
  private readonly refreshes = new Map<string, Promise<ChatGPTCredential>>();
  private readonly refreshControllers = new Map<string, AbortController>();
  private readonly lifecycle = new AbortController();
  private closing?: Promise<void>;
  private initialized?: Promise<void>;
  private epoch = 0;
  private readonly connectionEpochs = new Map<string, number>();
  private catalogEpoch = 0;
  constructor(private readonly options: ChatGPTServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  private ready(): Promise<void> {
    if (this.lifecycle.signal.aborted) return Promise.reject(new ChatGPTFault('cancelled'));
    this.initialized ??= this.options.store
      .read()
      .then(async (doc) => {
        if (doc.pending.length || doc.registrations.some((row) => row.refreshPending))
          await this.options.store.update((current) => {
            current.pending = [];
            // Crash between provider rotation and durable replacement: old token is never retried.
            for (const row of current.registrations)
              if (row.refreshPending) {
                delete row.credential;
                row.refreshPending = false;
                row.status = 'reauth-required';
                row.generation++;
              }
          });
      })
      .catch((error) => {
        this.initialized = undefined;
        throw error;
      });
    return this.initialized;
  }
  private invalidate(id?: string): void {
    if (id) this.connectionEpochs.set(id, (this.connectionEpochs.get(id) ?? 0) + 1);
    else this.epoch++;
    if (id) this.refreshControllers.get(id)?.abort();
    if (!id || this.catalog.connectionId === id) {
      this.catalogEpoch++;
      this.catalog = { status: 'idle', models: [] };
      this.catalogReceipt = undefined;
      this.catalogRefresh = undefined;
    }
    for (const [connectionId, set] of this.requests)
      if (!id || connectionId === id) {
        for (const controller of set) controller.abort();
      }
  }
  private rowToPublic(row: ChatGPTRegistration): ChatGPTConnection {
    return {
      connectionId: row.id,
      authRef: `chatgpt-plan:v1:${row.id}`,
      label: row.label,
      ...(row.identity.email ? { email: row.identity.email } : {}),
      identity: 'verified',
      plan: row.plan,
      status: row.status,
      remoteRevocation: row.remoteRevocation,
    };
  }
  async snapshot(owner: string): Promise<ChatGPTSnapshot> {
    await this.ready();
    const doc = await this.options.store.read();
    return {
      connections: doc.registrations.map((row) => this.rowToPublic(row)),
      planNoticeRequired:
        !doc.planNoticeAcknowledged &&
        doc.registrations.some(
          (row) =>
            row.id === doc.selectedId && row.status === 'connected' && row.plan === 'authorized',
        ),
      ...(doc.selectedId ? { selectedConnectionId: doc.selectedId } : {}),
      ...(this.attempts.has(owner) ? { attempt: structuredClone(this.attempts.get(owner)!) } : {}),
      catalog: structuredClone(this.catalog),
    };
  }
  private async action(
    owner: string,
    work: () => Promise<void | ChatGPTRevocation>,
  ): Promise<ChatGPTActionResult> {
    let phase: ChatGPTFailurePhase = 'service-ready';
    try {
      await this.ready();
      phase = 'service-action';
      const revocation = await work();
      phase = 'service-snapshot';
      return {
        ok: true,
        snapshot: await this.snapshot(owner),
        ...(revocation ? { revocation } : {}),
      };
    } catch (error) {
      const code = publicError(error);
      reportChatGPTFailure(phase, code);
      try {
        return { ok: false, error: code, snapshot: await this.snapshot(owner) };
      } catch {
        return { ok: false, error: code };
      }
    }
  }
  /** owner must come from a trusted main webContents identity, never request payload. */
  forOwner(owner: string): ChatGPTDesktopApi {
    return {
      getChatGPTSnapshot: () => this.action(owner, async () => undefined),
      startChatGPTLogin: (input) =>
        this.action(owner, async () => {
          await this.startLogin(owner, input ?? {});
        }),
      cancelChatGPTLogin: (input) =>
        this.action(owner, async () => {
          const parsed = chatGPTCancelInputSchema.safeParse(input);
          if (!parsed.success) throw new ChatGPTFault('invalid-input');
          if (
            this.activeAttempt?.owner !== owner ||
            this.activeAttempt.view.attemptId !== parsed.data.attemptId
          )
            throw new ChatGPTFault('not-found');
          this.cancelOwner(owner);
        }),
      selectChatGPTConnection: (input) =>
        this.action(owner, async () => {
          const id = this.parseId(input);
          let changed = false;
          await this.options.store.update(
            (doc) => {
              const row = doc.registrations.find((row) => row.id === id);
              if (!row) throw new ChatGPTFault('not-found');
              if (row.status !== 'connected' || !row.credential)
                throw new ChatGPTFault('reauth-required');
              if (doc.selectedId !== id) {
                doc.selectedId = id;
                doc.selectionGeneration++;
                changed = true;
              }
            },
            undefined,
            undefined,
            () => {
              if (changed) this.invalidate();
            },
          );
        }),
      disconnectChatGPTConnection: (input) =>
        this.action(owner, async () => this.disconnect(this.parseId(input), false)),
      deleteChatGPTConnection: (input) =>
        this.action(owner, async () => this.disconnect(this.parseId(input), true)),
      refreshChatGPTModels: () => this.action(owner, () => this.refreshModels()),
      openChatGPTUsage: () => this.action(owner, () => this.options.openExternal(USAGE_URL)),
      acknowledgeChatGPTPlanNotice: () =>
        this.action(owner, async () => {
          await this.options.store.update((doc) => {
            if (
              !doc.registrations.some(
                (row) =>
                  row.id === doc.selectedId &&
                  row.status === 'connected' &&
                  row.plan === 'authorized',
              )
            )
              throw new ChatGPTFault('plan-not-authorized');
            doc.planNoticeAcknowledged = true;
          });
        }),
    };
  }
  private parseId(input: unknown): string {
    const parsed = chatGPTConnectionInputSchema.safeParse(input);
    if (!parsed.success) throw new ChatGPTFault('invalid-input');
    return parsed.data.connectionId;
  }
  private async startLogin(owner: string, input: ChatGPTLoginInput): Promise<void> {
    checkAbort(this.lifecycle.signal);
    const parsed = chatGPTLoginInputSchema.safeParse(input);
    if (!parsed.success) throw new ChatGPTFault('invalid-input');
    if (this.activeAttempt) throw new ChatGPTFault('login-busy');
    const attempt: Attempt = {
      owner,
      connectionId: parsed.data.connectionId,
      controller: new AbortController(),
      view: { attemptId: randomUUID(), status: 'pending' },
    };
    this.activeAttempt = attempt;
    this.attempts.set(owner, attempt.view);
    // Completion is observed through the owner's public attempt; rejection never escapes detached work.
    const work = this.finishLogin(attempt, parsed.data);
    this.loginWork.add(work);
    void work.then(
      () => this.loginWork.delete(work),
      () => this.loginWork.delete(work),
    );
  }
  private async finishLogin(attempt: Attempt, input: ChatGPTLoginInput): Promise<void> {
    const signal = AbortSignal.any([
      attempt.controller.signal,
      this.lifecycle.signal,
      AbortSignal.timeout(5 * 60_000),
    ]);
    const guard = () => {
      checkAbort(signal);
      if (this.activeAttempt !== attempt || attempt.view.status !== 'pending')
        throw new ChatGPTFault('cancelled');
    };
    let phase: ChatGPTFailurePhase = 'login-store';
    try {
      const doc = await this.options.store.read();
      guard();
      const returning = input.connectionId
        ? doc.registrations.find((row) => row.id === input.connectionId)
        : undefined;
      if (input.connectionId && !returning) throw new ChatGPTFault('not-found');
      const expectedGeneration = returning?.generation;
      // Includes registrations the add-account flow may rediscover after its browser round-trip.
      const initialRegistrations = new Map(
        doc.registrations.map((row) => [row.clientId, { id: row.id, generation: row.generation }]),
      );
      let issuedFence: { id: string; generation: number } | undefined;
      let issued: string | undefined;
      phase = 'login-oauth';
      const result = await this.options.oauth.login({
        hostId: doc.hostId,
        signal,
        enablePlan: input.enablePlan === true,
        ...(returning
          ? {
              registration: {
                clientId: returning.clientId,
                ...(returning.credential ? { idTokenHint: returning.credential.idToken } : {}),
              },
            }
          : {}),
        onBrowserFallback: (fallback) => {
          if (this.activeAttempt !== attempt || attempt.view.status !== 'pending' || signal.aborted)
            return;
          attempt.view.browserFallback = {
            reasonCode: fallback.reasonCode,
            authorizeUrl: fallback.authorizeUrl,
          };
        },
        onIssuedClient: async (clientId) => {
          guard();
          if (
            !clientId.trim() ||
            clientId === 'dynamic_agent_client' ||
            issued ||
            (returning && returning.clientId !== clientId)
          )
            throw new ChatGPTFault('identity-mismatch');
          phase = 'login-issued-client';
          await this.options.store.update(
            (current) => {
              const initial = initialRegistrations.get(clientId);
              const found = current.registrations.find((row) => row.clientId === clientId);
              if (
                initial
                  ? !found || found.id !== initial.id || found.generation !== initial.generation
                  : found !== undefined
              )
                throw new ChatGPTFault('stale-request');
              issuedFence = found ? { id: found.id, generation: found.generation } : undefined;
              current.pending.push({ attemptId: attempt.view.attemptId, clientId });
            },
            signal,
            guard,
          );
          issued = clientId;
          phase = 'login-oauth';
        },
      });
      guard();
      if (
        !issued ||
        result.credential.clientId !== issued ||
        result.credential.expires <= this.now()
      )
        throw new ChatGPTFault('invalid-identity');
      phase = 'login-identity';
      const identity = await this.options.oidc.verify(
        result.credential.idToken,
        issued,
        result.nonce,
        signal,
      );
      guard();
      if (
        identity.issuer !== AUTH_ORIGIN ||
        (returning &&
          (identity.subject !== returning.identity.subject ||
            identity.issuer !== returning.identity.issuer))
      )
        throw new ChatGPTFault('identity-mismatch');
      phase = 'login-commit';
      await this.options.store.update(
        (current) => {
          const issuedRegistration = current.registrations.find((row) => row.clientId === issued);
          if (
            issuedFence
              ? !issuedRegistration ||
                issuedRegistration.id !== issuedFence.id ||
                issuedRegistration.generation !== issuedFence.generation
              : issuedRegistration !== undefined
          )
            throw new ChatGPTFault('stale-request');
          const previous = returning
            ? current.registrations.find(
                (row) => row.id === returning.id && row.generation === expectedGeneration,
              )
            : current.registrations.find(
                (row) =>
                  row.clientId === issued &&
                  row.identity.issuer === identity.issuer &&
                  row.identity.subject === identity.subject,
              );
          if (returning && !previous) throw new ChatGPTFault('stale-request');
          if (
            current.registrations.some(
              (row) => row.clientId === issued && row.identity.subject !== identity.subject,
            )
          )
            throw new ChatGPTFault('identity-mismatch');
          const id = previous?.id ?? randomUUID();
          const suffix = ` · ${id.slice(-8)}`;
          const row: ChatGPTRegistration = {
            id,
            registrationId: previous?.registrationId ?? randomUUID(),
            clientId: issued!,
            identity,
            label:
              previous?.label ??
              `${(identity.email ?? 'ChatGPT').slice(0, 256 - suffix.length)}${suffix}`,
            generation: (previous?.generation ?? -1) + 1,
            refreshPending: false,
            credential: result.credential,
            status: 'connected',
            plan: result.credential.scopes.includes(DIRECT_SCOPE) ? 'authorized' : 'not-authorized',
            remoteRevocation: 'not-requested',
          };
          if (previous) current.registrations[current.registrations.indexOf(previous)] = row;
          else current.registrations.push(row);
          current.pending = current.pending.filter(
            (row) => row.attemptId !== attempt.view.attemptId,
          );
          current.selectedId = id;
          current.selectionGeneration++;
        },
        signal,
        guard,
        () => {
          this.invalidate();
          delete attempt.view.browserFallback;
          attempt.view.status = 'succeeded';
        },
      );
    } catch (error) {
      if (attempt.view.status === 'pending') {
        delete attempt.view.browserFallback;
        attempt.view.error = signal.aborted
          ? attempt.controller.signal.aborted
            ? 'cancelled'
            : 'timeout'
          : publicError(error);
        attempt.view.status = attempt.view.error === 'cancelled' ? 'cancelled' : 'failed';
        reportChatGPTFailure(phase, attempt.view.error);
      }
    } finally {
      if (this.activeAttempt === attempt) this.activeAttempt = undefined;
      // Pending issuance is not a verified registration. Only live exchange attempts retain it.
      try {
        await this.options.store.update((current) => {
          current.pending = current.pending.filter(
            (row) => row.attemptId !== attempt.view.attemptId,
          );
        });
      } catch {
        /* No credential readiness is inferred from cleanup. Original finite outcome remains. */
      }
    }
  }
  cancelOwner(owner: string): void {
    if (this.activeAttempt?.owner === owner) {
      delete this.activeAttempt.view.browserFallback;
      this.activeAttempt.view.status = 'cancelled';
      this.activeAttempt.view.error = 'cancelled';
      this.activeAttempt.controller.abort();
      this.activeAttempt = undefined;
    }
  }

  private async credential(id: string): Promise<ChatGPTCredential> {
    const current = await this.options.store.read(),
      row = current.registrations.find((row) => row.id === id);
    if (!row || row.status !== 'connected' || !row.credential)
      throw new ChatGPTFault('reauth-required');
    if (row.plan !== 'authorized') throw new ChatGPTFault('plan-not-authorized');
    const existing = this.refreshes.get(id);
    if (existing) return existing;
    if (row.refreshPending) throw new ChatGPTFault('reauth-required');
    if (row.credential.expires > this.now() + 60_000) return row.credential;
    const connectionEpoch = this.connectionEpochs.get(id) ?? 0;
    const controller = new AbortController();
    this.refreshControllers.set(id, controller);
    const signal = AbortSignal.any([
      this.lifecycle.signal,
      controller.signal,
      AbortSignal.timeout(120_000),
    ]);
    const guard = () => {
      checkAbort(signal);
      if ((this.connectionEpochs.get(id) ?? 0) !== connectionEpoch)
        throw new ChatGPTFault('stale-request');
    };
    const TERMINAL_REFRESH_FAULTS = new Set<string>([
      'reauth-required',
      'identity-mismatch',
      'invalid-identity',
      'plan-not-authorized',
    ]);
    const work = async () => {
      let rotationStarted = false;
      let refreshObtained = false;
      try {
        await this.options.store.update(
          (doc) => {
            const found = doc.registrations.find((item) => item.id === id);
            if (
              !found ||
              found.generation !== row.generation ||
              found.refreshPending ||
              found.status !== 'connected'
            )
              throw new ChatGPTFault('stale-request');
            found.refreshPending = true;
          },
          signal,
          guard,
        );
        rotationStarted = true;
        const next = await this.options.oauth.refresh(row.credential!, signal);
        refreshObtained = true;
        guard();
        if (next.clientId !== row.clientId || next.expires <= this.now())
          throw new ChatGPTFault('identity-mismatch');
        if (next.idToken !== row.credential!.idToken) {
          const identity = await this.options.oidc.verify(
            next.idToken,
            row.clientId,
            undefined,
            signal,
          );
          if (identity.subject !== row.identity.subject || identity.issuer !== row.identity.issuer)
            throw new ChatGPTFault('identity-mismatch');
        }
        await this.options.store.update(
          (doc) => {
            const found = doc.registrations.find((item) => item.id === id);
            if (
              !found ||
              found.generation !== row.generation ||
              !found.refreshPending ||
              found.status !== 'connected'
            )
              throw new ChatGPTFault('stale-request');
            found.credential = next;
            found.generation++;
            found.refreshPending = false;
            found.plan = next.scopes.includes(DIRECT_SCOPE) ? 'authorized' : 'not-authorized';
          },
          signal,
          guard,
        );
        if (!next.scopes.includes(DIRECT_SCOPE)) throw new ChatGPTFault('plan-not-authorized');
        return next;
      } catch (error) {
        if (rotationStarted) {
          const terminal =
            refreshObtained ||
            (error instanceof ChatGPTFault && TERMINAL_REFRESH_FAULTS.has(error.code));
          await this.options.store.update((doc) => {
            const found = doc.registrations.find((item) => item.id === id);
            if (found?.generation === row.generation && found.refreshPending) {
              if (terminal) {
                delete found.credential;
                found.status = 'reauth-required';
                found.generation++;
              }
              found.refreshPending = false;
            }
          });
        }
        throw error;
      }
    };
    const promise = work();
    this.refreshes.set(id, promise);
    try {
      return await promise;
    } finally {
      if (this.refreshes.get(id) === promise) {
        this.refreshes.delete(id);
        this.refreshControllers.delete(id);
      }
    }
  }

  withRequestLease<T>(
    authRef: ChatGPTAuthRef,
    parentSignal: AbortSignal,
    use: (lease: ChatGPTRequestLease) => Promise<T>,
  ): Promise<T> {
    if (this.lifecycle.signal.aborted) return Promise.reject(new ChatGPTFault('cancelled'));
    // Track the actual callback and its settlement before the first admission await.
    const work = this.runRequestLease(authRef, parentSignal, use);
    this.requestWork.add(work);
    void work.then(
      () => this.requestWork.delete(work),
      () => this.requestWork.delete(work),
    );
    return work;
  }

  private async runRequestLease<T>(
    authRef: ChatGPTAuthRef,
    parentSignal: AbortSignal,
    use: (lease: ChatGPTRequestLease) => Promise<T>,
  ): Promise<T> {
    await this.ready();
    if (!chatGPTAuthRefSchema.safeParse(authRef).success) throw new ChatGPTFault('invalid-input');
    const id = authRef.slice('chatgpt-plan:v1:'.length),
      epoch = this.epoch;
    const connectionEpoch = this.connectionEpochs.get(id) ?? 0;
    const controller = new AbortController(),
      signal = AbortSignal.any([parentSignal, controller.signal, this.lifecycle.signal]);
    const set = this.requests.get(id) ?? new Set<AbortController>();
    set.add(controller);
    this.requests.set(id, set);
    const assertCurrent = () => {
      checkAbort(signal);
      if (this.epoch !== epoch || (this.connectionEpochs.get(id) ?? 0) !== connectionEpoch)
        throw new ChatGPTFault('stale-request');
    };
    try {
      assertCurrent();
      const before = await this.options.store.read();
      assertCurrent();
      if (before.selectedId !== id) throw new ChatGPTFault('stale-request');
      const credential = await this.awaitCredential(id, signal);
      assertCurrent();
      const after = await this.options.store.read();
      assertCurrent();
      const row = after.registrations.find((row) => row.id === id);
      if (!row?.credential || row.status !== 'connected' || after.selectedId !== id)
        throw new ChatGPTFault('stale-request');
      const result = await use({
        connectionId: id,
        registrationId: row.registrationId,
        generation: row.generation,
        accessToken: credential.access,
        signal,
        assertCurrent,
        fetch: this.options.fetch,
      });
      assertCurrent();
      return result;
    } finally {
      set.delete(controller);
      if (set.size === 0) this.requests.delete(id);
    }
  }

  /** Detach just this consumer on abort; the registration's one rotation still persists once. */
  private awaitCredential(id: string, signal: AbortSignal): Promise<ChatGPTCredential> {
    const work = this.credential(id);
    return new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        try {
          checkAbort(signal);
        } catch (error) {
          reject(error);
        }
      };
      signal.addEventListener('abort', abort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener('abort', abort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
      if (signal.aborted) abort();
    });
  }

  /** Coalesce automatic catalog refreshes per connection epoch; caller abort detaches only that caller. */
  private awaitCatalogRefresh(id: string, signal: AbortSignal): Promise<void> {
    const epoch = this.epoch;
    const connectionEpoch = this.connectionEpochs.get(id) ?? 0;
    let active = this.catalogRefresh;
    if (
      !active ||
      active.connectionId !== id ||
      active.epoch !== epoch ||
      active.connectionEpoch !== connectionEpoch
    ) {
      const entry = {
        connectionId: id,
        epoch,
        connectionEpoch,
        promise: this.refreshModels(undefined, id).finally(() => {
          if (this.catalogRefresh === entry) this.catalogRefresh = undefined;
        }),
      };
      this.catalogRefresh = entry;
      active = entry;
    }
    const work = active.promise;
    return new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        try {
          checkAbort(signal);
        } catch (error) {
          reject(error);
        }
      };
      signal.addEventListener('abort', abort, { once: true });
      work.then(
        () => {
          signal.removeEventListener('abort', abort);
          resolve();
        },
        (error) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
      if (signal.aborted) abort();
    });
  }

  /** Main-only selection evidence. Public snapshots/config cannot supply registration or limits. */
  async readSelectedModel(
    ref: ModelRef,
    signal: AbortSignal,
  ): Promise<{
    authRef: ChatGPTAuthRef;
    connectionId: string;
    registrationId: string;
    catalog: ChatGPTModelCatalogReceipt;
  }> {
    checkAbort(signal);
    await this.ready();
    checkAbort(signal);
    const doc = await this.options.store.read();
    const id = doc.selectedId;
    if (!id) throw new ChatGPTFault('reauth-required');
    if (ref.keyId !== id) throw new ChatGPTFault('stale-request');
    const row = doc.registrations.find((item) => item.id === id);
    if (!row || row.status !== 'connected') throw new ChatGPTFault('reauth-required');
    if (row.plan !== 'authorized') throw new ChatGPTFault('plan-not-authorized');
    const previousCatalog = this.catalogReceipt;
    if (
      this.catalog.status !== 'ready' ||
      !previousCatalog ||
      previousCatalog.connectionId !== id ||
      previousCatalog.registrationId !== row.registrationId
    )
      await this.awaitCatalogRefresh(id, signal);
    const authRef = chatGPTAuthRefSchema.parse('chatgpt-plan:v1:' + id);
    return this.withRequestLease(authRef, signal, async (lease) => {
      const catalog = this.catalogReceipt;
      if (
        !catalog ||
        this.catalog.status !== 'ready' ||
        catalog.connectionId !== lease.connectionId ||
        catalog.registrationId !== lease.registrationId
      )
        throw new ChatGPTFault('stale-request');
      if (
        !catalog.models.some((model) => model.slug === ref.modelId && model.visibility === 'list')
      )
        throw new ChatGPTFault('not-eligible');
      lease.assertCurrent();
      return {
        authRef,
        connectionId: lease.connectionId,
        registrationId: lease.registrationId,
        catalog: structuredClone(catalog),
      };
    });
  }

  private async refreshModels(
    parentSignal?: AbortSignal,
    expectedConnectionId?: string,
  ): Promise<void> {
    const current = await this.options.store.read();
    if (expectedConnectionId !== undefined && current.selectedId !== expectedConnectionId)
      throw new ChatGPTFault('stale-request');
    if (!current.selectedId) throw new ChatGPTFault('not-found');
    const id = current.selectedId,
      epoch = ++this.catalogEpoch;
    this.catalog = { status: 'loading', connectionId: id, models: [] };
    this.catalogReceipt = undefined;
    try {
      const signal = AbortSignal.any([
        AbortSignal.timeout(120_000),
        ...(parentSignal ? [parentSignal] : []),
      ]);
      const result = await this.withRequestLease(`chatgpt-plan:v1:${id}`, signal, async (lease) => {
        const response = await fetchChatGPT(this.options.fetch, `${RESOURCE}/models`, {
          signal: lease.signal,
          headers: { authorization: `Bearer ${lease.accessToken}`, accept: 'application/json' },
        });
        if (!response.ok) {
          let data: unknown;
          try {
            data = await readChatGPTJSON(response, lease.signal);
          } catch {
            lease.assertCurrent();
            throw responseError(response.status);
          }
          lease.assertCurrent();
          const code = z
            .object({
              detail: z.object({ code: z.string().optional() }).optional(),
              error: z.object({ code: z.string().optional() }).optional(),
            })
            .safeParse(data);
          throw responseError(
            response.status,
            code.success ? (code.data.detail?.code ?? code.data.error?.code) : undefined,
          );
        }
        const data = await readChatGPTJSON(response, lease.signal, CATALOG_MAX_BYTES);
        lease.assertCurrent();
        const parsed = catalogSchema.safeParse(data);
        if (!parsed.success) throw new ChatGPTFault('invalid-response');
        const visible = parsed.data.models.filter((row) => row.visibility === 'list');
        if (new Set(visible.map((row) => row.slug)).size !== visible.length)
          throw new ChatGPTFault('invalid-response');
        return {
          models: visible.map((row) => ({ slug: row.slug, displayName: row.display_name })),
          receipt: {
            connectionId: lease.connectionId,
            registrationId: lease.registrationId,
            models: visible.map((row) => ({ slug: row.slug, visibility: row.visibility })),
          },
        };
      });
      if (this.catalogEpoch !== epoch) throw new ChatGPTFault('stale-request');
      this.catalog = { status: 'ready', connectionId: id, models: result.models };
      this.catalogReceipt = result.receipt;
    } catch (error) {
      if (this.catalogEpoch === epoch)
        this.catalog = { status: 'error', connectionId: id, models: [], error: publicError(error) };
      throw error;
    }
  }

  private async disconnect(id: string, remove: boolean): Promise<ChatGPTRevocation> {
    // Clear locally and invalidate synchronously with the durable write, before remote I/O.
    const old = await this.options.store.update(
      (doc) => {
        const row = doc.registrations.find((row) => row.id === id);
        if (!row) throw new ChatGPTFault('not-found');
        const credential = row.credential;
        const rotationUncertain = row.refreshPending;
        const previousRevocation = row.remoteRevocation;
        delete row.credential;
        row.refreshPending = false;
        row.generation++;
        row.status = 'disconnected';
        row.remoteRevocation =
          !rotationUncertain && !credential && previousRevocation === 'confirmed'
            ? 'confirmed'
            : 'unknown';
        if (doc.selectedId === id) {
          delete doc.selectedId;
          doc.selectionGeneration++;
        }
        if (remove) doc.registrations = doc.registrations.filter((row) => row.id !== id);
        return {
          credential,
          generation: row.generation,
          clientId: row.clientId,
          previousRevocation,
          rotationUncertain,
        };
      },
      undefined,
      undefined,
      () => {
        this.invalidate(id);
        // A reconnect must not commit after deleting/disconnecting its registration.
        if (this.activeAttempt?.connectionId === id) this.cancelOwner(this.activeAttempt.owner);
      },
    );
    let confirmed =
      !old.rotationUncertain && !old.credential && old.previousRevocation === 'confirmed';
    if (old.credential) {
      try {
        const signal = AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(40_000)]);
        const discoveryResponse = await fetchChatGPT(
          this.options.fetch,
          `${AUTH_ORIGIN}/.well-known/openid-configuration`,
          { signal },
        );
        const discovery = z
          .object({ issuer: z.literal(AUTH_ORIGIN), revocation_endpoint: z.string().url() })
          .parse(await readChatGPTJSON(discoveryResponse, signal));
        const endpoint = new URL(discovery.revocation_endpoint);
        if (
          !discoveryResponse.ok ||
          endpoint.origin !== AUTH_ORIGIN ||
          endpoint.username ||
          endpoint.password ||
          endpoint.hash ||
          endpoint.search
        )
          throw new ChatGPTFault('invalid-response');
        // Revocation is idempotent. Retry only network/5xx once, within the same bounded deadline.
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const response = await fetchChatGPT(this.options.fetch, endpoint.href, {
              method: 'POST',
              signal,
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                token: old.credential.refresh,
                token_type_hint: 'refresh_token',
                client_id: old.clientId,
              }),
            });
            confirmed = response.status === 200 && !old.rotationUncertain;
            await response.body?.cancel();
            if (confirmed || response.status < 500) break;
          } catch (error) {
            if (signal.aborted || !(error instanceof ChatGPTFault) || error.code !== 'network')
              break;
          }
        }
      } catch {
        /* Local disconnect already committed. Remote outcome remains explicitly unknown. */
      }
    }
    if (!remove && confirmed)
      await this.options.store.update((doc) => {
        const row = doc.registrations.find((row) => row.id === id);
        if (row?.generation === old.generation && row.status === 'disconnected')
          row.remoteRevocation = 'confirmed';
      });
    return { connectionId: id, status: confirmed ? 'confirmed' : 'unknown' };
  }
  close(): Promise<void> {
    if (!this.closing) {
      // Publish one drain promise before abort listeners can reenter close().
      this.closing = Promise.resolve().then(async () => {
        await Promise.allSettled([
          ...this.loginWork,
          ...this.requestWork,
          ...this.refreshes.values(),
          ...(this.catalogRefresh ? [this.catalogRefresh.promise] : []),
        ]);
        await this.options.store.close();
      });
      this.lifecycle.abort();
      if (this.activeAttempt) this.cancelOwner(this.activeAttempt.owner);
      this.invalidate();
    }
    return this.closing;
  }
}
export function createChatGPTService(options: ChatGPTServiceOptions): ChatGPTService {
  return new ChatGPTService(options);
}

let desktopService: ChatGPTService | undefined;
export function installDesktopChatGPTService(service: ChatGPTService): void {
  if (desktopService && desktopService !== service) throw new ChatGPTFault('store-busy');
  desktopService = service;
}
export function getDesktopChatGPTService(): ChatGPTService {
  if (!desktopService) throw new ChatGPTFault('integration-unavailable');
  return desktopService;
}
