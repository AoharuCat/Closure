import { registerDocumentParseIpc, type ActivateGlobalDocumentParser } from './documentParseIpc';
/**
 * Research settings IPC (Story 3.6 WP10, design D14).
 *
 * Pure wiring — the business logic lives in the research/ sidecar modules this
 * file calls (readSearchConfig / readResearchNetConfig / readDocParserConfig /
 * probeDocParser / canaryProbeVision). Channels:
 *
 *   research:load-config      aggregate read; API keys REDACTED to '' + `*Set`
 *                             booleans (the renderer must never see secrets —
 *                             mirror of redactModelConfig).
 *   research:save-config      aggregate write; '' / undefined keys keep the
 *                             persisted ones (the writeModelConfig sentinel).
 *   research:probe-doc-parser forced health probe (settings-page「测试连接」).
 *   research:canary-vision    known-answer image probe for the designated
 *                             vision model (settings-page「测试视觉探针」).
 *
 * Schema violations on save (custom proxy without proxyUrl, docParser type
 * without baseUrl, …) reject with the Zod message — invariant violations go the
 * throw route (模式 B, spec/shell/ipc-handlers).
 */
import { app, BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import {
  MineruConfigError,
  detectProvisionedMineruTiersSync,
  prepareDocParserConfigWrite,
  probeDocParser,
  readDocParserV2View,
  resolveEffectiveDocParserV2View,
} from '@closure/media-research/research/docParserConfigV2';
import { documentParserLocalCapability } from '@closure/media-research/research/documentParserRuntime';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import { resolveRuntimeResourcesRoot } from '@closure/pi-runtime-host/model/devRuntimeResourcesRoot';
import { probePlatformNativeOcrCapability } from '@closure/media-research/research/nativeOcr';
import {
  MANAGED_TOOL_SET_PATH_REQUIRES_PICKER_ERROR,
  getManagedToolsStatus,
  runManagedToolAction,
  subscribeManagedToolsProgress,
} from '@closure/media-research/research/managedTools';
import { getLogger } from '@closure/shell-core/logger';
import { getSenderWatchedProjectDir } from '@closure/shell-core/core/watchedProjectRegistry';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import { resolveOrdinaryRunPlan } from '../runtime/piDurable/dialogueHostRegistry';
import type {
  DocParserProbeResult,
  ModelRef,
  ResearchConfigSave,
  ResearchConfigView,
  ResearchManagedToolActionInput,
  ResearchProxyTestInput,
  ResearchProxyTestResult,
  VisionCanaryResult,
} from '@closure/shared-contracts';
import { researchConfigSaveSchema, researchProxyTestInputSchema } from '@closure/shared-contracts';
import { RESEARCH_MANAGED_TOOLS_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import {
  readResearchNetConfigForView,
  readStoredProxyPasswordInternal,
  writeResearchNetConfig,
} from '../config/userPreferencesStore';
import { testProxyConnection } from '@closure/shell-core/net/appProxyManager';
import {
  readSearchConfig,
  readSearchConfigForView,
  writeSearchConfig,
} from '@closure/media-research/research/searchConfig';
import { strictXSecretCodec, validateGrokSessionJson } from '@closure/media-research/research/searchBoostXAuth';
import { WIKI_SITE_PRESETS } from '@closure/media-research/research/wikiSites';
import { canaryProbeVision } from '@closure/media-research/research/visionAnalysis';

/**
 * Three-state key sentinel (P6, CR 2026-08-15): `null` = explicit CLEAR (the
 * persisted key is deleted — writeSearchConfig omits it from the rewritten
 * sidecar), `''`/undefined = keep the persisted one (writeModelConfig redact
 * sentinel), a non-empty string = set/replace.
 */
function resolveKey(
  next: string | null | undefined,
  existing: string | undefined,
): string | undefined {
  if (next === null) return undefined;
  const t = next?.trim();
  return t ? t : existing;
}

/**
 * ORDINARY-string semantics (root clarification 2026-10-20 — NOT the secret
 * sentinel): omitted = retain (old producers that predate the field),
 * explicit ''/whitespace = CLEAR, non-empty trimmed = replace.
 */
function resolvePlainString(
  next: string | undefined,
  existing: string | undefined,
): string | undefined {
  if (next === undefined) return existing;
  const t = next.trim();
  return t ? t : undefined;
}

/**
 * X secret save: validate THEN strict-encrypt (no plaintext-at-rest fallback —
 * an unavailable safeStorage refuses the save explainably instead of
 * persisting raw credentials). Errors never echo key material.
 */
function resolveXaiApiKey(
  next: string | null | undefined,
  existingEncrypted: string | undefined,
): string | undefined {
  if (next === null) return undefined;
  const t = next?.trim();
  if (!t) return existingEncrypted;
  if (!t.startsWith('xai-')) {
    throw new Error('xAI API 密钥应以「xai-」开头（在 console.x.ai 获取）。');
  }
  return strictXSecretCodec.encrypt(t);
}

function resolveGrokSessionJson(
  next: string | null | undefined,
  existingEncrypted: string | undefined,
): string | undefined {
  if (next === null) return undefined;
  const t = next?.trim();
  if (!t) return existingEncrypted;
  const validated = validateGrokSessionJson(t);
  if (!validated.ok) throw new Error(validated.error);
  // Persist the VALIDATED normalized entry (fixed reviewed issuer), not the
  // raw paste — future refreshes only ever update this Closure-owned copy.
  return strictXSecretCodec.encrypt(JSON.stringify(validated.entry));
}

function resolveEnabledApiEngines(
  explicitList: string[] | undefined,
  existingList: string[] | undefined,
  submittedKeys: Record<
    'tavily' | 'bocha' | 'anysearch' | 'brave' | 'exa',
    string | null | undefined
  >,
): string[] | undefined {
  if (explicitList !== undefined) {
    return explicitList;
  }
  const newlySubmittedIds = (
    Object.entries(submittedKeys) as Array<[string, string | null | undefined]>
  )
    .filter(([, value]) => typeof value === 'string' && value.trim().length > 0)
    .map(([id]) => id);
  if (newlySubmittedIds.length === 0) {
    return undefined;
  }
  const clearedIds = new Set(
    (Object.entries(submittedKeys) as Array<[string, string | null | undefined]>)
      .filter(([, value]) => value === null)
      .map(([id]) => id),
  );
  const merged = (existingList ?? []).filter((id) => !clearedIds.has(id));
  for (const id of newlySubmittedIds) {
    if (!merged.includes(id)) merged.push(id);
  }
  return merged.length > 0 ? merged : undefined;
}

let unsubscribeManagedToolsProgress: (() => void) | null = null;

export function registerResearchConfigIpc(
  activateGlobalDocumentParser?: ActivateGlobalDocumentParser,
) {
  registerDocumentParseIpc(activateGlobalDocumentParser);

  unsubscribeManagedToolsProgress?.();
  unsubscribeManagedToolsProgress = subscribeManagedToolsProgress((snapshot) => {
    const windows =
      typeof BrowserWindow.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [];
    for (const win of windows) {
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send(RESEARCH_MANAGED_TOOLS_CHANNELS.PROGRESS_EVENT, snapshot);
      }
    }
  });

  const domain = defineGuardedIpcDomain({ domain: 'research', idempotent: false });

  domain.handle(RESEARCH_MANAGED_TOOLS_CHANNELS.GET_STATUS, {
    syncPrecheck: true,
    handler: () => getManagedToolsStatus(),
  });
  domain.handle<[ResearchManagedToolActionInput]>(RESEARCH_MANAGED_TOOLS_CHANNELS.ACTION, {
    syncPrecheck: true,
    handler: (_event, input) => {
      if (
        input &&
        typeof input === 'object' &&
        (input as { action?: unknown }).action === 'set-path'
      ) {
        return { ok: false, error: MANAGED_TOOL_SET_PATH_REQUIRES_PICKER_ERROR };
      }
      return runManagedToolAction(input, { source: 'ipc' });
    },
  });

  domain.handle('research:load-config', {
    syncPrecheck: true,
    handler: async (): Promise<ResearchConfigView> => {
      // Fast ciphertext-presence read: ZERO DPAPI safeStorage.decryptString calls on settings open.
      const { config: search, keyPresence } = readSearchConfigForView();
      let docParserV2: ResearchConfigView['docParserV2'];
      try {
        docParserV2 = readDocParserV2View();
      } catch (error) {
        if (!(error instanceof MineruConfigError) || error.code !== 'io') throw error;
        getLogger().warn('MinerU settings storage is unavailable.');
      }
      if (docParserV2) {
        let safeAppRoot: string | undefined;
        let safeUserDataRoot: string | undefined;
        try {
          if (typeof app?.getAppPath === 'function') safeAppRoot = app.getAppPath();
          if (typeof app?.getPath === 'function') safeUserDataRoot = app.getPath('userData');
        } catch {
          safeAppRoot = undefined;
          safeUserDataRoot = undefined;
        }
        let resourcesPath: string | undefined;
        try {
          resourcesPath = resolveRuntimeResourcesRoot(safeAppRoot) || process.resourcesPath;
        } catch {
          resourcesPath = process.resourcesPath;
        }
        const calibratedTiers = detectProvisionedMineruTiersSync({
          runtimeAvailable: (tier) => documentParserLocalCapability(tier).available,
          appRoot: safeAppRoot,
          isPackaged: isPackagedRuntime(app),
          resourcesPath,
          userDataRoot: safeUserDataRoot,
        });
        docParserV2 = resolveEffectiveDocParserV2View(docParserV2, calibratedTiers);
        try {
          docParserV2 = {
            ...docParserV2,
            nativeOcrCapability: await probePlatformNativeOcrCapability(),
          };
        } catch {
          /* preserve sync fallback capability on probe failure */
        }
      }
      return {
        net: readResearchNetConfigForView(),
        docParser: {},
        ...(docParserV2 ? { docParserV2 } : {}),
        // Redact: the renderer shows placeholders via the *Set flags, never the
        // decrypted key material (keyPresence checks ciphertext non-emptiness directly).
        search: {
          engineOrder: search.engineOrder,
          wikiSitesOverrides: search.wikiSitesOverrides,
          enabledApiEngines: search.enabledApiEngines,
          ...(search.disabledFreeEngines
            ? { disabledFreeEngines: search.disabledFreeEngines }
            : {}),
          jinaFallbackEnabled: search.jinaFallbackEnabled ?? false,
          // X child: ordinary strings as-is ('' = not set); secrets redacted.
          ...(search.xAuthMode ? { xAuthMode: search.xAuthMode } : {}),
          xModel: search.xModel ?? '',
          grokClientVersion: search.grokClientVersion ?? '',
          xaiApiKey: '',
          grokSessionJson: '',
          xaiApiKeySet: keyPresence.xai,
          grokSessionSet: keyPresence.grok,
          // Reddit child: actual boolean (optional on the view type for old
          // consumers; the aggregate IPC always emits the current value).
          redditArchiveEnabled: search.redditArchiveEnabled === true,
          tavilyApiKey: '',
          bochaApiKey: '',
          anysearchApiKey: '',
          braveApiKey: '',
          exaApiKey: '',
          tavilyApiKeySet: keyPresence.tavily,
          bochaApiKeySet: keyPresence.bocha,
          anysearchApiKeySet: keyPresence.anysearch,
          braveApiKeySet: keyPresence.brave,
          exaApiKeySet: keyPresence.exa,
        },
        wikiPresets: WIKI_SITE_PRESETS.map((s) => ({
          id: s.id,
          name: s.name,
          apiBaseUrl: s.apiBaseUrl,
          searchKind: s.searchKind,
        })),
      };
    },
  });

  domain.handle('research:save-config', async (_, payload: ResearchConfigSave): Promise<void> => {
    const parsed = researchConfigSaveSchema.parse(payload);
    // Merge the redact-sentinel keys with the persisted config BEFORE the
    // sidecar write — a '' key from the renderer must not wipe the stored
    // one; a null key deliberately CLEARS it (P6: writeSearchConfig omits it
    // from the rewritten sidecar, deleting the field).
    const existing = readSearchConfig();
    const search = {
      engineOrder: parsed.search.engineOrder,
      wikiSitesOverrides: parsed.search.wikiSitesOverrides,
      // Aggregate-save convention (engineOrder): an OMITTED enabledApiEngines
      // list is REMOVED (reset to none) unless a non-empty new API key was
      // submitted in this save.
      enabledApiEngines: resolveEnabledApiEngines(
        parsed.search.enabledApiEngines,
        existing.enabledApiEngines,
        {
          tavily: parsed.search.tavilyApiKey,
          bocha: parsed.search.bochaApiKey,
          anysearch: parsed.search.anysearchApiKey,
          brave: parsed.search.braveApiKey,
          exa: parsed.search.exaApiKey,
        },
      ),
      disabledFreeEngines:
        parsed.search.disabledFreeEngines && parsed.search.disabledFreeEngines.length > 0
          ? parsed.search.disabledFreeEngines
          : undefined,
      jinaFallbackEnabled: parsed.search.jinaFallbackEnabled,
      // X child (root contract): mode always carried when sent; ordinary
      // strings use retain/clear/replace; secrets three-state with
      // validate-before-strict-encrypt (throws explainably — surface the
      // typed message, never key material).
      xAuthMode: parsed.search.xAuthMode ?? existing.xAuthMode,
      xModel: resolvePlainString(parsed.search.xModel, existing.xModel),
      grokClientVersion: resolvePlainString(
        parsed.search.grokClientVersion,
        existing.grokClientVersion,
      ),
      xaiApiKeyEncrypted: resolveXaiApiKey(parsed.search.xaiApiKey, existing.xaiApiKeyEncrypted),
      grokSessionEncrypted: resolveGrokSessionJson(
        parsed.search.grokSessionJson,
        existing.grokSessionEncrypted,
      ),
      // Reddit child: omitted = retain the stored choice (old producers);
      // explicit true/false sets/disables it.
      redditArchiveEnabled: parsed.search.redditArchiveEnabled ?? existing.redditArchiveEnabled,
      tavilyApiKey: resolveKey(parsed.search.tavilyApiKey, existing.tavilyApiKey),
      bochaApiKey: resolveKey(parsed.search.bochaApiKey, existing.bochaApiKey),
      anysearchApiKey: resolveKey(parsed.search.anysearchApiKey, existing.anysearchApiKey),
      braveApiKey: resolveKey(parsed.search.braveApiKey, existing.braveApiKey),
      exaApiKey: resolveKey(parsed.search.exaApiKey, existing.exaApiKey),
    };
    // Qualification and strict secret preparation precede every unrelated write.
    // These three sidecars are not a multi-file transaction: later IO can fail.
    const prepared = prepareDocParserConfigWrite(
      parsed.docParserV2 ? { v2: parsed.docParserV2 } : { legacy: {}, compatibilityOnly: true },
    );
    try {
      writeSearchConfig(search);
      // Search is committed even if a later sidecar refuses.
      writeResearchNetConfig(parsed.net);
      prepared.commit();
    } finally {
      prepared.release();
    }
  });

  domain.handle('research:probe-doc-parser', async (): Promise<DocParserProbeResult> => {
    // force=true — the settings page probes right after a save, so the cached
    // verdict of the previous config must not shadow the fresh answer.
    try {
      const view = readDocParserV2View();
      if (view.mode === 'self_hosted') {
        return await probeDocParser({ force: true });
      }
    } catch {
      // Degrade cleanly without exposing storage internals.
    }
    return { ok: false, detail: '请使用 MinerU 当前配置与材料解析状态；旧端点探活已停用。' };
  });

  domain.handle<[ResearchProxyTestInput], ResearchProxyTestResult>(
    'research:test-proxy',
    async (_event, input: ResearchProxyTestInput): Promise<ResearchProxyTestResult> => {
      const parsed = researchProxyTestInputSchema.parse(input);
      return testProxyConnection(parsed, {
        readStoredPassword: readStoredProxyPasswordInternal,
      });
    },
  );

  domain.handle<[ModelRef], VisionCanaryResult>('research:canary-vision', {
    handler: async (event, ref: ModelRef): Promise<VisionCanaryResult> => {
      const sender = event?.sender;
      const projectPath =
        sender && !sender.isDestroyed() ? getSenderWatchedProjectDir(sender.id) : undefined;
      if (!projectPath) {
        return { ok: false, reason: 'generate-failed', message: '请先打开项目，再运行视觉探针。' };
      }
      try {
        assertSafePath(projectPath);
      } catch {
        return { ok: false, reason: 'generate-failed', message: '视觉探针的项目当前不可用。' };
      }
      const runPlan = resolveOrdinaryRunPlan(projectPath);
      if (!runPlan) {
        return {
          ok: false,
          reason: 'generate-failed',
          message: '请先配置项目调用预算，再运行视觉探针。',
        };
      }
      const controller = new AbortController();
      const cancel = (): void => {
        controller.abort();
      };
      sender.once('destroyed', cancel);
      try {
        return await canaryProbeVision(ref, {
          projectPath,
          invocationKey: randomUUID(),
          runPlan,
          abortSignal: controller.signal,
        });
      } finally {
        sender.removeListener('destroyed', cancel);
      }
    },
    onGuardRejected: (): VisionCanaryResult => ({
      ok: false,
      reason: 'generate-failed',
      message: '请先打开项目，再运行视觉探针。',
    }),
  });
}
