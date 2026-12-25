import { mkdtempSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const registerSelfWriteMock = vi.hoisted(() => vi.fn());
vi.mock('../../main/fs/projectWatcher', () => ({ registerSelfWrite: registerSelfWriteMock }));
import {
  DEFAULT_TAVERN_PROJECT_BINDING,
  TAVERN_COMPAT_IPC_CHANNELS,
  patchTavernBindingForTrack,
  type TavernCompatPushEvent,
  type TavernProjectBinding,
  type TavernSandboxPanelBounds,
} from '@closure/shared-contracts';
import { DEFAULT_PROJECT_GITIGNORE } from '@closure/storage-engine/fs/localHistory';
import { COPY_EXCLUDED_PATHS } from '../../main/ipc/projectLifecycle';
import {
  registerL5CreativePorts,
  resetL5CreativePortsForTest,
} from '@closure/shell-core/core/l5CreativePorts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  registerShowcaseSenderProjectResolver,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  notifyTavernActiveProjectChanged,
  registerTavernCompatIpc,
  scalePanelBoundsByZoom,
  type TavernCompatRuntimeHandle,
  type TavernSandboxController,
} from '../../main/ipc/tavernCompatIpc';
import {
  MAX_SCRIPT_STORAGE_KEYS,
  MAX_SCRIPT_STORAGE_VALUE_BYTES,
  _setGlobalTavernBindingPathForTest,
  applySandboxedStorageMutation,
  assertSafeTavernId,
  createDiagnosticRingBuffer,
  createTavernAssetStore,
  deriveSafeTavernProjectId,
  readProjectTavernBinding,
  readProjectTavernBindingIfExists,
  writeProjectTavernBinding,
} from '@closure/creative-domains/runtime/tavernCompat/store';
import { TavernDomainAllowlistGuard } from '@closure/creative-domains/runtime/tavernCompat/sandbox';

function makeFakeIpc() {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  return {
    handlers,
    ipc: {
      handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
        handlers.set(ch, fn);
      },
      removeHandler: (ch: string) => {
        handlers.delete(ch);
      },
    },
  };
}

function makeMainEvent(senderId = 101, zoomFactor = 1) {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false, getZoomFactor: () => zoomFactor },
    senderFrame: mainFrame,
  };
}

function makeSubframeEvent(senderId = 101) {
  const mainFrame = { isDestroyed: () => false };
  const childFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false, getZoomFactor: () => 1 },
    senderFrame: childFrame,
  };
}

const SAMPLE_PRESET_JSON = JSON.stringify({
  name: 'Unit Test Preset',
  temperature: 0.9,
  top_p: 0.95,
  prompts: [
    {
      identifier: 'main',
      name: 'Main Style',
      role: 'system',
      content: 'Write vivid sensory literary prose.',
      injection_position: 0,
    },
    { identifier: 'chatHistory', name: 'Chat History', marker: true },
  ],
  prompt_order: [
    {
      character_id: 100001,
      order: [
        { identifier: 'main', enabled: true },
        { identifier: 'chatHistory', enabled: true },
      ],
    },
  ],
  extensions: {
    regex_scripts: [
      {
        id: 'rx-1',
        scriptName: 'Strip Think',
        findRegex: '/<think>[\\s\\S]*?<\\/think>/g',
        replaceString: '',
        placement: [2],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        trimStrings: [],
      },
    ],
    tavern_helper: {
      scripts: [
        {
          type: 'script',
          id: 'embed-helper-1',
          name: 'Prompt Helper Micro',
          enabled: true,
          content: 'eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY, (data) => data);',
          button: { enabled: true, buttons: [{ name: 'Quick Fix', visible: true }] },
        },
      ],
    },
  },
});

const SAMPLE_TRANSPORT_SCRIPT_JSON = JSON.stringify({
  type: 'script',
  id: 'twintail-sample',
  name: 'Twintail Transport Helper',
  enabled: true,
  info: 'Stream decoder & fetch transport wrapper',
  content:
    'window.fetch = async (url, init) => { /* ProtocolStreamDecoder /v1/chat/completions */ return origFetch(url, init); };',
  button: { enabled: true, buttons: [{ name: 'Open Panel', visible: true }] },
});

const SAMPLE_OVERLAP_SCRIPT_JSON = JSON.stringify({
  type: 'script',
  id: 'fish-memory-sample',
  name: 'fish-memory RAG Plugin',
  enabled: true,
  info: 'Long-term vector memory summarizer',
  content:
    'const pool = "fish-memory-pool-v1"; function embedText(x) { return cosineSimilarity(x, x); }',
});

describe('tavern-compat storage & guarded IPC', () => {
  let tmpRoot: string;
  let userDataDir: string;
  let projectA: string;
  let projectB: string;
  let showcaseDir: string;
  let activeHandle: TavernCompatRuntimeHandle | null = null;

  beforeEach(() => {
    registerSelfWriteMock.mockClear();
    registerL5CreativePorts({ registerSelfWrite: registerSelfWriteMock });
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-tavern-ipc-'));
    userDataDir = path.join(tmpRoot, 'tavern-compat');
    projectA = path.join(tmpRoot, 'project-a');
    projectB = path.join(tmpRoot, 'project-b');
    showcaseDir = path.join(tmpRoot, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(projectA, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    mkdirSync(showcaseDir, { recursive: true });
    for (const [d, y] of [
      [projectA, 'meta:\n  id: "00001"\n  name: "Project A"\n'],
      [projectB, 'meta:\n  id: "00002"\n  name: "Project B"\n'],
    ])
      writeFileSync(path.join(d, 'project.yaml'), y, 'utf-8');
    allowPath(projectA);
    allowPath(projectB);
    allowPath(showcaseDir);
    registerShowcaseSenderProjectResolver((senderId) => {
      if (senderId === 101) return projectA;
      if (senderId === 102) return projectB;
      if (senderId === 999) return showcaseDir;
      return undefined;
    });
  });

  afterEach(async () => {
    if (activeHandle) {
      await activeHandle.shutdown();
      activeHandle = null;
    }
    registerShowcaseSenderProjectResolver(null);
    resetL5CreativePortsForTest();
    revokePath(projectA);
    revokePath(projectB);
    revokePath(showcaseDir);
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('assetStore starts with zero built-in assets, persists atomically, isolates project state, and blocks path traversal', () => {
    const store = createTavernAssetStore({ baseDir: userDataDir });
    expect(store.listPresets()).toEqual([]);
    expect(store.listScripts()).toEqual([]);
    expect(store.listRegexSets()).toEqual([]);
    expect(store.listDisclaimers()).toEqual([]);
    expect(store.listDomainAllowlist()).toEqual([]);
    expect(store.isModuleUnlocked()).toBe(false);

    // Path traversal & reserved names strictly blocked
    for (const bad of ['../evil', 'a/b', 'a\\b', '..\\win', '.hidden', 'con', 'nul.json', '']) {
      expect(() => assertSafeTavernId(bad, 'id')).toThrow(/tavern-compat\/invalid-id/);
    }
    expect(() => store.getPreset('../secret')).toThrow(/invalid-presetId/);
    expect(() => store.readProjectScriptStorage('../proj', 'ok')).toThrow(/invalid-projectId/);

    // Project-scoped storage isolation
    store.writeProjectScriptStorage('proj-a', 'script-1', { theme: 'dark' });
    store.writeProjectScriptStorage('proj-b', 'script-1', { theme: 'light' });
    store.writeProjectScriptMetadata('proj-a', 'script-1', { version: 2 });
    store.savePluginDefaults('script-1', { defaultMode: 'fast' });

    expect(store.readProjectScriptStorage('proj-a', 'script-1')).toEqual({ theme: 'dark' });
    expect(store.readProjectScriptStorage('proj-b', 'script-1')).toEqual({ theme: 'light' });
    expect(store.readProjectScriptMetadata('proj-a', 'script-1')).toEqual({ version: 2 });
    expect(store.getPluginDefaults('script-1')).toEqual({ defaultMode: 'fast' });

    store.clearProjectState('proj-a');
    expect(store.readProjectScriptStorage('proj-a', 'script-1')).toEqual({});
    expect(store.readProjectScriptStorage('proj-b', 'script-1')).toEqual({ theme: 'light' });
  });

  it('projectBindingStore is pure-read, enforces 00000 showcase short-circuit/deny, locks writes, and is excluded from copy & gitignore', async () => {
    expect(COPY_EXCLUDED_PATHS).toContain('.closure/tavern-binding.json');
    expect(DEFAULT_PROJECT_GITIGNORE).toContain('.closure/tavern-binding.json');

    // Pure read on fresh project creates nothing on disk
    const initial = readProjectTavernBinding(projectA);
    expect(initial).toEqual(DEFAULT_TAVERN_PROJECT_BINDING);
    expect(existsSync(path.join(projectA, '.closure'))).toBe(false);

    // Write goes through lock & persists atomically
    const lockSpy = vi.fn(
      async (_dir: string, op: () => Promise<TavernProjectBinding> | TavernProjectBinding) => op(),
    );
    const saved = await writeProjectTavernBinding(
      projectA,
      { ...initial, enabledTracks: { allAges: true, r18: false }, activePresetId: 'preset-1' },
      { withLock: lockSpy as never },
    );
    expect(lockSpy).toHaveBeenCalledTimes(1);
    expect(registerSelfWriteMock).toHaveBeenCalledWith(
      expect.stringContaining('tavern-binding.json'),
    );
    expect(saved.updatedAt).toBeTruthy();
    expect(readProjectTavernBinding(projectA).enabledTracks.allAges).toBe(true);

    // 00000 showcase sandbox short-circuits read & rejects write
    mkdirSync(path.join(showcaseDir, '.closure'), { recursive: true });
    writeFileSync(
      path.join(showcaseDir, '.closure', 'tavern-binding.json'),
      JSON.stringify({ ...initial, enabledTracks: { allAges: true, r18: true } }),
      'utf-8',
    );
    expect(readProjectTavernBinding(showcaseDir)).toEqual(DEFAULT_TAVERN_PROJECT_BINDING);
    await expect(
      writeProjectTavernBinding(showcaseDir, {
        ...initial,
        enabledTracks: { allAges: true, r18: false },
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
  });

  it('diagnosticRingBuffer caps at 100 per project, isolates projects, and clears cleanly', () => {
    const ring = createDiagnosticRingBuffer(100);
    for (let i = 0; i < 120; i += 1) {
      ring.push({
        id: `d-${i}`,
        timestamp: new Date(1700000000000 + i).toISOString(),
        projectId: 'proj-a',
        level: 'info',
        stage: 'l1_compile',
        message: `msg-${i}`,
      });
    }
    ring.push({
      id: 'd-b-1',
      timestamp: new Date(1700000099999).toISOString(),
      projectId: 'proj-b',
      level: 'warn',
      stage: 'l3_sandbox',
      message: 'b-msg',
    });

    const listA = ring.list('proj-a');
    expect(listA).toHaveLength(100);
    expect(listA[0]!.id).toBe('d-20');
    expect(listA[99]!.id).toBe('d-119');
    expect(ring.list('proj-a', 5)).toHaveLength(5);
    expect(ring.list('proj-b')).toHaveLength(1);

    ring.clearProject('proj-a');
    expect(ring.size('proj-a')).toBe(0);
    expect(ring.size('proj-b')).toBe(1);
  });

  it('enforces 6-gate IPC security, disclaimer + overlapAssessment flow, dual-track, zoom scaling, matrix cache, and SSRF allowlist', async () => {
    const store = createTavernAssetStore({ baseDir: userDataDir });
    const diagnostics = createDiagnosticRingBuffer(100);
    const fake = makeFakeIpc();
    const pushedEvents: TavernCompatPushEvent[] = [];
    const receivedBounds: Array<TavernSandboxPanelBounds | undefined> = [];
    const destroyedProjects: string[] = [];
    let destroyAllCalled = 0;

    const mockSandbox: TavernSandboxController = {
      async handlePanelAction(input) {
        receivedBounds.push(input.bounds);
        return {
          ok: true,
          open: input.action !== 'close',
          scriptId: input.scriptId,
          isolatedLane: input.isolatedLane,
        };
      },
      async triggerButton(input) {
        return {
          ok: true,
          triggered: true,
          scriptId: input.scriptId,
          buttonName: input.buttonName,
        };
      },
      destroyProject(projectId) {
        destroyedProjects.push(projectId);
      },
      destroyAll() {
        destroyAllCalled += 1;
      },
    };

    const lockSpy = vi.fn(async (_dir: string, op: () => Promise<unknown> | unknown) => op());
    activeHandle = registerTavernCompatIpc({
      assetStore: store,
      diagnostics,
      sandboxController: mockSandbox,
      pushEvent: (ev) => pushedEvents.push(ev),
      ipc: fake.ipc as never,
      withLock: lockSpy as never,
      registerLifecycleHook: false,
    });

    // All 7 invoke channels registered
    for (const ch of [
      TAVERN_COMPAT_IPC_CHANNELS.query,
      TAVERN_COMPAT_IPC_CHANNELS.mutateAsset,
      TAVERN_COMPAT_IPC_CHANNELS.saveBinding,
      TAVERN_COMPAT_IPC_CHANNELS.compileMatrix,
      TAVERN_COMPAT_IPC_CHANNELS.sandboxPanel,
      TAVERN_COMPAT_IPC_CHANNELS.triggerButton,
      TAVERN_COMPAT_IPC_CHANNELS.resolveAllowlist,
    ]) {
      expect(fake.handlers.has(ch)).toBe(true);
    }

    const call = (ch: string, ev: unknown, payload: unknown) => fake.handlers.get(ch)!(ev, payload);
    const mainEv = makeMainEvent(101, 1.25);
    const showcaseEv = makeMainEvent(999, 1);

    // Subframe rejected
    await expect(
      call(TAVERN_COMPAT_IPC_CHANNELS.query, makeSubframeEvent(101), { kind: 'overview' }),
    ).rejects.toThrow('native IPC: untrusted-frame');

    // 00000 showcase sandbox allowed read short-circuit, but denied on ALL 6 write/compile/panel/allowlist channels
    const showcaseOverview = (await call(TAVERN_COMPAT_IPC_CHANNELS.query, showcaseEv, {
      kind: 'overview',
      projectPath: showcaseDir,
    })) as { kind: string; binding: TavernProjectBinding };
    expect(showcaseOverview.binding).toEqual(DEFAULT_TAVERN_PROJECT_BINDING);

    await expect(
      call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, showcaseEv, {
        action: 'accept_disclaimer',
        scope: 'module_unlock',
        targetId: 'tavern-compat',
        disclaimerVersion: 'v1',
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, showcaseEv, {
        projectPath: showcaseDir,
        binding: DEFAULT_TAVERN_PROJECT_BINDING,
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      call(TAVERN_COMPAT_IPC_CHANNELS.compileMatrix, showcaseEv, {
        projectPath: showcaseDir,
        presetId: 'p1',
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      call(TAVERN_COMPAT_IPC_CHANNELS.sandboxPanel, showcaseEv, {
        projectPath: showcaseDir,
        scriptId: 's1',
        action: 'open',
        bounds: { x: 0, y: 0, width: 300, height: 400 },
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      call(TAVERN_COMPAT_IPC_CHANNELS.triggerButton, showcaseEv, {
        projectPath: showcaseDir,
        scriptId: 's1',
        buttonName: 'Fix',
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      call(TAVERN_COMPAT_IPC_CHANNELS.resolveAllowlist, showcaseEv, {
        action: 'resolve_pending',
        requestId: 'r1',
        projectPath: showcaseDir,
        scriptId: 's1',
        hostname: 'api.example.com',
        decision: 'allow_once',
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

    // Module unlock required before importing
    const blockedBeforeUnlock = (await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, mainEv, {
      action: 'import_script',
      rawJson: SAMPLE_TRANSPORT_SCRIPT_JSON,
      originalFilename: 'twintail.json',
      disclaimerAccepted: true,
      disclaimerVersion: 'v1',
    })) as { ok: false; code: string };
    expect(blockedBeforeUnlock).toMatchObject({ ok: false, code: 'DISCLAIMER_REQUIRED' });

    // Accept module_unlock disclaimer
    const unlockRes = (await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, mainEv, {
      action: 'accept_disclaimer',
      scope: 'module_unlock',
      targetId: 'tavern-compat',
      disclaimerVersion: 'v1',
    })) as { ok: true };
    expect(unlockRes.ok).toBe(true);

    // Script import without sha256 disclaimer returns DISCLAIMER_REQUIRED + overlapAssessment (Class 4 memory_rag) and does NOT persist
    const overlapPreview = (await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, mainEv, {
      action: 'import_script',
      rawJson: SAMPLE_OVERLAP_SCRIPT_JSON,
      originalFilename: 'fish-memory.json',
      disclaimerAccepted: false,
      disclaimerVersion: 'v1',
    })) as {
      ok: false;
      code: string;
      overlapAssessment?: { tier: string; overlapKinds: string[]; recommendDiscourage: boolean };
    };
    expect(overlapPreview.ok).toBe(false);
    expect(overlapPreview.code).toBe('DISCLAIMER_REQUIRED');
    expect(overlapPreview.overlapAssessment?.tier).toBe('class4_native_overlap');
    expect(overlapPreview.overlapAssessment?.overlapKinds).toContain('memory_rag');
    expect(overlapPreview.overlapAssessment?.recommendDiscourage).toBe(true);
    expect(store.getScript('fish-memory-sample')).toBeNull();

    // Script import WITH disclaimer persists Class 1 transport script + receipt
    const transportImport = (await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, mainEv, {
      action: 'import_script',
      rawJson: SAMPLE_TRANSPORT_SCRIPT_JSON,
      originalFilename: 'twintail.json',
      disclaimerAccepted: true,
      disclaimerVersion: 'v1',
    })) as {
      ok: true;
      script: { id: string; sha256: string };
      overlapAssessment?: { tier: string };
    };
    expect(transportImport.ok).toBe(true);
    expect(transportImport.overlapAssessment?.tier).toBe('class1_transport');
    expect(
      store.hasScriptDisclaimer({
        scriptId: transportImport.script.id,
        sha256: transportImport.script.sha256,
      }),
    ).toBe(true);

    // Preset import requires embedded script disclaimer first, then succeeds & extracts regex + script losslessly
    const presetNeedsScriptDisc = (await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, mainEv, {
      action: 'import_preset',
      rawJson: SAMPLE_PRESET_JSON,
      originalFilename: 'unit-preset.json',
    })) as { ok: false; code: string; overlapAssessment?: { tier: string } };
    expect(presetNeedsScriptDisc.ok).toBe(false);
    expect(presetNeedsScriptDisc.code).toBe('DISCLAIMER_REQUIRED');
    expect(presetNeedsScriptDisc.overlapAssessment?.tier).toBe('class2_prompt_rewrite');

    const presetImport = (await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, mainEv, {
      action: 'import_preset',
      rawJson: SAMPLE_PRESET_JSON,
      originalFilename: 'unit-preset.json',
      scriptDisclaimerAccepted: true,
      disclaimerVersion: 'v1',
    })) as { ok: true; preset: { id: string; prompts: Array<{ content?: string }> } };
    expect(presetImport.ok).toBe(true);
    expect(presetImport.preset.prompts[0]!.content).toBe('Write vivid sensory literary prose.');
    expect(store.listRegexSets()).toHaveLength(1);
    expect(store.getScript('embed-helper-1')).not.toBeNull();

    // Save binding rejects R18 track on all-ages project (Fail-Closed dual-track)
    const r18Denied = (await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, mainEv, {
      projectPath: projectA,
      binding: { ...DEFAULT_TAVERN_PROJECT_BINDING, enabledTracks: { allAges: false, r18: true } },
    })) as { ok: false; code: string };
    expect(r18Denied).toMatchObject({ ok: false, code: 'INVALID_BINDING' });

    // Save valid all-ages binding with enabled transport script
    const saveOk = (await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, mainEv, {
      projectPath: projectA,
      binding: {
        ...DEFAULT_TAVERN_PROJECT_BINDING,
        enabledTracks: { allAges: true, r18: false },
        activePresetId: presetImport.preset.id,
        enabledScriptIds: [transportImport.script.id],
        isolatedScriptIds: [transportImport.script.id],
      },
    })) as { ok: true; binding: TavernProjectBinding };
    expect(saveOk.ok).toBe(true);

    // Save binding auto-caches 0-LLM heuristic baseline matrix immediately
    const autoBaseline = (await call(TAVERN_COMPAT_IPC_CHANNELS.query, mainEv, {
      kind: 'routing_matrix',
      projectPath: projectA,
      presetId: presetImport.preset.id,
    })) as { kind: string; matrix: { cells: unknown[]; compilerBackend: string } | null };
    expect(autoBaseline.matrix?.compilerBackend).toBe('heuristic_fallback');
    expect(autoBaseline.matrix?.cells.length).toBeGreaterThan(0);

    // Compile matrix (forceRecompile) emits progress + diagnostic events and caches on second run
    const compile1 = (await call(TAVERN_COMPAT_IPC_CHANNELS.compileMatrix, mainEv, {
      projectPath: projectA,
      presetId: presetImport.preset.id,
      preferHeuristicOnly: true,
      forceRecompile: true,
    })) as { ok: true; cached: boolean; matrix: { cells: unknown[] } };
    expect(compile1.ok).toBe(true);
    expect(compile1.cached).toBe(false);
    expect(compile1.matrix.cells.length).toBeGreaterThan(0);
    expect(pushedEvents.some((e) => e.type === 'matrix_compile_progress')).toBe(true);
    expect(pushedEvents.some((e) => e.type === 'diagnostic')).toBe(true);

    const compile2 = (await call(TAVERN_COMPAT_IPC_CHANNELS.compileMatrix, mainEv, {
      projectPath: projectA,
      presetId: presetImport.preset.id,
      preferHeuristicOnly: true,
    })) as { ok: true; cached: boolean };
    expect(compile2.ok).toBe(true);
    expect(compile2.cached).toBe(true);

    // Sandbox panel scales CSS-pixel bounds by sender.getZoomFactor() (1.25)
    expect(
      scalePanelBoundsByZoom({ x: 100, y: 80, width: 400, height: 600 }, mainEv as never),
    ).toEqual({ x: 125, y: 100, width: 500, height: 750 });
    const panelRes = (await call(TAVERN_COMPAT_IPC_CHANNELS.sandboxPanel, mainEv, {
      projectPath: projectA,
      scriptId: transportImport.script.id,
      action: 'open',
      bounds: { x: 100, y: 80, width: 400, height: 600 },
    })) as { ok: true; open: boolean; isolatedLane: boolean };
    expect(panelRes).toMatchObject({ ok: true, open: true, isolatedLane: true });
    expect(receivedBounds[0]).toEqual({ x: 125, y: 100, width: 500, height: 750 });

    // Trigger button works for enabled script and rejects disabled script
    const btnOk = (await call(TAVERN_COMPAT_IPC_CHANNELS.triggerButton, mainEv, {
      projectPath: projectA,
      scriptId: transportImport.script.id,
      buttonName: 'Open Panel',
    })) as { ok: true; triggered: boolean };
    expect(btnOk).toMatchObject({ ok: true, triggered: true });
    const btnDisabled = (await call(TAVERN_COMPAT_IPC_CHANNELS.triggerButton, mainEv, {
      projectPath: projectA,
      scriptId: 'embed-helper-1',
      buttonName: 'Quick Fix',
    })) as { ok: false; code: string };
    expect(btnDisabled).toMatchObject({ ok: false, code: 'SCRIPT_NOT_ENABLED' });

    // Allowlist blocks SSRF loopback/metadata hosts, persists public allow_permanent, and revokes cleanly
    for (const ssrfHost of ['127.0.0.1', 'localhost', '169.254.169.254']) {
      const blocked = (await call(TAVERN_COMPAT_IPC_CHANNELS.resolveAllowlist, mainEv, {
        action: 'resolve_pending',
        requestId: 'req-ssrf',
        projectPath: projectA,
        scriptId: transportImport.script.id,
        hostname: ssrfHost,
        decision: 'allow_permanent',
      })) as { ok: false; code: string };
      expect(blocked).toMatchObject({ ok: false, code: 'SSRF_BLOCKED' });
    }
    const allowOk = (await call(TAVERN_COMPAT_IPC_CHANNELS.resolveAllowlist, mainEv, {
      action: 'resolve_pending',
      requestId: 'req-pub',
      projectPath: projectA,
      scriptId: transportImport.script.id,
      hostname: 'api.example.com',
      decision: 'allow_permanent',
    })) as { ok: true; entries: Array<{ id: string; hostname: string }> };
    expect(allowOk.ok).toBe(true);
    expect(allowOk.entries).toHaveLength(1);
    expect(allowOk.entries[0]!.hostname).toBe('api.example.com');

    const revokeOk = (await call(TAVERN_COMPAT_IPC_CHANNELS.resolveAllowlist, mainEv, {
      action: 'revoke',
      entryId: allowOk.entries[0]!.id,
      projectPath: projectA,
    })) as { ok: true; entries: unknown[] };
    expect(revokeOk.ok).toBe(true);
    expect(revokeOk.entries).toEqual([]);

    // Teardown & shutdown destroy sandbox and clear diagnostics
    const projAId = deriveSafeTavernProjectId(projectA);
    expect(diagnostics.size(projAId)).toBeGreaterThan(0);
    await activeHandle.teardownProject(projectA);
    expect(destroyedProjects).toContain(projAId);
    expect(diagnostics.size(projAId)).toBe(0);

    await activeHandle.shutdown();
    activeHandle = null;
    expect(destroyAllCalled).toBe(1);
  });

  it('verifies security review fixes: B3 storage quota/proto-guard, B5 switch teardown, M1 clean cache, M2 dual-track hybrid, M8 pending ownership, m3 panel disclaimer', async () => {
    const store = createTavernAssetStore({ baseDir: userDataDir });
    const diagnostics = createDiagnosticRingBuffer(100);
    const fake = makeFakeIpc();
    let destroyAllCount = 0;

    // B3: unsafe scriptId / proto keys / >256KiB value / >512 keys safely rejected without throwing
    expect(
      applySandboxedStorageMutation(store, {
        projectId: 'proj-a',
        scriptId: '__host__',
        action: 'set',
        key: 'k',
        value: 'v',
      }),
    ).toBe(false);
    expect(
      applySandboxedStorageMutation(store, {
        projectId: 'proj-a',
        scriptId: '../evil',
        action: 'set',
        key: 'k',
        value: 'v',
      }),
    ).toBe(false);
    expect(
      applySandboxedStorageMutation(store, {
        projectId: 'proj-a',
        scriptId: 's1',
        action: 'set',
        key: '__proto__',
        value: 'bad',
      }),
    ).toBe(false);
    expect(
      applySandboxedStorageMutation(store, {
        projectId: 'proj-a',
        scriptId: 's1',
        action: 'set',
        key: 'constructor',
        value: 'bad',
      }),
    ).toBe(false);
    expect(
      applySandboxedStorageMutation(store, {
        projectId: 'proj-a',
        scriptId: 's1',
        action: 'set',
        key: 'big',
        value: 'x'.repeat(MAX_SCRIPT_STORAGE_VALUE_BYTES + 1),
      }),
    ).toBe(false);
    const fullMap: Record<string, string> = {};
    for (let i = 0; i < MAX_SCRIPT_STORAGE_KEYS; i += 1) fullMap[`k${i}`] = '1';
    store.writeProjectScriptStorage('proj-a', 's1', fullMap);
    expect(
      applySandboxedStorageMutation(store, {
        projectId: 'proj-a',
        scriptId: 's1',
        action: 'set',
        key: 'overflow',
        value: '1',
      }),
    ).toBe(false);
    expect(
      applySandboxedStorageMutation(store, {
        projectId: 'proj-a',
        scriptId: 's1',
        action: 'set',
        key: 'k0',
        value: 'updated',
      }),
    ).toBe(true);
    expect(store.readProjectScriptStorage('proj-a', 's1').k0).toBe('updated');

    // M2: dual_track_hybrid projectB permits saving enabledTracks.r18=true
    mkdirSync(path.join(projectB, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectB, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
      'utf-8',
    );

    const pendingQueue: Array<{ requestId: string }> = [];
    const allowlistGuard = new TavernDomainAllowlistGuard({
      resolveHost: async () => ['93.184.216.34'],
      onPendingApproval: (req) => pendingQueue.push({ requestId: req.requestId }),
    });
    const mockSandbox: TavernSandboxController = {
      async handlePanelAction(input) {
        return {
          ok: true,
          open: input.action !== 'close',
          scriptId: input.scriptId,
          isolatedLane: input.isolatedLane,
        };
      },
      async triggerButton(input) {
        return {
          ok: true,
          triggered: true,
          scriptId: input.scriptId,
          buttonName: input.buttonName,
        };
      },
      destroyProject() {
        /* noop */
      },
      destroyAll() {
        destroyAllCount += 1;
      },
    };
    const lockSpy = vi.fn(async (_dir: string, op: () => Promise<unknown> | unknown) => op());
    activeHandle = registerTavernCompatIpc({
      assetStore: store,
      diagnostics,
      allowlistGuard,
      sandboxController: mockSandbox,
      ipc: fake.ipc as never,
      withLock: lockSpy as never,
      registerLifecycleHook: false,
    });

    const call = (ch: string, ev: unknown, payload: unknown) => fake.handlers.get(ch)!(ev, payload);
    const evA = makeMainEvent(101);
    const evB = makeMainEvent(102);

    await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, evA, {
      action: 'accept_disclaimer',
      scope: 'module_unlock',
      targetId: 'tavern-compat',
      disclaimerVersion: 'v1',
    });
    const presetRes = (await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, evA, {
      action: 'import_preset',
      rawJson: SAMPLE_PRESET_JSON,
      originalFilename: 'm1.json',
      scriptDisclaimerAccepted: true,
      disclaimerVersion: 'v1',
    })) as { ok: true; preset: { id: string } };

    // M1: projectA override does NOT pollute global cache seen by projectB, and clears cleanly
    await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, evA, {
      projectPath: projectA,
      binding: {
        ...DEFAULT_TAVERN_PROJECT_BINDING,
        enabledTracks: { allAges: true, r18: false },
        activePresetId: presetRes.preset.id,
        matrixUserOverrides: [
          { role: 'prose_writer', promptId: 'main', action: 'skip', note: 'book-a-only' },
        ],
      },
    });
    const compiledA = (await call(TAVERN_COMPAT_IPC_CHANNELS.compileMatrix, evA, {
      projectPath: projectA,
      presetId: presetRes.preset.id,
      preferHeuristicOnly: true,
    })) as {
      ok: true;
      matrix: { cells: Array<{ role: string; promptId: string; action: string; source: string }> };
    };
    expect(
      compiledA.matrix.cells.find((c) => c.role === 'prose_writer' && c.promptId === 'main'),
    ).toMatchObject({ action: 'skip', source: 'user_override' });

    const queriedB = (await call(TAVERN_COMPAT_IPC_CHANNELS.query, evB, {
      kind: 'routing_matrix',
      projectPath: projectB,
      presetId: presetRes.preset.id,
    })) as {
      kind: 'routing_matrix';
      matrix: {
        cells: Array<{ role: string; promptId: string; action: string; source: string }>;
      } | null;
    };
    expect(
      queriedB.matrix?.cells.find((c) => c.role === 'prose_writer' && c.promptId === 'main')
        ?.source,
    ).not.toBe('user_override');

    await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, evA, {
      projectPath: projectA,
      binding: {
        ...DEFAULT_TAVERN_PROJECT_BINDING,
        enabledTracks: { allAges: true, r18: false },
        activePresetId: presetRes.preset.id,
        matrixUserOverrides: [],
      },
    });
    const queriedACleared = (await call(TAVERN_COMPAT_IPC_CHANNELS.query, evA, {
      kind: 'routing_matrix',
      projectPath: projectA,
      presetId: presetRes.preset.id,
    })) as {
      kind: 'routing_matrix';
      matrix: { cells: Array<{ role: string; promptId: string; source: string }> } | null;
    };
    expect(
      queriedACleared.matrix?.cells.find((c) => c.role === 'prose_writer' && c.promptId === 'main')
        ?.source,
    ).not.toBe('user_override');

    // M2: dual_track_hybrid projectB saves enabledTracks.r18=true cleanly
    const dualSave = (await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, evB, {
      projectPath: projectB,
      binding: { ...DEFAULT_TAVERN_PROJECT_BINDING, enabledTracks: { allAges: false, r18: true } },
    })) as { ok: true; binding: TavernProjectBinding };
    expect(dualSave.ok).toBe(true);
    expect(dualSave.binding.enabledTracks.r18).toBe(true);

    // m3: sandbox-panel rejects enabled script lacking sha256 disclaimer receipt
    store.saveScript({
      id: 'unconfirmed-script',
      type: 'script',
      name: 'Unconfirmed',
      content: 'console.log(1);',
      enabled: false,
      sourceKind: 'standalone',
      sha256: 'a'.repeat(64),
      importedAt: new Date().toISOString(),
      disclaimerAcceptedAt: null,
    });
    await writeProjectTavernBinding(
      projectA,
      {
        ...DEFAULT_TAVERN_PROJECT_BINDING,
        enabledTracks: { allAges: true, r18: false },
        enabledScriptIds: ['unconfirmed-script'],
      },
      { withLock: lockSpy as never },
    );
    const panelBlocked = (await call(TAVERN_COMPAT_IPC_CHANNELS.sandboxPanel, evA, {
      projectPath: projectA,
      scriptId: 'unconfirmed-script',
      action: 'open',
      bounds: { x: 0, y: 0, width: 200, height: 200 },
    })) as { ok: false; code: string };
    expect(panelBlocked).toMatchObject({ ok: false, code: 'SANDBOX_UNAVAILABLE' });

    // M8: resolve_pending rejects mismatched (scriptId/hostname) and succeeds only on exact match
    const projAId = deriveSafeTavernProjectId(projectA);
    const authPromise = allowlistGuard.authorizeExternalRequest({
      projectId: projAId,
      projectDir: projectA,
      scriptId: 'embed-helper-1',
      url: 'https://api.example.com/v1/data',
    });
    await new Promise((r) => setTimeout(r, 20));
    const pendingReqId = pendingQueue[0]!.requestId;
    const mismatch = (await call(TAVERN_COMPAT_IPC_CHANNELS.resolveAllowlist, evA, {
      action: 'resolve_pending',
      requestId: pendingReqId,
      projectPath: projectA,
      scriptId: 'other-script',
      hostname: 'evil.example.com',
      decision: 'allow_permanent',
    })) as { ok: false; code: string };
    expect(mismatch).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(store.listDomainAllowlist(projAId)).toEqual([]);

    const matched = (await call(TAVERN_COMPAT_IPC_CHANNELS.resolveAllowlist, evA, {
      action: 'resolve_pending',
      requestId: pendingReqId,
      projectPath: projectA,
      scriptId: 'embed-helper-1',
      hostname: 'api.example.com',
      decision: 'allow_permanent',
      scope: 'global',
    })) as { ok: true; entries: Array<{ hostname: string; scriptId: string; projectId: string }> };
    expect(matched.ok).toBe(true);
    expect(matched.entries[0]).toMatchObject({
      hostname: 'api.example.com',
      scriptId: 'embed-helper-1',
      projectId: '*',
    });
    await expect(authPromise).resolves.toMatchObject({ hostname: 'api.example.com' });

    // M-R2-3: re-watching same project with explicit 5-digit projectId keeps unified path-derived key (does not cancel pending for same project)
    const pendingAuth2 = allowlistGuard.authorizeExternalRequest({
      projectId: projAId,
      projectDir: projectA,
      scriptId: 'embed-helper-1',
      url: 'https://cdn.example.org/data',
    });
    await new Promise((r) => setTimeout(r, 20));
    await notifyTavernActiveProjectChanged(projectA, '00001');
    expect(
      allowlistGuard
        .listPendingRequests()
        .some((p) => p.projectId === projAId && p.hostname === 'cdn.example.org'),
    ).toBe(true);
    allowlistGuard.cancelAllPending();
    await expect(pendingAuth2).rejects.toThrow();

    // B5: active project change / entering showcase destroys active sandboxes & projectIpc hooks wired
    const projectIpcSrc = readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../main/ipc/projectIpc.ts'),
      'utf-8',
    );
    expect(projectIpcSrc).toContain('notifyTavernActiveProjectChanged');
    await notifyTavernActiveProjectChanged(showcaseDir, '00000');
    expect(destroyAllCount).toBeGreaterThanOrEqual(1);
  });

  it('supports global binding query/save, resetToGlobal, projectless matrix compile, and 00000 global write denial with zero new channels', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-tavern-global-ipc-'));
    const globalPath = path.join(tmpRoot, 'tavern-global-binding.json');
    const storeDir = path.join(tmpRoot, 'store');
    const projDir = path.join(tmpRoot, 'book-a');
    const showcaseDir = path.join(tmpRoot, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(projDir, { recursive: true });
    mkdirSync(showcaseDir, { recursive: true });
    writeFileSync(path.join(projDir, 'project.yaml'), 'meta:\n  title: Book A\n', 'utf-8');
    writeFileSync(
      path.join(showcaseDir, 'project.yaml'),
      'meta:\n  id: "00000"\n  title: Sandbox\n',
      'utf-8',
    );

    _setGlobalTavernBindingPathForTest(globalPath);
    allowPath(projDir);
    allowPath(showcaseDir);
    const store = createTavernAssetStore({ baseDir: storeDir });
    const fake = makeFakeIpc();
    registerShowcaseSenderProjectResolver((senderId) =>
      senderId === 501 ? projDir : senderId === 502 ? showcaseDir : undefined,
    );
    let handle: TavernCompatRuntimeHandle | null = null;
    try {
      handle = registerTavernCompatIpc({
        assetStore: store,
        diagnostics: createDiagnosticRingBuffer(),
        ipc: fake.ipc as never,
        withLock: async (_d, op) => op(),
        registerLifecycleHook: false,
      });
      // Strictly 0 new IPC channels (7 guarded invoke channels)
      expect(handle.channels).toHaveLength(7);

      const call = async (ch: string, ev: unknown, req: unknown) => {
        const fn = fake.handlers.get(ch);
        if (!fn) throw new Error(`Missing handler ${ch}`);
        return fn(ev, req);
      };
      const evProj = makeMainEvent(501);
      const evShowcase = makeMainEvent(502);
      const evNoProject = makeMainEvent(503);

      // Unlock module + import preset
      await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, evNoProject, {
        action: 'accept_disclaimer',
        scope: 'module_unlock',
        targetId: 'tavern-compat-module',
        disclaimerVersion: '1.0',
      });
      const imported = (await call(TAVERN_COMPAT_IPC_CHANNELS.mutateAsset, evNoProject, {
        action: 'import_preset',
        rawJson: SAMPLE_PRESET_JSON,
        originalFilename: 'global-sample.json',
        scriptDisclaimerAccepted: true,
        disclaimerVersion: '1.0',
      })) as { ok: true; preset: { id: string } };
      expect(imported.ok).toBe(true);

      // Save global binding without any open project (supports both allAges and r18 slots)
      const globalBinding = patchTavernBindingForTrack(
        patchTavernBindingForTrack(DEFAULT_TAVERN_PROJECT_BINDING, 'all_ages', {
          enabled: true,
          activePresetId: imported.preset.id,
          modelOverrides: [{ id: 'g1', keyId: 'k1', modelId: 'm1', presetId: null, enabled: true }],
        }),
        'r18',
        { enabled: true, activePresetId: imported.preset.id },
      );
      const saveGlobalRes = (await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, evNoProject, {
        scope: 'global',
        binding: globalBinding,
      })) as { ok: true; scope: string; hasProjectOverride: boolean };
      expect(saveGlobalRes).toMatchObject({ ok: true, scope: 'global', hasProjectOverride: false });

      // 00000 sandbox MUST reject global save-binding
      await expect(
        call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, evShowcase, {
          scope: 'global',
          binding: globalBinding,
        }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

      // Query global_binding & project overview (inheriting global) & 00000 overview (all disabled)
      const globalQuery = (await call(TAVERN_COMPAT_IPC_CHANNELS.query, evNoProject, {
        kind: 'global_binding',
      })) as { kind: 'global_binding'; binding: TavernProjectBinding };
      expect(globalQuery.binding.enabledTracks).toEqual({ allAges: true, r18: true });

      const projOverview = (await call(TAVERN_COMPAT_IPC_CHANNELS.query, evProj, {
        kind: 'overview',
        projectPath: projDir,
      })) as {
        kind: 'overview';
        binding: TavernProjectBinding | null;
        globalBinding?: TavernProjectBinding;
        hasProjectOverride?: boolean;
      };
      expect(projOverview.hasProjectOverride).toBe(false);
      expect(projOverview.globalBinding?.enabledTracks).toEqual({ allAges: true, r18: true });
      // All-ages project fallback view MUST strip inherited global r18 track to prevent INVALID_BINDING on first override save
      expect(projOverview.binding?.enabledTracks).toEqual({ allAges: true, r18: false });
      expect(projOverview.binding?.tracks?.r18?.enabled).toBe(false);

      const firstAllAgesOverride = patchTavernBindingForTrack(projOverview.binding!, 'all_ages', {
        enabled: true,
        activePresetId: imported.preset.id,
      });
      const saveFirstOverride = (await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, evProj, {
        scope: 'project',
        projectPath: projDir,
        binding: firstAllAgesOverride,
      })) as { ok: true; scope: string; hasProjectOverride: boolean };
      expect(saveFirstOverride).toMatchObject({
        ok: true,
        scope: 'project',
        hasProjectOverride: true,
      });

      const resetBack = (await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, evProj, {
        scope: 'project',
        projectPath: projDir,
        resetToGlobal: true,
      })) as { ok: true; binding: TavernProjectBinding; hasProjectOverride: boolean };
      expect(resetBack.hasProjectOverride).toBe(false);
      expect(resetBack.binding.enabledTracks).toEqual({ allAges: true, r18: false });

      const showcaseOverview = (await call(TAVERN_COMPAT_IPC_CHANNELS.query, evShowcase, {
        kind: 'overview',
        projectPath: showcaseDir,
      })) as {
        kind: 'overview';
        binding: TavernProjectBinding | null;
        globalBinding?: TavernProjectBinding;
        hasProjectOverride?: boolean;
      };
      expect(showcaseOverview.binding?.enabledTracks).toEqual({ allAges: false, r18: false });
      expect(showcaseOverview.globalBinding?.enabledTracks).toEqual({ allAges: false, r18: false });

      // Compile & query routing_matrix without projectPath
      const compiled = (await call(TAVERN_COMPAT_IPC_CHANNELS.compileMatrix, evNoProject, {
        presetId: imported.preset.id,
        preferHeuristicOnly: true,
      })) as { ok: true; matrix: { presetId: string } };
      expect(compiled.ok).toBe(true);
      const queriedMatrix = (await call(TAVERN_COMPAT_IPC_CHANNELS.query, evNoProject, {
        kind: 'routing_matrix',
        presetId: imported.preset.id,
      })) as { kind: 'routing_matrix'; matrix: { presetId: string } | null };
      expect(queriedMatrix.matrix?.presetId).toBe(imported.preset.id);

      // Save project override -> hasProjectOverride=true -> resetToGlobal -> deletes file
      const projOverride = patchTavernBindingForTrack(DEFAULT_TAVERN_PROJECT_BINDING, 'all_ages', {
        enabled: false,
      });
      const saveProjRes = (await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, evProj, {
        scope: 'project',
        projectPath: projDir,
        binding: projOverride,
      })) as { ok: true; scope: string; hasProjectOverride: boolean };
      expect(saveProjRes).toMatchObject({ ok: true, scope: 'project', hasProjectOverride: true });
      expect(readProjectTavernBindingIfExists(projDir)).not.toBeNull();

      const resetRes = (await call(TAVERN_COMPAT_IPC_CHANNELS.saveBinding, evProj, {
        scope: 'project',
        projectPath: projDir,
        resetToGlobal: true,
      })) as {
        ok: true;
        scope: string;
        hasProjectOverride: boolean;
        binding: TavernProjectBinding;
      };
      expect(resetRes).toMatchObject({ ok: true, scope: 'project', hasProjectOverride: false });
      expect(resetRes.binding.enabledTracks).toEqual({ allAges: true, r18: false });
      expect(readProjectTavernBindingIfExists(projDir)).toBeNull();
    } finally {
      handle?.dispose();
      registerShowcaseSenderProjectResolver(null);
      revokePath(projDir);
      revokePath(showcaseDir);
      _setGlobalTavernBindingPathForTest(null);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
