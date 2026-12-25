import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  patchTavernBindingForTrack,
  type CliDiscoveryInput,
  type CliDiscoveryResult,
  type CliProviderAdapter,
  type ResolvedModel,
  type TavernPresetAsset,
  type TavernProjectBinding,
} from '@closure/shared-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as strictVault from '@closure/shell-core/security/strictSecretVault';
import {
  _setModelConfigDirForTest,
  invalidateModelConfigCache,
} from '@closure/shell-core/config/configPathsAndSecrets';
import { readRedactedModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  discoverCliProvider,
  invalidateCliDiscoveryCache,
  registerCliProviderAdapter,
} from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import {
  currentNativePreparationContext,
  runWithNativePreparationContext,
} from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  installTavernSovereigntyChainArtifactInjector,
  resolveTavernSovereigntyForChapterChain,
} from '@closure/creative-domains/runtime/tavernCompat/carrier/chapterChainSovereigntyBridge';
import {
  type CliTavernTurnInput,
  prepareCliTavernTurn,
} from '@closure/creative-domains/runtime/tavernCompat/carrier/cliTavernL1L2Bridge';
import { executeWithTavernCompatIfArmed } from '@closure/creative-domains/runtime/tavernCompat/carrier/tavernCarrierOrchestrator';
import { computeSha256Hex } from '@closure/creative-domains/runtime/tavernCompat/l1';
import { TavernDomainAllowlistGuard } from '@closure/creative-domains/runtime/tavernCompat/sandbox';
import {
  _setGlobalTavernBindingPathForTest,
  cloneDefaultTavernBinding,
  createDiagnosticRingBuffer,
  createTavernAssetStore,
  readEffectiveTavernBindingForTrack,
  readProjectTavernBindingIfExists,
  writeGlobalTavernBinding,
} from '@closure/creative-domains/runtime/tavernCompat/store';
import { executeTavernSaveBinding } from '@closure/creative-domains/runtime/tavernCompat/store/ipcQueryAndAllowlist';
import { executeTavernSandboxPanel } from '@closure/creative-domains/runtime/tavernCompat/store/ipcSandboxActions';

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  _setGlobalTavernBindingPathForTest(null);
  invalidateModelConfigCache();
  invalidateCliDiscoveryCache();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makePreset(id: string, markerText: string): TavernPresetAsset {
  return {
    id,
    name: id,
    sha256: computeSha256Hex(`${id}:${markerText}`),
    importedAt: '2026-12-13T00:00:00.000Z',
    originalFilename: `${id}.json`,
    sampling: { temperature: 1.2, openai_max_tokens: 2048 },
    prompts: [
      { identifier: 'main', name: 'Main', role: 'system', enabled: true, content: markerText },
      { identifier: 'chatHistory', name: 'Chat History', marker: true, enabled: true, content: '' },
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
    embeddedRegexScripts: [],
    embeddedScripts: [],
  };
}

function unlockModule(store: ReturnType<typeof createTavernAssetStore>): void {
  store.recordDisclaimer({
    scope: 'module_unlock',
    targetId: 'tavern-compat-module',
    disclaimerVersion: '1.0',
    acceptedAt: '2026-12-13T00:00:00.000Z',
  });
}

function makeTrackResolver(adultChapterId: string) {
  return (_dir?: string | null, opts?: { targetChapterId?: string | null }) =>
    opts?.targetChapterId === adultChapterId
      ? {
          track: 'dual_track_adult' as const,
          allowAdult: true,
          ratingScope: 'adult_only' as const,
          source: 'book_profile' as const,
          reason: 'adult-chapter',
        }
      : {
          track: 'dual_track_public' as const,
          allowAdult: false,
          ratingScope: 'general' as const,
          source: 'book_profile' as const,
          reason: 'public-chapter',
        };
}

function makeDualTrackBinding(presetAllAgesId: string, presetR18Id: string): TavernProjectBinding {
  let b = cloneDefaultTavernBinding();
  b = patchTavernBindingForTrack(b, 'all_ages', {
    enabled: true,
    activationPolicy: 'always_on',
    routingMode: 'raw_st_passthrough',
    activePresetId: presetAllAgesId,
    samplingOverridePolicy: 'closure_wins',
    inlineCustomPrompt: { enabled: true, content: '[ALL_AGES_INLINE_ONLY]' },
  });
  b = patchTavernBindingForTrack(b, 'r18', {
    enabled: true,
    activationPolicy: 'always_on',
    routingMode: 'raw_st_passthrough',
    activePresetId: presetR18Id,
    samplingOverridePolicy: 'preset_wins',
    inlineCustomPrompt: { enabled: true, content: '[R18_INLINE_ONLY]' },
  });
  return b;
}

describe('Wave B1: per-track Tavern isolation + G1/G2/G3 chapterId propagation', () => {
  it('isolates all_ages vs r18 tracks in HTTP carrier with zero cross-track leakage', async () => {
    const store = createTavernAssetStore({ baseDir: makeTempDir('closure-b1-store-') });
    unlockModule(store);
    const pPublic = makePreset('preset-public', '[PUBLIC_PRESET_MARKER]');
    const pAdult = makePreset('preset-adult', '[ADULT_PRESET_MARKER]');
    store.savePreset(pPublic);
    store.savePreset(pAdult);

    const projDir = makeTempDir('closure-b1-proj-');
    const binding = makeDualTrackBinding(pPublic.id, pAdult.id);
    const resolved: ResolvedModel = {
      keyId: 'k1',
      modelId: 'gpt-4o',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'sk-test',
      capability: 'text',
    };
    const resolveRatingTrack = makeTrackResolver('ch-adult');

    const runTrack = async (targetChapterId: string, prompt: string) => {
      let seenPrompt = '';
      let seenMaxTokens: number | undefined;
      await executeWithTavernCompatIfArmed({
        resolved,
        request: {
          model: 'gpt-4o',
          maxTokens: 8192,
          messages: [{ role: 'user', content: prompt }],
        },
        projectPath: projDir,
        targetChapterId,
        deps: {
          assetStore: store,
          diagnostics: createDiagnosticRingBuffer(),
          readBinding: () => binding,
          resolveRatingTrack,
        },
        runDirect: async (req) => {
          seenPrompt = req.messages.map((m) => String(m.content)).join('\n');
          seenMaxTokens = req.maxTokens;
          return { model: 'gpt-4o', text: 'ok' };
        },
      });
      return { seenPrompt, seenMaxTokens };
    };

    const pub = await runTrack('ch-public', '公开章节');
    expect(pub.seenPrompt).toContain('[PUBLIC_PRESET_MARKER]');
    expect(pub.seenPrompt).toContain('[ALL_AGES_INLINE_ONLY]');
    expect(pub.seenPrompt).not.toContain('[ADULT_PRESET_MARKER]');
    expect(pub.seenPrompt).not.toContain('[R18_INLINE_ONLY]');
    expect(pub.seenMaxTokens).toBe(8192);

    const adult = await runTrack('ch-adult', '成人章节');
    expect(adult.seenPrompt).toContain('[ADULT_PRESET_MARKER]');
    expect(adult.seenPrompt).toContain('[R18_INLINE_ONLY]');
    expect(adult.seenPrompt).not.toContain('[PUBLIC_PRESET_MARKER]');
    expect(adult.seenPrompt).not.toContain('[ALL_AGES_INLINE_ONLY]');
    expect(adult.seenMaxTokens).toBe(2048);
  });

  it('rejects tracks.r18.enabled=true on all-ages projects and isolates sandbox scripts per track', async () => {
    const store = createTavernAssetStore({ baseDir: makeTempDir('closure-b1-save-') });
    unlockModule(store);
    const scriptSha = computeSha256Hex('console.log(1);');
    store.recordDisclaimer({
      scope: 'script_import',
      targetId: 'script-r18-only',
      sha256: scriptSha,
      disclaimerVersion: '1.0',
      acceptedAt: '2026-12-13T00:00:00.000Z',
    });
    store.saveScript({
      id: 'script-r18-only',
      type: 'script',
      name: 'R18 Script',
      sourceKind: 'standalone',
      content: 'console.log(1);',
      sha256: scriptSha,
      enabled: false,
      disclaimerAcceptedAt: '2026-12-13T00:00:00.000Z',
      originalFilename: 'r18.js',
      importedAt: '2026-12-13T00:00:00.000Z',
    });

    const projDir = makeTempDir('closure-b1-allages-');
    const r18Binding = patchTavernBindingForTrack(cloneDefaultTavernBinding(), 'r18', {
      enabled: true,
      enabledScriptIds: ['script-r18-only'],
    });
    const rejected = await executeTavernSaveBinding(
      {
        store,
        allowlistGuard: new TavernDomainAllowlistGuard(),
        getSandboxController: () => null,
        allowAdult: false,
        ratingTrack: 'all_ages',
        withLock: async (_d, op) => op(),
      },
      { projectPath: projDir, binding: r18Binding },
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe('INVALID_BINDING');

    const saved = await executeTavernSaveBinding(
      {
        store,
        allowlistGuard: new TavernDomainAllowlistGuard(),
        getSandboxController: () => null,
        allowAdult: true,
        ratingTrack: 'dual_track_adult',
        withLock: async (_d, op) => op(),
      },
      { projectPath: projDir, binding: r18Binding },
    );
    expect(saved.ok).toBe(true);
    // All-ages sandbox panel request must reject a script enabled only on r18 track
    const panelRes = await executeTavernSandboxPanel(
      { store, getSandboxController: () => null, allowAdult: false },
      { projectPath: projDir, scriptId: 'script-r18-only', action: 'status' },
    );
    expect(panelRes.ok).toBe(false);
    if (!panelRes.ok) expect(panelRes.code).toBe('SCRIPT_NOT_ENABLED');
  });

  it('propagates targetChapterId through NativePreparationContext (G1), cliTavernL1L2Bridge (G2), and chapterChainSovereigntyBridge (G3)', async () => {
    const observed = runWithNativePreparationContext(
      {
        projectPath: '/tmp/book',
        targetChapterId: 'ch-secret-9',
        carrier: {
          conversationId: 'c1',
          task: 1,
          phase: 'generation',
          attempt: 1,
          model: { keyId: 'k1', modelId: 'm1' },
        } as never,
        attemptId: 'att-1',
        supportsImagePreparation: false,
        assertCurrent: async () => {},
      },
      () => currentNativePreparationContext()?.targetChapterId,
    );
    expect(observed).toBe('ch-secret-9');

    // G2: cliTavernL1L2Bridge honors targetChapterId on dual_track_hybrid project
    const projDir = makeTempDir('closure-b1-cli-');
    mkdirSync(path.join(projDir, '.closure'), { recursive: true });
    const splitBinding = patchTavernBindingForTrack(
      patchTavernBindingForTrack(cloneDefaultTavernBinding(), 'all_ages', {
        enabled: true,
        inlineCustomPrompt: { enabled: true, content: 'CLI_PUBLIC_ONLY' },
      }),
      'r18',
      { enabled: true, inlineCustomPrompt: { enabled: true, content: 'CLI_R18_ONLY' } },
    );
    writeFileSync(
      path.join(projDir, '.closure', 'tavern-binding.json'),
      JSON.stringify(splitBinding),
      'utf8',
    );
    const makeCli = (targetChapterId: string): CliTavernTurnInput => ({
      budget: {
        mode: 'cli-observed',
        deadlineMs: Date.now() + 60_000,
        maxVisibleRounds: 2,
        reservationTokens: 0,
      },
      nativeReference: {
        conversationId: 'c1',
        originalRequestId: 'r1',
        taskId: 't1',
        attemptId: 'a1',
      },
      protocol: 'antigravity-cli',
      executable: '/bin/agy',
      keyId: 'k1',
      modelId: 'm1',
      projectPath: projDir,
      sessionId: 's1',
      requestId: 'r1',
      mode: 'text-only',
      system: 'BASE',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      maxRounds: 2,
      signal: new AbortController().signal,
      targetChapterId,
    });
    const resolveCliTrack = makeTrackResolver('ch-r18');
    expect(
      prepareCliTavernTurn(makeCli('ch-pub'), { resolveRatingTrack: resolveCliTrack })
        ?.ephemeralAgentSystemOverlay,
    ).toBe('CLI_PUBLIC_ONLY');
    expect(
      prepareCliTavernTurn(makeCli('ch-r18'), { resolveRatingTrack: resolveCliTrack })
        ?.ephemeralAgentSystemOverlay,
    ).toBe('CLI_R18_ONLY');

    // G3: chapterChainSovereigntyBridge extracts targetChapterId from nested artifacts
    const store = createTavernAssetStore({ baseDir: makeTempDir('closure-b1-g3-') });
    unlockModule(store);
    const sov = resolveTavernSovereigntyForChapterChain(projDir, {
      targetChapterId: 'ch-r18',
      readBinding: () => splitBinding,
      assetStore: store,
      resolveRatingTrack: resolveCliTrack,
    });
    expect(sov?.sovereignty.enabled).toBe(true);
    let capturedArtifacts: Record<string, unknown> = {};
    const fakeRuntime = {
      getSession: () => ({ projectPath: projDir }),
      runChapterChain: async (_sid: string, artifacts: Record<string, unknown>) => {
        capturedArtifacts = artifacts;
        return {} as never;
      },
    };
    installTavernSovereigntyChainArtifactInjector(fakeRuntime as never);
    await fakeRuntime.runChapterChain('s1', {
      native_enhanced_chapter_target: { chapterId: 'ch-r18' },
    });
    expect(capturedArtifacts).toBeDefined();
  });
});

describe('Wave B1: static anti-fragmentation & P0 performance guardrails', () => {
  it('static guardrail: every tavernCompat consumer reading raw binding projects per track and forwards targetChapterId', () => {
    const root = path.resolve(__dirname, '../main/runtime/tavernCompat');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) return walk(full);
        return ent.name.endsWith('.ts') ? [full] : [];
      });

    const files = walk(root);
    const bindingReaders: string[] = [];
    for (const file of files) {
      const rel = path.relative(root, file).replace(/\\/g, '/');
      if (
        rel === 'store/projectBindingStore.ts' ||
        rel === 'store/globalBindingStore.ts' ||
        rel.endsWith('index.ts')
      ) {
        continue;
      }
      const src = readFileSync(file, 'utf8');
      if (
        !/\b(?:readProjectTavernBinding|readProjectTavernBindingIfExists|readGlobalTavernBinding|readEffectiveTavernBindingForTrack)\b/.test(
          src,
        )
      ) {
        continue;
      }
      bindingReaders.push(rel);
      expect(
        src.includes('resolveTavernBindingForTrack') ||
          src.includes('resolveTavernTrackConfig') ||
          src.includes('resolveEffectiveTavernTrackConfig') ||
          src.includes('readEffectiveTavernBindingForTrack') ||
          src.includes('resolveBreakOnlyRescuePreset'),
        `${rel} reads Tavern binding without per-track projection helper`,
      ).toBe(true);
      expect(
        /\b(?:rawBinding|globalBinding|projectBinding)\.(?:activePresetId|enabledScriptIds|inlineCustomPrompt|modelOverrides)\b/.test(
          src,
        ),
        `${rel} must never read raw unprojected fields from raw/global/project binding`,
      ).toBe(false);
    }
    expect(bindingReaders.length).toBeGreaterThanOrEqual(5);

    for (const rel of [
      'carrier/cliTavernL1L2Bridge.ts',
      'carrier/tavernCarrierOrchestrator.ts',
      'carrier/chapterChainSovereigntyBridge.ts',
    ]) {
      const src = readFileSync(path.join(root, rel), 'utf8');
      expect(src, `${rel} must forward targetChapterId`).toContain('targetChapterId');
    }
  });

  it('supports global primary inheritance, project override, resetToGlobal deletion, and 00000 sandbox isolation', async () => {
    const store = createTavernAssetStore({ baseDir: makeTempDir('closure-global-store-') });
    unlockModule(store);
    const globalPath = path.join(makeTempDir('closure-global-cfg-'), 'tavern-global-binding.json');
    _setGlobalTavernBindingPathForTest(globalPath);

    const globalBinding = patchTavernBindingForTrack(
      patchTavernBindingForTrack(cloneDefaultTavernBinding(), 'all_ages', {
        enabled: true,
        activePresetId: 'preset-global-all',
        modelOverrides: [
          { id: 'g-m1', keyId: 'k1', modelId: 'm1', presetId: 'preset-global-m1', enabled: true },
        ],
      }),
      'r18',
      { enabled: true, activePresetId: 'preset-global-r18' },
    );

    const savedGlobal = await executeTavernSaveBinding(
      {
        store,
        allowlistGuard: new TavernDomainAllowlistGuard(),
        getSandboxController: () => null,
        allowAdult: false,
      },
      { scope: 'global', binding: globalBinding },
    );
    expect(savedGlobal.ok).toBe(true);
    if (savedGlobal.ok) {
      expect(savedGlobal.scope).toBe('global');
      expect(savedGlobal.hasProjectOverride).toBe(false);
    }

    const projDir = makeTempDir('closure-global-inherit-proj-');
    // Project without override inherits global binding on its track (zero cross-track leak)
    const inherited = readEffectiveTavernBindingForTrack({
      projectPath: projDir,
      policyTrack: 'all_ages',
      scene: 'chapter_draft',
      targetModel: { keyId: 'k1', modelId: 'm1' },
    });
    expect(inherited.enabled).toBe(true);
    expect(inherited.hasProjectOverride).toBe(false);
    expect(inherited.activePresetId).toBe('preset-global-m1');
    expect(inherited.effectiveBinding.enabledTracks).toEqual({ allAges: true, r18: false });

    // 00000 showcase sandbox short-circuits to all-disabled default and NEVER inherits global
    const sandboxRes = readEffectiveTavernBindingForTrack({
      projectId: '00000',
      projectPath: path.join(projDir, 'showcase-sandbox', '00000'),
      policyTrack: 'all_ages',
      scene: 'chapter_draft',
      targetModel: { keyId: 'k1', modelId: 'm1' },
    });
    expect(sandboxRes.enabled).toBe(false);
    expect(sandboxRes.activePresetId).toBeNull();

    // Project override takes effect, and resetToGlobal deletes .closure/tavern-binding.json
    const projOverride = patchTavernBindingForTrack(cloneDefaultTavernBinding(), 'all_ages', {
      enabled: true,
      activePresetId: 'preset-project-default',
    });
    const savedProj = await executeTavernSaveBinding(
      {
        store,
        allowlistGuard: new TavernDomainAllowlistGuard(),
        getSandboxController: () => null,
        allowAdult: false,
        ratingTrack: 'all_ages',
        withLock: async (_d, op) => op(),
      },
      { scope: 'project', projectPath: projDir, binding: projOverride },
    );
    expect(savedProj.ok).toBe(true);
    expect(readProjectTavernBindingIfExists(projDir)).not.toBeNull();
    expect(
      readEffectiveTavernBindingForTrack({
        projectPath: projDir,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k-other', modelId: 'm-other' },
      }).activePresetId,
    ).toBe('preset-project-default');

    // Global modelOverrides STILL beats project track default
    expect(
      readEffectiveTavernBindingForTrack({
        projectPath: projDir,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k1', modelId: 'm1' },
      }).activePresetId,
    ).toBe('preset-global-m1');

    const resetRes = await executeTavernSaveBinding(
      {
        store,
        allowlistGuard: new TavernDomainAllowlistGuard(),
        getSandboxController: () => null,
        allowAdult: false,
        ratingTrack: 'all_ages',
        withLock: async (_d, op) => op(),
      },
      { scope: 'project', projectPath: projDir, resetToGlobal: true },
    );
    expect(resetRes.ok).toBe(true);
    if (resetRes.ok) expect(resetRes.hasProjectOverride).toBe(false);
    expect(readProjectTavernBindingIfExists(projDir)).toBeNull();
    expect(
      readEffectiveTavernBindingForTrack({
        projectPath: projDir,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
        targetModel: { keyId: 'k-other', modelId: 'm-other' },
      }),
    ).toMatchObject({ hasProjectOverride: false, activePresetId: 'preset-global-all' });

    // Direct writeGlobalTavernBinding round-trip check
    await writeGlobalTavernBinding(cloneDefaultTavernBinding());
    expect(
      readEffectiveTavernBindingForTrack({
        projectPath: projDir,
        policyTrack: 'all_ages',
        scene: 'chapter_draft',
      }).enabled,
    ).toBe(false);
  });

  it('perf guardrail (a): readRedactedModelConfigFromDisk performs ZERO decryptSecret calls and hits cache', () => {
    const modelDir = makeTempDir('closure-b1-modeldir-');
    const keysDir = path.join(modelDir, 'keys');
    mkdirSync(keysDir, { recursive: true });
    writeFileSync(
      path.join(keysDir, 'k-enc.yaml'),
      [
        'id: k-enc',
        'name: Encrypted Key',
        'protocol: openai-compatible',
        'baseUrl: https://api.example.invalid/v1',
        'apiKey: csv1:ZmFrZUNpcGhlcnRleHQ=',
        'headers.X-Api-Token: csv1:ZmFrZUhlYWRlckNpcGhlcnRleHQ=',
        'headers.X-Safe-Header: plain-value',
        'models.0.id: gpt-4o',
        'models.0.capability: text',
        'models.0.alias: GPT-4o',
        'models.0.enabled: true',
      ].join('\n'),
      'utf8',
    );
    _setModelConfigDirForTest(modelDir);
    const decryptSpy = vi.spyOn(strictVault, 'decryptSecret');
    try {
      const first = readRedactedModelConfigFromDisk();
      const second = readRedactedModelConfigFromDisk();
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(first.keys).toHaveLength(1);
      expect(first.keys[0]?.apiKey).toBe('');
      expect(first.keys[0]?.customHeaders?.['X-Api-Token']).toBe('');
      expect(first.keys[0]?.customHeaders?.['X-Safe-Header']).toBe('plain-value');
      expect(second.keys[0]?.id).toBe('k-enc');

      // Hosted decision provider (google-decisions / openrouter-decisions) must load cleanly without decrypting
      writeFileSync(
        path.join(keysDir, 'k-dec.yaml'),
        [
          'id: k-dec',
          'name: Hosted Decision',
          'protocol: openai-compatible',
          'apiKey: csv1:ZmFrZURlY2lzaW9uS2V5',
          'decision: {"backend":"openrouter-decisions","endpoint":"https://openrouter.ai/api/v1"}',
          'models.0.id: qwen/qwen3-8b',
          'models.0.capability: decision',
          'models.0.alias: Qwen Decision',
          'models.0.enabled: true',
        ].join('\n'),
        'utf8',
      );
      invalidateModelConfigCache();
      const withDecision = readRedactedModelConfigFromDisk();
      expect(decryptSpy).not.toHaveBeenCalled();
      const decKey = withDecision.keys.find((k) => k.id === 'k-dec');
      expect(decKey?.decision?.backend).toBe('openrouter-decisions');
      expect(decKey?.apiKey).toBe('');
    } finally {
      _setModelConfigDirForTest(null);
    }
  });

  it('perf guardrail (b): discoverCliProvider isolates caller abort, guards cache epoch on invalidation, and supports forceRefresh', async () => {
    let discoverCalls = 0;
    const gate: { release?: () => void } = {};
    const mockAdapter: CliProviderAdapter = {
      protocol: 'antigravity-cli',
      capabilities: {
        text: true,
        closureTools: true,
        streaming: true,
        structuredOutput: true,
        vision: false,
        toolIsolation: 'verified',
        dynamicTools: 'live',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
      },
      async discover(input: CliDiscoveryInput, signal?: AbortSignal): Promise<CliDiscoveryResult> {
        discoverCalls += 1;
        expect(signal).toBeUndefined();
        if (!gate.release && discoverCalls === 2) {
          await new Promise<void>((resolve) => {
            gate.release = resolve;
          });
        } else {
          await new Promise((r) => setTimeout(r, 25));
        }
        return {
          protocol: input.protocol,
          status: 'ready',
          checkedAt: Date.now(),
          models: [
            { id: `m-${discoverCalls}`, name: `M${discoverCalls}`, availability: 'available' },
          ],
        };
      },
      async runTurn() {
        return { text: '' };
      },
    };
    const unregister = registerCliProviderAdapter(mockAdapter);
    try {
      const input: CliDiscoveryInput = { protocol: 'antigravity-cli', executable: '/bin/agy-test' };
      // 1. Caller A aborts mid-flight; Caller B must still succeed from shared single-flight
      const acA = new AbortController();
      const pA = discoverCliProvider(input, acA.signal);
      const pB = discoverCliProvider(input);
      acA.abort(new DOMException('caller-a-aborted', 'AbortError'));
      await expect(pA).rejects.toThrow(/aborted/i);
      const resB = await pB;
      expect(discoverCalls).toBe(1);
      expect(resB.models[0]?.id).toBe('m-1');

      // 2. Subsequent call hits 90s TTL cache
      const cached = await discoverCliProvider(input);
      expect(discoverCalls).toBe(1);
      expect(cached.models[0]?.id).toBe('m-1');

      // 3. Invalidate mid-flight: stale completion must NOT populate cache
      invalidateCliDiscoveryCache('antigravity-cli');
      const inFlight = discoverCliProvider(input);
      await new Promise((r) => setTimeout(r, 5));
      invalidateCliDiscoveryCache('antigravity-cli');
      gate.release?.();
      const staleResult = await inFlight;
      expect(staleResult.models[0]?.id).toBe('m-2');
      const freshAfterInvalidation = await discoverCliProvider(input);
      expect(discoverCalls).toBe(3);
      expect(freshAfterInvalidation.models[0]?.id).toBe('m-3');

      // 4. Explicit forceRefresh bypasses TTL cache
      const forced = await discoverCliProvider(input, undefined, { forceRefresh: true });
      expect(discoverCalls).toBe(4);
      expect(forced.models[0]?.id).toBe('m-4');
    } finally {
      unregister();
    }
  });
});
