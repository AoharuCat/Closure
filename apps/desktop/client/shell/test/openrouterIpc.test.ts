import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { OPENROUTER_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import {
  DEFAULT_DECISION_ROUTING_CONFIG,
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  MANAGED_OPENROUTER_DECISION_KEY_ID,
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  OPENROUTER_MODELS_API_URL,
  OPENROUTER_OAUTH_AUTH_URL,
  OPENROUTER_OAUTH_KEYS_URL,
  apiKeyEntrySchema,
  decisionRoutingConfigIssues,
  enhancedGenerationConfigIssues,
  modelConfigSaveSchema,
  modelConfigSchema,
  type ModelConfig,
} from '@closure/shared-contracts';

const electronMocks = vi.hoisted(() => {
  const secretKeyXor = 0x5a;
  return {
    handle: vi.fn(),
    removeHandler: vi.fn(),
    openExternal: vi.fn<(url: string) => Promise<void>>(),
    encryptionAvailable: true,
    storageBackend: 'gnome_libsecret',
    isEncryptionAvailable: vi.fn(() => electronMocks.encryptionAvailable),
    getSelectedStorageBackend: vi.fn(() => electronMocks.storageBackend),
    encryptString: vi.fn((plaintext: string) => {
      const src = Buffer.from(plaintext, 'utf-8');
      const out = Buffer.alloc(src.length);
      for (let i = 0; i < src.length; i++) {
        out[i] = src[i]! ^ secretKeyXor;
      }
      return out;
    }),
    decryptString: vi.fn((ciphertext: Buffer) => {
      const out = Buffer.alloc(ciphertext.length);
      for (let i = 0; i < ciphertext.length; i++) {
        out[i] = ciphertext[i]! ^ secretKeyXor;
      }
      return out.toString('utf-8');
    }),
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: electronMocks.handle,
    removeHandler: electronMocks.removeHandler,
  },
  shell: {
    openExternal: electronMocks.openExternal,
  },
  safeStorage: {
    isEncryptionAvailable: electronMocks.isEncryptionAvailable,
    getSelectedStorageBackend: electronMocks.getSelectedStorageBackend,
    encryptString: electronMocks.encryptString,
    decryptString: electronMocks.decryptString,
  },
}));

import {
  OpenRouterPkceAuth,
  computeS256CodeChallenge,
  generatePkcePair,
} from '@closure/pi-runtime-host/auth/openrouter/pkceAuth';
import {
  OPENROUTER_STORE_FILENAME,
  OpenRouterStore,
} from '@closure/pi-runtime-host/auth/openrouter/openrouterStore';
import {
  createOpenRouterService,
  parseOpenRouterDecisionModels,
  type OpenRouterConfigPort,
} from '@closure/pi-runtime-host/auth/openrouter/service';
import { registerOpenRouterIpc } from '../main/ipc/openrouterIpc';

async function assertPortReleased(port: number): Promise<void> {
  const probe = createNetServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => {
      probe.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve();
      });
    });
  });
}

function createTrustedIpcFixture(rendererUrl = 'file:///closure/renderer/index.html') {
  const state = {
    frameUrl: `${rendererUrl}#settings/models`,
    contentsUrl: `${rendererUrl}#settings/models`,
    windowDestroyed: false,
    senderDestroyed: false,
  };
  const mainFrame = {
    get url() {
      return state.frameUrl;
    },
  };
  const sender = Object.assign(new EventEmitter(), {
    id: 42,
    mainFrame,
    getURL: () => state.contentsUrl,
    isDestroyed: () => state.senderDestroyed,
  });
  const window = {
    webContents: sender,
    isDestroyed: () => state.windowDestroyed,
  } as unknown as BrowserWindow;
  const event = {
    sender,
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;

  return { state, mainFrame, sender, window, event, rendererUrl };
}

describe('OpenRouter OAuth PKCE + Decision Models + IPC (Slice S1)', () => {
  let tempDir: string;
  let disposeIpc: (() => void) | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    electronMocks.encryptionAvailable = true;
    electronMocks.storageBackend = 'gnome_libsecret';
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'closure-openrouter-test-'));
  });

  afterEach(() => {
    disposeIpc?.();
    disposeIpc = undefined;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('computes RFC 7636 PKCE S256 challenge accurately and generates 32-byte base64url verifiers', () => {
    // RFC 7636 Appendix B official test vector
    const rfcVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(computeS256CodeChallenge(rfcVerifier)).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );

    const generated = generatePkcePair();
    expect(generated.codeChallengeMethod).toBe('S256');
    // 32 random bytes in base64url = 43 characters
    expect(generated.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generated.codeChallenge).toBe(computeS256CodeChallenge(generated.codeVerifier));
  });

  it('completes loopback /callback PKCE exchange, serves friendly HTML, closes port immediately, and stores encrypted key', async () => {
    const rawSecret = 'sk-or-v1-secret-pkce-token-99887766';
    let capturedPort = 0;
    let capturedChallenge = '';
    let exchangeBodySeen: Record<string, unknown> | undefined;
    const realFetch = globalThis.fetch;

    const mockFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === OPENROUTER_OAUTH_KEYS_URL) {
        // Verify local callback port is ALREADY closed before/during key exchange!
        await assertPortReleased(capturedPort);
        exchangeBodySeen = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            key: rawSecret,
            data: {
              label: 'Closure PKCE Key',
              limit: 10,
              limit_remaining: 9.75,
              is_free_tier: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const store = new OpenRouterStore({ modelDir: tempDir });
    const service = createOpenRouterService({
      store,
      fetch: mockFetch,
      openExternal: async (authUrl) => {
        const parsed = new URL(authUrl);
        expect(`${parsed.origin}${parsed.pathname}`).toBe(OPENROUTER_OAUTH_AUTH_URL);
        expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
        capturedChallenge = parsed.searchParams.get('code_challenge') ?? '';
        expect(capturedChallenge.length).toBeGreaterThanOrEqual(43);

        const callbackUrl = parsed.searchParams.get('callback_url') ?? '';
        const cbParsed = new URL(callbackUrl);
        expect(cbParsed.protocol).toBe('http:');
        expect(cbParsed.hostname).toBe('127.0.0.1');
        expect(cbParsed.pathname).toBe('/callback');
        expect(cbParsed.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{22}$/);
        capturedPort = Number(cbParsed.port);
        expect(capturedPort).toBeGreaterThan(0);

        // Simulate user browser hitting /callback?state=...&code=...
        setTimeout(() => {
          const redirectTarget = new URL(callbackUrl);
          redirectTarget.searchParams.set('code', 'auth-code-xyz-123');
          void realFetch(redirectTarget).then(async (cbRes) => {
            expect(cbRes.status).toBe(200);
            const html = await cbRes.text();
            expect(html).toContain('OpenRouter Authorization Received');
          });
        }, 10);
      },
    });

    const signInResult = await service.signIn({
      keyName: 'My OpenRouter OAuth',
      autoSyncConnection: false,
    });

    expect(signInResult.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(exchangeBodySeen).toEqual({
      code: 'auth-code-xyz-123',
      code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      code_challenge_method: 'S256',
    });
    expect(computeS256CodeChallenge(String(exchangeBodySeen?.code_verifier))).toBe(
      capturedChallenge,
    );

    // Encrypted store check: raw secret NEVER written to disk or exposed in snapshot
    const storeFile = path.join(tempDir, OPENROUTER_STORE_FILENAME);
    expect(existsSync(storeFile)).toBe(true);
    const onDiskText = readFileSync(storeFile, 'utf-8');
    expect(onDiskText).not.toContain(rawSecret);
    expect(onDiskText).not.toContain('sk-or-v1-');
    expect(store.readApiKey()).toBe(rawSecret);

    const snapshot = await service.getSnapshot();
    expect(snapshot.status).toBe('connected');
    expect(snapshot.hasStoredKey).toBe(true);
    expect(snapshot.keyLabel).toBe('My OpenRouter OAuth');
    expect(snapshot.creditLimitUsd).toBe(10);
    expect(snapshot.creditRemainingUsd).toBe(9.75);
    expect(snapshot.isFreeTier).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain(rawSecret);
  });

  it('releases loopback port immediately on cancelSignIn, timeout, and rejects concurrent sign-in as login-busy', async () => {
    let activePort = 0;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });

    const store = new OpenRouterStore({ modelDir: tempDir });
    const service = createOpenRouterService({
      store,
      fetch: vi.fn(),
      openExternal: async (authUrl) => {
        const callbackUrl = new URL(authUrl).searchParams.get('callback_url')!;
        activePort = Number(new URL(callbackUrl).port);
        readyResolve();
      },
    });

    // 1. Start sign-in and test concurrent login-busy + cancelSignIn releasing port
    const pendingSignIn = service.signIn({ autoSyncConnection: false });
    await readyPromise;
    expect(activePort).toBeGreaterThan(0);

    const signingInSnap = await service.getSnapshot();
    expect(signingInSnap.status).toBe('signing-in');
    expect(signingInSnap.attemptId).toBeTruthy();

    const busyResult = await service.signIn({ autoSyncConnection: false });
    expect(busyResult).toMatchObject({
      ok: false,
      errorCode: 'login-busy',
    });

    const cancelResp = await service.cancelSignIn({ attemptId: signingInSnap.attemptId });
    expect(cancelResp.ok).toBe(true);

    const cancelledSignIn = await pendingSignIn;
    expect(cancelledSignIn).toMatchObject({
      ok: false,
      cancelled: true,
      errorCode: 'cancelled',
    });
    await assertPortReleased(activePort);

    // 2. Test timeout releasing port automatically
    let timeoutPort = 0;
    const pkceTimeout = new OpenRouterPkceAuth({
      timeoutMs: 45,
      fetch: vi.fn(),
      openExternal: async (authUrl) => {
        const cb = new URL(authUrl).searchParams.get('callback_url')!;
        timeoutPort = Number(new URL(cb).port);
      },
    });
    const timedOutResult = await pkceTimeout.startSignIn();
    expect(timedOutResult).toMatchObject({
      ok: false,
      errorCode: 'timeout',
    });
    expect(timeoutPort).toBeGreaterThan(0);
    await assertPortReleased(timeoutPort);
  });

  it('parses and sorts OpenRouter models with :free + uncensored models first and carries stored Bearer key', async () => {
    const rawSecret = 'sk-or-v1-bearer-models-check-12345';
    const store = new OpenRouterStore({ modelDir: tempDir });
    store.saveAuthorizedKey({ apiKey: rawSecret });

    let authHeaderSeen: string | null = null;
    const mockFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      expect(url).toBe(OPENROUTER_MODELS_API_URL);
      const headers = new Headers(init?.headers);
      authHeaderSeen = headers.get('Authorization');

      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'openai/gpt-4o-mini',
              name: 'OpenAI: GPT-4o-mini',
              context_length: 128000,
              pricing: { prompt: '0.00000015', completion: '0.0000006', request: '0' },
              architecture: {
                modality: 'text+image->text',
                input_modalities: ['text', 'image'],
                output_modalities: ['text'],
              },
              top_provider: { is_moderated: true },
            },
            {
              id: 'google/gemma-3-27b-it:free',
              name: 'Google: Gemma 3 27B (free)',
              context_length: 96000,
              pricing: { prompt: '0', completion: '0' },
              architecture: {
                input_modalities: ['text', 'image'],
                output_modalities: ['text'],
              },
              top_provider: { is_moderated: true },
            },
            {
              id: 'failspy/llama-3-8b-abliterated',
              name: 'Llama 3 8B Abliterated',
              context_length: 8192,
              pricing: { prompt: '0.00000005', completion: '0.00000005' },
              architecture: { modality: 'text->text' },
              top_provider: { is_moderated: true },
            },
            {
              id: 'cognitivecomputations/dolphin-mistral-24b-venice-edition:free',
              name: 'Venice: Uncensored Dolphin 24B (free)',
              context_length: 32768,
              pricing: { prompt: '0', completion: '0' },
              architecture: { input_modalities: ['text'], output_modalities: ['text'] },
              top_provider: { is_moderated: true },
            },
            {
              id: 'nousresearch/hermes-3-llama-3.1-70b',
              name: 'Nous: Hermes 3 70B',
              context_length: 131072,
              pricing: { prompt: '0', completion: '0' },
              top_provider: { is_moderated: false },
            },
            {
              // Pure image-output model should be excluded from decision models
              id: 'black-forest-labs/flux-1-schnell',
              name: 'FLUX.1 Schnell',
              pricing: { prompt: '0', completion: '0' },
              architecture: { input_modalities: ['text'], output_modalities: ['image'] },
            },
            {
              // Dynamic router negative sentinel price should be excluded
              id: 'openrouter/auto',
              name: 'Auto Router',
              pricing: { prompt: '-1', completion: '-1' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const service = createOpenRouterService({ store, fetch: mockFetch });
    const listResult = await service.listDecisionModels({ refresh: true });

    expect(authHeaderSeen).toBe(`Bearer ${rawSecret}`);
    expect(listResult.ok).toBe(true);
    if (!listResult.ok) return;

    // Excluded flux image generator and openrouter/auto (-1 sentinel)
    expect(listResult.models.map((m) => m.id)).toEqual([
      // Tier 0: Free + Uncensored (sorted by contextLength desc within equal 0 price)
      'nousresearch/hermes-3-llama-3.1-70b',
      'cognitivecomputations/dolphin-mistral-24b-venice-edition:free',
      // Tier 1: Free + Moderated
      'google/gemma-3-27b-it:free',
      // Tier 2: Paid + Uncensored
      'failspy/llama-3-8b-abliterated',
      // Tier 3: Paid + Moderated
      'openai/gpt-4o-mini',
    ]);

    const hermes = listResult.models[0]!;
    expect(hermes.isFree).toBe(true);
    expect(hermes.uncensored).toBe(true);
    expect(hermes.supportsImages).toBe(false);

    const dolphin = listResult.models[1]!;
    expect(dolphin.isFree).toBe(true);
    expect(dolphin.uncensored).toBe(true);

    const gemma = listResult.models[2]!;
    expect(gemma.isFree).toBe(true);
    expect(gemma.uncensored).toBe(false);
    expect(gemma.supportsImages).toBe(true);

    const gpt4oMini = listResult.models[4]!;
    expect(gpt4oMini.isFree).toBe(false);
    expect(gpt4oMini.uncensored).toBe(false);
    expect(gpt4oMini.supportsImages).toBe(true);
    expect(gpt4oMini.promptPricePerMillionUsd).toBe(0.15);
    expect(gpt4oMini.completionPricePerMillionUsd).toBe(0.6);

    // Verify direct pure parser recognizes all uncensored keywords
    const keywordModels = parseOpenRouterDecisionModels({
      data: [
        { id: 'org/model-heretic-7b', name: 'Model 7B', pricing: { prompt: '0', completion: '0' } },
        { id: 'org/model-unmoderated', name: 'Model B', pricing: { prompt: '0', completion: '0' } },
      ],
    });
    expect(keywordModels.every((m) => m.uncensored && m.isFree)).toBe(true);
  });

  it('upserts openrouter-decisions key into ModelConfig via syncConnection and updates optional routing/enhanced bindings', async () => {
    const rawSecret = 'sk-or-v1-sync-config-key-abcdef';
    const freeModelId = 'cognitivecomputations/dolphin-mistral-24b-venice-edition:free';
    const secondModelId = 'google/gemma-3-27b-it:free';

    const store = new OpenRouterStore({ modelDir: tempDir });
    store.saveAuthorizedKey({
      apiKey: rawSecret,
      models: [
        {
          id: freeModelId,
          name: 'Venice Uncensored (free)',
          isFree: true,
          uncensored: true,
          supportsImages: false,
          contextLength: 32768,
          promptPricePerMillionUsd: 0,
          completionPricePerMillionUsd: 0,
        },
        {
          id: secondModelId,
          name: 'Gemma 3 27B (free)',
          isFree: true,
          uncensored: false,
          supportsImages: true,
          contextLength: 96000,
          promptPricePerMillionUsd: 0,
          completionPricePerMillionUsd: 0,
        },
      ],
    });

    let currentModelConfig: ModelConfig = {
      keys: [
        {
          id: 'existing-openai-key',
          name: 'Existing OpenAI',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-existing',
          models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
        },
      ],
    };

    const configPort: OpenRouterConfigPort = {
      readModelConfig: () => structuredClone(currentModelConfig),
      writeModelConfig: (next) => {
        currentModelConfig = structuredClone(next);
      },
    };

    const service = createOpenRouterService({
      store,
      configPort,
      now: () => Date.parse('2026-11-14T12:00:00.000Z'),
    });

    const syncRes = await service.syncConnection({
      enabledModelIds: [freeModelId],
      bindDefaultDecisionModelId: freeModelId,
      bindClassifierModelId: freeModelId,
      bindEvaluatorModelId: secondModelId,
    });

    expect(syncRes.ok).toBe(true);
    if (!syncRes.ok) return;

    expect(syncRes.keyId).toBe(MANAGED_OPENROUTER_DECISION_KEY_ID);
    // Both explicitly enabled model and bound evaluator model must be enabled so bindings are schema-valid!
    expect(syncRes.enabledModelIds).toEqual([freeModelId, secondModelId]);
    expect(syncRes.snapshot.lastSyncedAt).toBe('2026-11-14T12:00:00.000Z');
    expect(JSON.stringify(syncRes)).not.toContain(rawSecret);

    // Existing key untouched, managed OpenRouter decision key upserted and strictly schema-valid
    expect(currentModelConfig.keys).toHaveLength(2);
    const managedEntry = currentModelConfig.keys.find(
      (k) => k.id === MANAGED_OPENROUTER_DECISION_KEY_ID,
    )!;
    expect(apiKeyEntrySchema.safeParse(managedEntry).success).toBe(true);
    expect(managedEntry.protocol).toBe('openai-compatible');
    expect(managedEntry.baseUrl).toBeUndefined();
    expect(managedEntry.apiKey).toBe(rawSecret);
    expect(managedEntry.providerTag).toBe('unmoderated');
    expect(managedEntry.decision).toEqual({
      backend: 'openrouter-decisions',
      endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
    });
    expect(managedEntry.models.every((m) => m.capability === 'decision')).toBe(true);

    // Verify optional bindings in decisionRouting and enhancedGeneration
    expect(currentModelConfig.decisionRouting?.defaultModel).toEqual({
      keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
      modelId: freeModelId,
    });
    expect(currentModelConfig.enhancedGeneration?.classifier).toEqual({
      keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
      modelId: freeModelId,
    });
    expect(currentModelConfig.enhancedGeneration?.evaluator).toEqual({
      keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
      modelId: secondModelId,
    });

    // Sign out clears store and removes managed key from ModelConfig
    const outRes = await service.signOut();
    expect(outRes.ok).toBe(true);
    expect(outRes.snapshot.status).toBe('disconnected');
    expect(outRes.snapshot.hasStoredKey).toBe(false);
    expect(store.readApiKey()).toBeNull();
    expect(currentModelConfig.keys.map((k) => k.id)).toEqual(['existing-openai-key']);
  });

  it('enforces IPC trustedDocument guard, cancels in-flight signIn on navigation/destroy, and blocks any secret leakage across IPC', async () => {
    const rawSecret = 'sk-or-v1-never-leak-over-ipc-999999';
    let inFlightPort = 0;
    let notifyListening!: () => void;
    const listeningReady = new Promise<void>((resolve) => {
      notifyListening = resolve;
    });

    const store = new OpenRouterStore({ modelDir: tempDir });
    const service = createOpenRouterService({
      store,
      fetch: vi.fn(),
      openExternal: async (authUrl) => {
        const cb = new URL(authUrl).searchParams.get('callback_url')!;
        inFlightPort = Number(new URL(cb).port);
        notifyListening();
      },
    });

    const { state, sender, window, event, rendererUrl } = createTrustedIpcFixture();
    disposeIpc = registerOpenRouterIpc(service, () => window, rendererUrl);

    const handlers = new Map(
      electronMocks.handle.mock.calls.map(([ch, fn]) => [
        ch as string,
        fn as (ev: IpcMainInvokeEvent, raw?: unknown) => Promise<unknown>,
      ]),
    );

    expect([...handlers.keys()]).toEqual([
      OPENROUTER_CHANNELS.GET_SNAPSHOT,
      OPENROUTER_CHANNELS.SIGN_IN,
      OPENROUTER_CHANNELS.CANCEL_SIGN_IN,
      OPENROUTER_CHANNELS.SIGN_OUT,
      OPENROUTER_CHANNELS.LIST_DECISION_MODELS,
      OPENROUTER_CHANNELS.SYNC_CONNECTION,
    ]);

    // 1. Untrusted sender rejections: subframe, foreign window, external URL, destroyed window
    const subFrameEvent = {
      sender,
      senderFrame: { url: state.frameUrl },
    } as unknown as IpcMainInvokeEvent;
    await expect(handlers.get(OPENROUTER_CHANNELS.GET_SNAPSHOT)!(subFrameEvent)).rejects.toThrow(
      'openrouter/untrusted-sender',
    );

    const foreignSenderEvent = {
      sender: {
        id: 99,
        mainFrame: sender.mainFrame,
        getURL: () => state.contentsUrl,
        isDestroyed: () => false,
      },
      senderFrame: sender.mainFrame,
    } as unknown as IpcMainInvokeEvent;
    await expect(
      handlers.get(OPENROUTER_CHANNELS.SIGN_IN)!(foreignSenderEvent, {}),
    ).rejects.toThrow('openrouter/untrusted-sender');

    state.frameUrl = 'https://evil.example.com/phish';
    await expect(handlers.get(OPENROUTER_CHANNELS.GET_SNAPSHOT)!(event)).rejects.toThrow(
      'openrouter/untrusted-sender',
    );
    state.frameUrl = `${rendererUrl}#settings/models`;

    state.windowDestroyed = true;
    await expect(handlers.get(OPENROUTER_CHANNELS.GET_SNAPSHOT)!(event)).rejects.toThrow(
      'openrouter/untrusted-sender',
    );
    state.windowDestroyed = false;

    // 2. Reject extra untrusted properties on signIn input
    await expect(
      handlers.get(OPENROUTER_CHANNELS.SIGN_IN)!(event, {
        callbackUrl: 'https://attacker.example/steal',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'invalid-input',
    });

    // 3. Redaction guarantee even if a label or error contains a secret token
    store.saveAuthorizedKey({
      apiKey: rawSecret,
      keyLabel: `Leak attempt ${rawSecret}`,
    });
    const safeSnapshot = await handlers.get(OPENROUTER_CHANNELS.GET_SNAPSHOT)!(event);
    expect(JSON.stringify(safeSnapshot)).not.toContain(rawSecret);
    expect(JSON.stringify(safeSnapshot)).not.toContain('sk-or-v1-');

    // 4. Window main-frame navigation automatically cancels active sign-in and releases port
    const pendingIpcSignIn = handlers.get(OPENROUTER_CHANNELS.SIGN_IN)!(event, {
      autoSyncConnection: false,
    });
    await listeningReady;
    expect(inFlightPort).toBeGreaterThan(0);

    sender.emit('did-start-navigation', {}, 'file:///closure/renderer/other.html', false, true);
    const navCancelled = await pendingIpcSignIn;
    expect(navCancelled).toMatchObject({
      ok: false,
      cancelled: true,
      errorCode: 'cancelled',
    });
    await assertPortReleased(inFlightPort);

    // 5. Dispose unregisters all 6 channels
    disposeIpc();
    disposeIpc = undefined;
    expect(electronMocks.removeHandler.mock.calls.map(([ch]) => ch)).toEqual([
      OPENROUTER_CHANNELS.GET_SNAPSHOT,
      OPENROUTER_CHANNELS.SIGN_IN,
      OPENROUTER_CHANNELS.CANCEL_SIGN_IN,
      OPENROUTER_CHANNELS.SIGN_OUT,
      OPENROUTER_CHANNELS.LIST_DECISION_MODELS,
      OPENROUTER_CHANNELS.SYNC_CONNECTION,
    ]);
  });

  it('auto-syncs ModelConfig during signIn (autoSyncConnection: true) and validates against modelConfigSchema & modelConfigSaveSchema', async () => {
    const rawSecret = 'sk-or-v1-autosync-end-to-end-778899';
    const realFetch = globalThis.fetch;
    let currentModelConfig: ModelConfig = { keys: [] };

    const configPort: OpenRouterConfigPort = {
      readModelConfig: () => structuredClone(currentModelConfig),
      writeModelConfig: (next) => {
        currentModelConfig = structuredClone(next);
      },
    };

    const mockFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === OPENROUTER_OAUTH_KEYS_URL) {
        return new Response(JSON.stringify({ key: rawSecret }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === OPENROUTER_MODELS_API_URL) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'cognitivecomputations/dolphin3.0-mistral-24b:free',
                name: 'Dolphin 3.0 24B (free)',
                context_length: 32768,
                pricing: { prompt: '0', completion: '0' },
                top_provider: { is_moderated: false },
              },
              {
                id: 'openai/gpt-4o-mini',
                name: 'GPT-4o-mini',
                context_length: 128000,
                pricing: { prompt: '0.00000015', completion: '0.0000006' },
                top_provider: { is_moderated: true },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const store = new OpenRouterStore({
      modelDir: tempDir,
      encrypt: (plain) => `custom-enc:${Buffer.from(plain, 'utf-8').toString('hex')}`,
      decrypt: (cipher) => Buffer.from(cipher.replace(/^custom-enc:/, ''), 'hex').toString('utf-8'),
    });

    const service = createOpenRouterService({
      store,
      configPort,
      fetch: mockFetch,
      openExternal: async (authUrl) => {
        const callbackUrl = new URL(authUrl).searchParams.get('callback_url')!;
        setTimeout(() => {
          const redirectTarget = new URL(callbackUrl);
          redirectTarget.searchParams.set('code', 'autosync-code-42');
          void realFetch(redirectTarget);
        }, 5);
      },
    });

    const res = await service.signIn({ keyName: 'AutoSynced OpenRouter' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.syncedKeyId).toBe(MANAGED_OPENROUTER_DECISION_KEY_ID);
    expect(modelConfigSchema.safeParse(currentModelConfig).success).toBe(true);
    expect(modelConfigSaveSchema.safeParse(currentModelConfig).success).toBe(true);

    const syncedKey = currentModelConfig.keys[0]!;
    expect(syncedKey.id).toBe(MANAGED_OPENROUTER_DECISION_KEY_ID);
    // Only the :free model is auto-enabled by default while the paid model stays disabled
    expect(syncedKey.models.filter((m) => m.enabled).map((m) => m.id)).toEqual([
      'cognitivecomputations/dolphin3.0-mistral-24b:free',
    ]);
    expect(JSON.stringify(res)).not.toContain(rawSecret);
  });

  it('handles invalid callback query, safeStorage unavailability, and IPC exit secret-redaction guard', async () => {
    const realFetch = globalThis.fetch;
    let cbPort = 0;

    // 1. Missing code on /callback returns HTTP 400 and invalid-callback + frees port
    const pkce = new OpenRouterPkceAuth({
      fetch: vi.fn(),
      openExternal: async (authUrl) => {
        const callbackUrl = new URL(authUrl).searchParams.get('callback_url')!;
        cbPort = Number(new URL(callbackUrl).port);
        setTimeout(() => {
          const redirectTarget = new URL(callbackUrl);
          redirectTarget.searchParams.set('error', 'access_denied');
          void realFetch(redirectTarget).then((r) => {
            expect(r.status).toBe(400);
          });
        }, 5);
      },
    });
    const invalidCbRes = await pkce.startSignIn();
    expect(invalidCbRes).toMatchObject({
      ok: false,
      errorCode: 'invalid-callback',
    });
    await assertPortReleased(cbPort);

    // 2. safeStorage unavailable refuses plaintext persistence with storage-unavailable
    electronMocks.encryptionAvailable = false;
    const unavailableStore = new OpenRouterStore({ modelDir: tempDir });
    const unavailableService = createOpenRouterService({
      store: unavailableStore,
      fetch: vi.fn(
        async () =>
          new Response(JSON.stringify({ key: 'sk-or-v1-should-not-persist' }), { status: 200 }),
      ),
      openExternal: async (authUrl) => {
        const callbackUrl = new URL(authUrl).searchParams.get('callback_url')!;
        setTimeout(() => {
          const redirectTarget = new URL(callbackUrl);
          redirectTarget.searchParams.set('code', 'valid-code');
          void realFetch(redirectTarget);
        }, 5);
      },
    });
    const storageFailRes = await unavailableService.signIn({ autoSyncConnection: false });
    expect(storageFailRes).toMatchObject({
      ok: false,
      errorCode: 'storage-unavailable',
    });
    if (!storageFailRes.ok) {
      expect(storageFailRes.error).toMatch(/\[VAULT_ENCRYPTION_UNAVAILABLE\]/);
    }
    expect(existsSync(path.join(tempDir, OPENROUTER_STORE_FILENAME))).toBe(false);

    // 3. Malformed rendererDocumentUrl and buggy downstream secret leak are blocked at IPC boundary
    const { window, event, rendererUrl } = createTrustedIpcFixture();
    const disposeMalformed = registerOpenRouterIpc(
      unavailableService,
      () => window,
      'not-a-valid-url',
    );
    const malformedGetSnap = electronMocks.handle.mock.calls
      .filter(([ch]) => ch === OPENROUTER_CHANNELS.GET_SNAPSHOT)
      .at(-1)![1] as (ev: IpcMainInvokeEvent) => Promise<unknown>;
    await expect(malformedGetSnap(event)).rejects.toThrow('openrouter/untrusted-sender');
    disposeMalformed();

    const leakyMockService = {
      getSnapshot: vi.fn(async () => ({
        status: 'connected' as const,
        endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
        hasStoredKey: true,
        keyLabel: 'sk-or-v1-accidental-raw-key-leak',
        models: [],
      })),
      signIn: vi.fn(),
      cancelSignIn: vi.fn(),
      signOut: vi.fn(),
      listDecisionModels: vi.fn(),
      syncConnection: vi.fn(),
      cancelOwner: vi.fn(),
    };
    disposeIpc = registerOpenRouterIpc(() => window, rendererUrl, leakyMockService);
    const guardedGetSnap = electronMocks.handle.mock.calls
      .filter(([ch]) => ch === OPENROUTER_CHANNELS.GET_SNAPSHOT)
      .at(-1)![1] as (ev: IpcMainInvokeEvent) => Promise<unknown>;
    await expect(guardedGetSnap(event)).rejects.toThrow('openrouter/secret-redaction-violation');
  });

  it('rejects /callback requests with missing or mismatched state with 400 without aborting in-flight authorization', async () => {
    const rawSecret = 'sk-or-v1-csrf-state-protected-token-112233';
    const realFetch = globalThis.fetch;
    let capturedCallbackUrl = '';
    let capturedPort = 0;
    let exchangeBodySeen: Record<string, unknown> | undefined;
    let notifyListening!: () => void;
    const listeningReady = new Promise<void>((resolve) => {
      notifyListening = resolve;
    });

    const mockFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === OPENROUTER_OAUTH_KEYS_URL) {
        exchangeBodySeen = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ key: rawSecret }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const store = new OpenRouterStore({ modelDir: tempDir });
    const service = createOpenRouterService({
      store,
      fetch: mockFetch,
      openExternal: async (authUrl) => {
        capturedCallbackUrl = new URL(authUrl).searchParams.get('callback_url') ?? '';
        capturedPort = Number(new URL(capturedCallbackUrl).port);
        notifyListening();
      },
    });

    const pendingSignIn = service.signIn({ autoSyncConnection: false });
    await listeningReady;

    const validCallback = new URL(capturedCallbackUrl);
    const validState = validCallback.searchParams.get('state')!;
    expect(validState).toMatch(/^[A-Za-z0-9_-]{22}$/);

    // 1. Missing state -> 400 Bad Request, server stays alive
    const missingStateRes = await realFetch(
      `http://127.0.0.1:${capturedPort}/callback?code=csrf-injected-code`,
    );
    expect(missingStateRes.status).toBe(400);

    // 2. Wrong-length state -> 400 Bad Request, server stays alive
    const shortStateRes = await realFetch(
      `http://127.0.0.1:${capturedPort}/callback?state=short&code=csrf-injected-code`,
    );
    expect(shortStateRes.status).toBe(400);

    // 3. Same-length mismatched state (hits timingSafeEqual false branch) -> 400 Bad Request
    const wrongSameLenState = (validState[0] === 'A' ? 'B' : 'A') + validState.slice(1);
    const mismatchStateRes = await realFetch(
      `http://127.0.0.1:${capturedPort}/callback?state=${encodeURIComponent(wrongSameLenState)}&code=csrf-injected-code`,
    );
    expect(mismatchStateRes.status).toBe(400);

    // Verify in-flight sign-in was NOT aborted by any of the invalid requests
    const midSnapshot = await service.getSnapshot();
    expect(midSnapshot.status).toBe('signing-in');
    expect(mockFetch).not.toHaveBeenCalled();

    // 4. Legitimate browser redirect carrying valid state + code completes login normally
    const legitRedirect = new URL(capturedCallbackUrl);
    legitRedirect.searchParams.set('code', 'legit-pkce-code-777');
    const okRes = await realFetch(legitRedirect);
    expect(okRes.status).toBe(200);

    const signInResult = await pendingSignIn;
    expect(signInResult.ok).toBe(true);
    expect(exchangeBodySeen?.code).toBe('legit-pkce-code-777');
    expect(store.readApiKey()).toBe(rawSecret);
    await assertPortReleased(capturedPort);
  });

  it('unbinds classifier, evaluator, and all 4 optional decisionRouting stages on signOut without half-signed-out state', async () => {
    const rawSecret = 'sk-or-v1-signout-atomic-unbind-445566';
    const classifierModelId = 'cognitivecomputations/dolphin-mistral-24b-venice-edition:free';
    const evaluatorModelId = 'google/gemma-3-27b-it:free';

    const store = new OpenRouterStore({ modelDir: tempDir });
    store.saveAuthorizedKey({
      apiKey: rawSecret,
      connectedKeyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
      models: [
        {
          id: classifierModelId,
          name: 'Venice Uncensored (free)',
          isFree: true,
          uncensored: true,
          supportsImages: false,
        },
        {
          id: evaluatorModelId,
          name: 'Gemma 3 27B (free)',
          isFree: true,
          uncensored: false,
          supportsImages: true,
        },
      ],
    });

    let currentModelConfig: ModelConfig = {
      keys: [
        {
          id: 'existing-openai-key',
          name: 'Existing OpenAI',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-existing',
          models: [{ id: 'gpt-4o', alias: 'GPT-4o', capability: 'text', enabled: true }],
        },
      ],
    };

    let failNextConfigWrite = false;
    const configPort: OpenRouterConfigPort = {
      readModelConfig: () => structuredClone(currentModelConfig),
      writeModelConfig: (next) => {
        if (failNextConfigWrite) {
          failNextConfigWrite = false;
          throw new Error('simulated-disk-write-error');
        }
        // Enforce exact production validation invariants from updateModelConfigFromMain
        const parsed = modelConfigSaveSchema.parse(next);
        if (parsed.enhancedGeneration) {
          const egIssues = enhancedGenerationConfigIssues(parsed.enhancedGeneration, parsed.keys);
          if (egIssues.length > 0) {
            throw new Error(`enhanced-generation-config-invalid:${egIssues.join('; ')}`);
          }
        }
        if (parsed.decisionRouting) {
          const drIssues = decisionRoutingConfigIssues(parsed.decisionRouting, parsed.keys);
          if (drIssues.length > 0) {
            throw new Error(`decision-routing-config-invalid:${drIssues.join('; ')}`);
          }
        }
        currentModelConfig = structuredClone(parsed);
      },
    };

    const service = createOpenRouterService({ store, configPort });

    // Sync managed key and bind defaultModel + classifier + evaluator
    const syncRes = await service.syncConnection({
      enabledModelIds: [classifierModelId, evaluatorModelId],
      bindDefaultDecisionModelId: classifierModelId,
      bindClassifierModelId: classifierModelId,
      bindEvaluatorModelId: evaluatorModelId,
    });
    expect(syncRes.ok).toBe(true);

    // Also bind all 4 optional decisionRouting stages and arm TVD + automatic rules
    const managedRef = {
      keyId: MANAGED_OPENROUTER_DECISION_KEY_ID,
      modelId: classifierModelId,
    };
    const { tracks: _defaultTracks, ...legacyEnhancedBase } = DEFAULT_ENHANCED_GENERATION_CONFIG;
    configPort.writeModelConfig({
      ...currentModelConfig,
      decisionRouting: {
        ...DEFAULT_DECISION_ROUTING_CONFIG,
        defaultModel: managedRef,
        lintClassify: { enabled: true, model: managedRef },
        retrievalTriage: { enabled: true, model: managedRef },
        worldGrounding: { enabled: false, model: managedRef },
        visionTriage: {
          enabled: true,
          model: { keyId: MANAGED_OPENROUTER_DECISION_KEY_ID, modelId: evaluatorModelId },
        },
      },
      enhancedGeneration: {
        ...legacyEnhancedBase,
        executionMode: 'tvd',
        manualEnabled: true,
        sexAuto: { enabled: true, threshold: 'S3' },
        violenceAuto: { enabled: true, threshold: 'V2' },
        classifier: managedRef,
        evaluator: { keyId: MANAGED_OPENROUTER_DECISION_KEY_ID, modelId: evaluatorModelId },
      },
    });

    // 1. Verify write-before-clear atomicity: if writeModelConfig fails, store secret is NOT lost
    failNextConfigWrite = true;
    const failedSignOut = await service.signOut();
    expect(failedSignOut.ok).toBe(false);
    expect(store.readApiKey()).toBe(rawSecret);
    expect(failedSignOut.snapshot.hasStoredKey).toBe(true);
    expect(currentModelConfig.keys.some((k) => k.id === MANAGED_OPENROUTER_DECISION_KEY_ID)).toBe(
      true,
    );

    // 2. Retry signOut: succeeds cleanly, passes all schema/invariant checks, and clears store last
    const okSignOut = await service.signOut();
    expect(okSignOut.ok).toBe(true);
    expect(okSignOut.snapshot.status).toBe('disconnected');
    expect(okSignOut.snapshot.hasStoredKey).toBe(false);
    expect(store.readApiKey()).toBeNull();

    expect(currentModelConfig.keys.map((k) => k.id)).toEqual(['existing-openai-key']);
    expect(currentModelConfig.decisionRouting).toEqual({
      lintClassify: { enabled: true },
      retrievalTriage: { enabled: true },
      worldGrounding: { enabled: false },
      visionTriage: { enabled: true },
    });
    expect(currentModelConfig.enhancedGeneration?.classifier).toBeUndefined();
    expect(currentModelConfig.enhancedGeneration?.evaluator).toBeUndefined();
    expect(currentModelConfig.enhancedGeneration?.manualEnabled).toBe(false);
    expect(currentModelConfig.enhancedGeneration?.sexAuto).toEqual({
      enabled: false,
      threshold: 'S3',
    });
    expect(currentModelConfig.enhancedGeneration?.violenceAuto).toEqual({
      enabled: false,
      threshold: 'V2',
    });
    expect(modelConfigSaveSchema.safeParse(currentModelConfig).success).toBe(true);
  });

  it('keeps PKCE callback server listening on openExternal failure, exposes browserFallback in snapshot, and completes manual callback', async () => {
    const rawSecret = 'sk-or-v1-manual-fallback-secret-556677';
    const realFetch = globalThis.fetch;
    let capturedPort = 0;

    const mockFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === OPENROUTER_OAUTH_KEYS_URL) {
        await assertPortReleased(capturedPort);
        return new Response(
          JSON.stringify({
            key: rawSecret,
            data: { label: 'Manual Fallback Key', is_free_tier: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const store = new OpenRouterStore({ modelDir: tempDir });
    const service = createOpenRouterService({
      store,
      fetch: mockFetch,
      openExternal: async () => {
        throw new Error('[EXTERNAL_OPEN_LINUX_HEADLESS] No desktop session active');
      },
    });

    const pendingSignIn = service.signIn({ autoSyncConnection: false });

    let fallbackUrl = '';
    await vi.waitFor(async () => {
      const snap = await service.getSnapshot();
      expect(snap.status).toBe('signing-in');
      expect(snap.browserFallback?.reasonCode).toBe('EXTERNAL_OPEN_LINUX_HEADLESS');
      expect(snap.browserFallback?.authorizeUrl).toBeTruthy();
      fallbackUrl = snap.browserFallback!.authorizeUrl;
    });

    // Verify public authorizeUrl never leaks code_verifier or raw secrets.
    const parsedFallback = new URL(fallbackUrl);
    expect(`${parsedFallback.origin}${parsedFallback.pathname}`).toBe(OPENROUTER_OAUTH_AUTH_URL);
    expect(parsedFallback.searchParams.has('code_verifier')).toBe(false);
    expect(parsedFallback.searchParams.get('code_challenge_method')).toBe('S256');
    const callbackUrl = parsedFallback.searchParams.get('callback_url')!;
    capturedPort = Number(new URL(callbackUrl).port);
    expect(capturedPort).toBeGreaterThan(0);

    // Manually complete the OAuth callback while server is still alive.
    const manualCallback = new URL(callbackUrl);
    manualCallback.searchParams.set('code', 'manual-browser-code-999');
    const cbRes = await realFetch(manualCallback);
    expect(cbRes.status).toBe(200);

    const result = await pendingSignIn;
    expect(result.ok).toBe(true);
    expect(store.readApiKey()).toBe(rawSecret);

    const finalSnap = await service.getSnapshot();
    expect(finalSnap.status).toBe('connected');
    expect(finalSnap.browserFallback).toBeUndefined();
    await assertPortReleased(capturedPort);
  });
});
