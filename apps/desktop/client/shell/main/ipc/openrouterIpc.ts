import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import { z } from 'zod';
import { OPENROUTER_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import {
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  openRouterListDecisionModelsResultSchema,
  openRouterSignInInputSchema,
  openRouterSignInResultSchema,
  openRouterSnapshotSchema,
  openRouterSyncInputSchema,
  openRouterSyncResultSchema,
  type OpenRouterDesktopApi,
  type OpenRouterListDecisionModelsResult,
  type OpenRouterSignInResult,
  type OpenRouterSnapshot,
  type OpenRouterSyncResult,
} from '@closure/shared-contracts';
import { sanitizeOpenRouterText } from '@closure/pi-runtime-host/auth/openrouter/openrouterStore';

export interface OpenRouterIpcService extends OpenRouterDesktopApi {
  forOwner?(owner: string): OpenRouterDesktopApi;
  cancelOwner(owner: string): void | Promise<void>;
}

type ServiceInput = OpenRouterIpcService | (() => OpenRouterIpcService);

const cancelSignInInputSchema = z.strictObject({
  attemptId: z.string().trim().min(1).max(128).optional(),
});

const listDecisionModelsInputSchema = z.strictObject({
  refresh: z.boolean().optional(),
});

const cancelSignInResultSchema = z.object({
  ok: z.boolean(),
  snapshot: openRouterSnapshotSchema.optional(),
});

import { canonicalDocumentUrl as documentUrl } from './rendererDocumentUrl';

const signOutResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  snapshot: openRouterSnapshotSchema,
});

function assertNoLeakedSecret<T>(payload: T): T {
  if (/sk-or-[A-Za-z0-9._-]+/i.test(JSON.stringify(payload))) {
    throw new Error('openrouter/secret-redaction-violation');
  }
  return payload;
}

function fallbackDisconnectedSnapshot(): OpenRouterSnapshot {
  return {
    status: 'disconnected',
    endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
    hasStoredKey: false,
    models: [],
  };
}

function toServiceGetter(input: ServiceInput): () => OpenRouterIpcService {
  return typeof input === 'function' ? input : () => input;
}

export function registerOpenRouterIpc(
  service: ServiceInput,
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
): () => void;
export function registerOpenRouterIpc(
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
  service: ServiceInput,
): () => void;
export function registerOpenRouterIpc(
  first: ServiceInput | (() => BrowserWindow | null),
  second: (() => BrowserWindow | null) | string,
  third: string | ServiceInput,
): () => void {
  const [getMainWindow, rendererDocumentUrl, getService] =
    typeof second === 'string'
      ? [first as () => BrowserWindow | null, second, toServiceGetter(third as ServiceInput)]
      : [second, third as string, toServiceGetter(first as ServiceInput)];

  const trustedDocument = documentUrl(rendererDocumentUrl);
  const owners = new Map<WebContents, () => void>();

  function ownerFor(event: IpcMainInvokeEvent): string {
    const window = getMainWindow();
    const sender = event.sender;
    if (
      !window ||
      window.isDestroyed() ||
      window.webContents !== sender ||
      sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== sender.mainFrame ||
      !trustedDocument ||
      documentUrl(event.senderFrame.url) !== trustedDocument ||
      documentUrl(sender.getURL()) !== trustedDocument
    ) {
      throw new Error('openrouter/untrusted-sender');
    }

    const owner = String((sender as { id?: number }).id ?? 'main');
    if (!owners.has(sender)) {
      const cancel = () => {
        try {
          void getService().cancelOwner(owner);
        } catch {
          /* ignore when service is already torn down */
        }
      };
      if (typeof sender.on === 'function' && typeof sender.removeListener === 'function') {
        const navigate = (
          _navEvent: unknown,
          _url: string,
          inPlace: boolean,
          isMainFrame: boolean,
        ) => {
          if (isMainFrame && !inPlace) cancel();
        };
        sender.on('did-start-navigation', navigate);
        sender.on('render-process-gone', cancel);
        sender.on('destroyed', cancel);
        owners.set(sender, () => {
          cancel();
          sender.removeListener('did-start-navigation', navigate);
          sender.removeListener('render-process-gone', cancel);
          sender.removeListener('destroyed', cancel);
        });
      } else {
        owners.set(sender, cancel);
      }
    }
    return owner;
  }

  function apiFor(event: IpcMainInvokeEvent): OpenRouterDesktopApi {
    const owner = ownerFor(event);
    const svc = getService();
    return svc.forOwner ? svc.forOwner(owner) : svc;
  }

  const domain = defineGuardedIpcDomain({
    domain: 'auth-oauth',
    idempotent: false,
    assertSender: (event) => {
      ownerFor(event);
    },
  });

  domain.handle(OPENROUTER_CHANNELS.GET_SNAPSHOT, async (event): Promise<OpenRouterSnapshot> => {
    const api = apiFor(event);
    const snapshot = await api.getSnapshot();
    return assertNoLeakedSecret(openRouterSnapshotSchema.parse(snapshot));
  });

  domain.handle(
    OPENROUTER_CHANNELS.SIGN_IN,
    async (event, raw: unknown): Promise<OpenRouterSignInResult> => {
      const api = apiFor(event);
      const parsedInput = openRouterSignInInputSchema.strict().safeParse(raw ?? {});
      if (!parsedInput.success) {
        return {
          ok: false,
          errorCode: 'invalid-input',
          error: 'Invalid OpenRouter sign-in input.',
        };
      }
      try {
        const result = await api.signIn(parsedInput.data);
        return assertNoLeakedSecret(openRouterSignInResultSchema.parse(result));
      } catch (error) {
        return {
          ok: false,
          errorCode: 'operation-failed',
          error: sanitizeOpenRouterText(
            error instanceof Error ? error.message : 'OpenRouter sign-in failed.',
          ),
        };
      }
    },
  );

  domain.handle(
    OPENROUTER_CHANNELS.CANCEL_SIGN_IN,
    async (event, raw: unknown): Promise<{ ok: boolean; snapshot?: OpenRouterSnapshot }> => {
      const api = apiFor(event);
      const parsedInput = cancelSignInInputSchema.safeParse(raw ?? {});
      if (!parsedInput.success) {
        return { ok: false };
      }
      try {
        const result = await api.cancelSignIn(parsedInput.data);
        return assertNoLeakedSecret(cancelSignInResultSchema.parse(result));
      } catch {
        return { ok: false };
      }
    },
  );

  domain.handle(
    OPENROUTER_CHANNELS.SIGN_OUT,
    async (event): Promise<{ ok: boolean; error?: string; snapshot: OpenRouterSnapshot }> => {
      const api = apiFor(event);
      try {
        const result = await api.signOut();
        return assertNoLeakedSecret(signOutResultSchema.parse(result));
      } catch (error) {
        return {
          ok: false,
          error: sanitizeOpenRouterText(
            error instanceof Error ? error.message : 'OpenRouter sign-out failed.',
          ),
          snapshot: fallbackDisconnectedSnapshot(),
        };
      }
    },
  );

  domain.handle(
    OPENROUTER_CHANNELS.LIST_DECISION_MODELS,
    async (event, raw: unknown): Promise<OpenRouterListDecisionModelsResult> => {
      const api = apiFor(event);
      const parsedInput = listDecisionModelsInputSchema.safeParse(raw ?? {});
      if (!parsedInput.success) {
        return {
          ok: false,
          errorCode: 'invalid-input',
          error: 'Invalid listDecisionModels input.',
        };
      }
      try {
        const result = await api.listDecisionModels(parsedInput.data);
        return assertNoLeakedSecret(openRouterListDecisionModelsResultSchema.parse(result));
      } catch (error) {
        return {
          ok: false,
          errorCode: 'operation-failed',
          error: sanitizeOpenRouterText(
            error instanceof Error ? error.message : 'Failed to list OpenRouter decision models.',
          ),
        };
      }
    },
  );

  domain.handle(
    OPENROUTER_CHANNELS.SYNC_CONNECTION,
    async (event, raw: unknown): Promise<OpenRouterSyncResult> => {
      const api = apiFor(event);
      const parsedInput = openRouterSyncInputSchema.strict().safeParse(raw ?? {});
      if (!parsedInput.success) {
        return {
          ok: false,
          errorCode: 'invalid-input',
          error: 'Invalid OpenRouter sync input.',
        };
      }
      try {
        const result = await api.syncConnection(parsedInput.data);
        return assertNoLeakedSecret(openRouterSyncResultSchema.parse(result));
      } catch (error) {
        return {
          ok: false,
          errorCode: 'operation-failed',
          error: sanitizeOpenRouterText(
            error instanceof Error
              ? error.message
              : 'Failed to sync OpenRouter decision connection.',
          ),
        };
      }
    },
  );

  return () => {
    for (const close of owners.values()) {
      close();
    }
    owners.clear();
    domain.dispose();
  };
}
