import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { ipcRenderer } from 'electron';
import { assertChannelRegistryManifestPurity } from './helpers/channelRegistryGuard';
import {
  MANUSCRIPT_EXPORT_CHANNELS,
  SOURCE_LIFECYCLE_UI_CHANNELS,
  SOURCE_UPDATE_UI_CHANNELS,
  WORKBENCH_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';
import {
  IPC_CHANNEL_POLICY_MAP,
  IPC_CHANNEL_REGISTRY,
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_NAMESPACE_MEMBERS,
  PRELOAD_TOP_LEVEL_KEYS,
  assertChannelRegistered,
  getIpcChannelPolicy,
} from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';
import type {
  EmbeddingSettingsStatus,
  EmbeddingSettingsResult,
  ManuscriptExportSnapshot,
  RerankerResourceResult,
  RerankerResourceSnapshot,
} from '@closure/shared-contracts';

// This preload-only fixture never opens a DB; avoid importing native stores in teardown.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}));

import { exposedDesktopApi } from '../preload/index';
import { desktopIpcSchema } from '@closure/shared-contracts';

describe('ChatGPT fixed preload capabilities', () => {
  beforeEach(() => vi.clearAllMocks());
  const connectionId = '00000000-0000-4000-8000-000000000001';
  it.each([
    ['getChatGPTSnapshot', 'chatgpt:snapshot', []],
    ['startChatGPTLogin', 'chatgpt:login', [{ enablePlan: true }]],
    ['cancelChatGPTLogin', 'chatgpt:cancel-login', [{ attemptId: connectionId }]],
    ['selectChatGPTConnection', 'chatgpt:select', [{ connectionId }]],
    ['disconnectChatGPTConnection', 'chatgpt:disconnect', [{ connectionId }]],
    ['deleteChatGPTConnection', 'chatgpt:delete', [{ connectionId }]],
    ['refreshChatGPTModels', 'chatgpt:models', []],
    ['openChatGPTUsage', 'chatgpt:usage', []],
    ['acknowledgeChatGPTPlanNotice', 'chatgpt:acknowledge-plan-notice', []],
  ] as const)(
    '%s invokes only its schema-listed channel with exact arguments',
    async (method, channel, args) => {
      expect(desktopIpcSchema.shape.channel.parse(channel)).toBe(channel);
      const output = Object.freeze({ ok: true });
      vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(output);
      const call = exposedDesktopApi.models[method] as (...input: unknown[]) => Promise<unknown>;
      await expect(call(...args)).resolves.toBe(output);
      expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(channel, ...args);
      expect(ipcRenderer.send).not.toHaveBeenCalled();
    },
  );
});

describe('Image Studio Codex ports after generic retirement', () => {
  beforeEach(() => vi.clearAllMocks());
  it('exposes only the explicit image catalog/login ports with exact arguments', async () => {
    expect(Object.keys(exposedDesktopApi)).not.toContain('startCodexLogin');
    expect(Object.keys(exposedDesktopApi.models)).not.toContain('startCodexLogin');
    expect(desktopIpcSchema.shape.channel.safeParse('codexLogin:start').success).toBe(false);
    const input = { providerId: 'saved-image' },
      output = { status: 'catalog' };
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(output);
    await expect(exposedDesktopApi.models.discoverCodexImageModels(input)).resolves.toBe(output);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith('codexImage:discover', input);
    expect(desktopIpcSchema.shape.channel.parse('codexImage:discover')).toBe('codexImage:discover');
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });
});

describe('Google selected credential preload port', () => {
  beforeEach(() => vi.clearAllMocks());
  it('forwards the exact selection on its fixed Main channel and preserves picker cancellation', async () => {
    const selection = Object.freeze({
      identity: 'fixture-identity',
      project: 'fixture-project',
      location: 'fixture-location',
    });
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(null);
    await expect(exposedDesktopApi.settings.selectGoogleCredential(selection)).resolves.toBeNull();
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      'config:select-google-credential',
      selection,
    );
    expect(vi.mocked(ipcRenderer.invoke).mock.calls[0]![1]).toBe(selection);
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });
});

describe('author plan fixed preload ports', () => {
  beforeEach(() => vi.clearAllMocks());
  it.each([
    ['readScenePlanDocument', 'scene-plan:read'],
    ['previewScenePlanChange', 'scene-plan:preview'],
    ['commitScenePlanChange', 'scene-plan:commit'],
  ] as const)(
    '%s forwards the exact input and result on its fixed channel',
    async (method, channel) => {
      const input = Object.freeze({ fixture: method });
      const output = Object.freeze({ result: method });
      vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(output);
      const call = exposedDesktopApi.setting[method] as (input: unknown) => Promise<unknown>;
      await expect(call(input)).resolves.toBe(output);
      expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(channel, input);
      expect(vi.mocked(ipcRenderer.invoke).mock.calls[0]![1]).toBe(input);
      expect(ipcRenderer.send).not.toHaveBeenCalled();
    },
  );
});

describe('source lifecycle read-only preload', () => {
  beforeEach(() => vi.clearAllMocks());

  it('exposes exactly the two read methods on system namespace', () => {
    const lifecycleMembers = Object.keys(exposedDesktopApi.system)
      .filter((k) => k.startsWith('readSourceLifecycle'))
      .sort();
    expect(lifecycleMembers).toEqual(['readSourceLifecycleDetails', 'readSourceLifecycleRecovery']);
  });

  it.each([
    [
      'readSourceLifecycleDetails',
      SOURCE_LIFECYCLE_UI_CHANNELS.details,
      { projectPath: 'project-a', refs: [] },
    ],
    [
      'readSourceLifecycleRecovery',
      SOURCE_LIFECYCLE_UI_CHANNELS.recovery,
      { projectPath: 'project-a' },
    ],
  ] as const)(
    '%s preserves the exact input and result on its fixed channel',
    async (method, channel, input) => {
      const result = Object.freeze({ fixture: method });
      vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(result);
      const read = exposedDesktopApi.system[method] as (raw: unknown) => Promise<unknown>;
      await expect(read(input)).resolves.toBe(result);
      expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(channel, input);
      expect(vi.mocked(ipcRenderer.invoke).mock.calls[0]![1]).toBe(input);
      expect(ipcRenderer.send).not.toHaveBeenCalled();
    },
  );
});

describe('source update fixed preload ports', () => {
  beforeEach(() => vi.clearAllMocks());
  it.each([
    ['prepareNativeSourceUpdate', SOURCE_UPDATE_UI_CHANNELS.prepare],
    ['readNativeSourceUpdate', SOURCE_UPDATE_UI_CHANNELS.read],
    ['findNativeSourceUpdates', SOURCE_UPDATE_UI_CHANNELS.find],
    ['startNativeSourceUpdate', SOURCE_UPDATE_UI_CHANNELS.start],
    ['cancelNativeSourceUpdate', SOURCE_UPDATE_UI_CHANNELS.cancel],
    ['reconcileNativeSourceUpdate', SOURCE_UPDATE_UI_CHANNELS.reconcile],
  ] as const)('%s uses only its named invoke channel', async (method, channel) => {
    const input = Object.freeze({ fixture: method });
    const output = Object.freeze({ result: method });
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(output);
    const call = exposedDesktopApi.system[method] as (raw: unknown) => Promise<unknown>;
    await expect(call(input)).resolves.toBe(output);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(channel, input);
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });
});

describe('preload security surface', () => {
  beforeEach(() => vi.clearAllMocks());

  it('only exposes the whitelisted desktop api (driven by single-source channelRegistry, <=25 domain namespaces)', () => {
    const topKeys = Object.keys(exposedDesktopApi).sort();
    expect(topKeys).toEqual([...PRELOAD_TOP_LEVEL_KEYS]);
    expect(topKeys.length).toBeLessThanOrEqual(PRELOAD_MAX_TOP_LEVEL_KEYS);
    expect(topKeys.length).toBe(25);
    for (const key of topKeys) {
      const value = (exposedDesktopApi as unknown as Record<string, unknown>)[key];
      expect(
        value !== null && typeof value === 'object',
        `top-level key "${key}" must be a domain namespace object`,
      ).toBe(true);
    }
  });

  it('forwards listStaleChapters on closure:list-stale-chapters with read/allow/mainFrameOnly policy', async () => {
    const policy = getIpcChannelPolicy('closure:list-stale-chapters');
    expect(policy).toMatchObject({
      channel: 'closure:list-stale-chapters',
      risk: 'read',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
    });
    expect(getIpcChannelPolicy('project:reconcile-chapters-meta')).toMatchObject({
      channel: 'project:reconcile-chapters-meta',
      risk: 'read',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
    });
    expect(getIpcChannelPolicy('visual-export:build-bundle')).toMatchObject({
      channel: 'visual-export:build-bundle',
      risk: 'read',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
    });
    const items = Object.freeze([
      {
        chapterId: 'ch-0001',
        episodeId: 'ep-1',
        title: '第一章',
        staleReasons: ['summary-stale'],
        updatedAt: 1700000000000,
      },
    ]);
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(items);
    await expect(exposedDesktopApi.chapter.listStaleChapters('fixture-project')).resolves.toBe(
      items,
    );
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      'closure:list-stale-chapters',
      'fixture-project',
    );
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });

  it('exposes close-guard ack and cancel send channels on system namespace with privileged/allow/mainFrameOnly policy', () => {
    expect(getIpcChannelPolicy('app:close-guard-ack')).toMatchObject({
      channel: 'app:close-guard-ack',
      risk: 'privileged',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
    });
    expect(getIpcChannelPolicy('app:close-cancelled')).toMatchObject({
      channel: 'app:close-cancelled',
      risk: 'privileged',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
    });
    exposedDesktopApi.system.ackBeforeClose?.();
    exposedDesktopApi.system.cancelClose?.();
    expect(ipcRenderer.send).toHaveBeenCalledWith('app:close-guard-ack');
    expect(ipcRenderer.send).toHaveBeenCalledWith('app:close-cancelled');
  });

  it('exposes window:maximized-changed and config:get-key-encryption-diagnostics with strict policies and <=800L registry', async () => {
    expect(getIpcChannelPolicy('window:maximized-changed')).toMatchObject({
      channel: 'window:maximized-changed',
      risk: 'read',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
      transport: 'event',
    });
    expect(getIpcChannelPolicy('config:get-key-encryption-diagnostics')).toMatchObject({
      channel: 'config:get-key-encryption-diagnostics',
      risk: 'read',
      sandboxPolicy: 'allow-global-in-sandbox',
      mainFrameOnly: true,
      transport: 'invoke',
    });

    const diag = Object.freeze({
      available: true,
      platform: 'linux',
      backend: 'gnome_libsecret',
      reason: 'ok' as const,
      remediationCode: 'none' as const,
    });
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(diag);
    await expect(exposedDesktopApi.settings.getKeyEncryptionDiagnostics()).resolves.toBe(diag);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      'config:get-key-encryption-diagnostics',
    );

    const cb = vi.fn();
    const unsubscribe = exposedDesktopApi.system.onMaximizedChanged(cb);
    const wrapped = vi
      .mocked(ipcRenderer.on)
      .mock.calls.find(([ch]) => ch === 'window:maximized-changed')?.[1];
    expect(wrapped).toBeTypeOf('function');
    wrapped!({} as Electron.IpcRendererEvent, true);
    expect(cb).toHaveBeenCalledExactlyOnceWith(true);
    unsubscribe();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith('window:maximized-changed', wrapped);

    const here = dirname(fileURLToPath(import.meta.url));
    const registryLines = readFileSync(
      resolve(here, '../../../../../packages/shared-contracts/src/ipc/channelRegistry.ts'),
      'utf8',
    ).split(/\r?\n/).length;
    expect(registryLines).toBeLessThanOrEqual(800);
  });

  it('registers Wave E file-grant pickers and bounded buffer import in channelRegistry with strict policies', async () => {
    expect(getIpcChannelPolicy('project:pick-import-files')).toMatchObject({
      channel: 'project:pick-import-files',
      risk: 'privileged',
      sandboxPolicy: 'deny-showcase-write',
      mainFrameOnly: true,
    });
    expect(getIpcChannelPolicy('project:import-file-buffers')).toMatchObject({
      channel: 'project:import-file-buffers',
      risk: 'write',
      sandboxPolicy: 'deny-showcase-write',
      mainFrameOnly: true,
    });
    expect(getIpcChannelPolicy('codex:pick-local-files')).toMatchObject({
      channel: 'codex:pick-local-files',
      risk: 'privileged',
      sandboxPolicy: 'allow-global-in-sandbox',
      mainFrameOnly: true,
    });
    expect(getIpcChannelPolicy('visualDict:pick-local-pack')).toMatchObject({
      channel: 'visualDict:pick-local-pack',
      risk: 'privileged',
      sandboxPolicy: 'allow-global-in-sandbox',
      mainFrameOnly: true,
    });

    const pickedList = [{ grantId: 'grant_1', filePath: 'D:/docs/a.md', name: 'a.md' }];
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(pickedList);
    await expect(
      exposedDesktopApi.fs.pickImportFiles({ allowedExtensions: ['.md'] }),
    ).resolves.toBe(pickedList);
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('project:pick-import-files', {
      allowedExtensions: ['.md'],
    });

    const bufEntry = [{ name: 'a.md', bytes: new Uint8Array([97, 98]) }];
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce({
      imported: ['/inbox/a.md'],
      rejected: [],
    });
    await expect(
      exposedDesktopApi.fs.importFileBuffers('proj', 'inbox', bufEntry, ['.md']),
    ).resolves.toEqual({
      imported: ['/inbox/a.md'],
      rejected: [],
    });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'project:import-file-buffers',
      'proj',
      'inbox',
      bufEntry,
      ['.md'],
    );

    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(pickedList);
    await expect(exposedDesktopApi.visualStudio.codexPickLocalFiles()).resolves.toBe(pickedList);
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('codex:pick-local-files');

    const pickedPack = { grantId: 'grant_2', filePath: 'D:/packs/dict.zip', name: 'dict.zip' };
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(pickedPack);
    await expect(exposedDesktopApi.visualStudio.pickCommunityPackArchive()).resolves.toBe(
      pickedPack,
    );
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('visualDict:pick-local-pack');

    expect(getIpcChannelPolicy('visual-publish:tool-pick-path')).toMatchObject({
      channel: 'visual-publish:tool-pick-path',
      risk: 'privileged',
      sandboxPolicy: 'allow-global-in-sandbox',
      mainFrameOnly: true,
      transport: 'invoke',
    });
    expect(getIpcChannelPolicy('visual-publish:tool-set-path')).toBeUndefined();
    const pickedToolResult = {
      toolId: 'realesrgan_ncnn_vulkan' as const,
      canceled: false,
      customExecutablePath: '/usr/bin/realesrgan-ncnn-vulkan',
      status: {
        toolId: 'realesrgan_ncnn_vulkan' as const,
        installed: true,
        verifiedSha256: null,
        installedVersion: 'custom',
        installDir: '/usr/bin',
        state: 'ready' as const,
        customExecutablePath: '/usr/bin/realesrgan-ncnn-vulkan',
      },
    };
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(pickedToolResult);
    await expect(
      exposedDesktopApi.visualStudio.pickPublishToolPath({ toolId: 'realesrgan_ncnn_vulkan' }),
    ).resolves.toBe(pickedToolResult);
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('visual-publish:tool-pick-path', {
      toolId: 'realesrgan_ncnn_vulkan',
    });
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });

  it('forwards readElectronCreditNotice on credits:read-electron-notice with read/allow/mainFrameOnly policy', async () => {
    const policy = getIpcChannelPolicy('credits:read-electron-notice');
    expect(policy).toMatchObject({
      channel: 'credits:read-electron-notice',
      risk: 'read',
      sandboxPolicy: 'allow',
      mainFrameOnly: true,
    });
    const response = Object.freeze({
      ok: true,
      id: 'electron-bundled/1',
      notices: [{ title: 'Electron 37 — LICENSES.chromium.html', text: 'MIT' }],
    });
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(response);
    await expect(
      exposedDesktopApi.settings.readElectronCreditNotice('electron-bundled/1'),
    ).resolves.toBe(response);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      'credits:read-electron-notice',
      'electron-bundled/1',
    );
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });

  it('matches every nested namespace member against channelRegistry with zero undocumented surface', () => {
    const actualNamespaces: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(exposedDesktopApi)) {
      if (value !== null && typeof value === 'object') {
        actualNamespaces[key] = Object.keys(value as Record<string, unknown>).sort();
      }
    }
    expect(Object.keys(actualNamespaces).sort()).toEqual(
      Object.keys(PRELOAD_NAMESPACE_MEMBERS).sort(),
    );
    for (const [ns, members] of Object.entries(actualNamespaces)) {
      expect(members, `namespace "${ns}" drift vs channelRegistry`).toEqual([
        ...PRELOAD_NAMESPACE_MEMBERS[ns]!,
      ]);
    }
  });

  it('static guard: every ipcRenderer channel in preload/** is explicitly declared in channelRegistry with valid policy', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, '../../../../..');
    const preloadPath = resolve(here, '../preload/index.ts');
    const customBindingsPath = resolve(here, '../preload/customBindings.ts');
    const registryPath = resolve(repoRoot, 'packages/shared-contracts/src/ipc/channelRegistry.ts');

    // Guard 1: channelRegistry.ts & manifests/*.manifest.ts stay zero-external-dep / Zod-free leaves.
    assertChannelRegistryManifestPurity(repoRoot, registryPath);

    // Guard 2: preload/customBindings.ts may ONLY use static string literal channels declared in channelRegistry.
    const customSrc = readFileSync(customBindingsPath, 'utf8');
    const customSf = ts.createSourceFile(
      'customBindings.ts',
      customSrc,
      ts.ScriptTarget.Latest,
      true,
    );
    const customChannels = new Set<string>();
    const unresolvedCustomCalls: string[] = [];
    const visitCustom = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const expr = node.expression.getText(customSf);
        if (
          expr === 'ipcRenderer.invoke' ||
          expr === 'ipcRenderer.send' ||
          expr === 'ipcRenderer.on' ||
          expr === 'ipcRenderer.removeListener'
        ) {
          const arg0 = node.arguments[0];
          if (arg0 && (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))) {
            customChannels.add(arg0.text);
          } else {
            unresolvedCustomCalls.push(`${expr}(${arg0?.getText(customSf) ?? ''})`);
          }
        }
      }
      ts.forEachChild(node, visitCustom);
    };
    visitCustom(customSf);
    expect(
      unresolvedCustomCalls,
      'dynamic/unresolvable ipcRenderer channel calls are forbidden in customBindings.ts',
    ).toEqual([]);
    const missingCustom = [...customChannels].filter((ch) => !getIpcChannelPolicy(ch)).sort();
    expect(
      missingCustom,
      'every customBindings.ts channel must exist in channelRegistry.ts',
    ).toEqual([]);

    // Guard 3: preload/index.ts may ONLY call ipcRenderer inside table-driven registry binders with `channel` parameter.
    const preloadSrc = readFileSync(preloadPath, 'utf8');
    const preloadSf = ts.createSourceFile('preload.ts', preloadSrc, ts.ScriptTarget.Latest, true);
    const allowedBinderFunctions = new Set([
      'bindInvoke',
      'bindSend',
      'bindEvent',
      'bindEventUnsubscribe',
    ]);
    const illegalPreloadCalls: string[] = [];
    const visitPreload = (node: ts.Node, enclosingFn?: string) => {
      let currentFn = enclosingFn;
      if (ts.isFunctionDeclaration(node) && node.name) {
        currentFn = node.name.text;
      }
      if (ts.isCallExpression(node)) {
        const expr = node.expression.getText(preloadSf);
        if (
          expr === 'ipcRenderer.invoke' ||
          expr === 'ipcRenderer.send' ||
          expr === 'ipcRenderer.on' ||
          expr === 'ipcRenderer.removeListener'
        ) {
          const arg0 = node.arguments[0];
          const isGuardedBinderArg =
            currentFn !== undefined &&
            allowedBinderFunctions.has(currentFn) &&
            arg0 !== undefined &&
            ts.isIdentifier(arg0) &&
            arg0.text === 'channel';
          if (!isGuardedBinderArg) {
            illegalPreloadCalls.push(
              `${currentFn ?? '<top>'}:${expr}(${arg0?.getText(preloadSf) ?? ''})`,
            );
          }
        }
      }
      ts.forEachChild(node, (child) => visitPreload(child, currentFn));
    };
    visitPreload(preloadSf);
    expect(
      illegalPreloadCalls,
      'preload/index.ts must only call ipcRenderer inside guarded table-driven binders',
    ).toEqual([]);

    // Guard 4: 100% bidirectional parity between IPC_CHANNEL_REGISTRY and exposedDesktopApi, valid security policies.
    const validRisks = new Set(['read', 'write', 'billing', 'privileged']);
    const validSandboxPolicies = new Set([
      'allow',
      'deny-showcase-write',
      'deny-showcase-billing',
      'allow-global-in-sandbox',
    ]);
    const exposedAsRecord = exposedDesktopApi as unknown as Record<string, Record<string, unknown>>;
    const boundChannels = new Set<string>(customChannels);
    for (const entry of IPC_CHANNEL_REGISTRY) {
      expect(entry.mainFrameOnly, `entry ${entry.preloadPath} must require mainFrameOnly`).toBe(
        true,
      );
      expect(validRisks.has(entry.risk), `invalid risk on ${entry.preloadPath}`).toBe(true);
      expect(
        validSandboxPolicies.has(entry.sandboxPolicy),
        `invalid sandboxPolicy on ${entry.preloadPath}`,
      ).toBe(true);
      const dot = entry.preloadPath.indexOf('.');
      expect(dot, `entry ${entry.preloadPath} must use <namespace>.<method>`).toBeGreaterThan(0);
      const ns = entry.preloadPath.slice(0, dot);
      const member = entry.preloadPath.slice(dot + 1);
      expect(entry.topLevelKey).toBe(ns);
      expect(
        exposedAsRecord[ns]?.[member],
        `missing exposed member ${entry.preloadPath}`,
      ).toBeDefined();
      for (const ch of entry.channels) boundChannels.add(ch);
    }

    const orphanInRegistry = [...IPC_CHANNEL_POLICY_MAP.keys()]
      .filter((ch) => !boundChannels.has(ch))
      .sort();
    expect(
      orphanInRegistry,
      'stale IPC channels in channelRegistry.ts not exposed by preload',
    ).toEqual([]);

    expect(() => assertChannelRegistered('unregistered:evil-channel')).toThrow(
      /Unregistered IPC channel/,
    );
  });

  it('static + runtime guard: entire main/ has 0 bare ipcMain.handle and AST-audits registerGuardedIpc + defineGuardedIpcDomain across main/{ipc,atlas,characterGraph,observability} (CR-waves-acd-2)', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const mainRoot = resolve(here, '../main');

    const walkTs = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkTs(full));
        else if (entry.name.endsWith('.ts')) out.push(full);
      }
      return out;
    };

    // Modules migrated to guarded IPC MUST have 0 bare ipcMain.handle calls and >=1 guarded registration forever.
    const HARDENED_GUARDED_IPC_FILES = new Set<string>([
      'ipc/agentIpc.ts',
      'ipc/closureChainIpc.ts',
      'ipc/cloudSyncIpc.ts',
      'ipc/closureIndexIpc.ts',
      'ipc/cocreationKernelIpc.ts',
      'ipc/configIpc.ts',
      'ipc/craftIpc.ts',
      'ipc/craftKbAndPresetHubIpc.ts',
      'ipc/deconIpc.ts',
      'ipc/deepInquiryIpc.ts',
      'ipc/gitIpc.ts',
      'ipc/lintIpc.ts',
      'ipc/manuscriptExportIpc.ts',
      'ipc/materialIpc.ts',
      'ipc/modelGatewayIpc.ts',
      'ipc/modelProviderIpc.ts',
      'ipc/projectFileIpc.ts',
      'ipc/projectIpc.ts',
      'ipc/projectMetaIpc.ts',
      'ipc/promiseWorkspaceIpc.ts',
      'ipc/taskIpc.ts',
      'ipc/toolHandlers/writingRulesAndBatchHandlers.ts',
      'ipc/updateIpc.ts',
      'ipc/visualDirectorIpc.ts',
      'ipc/worldIpc.ts',
      'ipc/worldSimV2Ipc.ts',
      'ipc/windowIpc.ts',
      'atlas/atlasEcosystemIpc.ts',
      'atlas/registration.ts',
      'atlas/syncConflictInboxIpc.ts',
      'characterGraph/ipc.ts',
      'characterGraph/readIpc.ts',
      'observability/runtime.ts',
    ]);

    // W2B completed 100% guarded-IPC migration: allowlist is permanently empty (0 bare ipcMain.handle across main/).
    const PENDING_GUARDED_IPC_MIGRATION_ALLOWLIST = new Set<string>([]);
    const AUDITED_GUARDED_PREFIXES = ['ipc/', 'atlas/', 'characterGraph/', 'observability/'];

    const hardenedWithBareHandle: string[] = [];
    const hardenedMissingGuardedCalls: string[] = [];
    const unexpectedBareHandleFiles: string[] = [];
    const rawGuardedIpcFiles: string[] = [];
    const unregisteredGuardedChannels: string[] = [];
    const weakenedGuardedOptions: string[] = [];
    let auditedDomainRegistrationCount = 0;

    const readLiteralText = (expr: ts.Expression | undefined): string | undefined =>
      expr && (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr))
        ? expr.text
        : undefined;

    const auditGuardedOptions = (
      rel: string,
      sf: ts.SourceFile,
      optsArg: ts.Expression | undefined,
      literalChannel: string | undefined,
    ) => {
      if (!optsArg || !ts.isObjectLiteralExpression(optsArg)) return;
      for (const prop of optsArg.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const propName =
          ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
            ? prop.name.text
            : prop.name.getText(sf);
        if (
          propName === 'requireRegisteredChannel' &&
          prop.initializer.kind === ts.SyntaxKind.FalseKeyword
        ) {
          weakenedGuardedOptions.push(
            `${rel}:${literalChannel ?? '<domain>'}:requireRegisteredChannel=false`,
          );
        }
        if (
          propName === 'sandboxPolicy' &&
          readLiteralText(prop.initializer) === 'allow' &&
          literalChannel
        ) {
          const regPolicy = getIpcChannelPolicy(literalChannel);
          if (regPolicy && regPolicy.sandboxPolicy !== 'allow') {
            weakenedGuardedOptions.push(
              `${rel}:${literalChannel}:downgraded-sandboxPolicy-to-allow`,
            );
          }
        }
      }
    };

    for (const fullPath of walkTs(mainRoot)) {
      const rel = relative(mainRoot, fullPath).replace(/\\/g, '/');
      const src = readFileSync(fullPath, 'utf8');
      const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true);
      const inAuditedDomain = AUDITED_GUARDED_PREFIXES.some((prefix) => rel.startsWith(prefix));
      const domainVars = new Set<string>();
      const actionRegistrarVars = new Set<string>();
      let bareHandleCount = 0;
      let guardedCallCount = 0;

      const collectDomainVars = (node: ts.Node) => {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.initializer &&
          ts.isCallExpression(node.initializer)
        ) {
          const initCallee = node.initializer.expression.getText(sf);
          if (initCallee === 'defineGuardedIpcDomain') domainVars.add(node.name.text);
          else if (initCallee === 'createDomainActionRegistrar')
            actionRegistrarVars.add(node.name.text);
        }
        ts.forEachChild(node, collectDomainVars);
      };
      collectDomainVars(sf);

      const readObjectLiteralChannel = (optsArg: ts.Expression | undefined): string | undefined => {
        if (!optsArg || !ts.isObjectLiteralExpression(optsArg)) return undefined;
        for (const prop of optsArg.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const name =
              ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
                ? prop.name.text
                : prop.name.getText(sf);
            if (name === 'channel') return readLiteralText(prop.initializer);
          }
        }
        return undefined;
      };

      const inspectNode = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression.getText(sf);
          if (callee === 'ipcMain.handle') {
            bareHandleCount += 1;
          } else if (
            callee === 'registerGuardedIpc' &&
            rel !== 'security/domainAction.ts' &&
            rel !== 'security/guardedIpc.ts'
          ) {
            rawGuardedIpcFiles.push(rel);
          } else if (
            inAuditedDomain &&
            (callee === 'defineGuardedIpcDomain' || callee === 'createDomainActionRegistrar')
          ) {
            auditGuardedOptions(rel, sf, node.arguments[0], undefined);
          } else if (inAuditedDomain) {
            const isDirectGuarded =
              callee === 'registerGuardedIpc' || callee === 'registerGuardedIpcOn';
            const isDomainMethod =
              ts.isPropertyAccessExpression(node.expression) &&
              (node.expression.name.text === 'handle' ||
                node.expression.name.text === 'handleScoped' ||
                node.expression.name.text === 'on') &&
              ((ts.isIdentifier(node.expression.expression) &&
                domainVars.has(node.expression.expression.text)) ||
                (ts.isCallExpression(node.expression.expression) &&
                  node.expression.expression.expression.getText(sf) === 'defineGuardedIpcDomain'));
            const isDomainAction =
              callee === 'defineDomainAction' ||
              (ts.isPropertyAccessExpression(node.expression) &&
                node.expression.name.text === 'action' &&
                ((ts.isIdentifier(node.expression.expression) &&
                  actionRegistrarVars.has(node.expression.expression.text)) ||
                  (ts.isCallExpression(node.expression.expression) &&
                    node.expression.expression.expression.getText(sf) ===
                      'createDomainActionRegistrar')));
            if (isDirectGuarded || isDomainMethod || isDomainAction) {
              guardedCallCount += 1;
              if (isDomainMethod) auditedDomainRegistrationCount += 1;
              const literalChannel = isDomainAction
                ? readObjectLiteralChannel(node.arguments[0])
                : readLiteralText(node.arguments[0]);
              if (literalChannel && !getIpcChannelPolicy(literalChannel)) {
                unregisteredGuardedChannels.push(`${rel}:${literalChannel}`);
              }
              auditGuardedOptions(
                rel,
                sf,
                isDomainAction ? node.arguments[0] : node.arguments[1],
                literalChannel,
              );
            }
          }
        }
        ts.forEachChild(node, inspectNode);
      };
      inspectNode(sf);

      if (HARDENED_GUARDED_IPC_FILES.has(rel)) {
        if (bareHandleCount > 0) hardenedWithBareHandle.push(`${rel} (${bareHandleCount})`);
        if (guardedCallCount === 0 && rel !== 'ipc/agentIpc.ts') {
          hardenedMissingGuardedCalls.push(rel);
        }
      } else if (bareHandleCount > 0 && !PENDING_GUARDED_IPC_MIGRATION_ALLOWLIST.has(rel)) {
        unexpectedBareHandleFiles.push(`${rel} (${bareHandleCount})`);
      }
    }

    const rawGuardedIpcCount = rawGuardedIpcFiles.length;
    expect(
      rawGuardedIpcCount,
      `main/ must have 0 raw registerGuardedIpc calls outside security/{domainAction,guardedIpc}.ts (found: ${rawGuardedIpcFiles.join(', ')})`,
    ).toBe(0);
    expect(PENDING_GUARDED_IPC_MIGRATION_ALLOWLIST.size).toBe(0);
    expect(
      auditedDomainRegistrationCount,
      'AST guard must cover migrated defineGuardedIpcDomain registrations',
    ).toBeGreaterThan(100);
    expect(
      hardenedWithBareHandle,
      'hardened IPC modules must not regress to bare ipcMain.handle',
    ).toEqual([]);
    expect(
      hardenedMissingGuardedCalls,
      'hardened IPC modules must register channels via registerGuardedIpc / defineGuardedIpcDomain',
    ).toEqual([]);
    expect(
      unexpectedBareHandleFiles,
      'all main/ modules must use guarded IPC instead of bare ipcMain.handle',
    ).toEqual([]);
    expect(
      unregisteredGuardedChannels,
      'guarded IPC channels must exist in channelRegistry.ts',
    ).toEqual([]);
    expect(
      weakenedGuardedOptions,
      'guarded IPC calls must not bypass channelRegistry or downgrade sandboxPolicy',
    ).toEqual([]);

    // Runtime verification via DI ipc seam: registerGuardedIpc + defineGuardedIpcDomain enforce main-frame origin and bare "00000" denial
    const { GUARDED_IPC_SANDBOX_READONLY_ERROR, defineGuardedIpcDomain, registerGuardedIpc } =
      await import('../main/security/guardedIpc');
    const captured = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
    const fakeIpc = {
      handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
        captured.set(ch, fn);
      },
      removeHandler: (ch: string) => {
        captured.delete(ch);
      },
    };
    const inner = vi.fn(async () => 'ok');
    registerGuardedIpc('git:create-node', {
      frame: 'main',
      ipc: fakeIpc as never,
      handler: inner,
    });
    const domain = defineGuardedIpcDomain({ domain: 'test-audit', ipc: fakeIpc as never });
    const domainInner = vi.fn(async () => 'domain-ok');
    domain.handle('asset:delete', domainInner);
    const fn = captured.get('git:create-node')!;
    const domainFn = captured.get('asset:delete')!;
    const mainFrame = { isDestroyed: () => false };
    const childFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    const subframeEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: childFrame,
    };

    await expect(fn(subframeEvent, '00001', 'msg')).rejects.toThrow('native IPC: untrusted-frame');
    await expect(fn(mainEvent, '00000', 'msg')).rejects.toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    await expect(domainFn(subframeEvent, '00001')).rejects.toThrow('native IPC: untrusted-frame');
    await expect(domainFn(mainEvent, '00000')).rejects.toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    expect(inner).not.toHaveBeenCalled();
    expect(domainInner).not.toHaveBeenCalled();
    await expect(fn(mainEvent, '00001', 'msg')).resolves.toBe('ok');
    await expect(domainFn(mainEvent, '00001')).resolves.toBe('domain-ok');
    expect(inner).toHaveBeenCalledOnce();
    expect(domainInner).toHaveBeenCalledOnce();
    domain.dispose();
  });

  it('does not expose any apiKey-bearing function on the renderer surface', () => {
    // The whitelisted IPC handlers move slot pairs (profileId, modelId) across
    // IPC; apiKey lives in desktop main's safeStorage and is decrypted only
    // there. Renderer never sees it.
    const apiKeys: string[] = [];
    for (const [ns, val] of Object.entries(exposedDesktopApi)) {
      if (/apiKey/i.test(ns)) apiKeys.push(ns);
      if (val && typeof val === 'object') {
        for (const member of Object.keys(val as Record<string, unknown>)) {
          if (/apiKey/i.test(member)) apiKeys.push(`${ns}.${member}`);
        }
      }
    }
    expect(apiKeys).toEqual([]);
  });

  it('exposes only the public workbench capabilities, with no effect qualification hook', () => {
    expect(Object.keys(exposedDesktopApi.workbench).sort()).toEqual(
      [
        'answerNativeWorkbenchExecution',
        'cancelMessage',
        'controlNativeWorkbenchTask',
        'discoverNativeWorkbenchDrafts',
        'browseNativeWorkbenchDrafts',
        'clearFinalContextSnapshots',
        'listFinalContextSnapshots',
        'previewZeroLlmRecall',
        'listNativeWorkbenchMessages',
        'readNativeWorkbenchCheckpointHistory',
        'readNativeWorkbenchChildRoundTarget',
        'readNativeWorkbenchChildRoundAction',
        'readNativeWorkbenchTaskView',
        'readNativeWorkbench',
        'readNativeWorkbenchDiscussion',
        'readNativeWorkbenchDraft',
        'readNativeWorkbenchMessage',
        'readNativeWorkbenchTarget',
        'requestNativeWorkbenchExecution',
        'revokeNativeWorkbenchExecution',
        'sendNativeWorkbenchMessage',
        'setNativeWorkbenchMode',
        'writeNativeWorkbenchDraft',
      ].sort(),
    );
  });

  it('forwards a child message through its fixed channel with its exact operation and attempt', async () => {
    const input = {
      id: 'message-1',
      text: 'Use the revised ending',
      target: {
        operation: {
          projectPath: 'fixture-project',
          sessionId: 'child-2',
          originalRequestId: 'request-3',
        },
        parentSessionId: 'parent-1',
        conversationId: '11',
        taskId: '12',
        attemptId: 'attempt-4',
        inputRevision: 2,
      },
    };
    const receipt = { id: input.id, state: 'queued' };
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(receipt);
    await expect(exposedDesktopApi.workbench.sendNativeWorkbenchMessage(input)).resolves.toBe(
      receipt,
    );
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(WORKBENCH_CHANNELS.message, input);
  });

  it('passes the same fixed manuscript proof packet back for verification without a file-read fallback', async () => {
    const input = Object.freeze({
      projectPath: 'fixture-project',
      registryId: '00001',
      workId: 'work-1',
    });
    const hash = 'a'.repeat(64);
    const work = {
      namespace: 'project',
      registryId: input.registryId,
      workId: input.workId,
    } as const;
    const snapshot = Object.freeze<ManuscriptExportSnapshot>({
      kind: 'manuscript-export-snapshot',
      version: 1,
      captureId: '00000000-0000-4000-8000-000000000001',
      capturedAtMs: 1,
      verifiedAtMs: 2,
      projectPath: input.projectPath,
      realProjectPath: input.projectPath,
      work,
      project: { name: '空稿', type: 'novel', version: 1 },
      document: {
        relativePath: 'project.yaml',
        absolutePath: 'fixture-project/project.yaml',
        realPath: 'fixture-project/project.yaml',
        byteLength: 0,
        sha256: hash,
        sourceRef: {
          work,
          domain: 'project-document',
          sourceId: 'project.yaml',
          clock: 'project-document-version',
          revision: '1',
          contentHash: hash,
          locator: { kind: 'project-document', key: 'project.yaml' },
        },
      },
      chapters: [],
      totalManuscriptBytes: 0,
      snapshotSha256: hash,
      limits: {
        projectDocumentBytes: 1024,
        chapterFileBytes: 1024,
        totalManuscriptBytes: 2048,
        chapterCount: 10,
        directoryEntries: 20,
      },
    });
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(snapshot).mockResolvedValueOnce(undefined);
    const captured = await exposedDesktopApi.fs.captureManuscriptExportSnapshot(input);
    expect(captured).toBe(snapshot);
    await expect(
      exposedDesktopApi.fs.assertManuscriptExportSnapshotCurrent(captured),
    ).resolves.toBeUndefined();
    expect(ipcRenderer.invoke).toHaveBeenCalledTimes(2);
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(
      1,
      MANUSCRIPT_EXPORT_CHANNELS.capture,
      input,
    );
    expect(ipcRenderer.invoke).toHaveBeenNthCalledWith(
      2,
      MANUSCRIPT_EXPORT_CHANNELS.assertCurrent,
      snapshot,
    );
    expect(vi.mocked(ipcRenderer.invoke).mock.calls[1]![1]).toBe(snapshot);
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });

  const session = { projectPath: 'fixture-project', sessionId: 'parent-1' };
  const target = {
    operation: {
      projectPath: session.projectPath,
      sessionId: 'child-2',
      originalRequestId: 'request-3',
    },
    parentSessionId: session.sessionId,
    conversationId: '11',
    taskId: '12',
    attemptId: 'attempt-4',
    inputRevision: 2,
  };
  const scope = {
    taskId: 'write-1',
    goal: 'Revise chapter 1',
    targets: [{ domain: 'chapter', id: 'chapter-1' }],
    toolIds: ['rewrite_passage'],
    termination: { kind: 'task', taskId: 'write-1' },
  };
  const routes = [
    ['readNativeWorkbench', WORKBENCH_CHANNELS.read, session],
    ['readNativeWorkbenchTarget', WORKBENCH_CHANNELS.readTarget, session],
    [
      'readNativeWorkbenchTaskView',
      WORKBENCH_CHANNELS.readTaskView,
      {
        ...session,
        parentSessionId: session.sessionId,
        sessionId: 'child-2',
        operation: target.operation,
        expectedTarget: target,
      },
    ],
    [
      'readNativeWorkbenchChildRoundTarget',
      WORKBENCH_CHANNELS.readChildRoundTarget,
      {
        ...session,
        parentSessionId: session.sessionId,
        sessionId: 'child-2',
        operation: target.operation,
      },
    ],
    [
      'readNativeWorkbenchChildRoundAction',
      WORKBENCH_CHANNELS.readChildRoundAction,
      { ...session, actionId: 'action-1' },
    ],
    [
      'readNativeWorkbenchDiscussion',
      WORKBENCH_CHANNELS.readDiscussion,
      { ...session, ref: { conversationId: '11', entryId: '13' } },
    ],
    [
      'readNativeWorkbenchCheckpointHistory',
      WORKBENCH_CHANNELS.readCheckpointHistory,
      {
        ...session,
        ref: {
          projectPath: session.projectPath,
          parentSessionId: session.sessionId,
          runId: 'run-1',
          revision: 2,
          snapshotHash: 'a'.repeat(64),
        },
      },
    ],
    [
      'requestNativeWorkbenchExecution',
      WORKBENCH_CHANNELS.requestExecution,
      { ...session, id: 'request-1', text: 'Revise', scope, expectedRevision: 3 },
    ],
    [
      'answerNativeWorkbenchExecution',
      WORKBENCH_CHANNELS.answerExecution,
      {
        ...session,
        id: 'answer-1',
        questionId: 'question-1',
        text: 'Revise only chapter 1',
        allow: true,
        scope,
        expectedRevision: 3,
      },
    ],
    [
      'revokeNativeWorkbenchExecution',
      WORKBENCH_CHANNELS.revokeExecution,
      { ...session, expectedRevision: 3 },
    ],
    ['setNativeWorkbenchMode', WORKBENCH_CHANNELS.setMode, { ...session, state: 'execution' }],
    [
      'writeNativeWorkbenchDraft',
      WORKBENCH_CHANNELS.writeDraft,
      {
        ...session,
        expectedVersion: 0,
        draft: {
          id: 'draft-1',
          title: 'Draft',
          body: '正文',
          status: 'candidate',
          discussionRefs: [],
          excluded: false,
          deleted: false,
        },
      },
    ],
    [
      'readNativeWorkbenchDraft',
      WORKBENCH_CHANNELS.readDraft,
      { ...session, ref: { sessionId: session.sessionId, draftId: 'draft-1', version: 1 } },
    ],
    [
      'discoverNativeWorkbenchDrafts',
      WORKBENCH_CHANNELS.discoverDrafts,
      { ...session, query: '正文', offset: 2, limit: 10 },
    ],
    [
      'browseNativeWorkbenchDrafts',
      WORKBENCH_CHANNELS.browseDrafts,
      { ...session, query: '', offset: 3, limit: 10 },
    ],
    [
      'sendNativeWorkbenchMessage',
      WORKBENCH_CHANNELS.message,
      { id: 'message-1', text: '新结尾', target },
    ],
    [
      'readNativeWorkbenchMessage',
      WORKBENCH_CHANNELS.readMessage,
      { id: 'message-1', text: '新结尾', target },
    ],
    [
      'listNativeWorkbenchMessages',
      WORKBENCH_CHANNELS.listMessages,
      { ...session, beforeEntryId: '19', limit: 5 },
    ],
    [
      'cancelMessage',
      WORKBENCH_CHANNELS.cancelMessage,
      { ...session, messageId: 'message-1', submissionId: '42' },
    ],
    ['controlNativeWorkbenchTask', WORKBENCH_CHANNELS.control, { target, command: 'stop' }],
  ] as const;

  it('registers workbench:cancel-message as a mainFrame-only deny-showcase-write channel', () => {
    expect(getIpcChannelPolicy(WORKBENCH_CHANNELS.cancelMessage)).toMatchObject({
      channel: 'workbench:cancel-message',
      domain: 'workbench',
      risk: 'write',
      mainFrameOnly: true,
      sandboxPolicy: 'deny-showcase-write',
      transport: 'invoke',
      preloadPaths: ['workbench.cancelMessage'],
    });
  });

  it.each(routes)(
    '%s invokes only its fixed channel and preserves the complete input/result',
    async (method, channel, input) => {
      const result = Object.freeze({ fixture: method });
      vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(result);
      // Transport is opaque: schemas and native membership are checked by main/host.
      const invoke = exposedDesktopApi.workbench[method] as (raw: unknown) => Promise<unknown>;
      await expect(invoke(input)).resolves.toBe(result);
      expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(channel, input);
      expect(vi.mocked(ipcRenderer.invoke).mock.calls[0]![1]).toBe(input);
      expect(ipcRenderer.send).not.toHaveBeenCalled();
    },
  );
});

it('forwards structure CAS through the existing fixed field channel without author flags', async () => {
  const expectedSource = {
    work: { namespace: 'project', registryId: '00001', workId: 'work' },
    domain: 'project-document',
    sourceId: 'project.yaml',
    clock: 'project-document-version',
    revision: '1',
    contentHash: 'a'.repeat(64),
    locator: { kind: 'project-document', key: 'project.yaml' },
  } as const;
  const input = {
    projectDir: 'fixture-project',
    expectedSource,
    next: {
      nodes: [],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'user' as const,
    },
  };
  const result = {
    ok: false,
    status: 'conflict',
    code: 'conflict',
    message: 'changed',
    effect: 'none',
  };
  vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(result);
  await expect(exposedDesktopApi.setting.commitSceneGraphStructure(input)).resolves.toBe(result);
  expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(
    'field:sync',
    input.projectDir,
    'scene_graph',
    input.next,
    { expectedSource },
  );
});

describe('embedding settings fixed preload transport', () => {
  beforeEach(() => vi.clearAllMocks());
  it('budget09 exposes only the three original embedding methods and two app-global budget methods on localMl', () => {
    const embeddingMembers = Object.keys(exposedDesktopApi.localMl)
      .filter((k) => k.startsWith('embedding'))
      .sort();
    expect(embeddingMembers).toEqual([
      'embeddingCommand',
      'embeddingOnChanged',
      'embeddingRead',
      'embeddingReadGlobalBudget',
      'embeddingUpdateGlobalBudget',
    ]);
  });
  it('budget09 bridges only the two schema-listed budget channels and preserves exact settings DTOs', async () => {
    const status = Object.freeze({
      scope: 'application-global-material-rebuild',
      phase: 'unconfigured',
      ceilingTokens: null,
      revision: 'missing',
    });
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(status);
    await expect(exposedDesktopApi.localMl.embeddingReadGlobalBudget()).resolves.toBe(status);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      'embedding-settings:global-budget-read',
    );
    const input = Object.freeze({ ceilingTokens: 7654321, expectedRevision: 'sha256:fixture' });
    const result = Object.freeze({ ok: false, error: 'budget-changed', status });
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(result);
    await expect(exposedDesktopApi.localMl.embeddingUpdateGlobalBudget(input)).resolves.toBe(
      result,
    );
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'embedding-settings:global-budget-update',
      input,
    );
    expect(vi.mocked(ipcRenderer.invoke).mock.calls[1]![1]).toBe(input);
    expect(desktopIpcSchema.shape.channel.parse('embedding-settings:global-budget-read')).toBe(
      'embedding-settings:global-budget-read',
    );
    expect(desktopIpcSchema.shape.channel.parse('embedding-settings:global-budget-update')).toBe(
      'embedding-settings:global-budget-update',
    );
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });
  it('read and commands preserve typed results on fixed channels', async () => {
    const status: EmbeddingSettingsStatus = {
      backend: 'remote',
      selectionRevision: 'selection-1',
      activeBackend: null,
      activeSelectionRevision: null,
      activation: { phase: 'idle', errorCode: null },
      catalog: {
        id: 'fixed-catalog',
        model: 'pinned-model',
        revision: 'pinned-revision',
        totalFiles: 12,
        totalBytes: 541822049,
        supported: false,
      },
      artifacts: {
        phase: 'unknown',
        operationId: null,
        totalFiles: 12,
        totalBytes: 541822049,
        verifiedFiles: null,
        receivedBytes: null,
        errorCode: null,
        canRetry: false,
      },
      runtime: { phase: 'unloaded', errorCode: null },
      vectorAdmission: false,
    };
    const result: EmbeddingSettingsResult = { ok: false, error: 'runtime-busy', status };
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(status).mockResolvedValueOnce(result);
    await expect(exposedDesktopApi.localMl.embeddingRead()).resolves.toBe(status);
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('embedding-settings:read');
    const input = Object.freeze({
      action: 'cancel-download' as const,
      catalogId: 'fixed-catalog',
      selectionRevision: 'selection-1',
      operationId: 'owned-download',
    });
    await expect(exposedDesktopApi.localMl.embeddingCommand(input)).resolves.toBe(result);
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('embedding-settings:command', input);
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });
  it('each onChanged cleanup removes exactly its own listener', () => {
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = exposedDesktopApi.localMl.embeddingOnChanged(first);
    const stopSecond = exposedDesktopApi.localMl.embeddingOnChanged(second);
    const firstHandler = vi.mocked(ipcRenderer.on).mock.calls[0]![1];
    const secondHandler = vi.mocked(ipcRenderer.on).mock.calls[1]![1];
    const status = Object.freeze({ fixture: 'status' });
    firstHandler({} as Electron.IpcRendererEvent, status);
    expect(first).toHaveBeenCalledExactlyOnceWith(status);
    expect(second).not.toHaveBeenCalled();
    stopFirst();
    expect(ipcRenderer.removeListener).toHaveBeenCalledExactlyOnceWith(
      'embedding-settings:changed',
      firstHandler,
    );
    expect(ipcRenderer.removeListener).not.toHaveBeenCalledWith(
      'embedding-settings:changed',
      secondHandler,
    );
    stopSecond();
    expect(ipcRenderer.removeListener).toHaveBeenLastCalledWith(
      'embedding-settings:changed',
      secondHandler,
    );
  });
});

describe('reranker resources fixed preload transport', () => {
  beforeEach(() => vi.clearAllMocks());

  it('exposes only read, command and onChanged on localMl namespace', () => {
    const rerankerMembers = Object.keys(exposedDesktopApi.localMl)
      .filter((k) => k.startsWith('reranker'))
      .sort();
    expect(rerankerMembers).toEqual(['rerankerCommand', 'rerankerOnChanged', 'rerankerRead']);
  });

  it('read and strict commands preserve typed results on fixed channels', async () => {
    const status: RerankerResourceSnapshot = {
      state: 'missing',
      model: 'onnx-community/gte-multilingual-reranker-base',
      revision: 'pinned-revision',
      runtimeAvailable: null,
      files: 'missing',
      offline: false,
      totalBytes: 1234,
      fileCount: 2,
      operationId: null,
      receivedBytes: null,
    };
    const result: RerankerResourceResult = { ok: false, error: 'reranker-resource-busy', status };
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(status).mockResolvedValueOnce(result);

    await expect(exposedDesktopApi.localMl.rerankerRead()).resolves.toBe(status);
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('reranker-resources:read');

    const input = Object.freeze({
      action: 'cancel-download' as const,
      operationId: 'owned-download',
    });
    await expect(exposedDesktopApi.localMl.rerankerCommand(input)).resolves.toBe(result);
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('reranker-resources:command', input);
    expect(desktopIpcSchema.shape.channel.parse('reranker-resources:read')).toBe(
      'reranker-resources:read',
    );
    expect(desktopIpcSchema.shape.channel.parse('reranker-resources:command')).toBe(
      'reranker-resources:command',
    );
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });

  it('each onChanged cleanup removes exactly its own listener', () => {
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = exposedDesktopApi.localMl.rerankerOnChanged(first);
    const stopSecond = exposedDesktopApi.localMl.rerankerOnChanged(second);
    const firstHandler = vi.mocked(ipcRenderer.on).mock.calls[0]![1];
    const secondHandler = vi.mocked(ipcRenderer.on).mock.calls[1]![1];
    const status = Object.freeze({ fixture: 'status' });

    firstHandler({} as Electron.IpcRendererEvent, status);
    expect(first).toHaveBeenCalledExactlyOnceWith(status);
    expect(second).not.toHaveBeenCalled();

    stopFirst();
    expect(ipcRenderer.removeListener).toHaveBeenCalledExactlyOnceWith(
      'reranker-resources:changed',
      firstHandler,
    );
    expect(ipcRenderer.removeListener).not.toHaveBeenCalledWith(
      'reranker-resources:changed',
      secondHandler,
    );

    stopSecond();
    expect(ipcRenderer.removeListener).toHaveBeenLastCalledWith(
      'reranker-resources:changed',
      secondHandler,
    );
  });
});

describe('Wave 18D deepInquiry panorama, reading DAG, expert profiles & craft /learn skill preload surface', () => {
  beforeEach(() => vi.clearAllMocks());

  it('registers all 7 Wave 18D channels in channelRegistry and desktopIpcSchema with strict mainFrameOnly and sandbox policies', async () => {
    const expectedPolicies = [
      [
        'deepInquiry',
        'getLivingGapTree',
        'deepInquiry:getLivingGapTree',
        'deep-inquiry',
        'read',
        'allow',
      ],
      [
        'deepInquiry',
        'updateLimits',
        'deepInquiry:updateLimits',
        'deep-inquiry',
        'write',
        'deny-showcase-write',
      ],
      [
        'deepInquiry',
        'planChange',
        'deepInquiry:planChange',
        'deep-inquiry',
        'billing',
        'deny-showcase-billing',
      ],
      [
        'deepInquiry',
        'branchRuling',
        'deepInquiry:branchRuling',
        'deep-inquiry',
        'write',
        'deny-showcase-write',
      ],
      [
        'deepInquiry',
        'readingDagAction',
        'deepInquiry:readingDagAction',
        'deep-inquiry',
        'billing',
        'deny-showcase-billing',
      ],
      [
        'deepInquiry',
        'listExpertProfiles',
        'deepInquiry:listExpertProfiles',
        'deep-inquiry',
        'read',
        'allow',
      ],
      [
        'craft',
        'crystallizeLearnedSkill',
        'craft:crystallizeLearnedSkill',
        'craft',
        'write',
        'deny-showcase-write',
      ],
    ] as const;

    for (const [ns, method, channel, domain, risk, sandboxPolicy] of expectedPolicies) {
      expect(desktopIpcSchema.shape.channel.parse(channel)).toBe(channel);
      expect(getIpcChannelPolicy(channel)).toMatchObject({
        channel,
        domain,
        risk,
        mainFrameOnly: true,
        sandboxPolicy,
        transport: 'invoke',
        preloadPaths: [`${ns}.${method}`],
      });

      const payload = Object.freeze({ fixture: method });
      const response = Object.freeze({ ok: true, method });
      vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(response);
      const nsObj = exposedDesktopApi[ns] as unknown as Record<
        string,
        (arg: unknown) => Promise<unknown>
      >;
      await expect(nsObj[method]!(payload)).resolves.toBe(response);
      expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(channel, payload);
    }

    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce({ ok: true, profiles: [] });
    await expect(exposedDesktopApi.deepInquiry.listExpertProfiles()).resolves.toEqual({
      ok: true,
      profiles: [],
    });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('deepInquiry:listExpertProfiles');
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });

  it('registers agent:list-gateway-claims and agent:release-gateway-claim with strict mainFrameOnly and sandbox policies', async () => {
    expect(getIpcChannelPolicy('agent:list-gateway-claims')).toMatchObject({
      channel: 'agent:list-gateway-claims',
      domain: 'agent',
      risk: 'read',
      mainFrameOnly: true,
      sandboxPolicy: 'allow',
      transport: 'invoke',
      preloadPaths: ['agent.listGatewayClaims'],
    });
    expect(getIpcChannelPolicy('agent:release-gateway-claim')).toMatchObject({
      channel: 'agent:release-gateway-claim',
      domain: 'agent',
      risk: 'write',
      mainFrameOnly: true,
      sandboxPolicy: 'deny-showcase-write',
      transport: 'invoke',
      preloadPaths: ['agent.releaseGatewayClaim'],
    });

    const claims = Object.freeze([
      {
        resourceId: 'field:relationship_graph',
        toolId: 'relationship_graph_update',
        holderInvocationId: 'inv-1',
        updatedAt: '2026-12-06T12:00:00.000Z',
        detail: 'blocked',
        effects: ['write'],
      },
    ]);
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(claims);
    await expect(exposedDesktopApi.agent.listGatewayClaims()).resolves.toBe(claims);
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('agent:list-gateway-claims');

    const unlockInput = Object.freeze({
      resourceId: 'field:relationship_graph',
      reason: 'author verified',
    });
    const unlockResult = Object.freeze({ ok: true, releasedCount: 1 });
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(unlockResult);
    await expect(exposedDesktopApi.agent.releaseGatewayClaim(unlockInput)).resolves.toBe(
      unlockResult,
    );
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('agent:release-gateway-claim', unlockInput);
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });

  it('registers decon query/override/export and material promote-to-global channels cleanly', async () => {
    expect(getIpcChannelPolicy('decon:query-slice')).toMatchObject({
      channel: 'decon:query-slice',
      domain: 'decon',
      risk: 'read',
      mainFrameOnly: true,
      sandboxPolicy: 'allow',
      preloadPaths: ['decon.deconQuerySlice'],
    });
    expect(getIpcChannelPolicy('decon:mutate-entity-override')).toMatchObject({
      channel: 'decon:mutate-entity-override',
      domain: 'decon',
      risk: 'write',
      mainFrameOnly: true,
      sandboxPolicy: 'deny-showcase-write',
      preloadPaths: ['decon.deconMutateEntityOverride'],
    });
    expect(getIpcChannelPolicy('decon:export-local')).toMatchObject({
      channel: 'decon:export-local',
      domain: 'decon',
      risk: 'write',
      mainFrameOnly: true,
      sandboxPolicy: 'allow',
      preloadPaths: ['decon.deconExportLocal'],
    });
    expect(getIpcChannelPolicy('materials:promote-to-global')).toMatchObject({
      channel: 'materials:promote-to-global',
      domain: 'materials',
      risk: 'write',
      mainFrameOnly: true,
      sandboxPolicy: 'deny-showcase-write',
      preloadPaths: ['assets.promoteMaterialToGlobal'],
    });
  });
});
