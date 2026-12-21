import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { i18nPrecompilePlugin } from './vite-plugins/i18nPrecompilePlugin.ts';

/**
 * Mirror `electron.vite.config.ts` singleton resolution for Fluent UI v9
 * (`@fluentui/react-motion`, `@fluentui/react-shared-contexts`, `@fluentui/react-utilities`)
 * so pnpm multi-instance installs do not split `Symbol('PRESENCE_MOTION_DEFINITION')`
 * and crash dialogs/popovers with `TypeError: presenceFn is not a function`.
 */
function resolveFluentSingletonAliases(): Array<{ find: RegExp; replacement: string }> {
  const fluentComponentsDir = resolve(
    import.meta.dirname,
    'node_modules/@fluentui/react-components',
  );
  if (!fs.existsSync(fluentComponentsDir)) return [];
  const fluentScopeDir = dirname(fs.realpathSync.native(fluentComponentsDir));
  const aliases: Array<{ find: RegExp; replacement: string }> = [];
  for (const pkg of ['react-motion', 'react-shared-contexts', 'react-utilities']) {
    const candidate = join(fluentScopeDir, pkg);
    if (fs.existsSync(candidate)) {
      const target = fs.realpathSync.native(candidate).replace(/\\/g, '/');
      aliases.push({
        find: new RegExp(`^@fluentui/${pkg}(/.*)?$`),
        replacement: `${target}$1`,
      });
    }
  }
  return aliases;
}

// Inline Fluent UI's top-level barrel and packages importing `@fluentui/react-motion`
// or `@fluentui/react-motion-components-preview` so Vitest resolves their imports
// through `resolveFluentSingletonAliases()` instead of externalizing split `.pnpm`
// copies (9.16.5 vs 9.16.6) that break `Symbol('PRESENCE_MOTION_DEFINITION')`.
const FLUENT_MOTION_INLINE_DEPS = [
  /[\\/]@fluentui[\\/]react-components([\\/]|$)/,
  /[\\/]@fluentui[\\/]react-motion-components-preview([\\/]|$)/,
  /[\\/]@fluentui[\\/]react-(accordion|dialog|drawer|menu|message-bar|motion|nav|popover|progress|toast|tree)([\\/]|$)/,
];
// Pure-Node .test.ts suites that synchronously read preloaded zh-CN/en-US i18n
// bundles (zero jsdom / React / Keyborg startup overhead).
const UNIT_I18N_TS_TESTS = [
  'test/agentSessionProjectIsolation.test.ts',
  'test/agyTextAgentI18n.test.ts',
  'test/atlasI18n.test.ts',
  'test/chapterDerivationSlice.test.ts',
  'test/chapterReviewSlice.test.ts',
  'test/craftI18n.test.ts',
  'test/deconI18n.test.ts',
  'test/embeddingSettingsI18n.test.ts',
  'test/fieldSpec.fieldKeys.test.ts',
  'test/fluentI18n.test.ts',
  'test/kbIndexSlice.test.ts',
  'test/managedCodexError.test.ts',
  'test/materialsI18n.test.ts',
  'test/rerankI18n.behavior.test.ts',
  'test/settingPageI18n.test.ts',
  'test/usagePanelI18n.test.ts',
  'test/writingPageI18n.test.ts',
];

// .test.ts suites that require jsdom globals (window/document/canvas/dompurify)
// or import heavy Fluent UI barrels (@fluentui/react-components / react-icons)
// and run cleanly inside vmForks per-file VM isolation.
const DOM_TS_TESTS = [
  'test/agentEventsBadge.test.ts',
  'test/agentIconMapping.test.ts',
  'test/agentInboxAttachmentBackfillGuard.test.ts',
  'test/agentPassageDiff.test.ts',
  'test/agentQuestionChannel.test.ts',
  'test/agentSessionMode.test.ts',
  'test/agentSkillCatalogRace.test.ts',
  'test/agentSkillGrouping.test.ts',
  'test/agentStreamingBuffer.test.ts',
  'test/appearancePreferences.test.ts',
  'test/assetCardsPendingPatch.behavior.test.ts',
  'test/attachmentDescriptionGate.test.ts',
  'test/batchUiProjectReset.test.ts',
  'test/canonicalProjectMetadata.behavior.test.ts',
  'test/chainModelHistory.behavior.test.ts',
  'test/chainNodeIconMapping.test.ts',
  'test/chainStreamBuffer.test.ts',
  'test/chainTimeline.test.ts',
  'test/chapterDiskDerivation.test.ts',
  'test/characterGraphExport.behavior.test.ts',
  'test/characterGraphNavigation.behavior.test.ts',
  'test/codeEditorCaret.test.ts',
  'test/consoleRing.test.ts',
  'test/craftSlice.test.ts',
  'test/deconSlice.test.ts',
  'test/embeddingBackendConfig.test.ts',
  'test/enhancedGenerationRuntimeApi.test.ts',
  'test/enhancedGenerationRuntimeStore.test.ts',
  'test/filePalette.test.ts',
  'test/gitRestoreApi.test.ts',
  'test/globalMaterialPreload.behavior.test.ts',
  'test/i18nEngine.test.ts',
  'test/imageCompress.test.ts',
  'test/insightInteractionSlice.test.ts',
  'test/localEmbeddingSlice.behavior.test.ts',
  'test/markdownAgentMessage.test.ts',
  'test/materialsSlice.test.ts',
  'test/messageGrouping.test.ts',
  'test/modelFallbackVisibility.test.ts',
  'test/modelSettingsEnhancedLogic.test.ts',
  'test/navIndicatorMeasure.test.ts',
  'test/observabilitySlice.test.ts',
  'test/onboardingPersistence.behavior.test.ts',
  'test/onboardingReadiness.behavior.test.ts',
  'test/panelsSpatialNavigation.test.ts',
  'test/projectInitGuardrails.test.ts',
  'test/projectSubscriptionStoreReinstall.test.ts',
  'test/promiseDrafts.behavior.test.ts',
  'test/promiseSceneSnapshot.test.ts',
  'test/rerankAssignmentRoundtrip.test.ts',
  'test/rerankerResourceSlice.behavior.test.ts',
  'test/settingsPreferenceReset.test.ts',
  'test/sourceLifecycleApi.test.ts',
  'test/sourceUpdatesApi.test.ts',
  'test/themePaletteContrast.test.ts',
  'test/themePresets.behavior.test.ts',
  'test/tiptapRevealRange.test.ts',
  'test/usagePanelApi.test.ts',
  'test/useWeavingEdit.test.ts',
  'test/viewTransition.test.ts',
  'test/workbenchApi.test.ts',
  'test/workbenchChildIdentity.test.ts',
  'test/workbenchChildRoundSubmission.test.ts',
  'test/workbenchRecallApi.test.ts',
  'test/workbenchRetainedRecords.behavior.test.ts',
  'test/worldStateSlice.test.ts',
];

// DOM suites that reassign `globalThis.window = ...` or redefine `window`:
// jsdom's internal VM context exposes `window` as a non-configurable getter,
// so these 30 suites run in isolated `threads` workers instead of `vmForks`.
const DOM_COMPAT_TS_TESTS = [
  'test/chapterCandidatePatch.test.ts',
  'test/creativeFieldsSceneGraph.test.ts',
  'test/creativeFieldsScopedUndo.test.ts',
  'test/fileTabsSlice.test.ts',
  'test/lintSlice.test.ts',
  'test/projectSlice.test.ts',
  'test/promiseWorkspaceSession.behavior.test.ts',
  'test/storyDecisionPatch.test.ts',
];

const DOM_COMPAT_TSX_TESTS = [
  'test/LintPanel.test.tsx',
  'test/agentBgDecoupleUi.test.tsx',
  'test/agentDerivedSessionCleanup.test.tsx',
  'test/agentHistoryRail.test.tsx',
  'test/agyBridgeEnvelopeRouting.test.tsx',
  'test/arcLedgerEnvelopeRouting.test.tsx',
  'test/arcPipelineEnvelopeRouting.test.tsx',
  'test/chapterReviewRouting.test.tsx',
  'test/coldStartEnvelopeRouting.test.tsx',
  'test/emotionCurvePatchRouting.test.tsx',
  'test/genreContractPatchRouting.test.tsx',
  'test/infoReleasePatchRouting.test.tsx',
  'test/kbIndexSettingsPage.test.tsx',
  'test/newProjectDialogCreate.test.tsx',
  'test/outlineEditor.test.tsx',
  'test/outlineMoveAlternatives.test.tsx',
  'test/outlinePanelUpgrade.test.tsx',
  'test/outlinePlotV3.test.tsx',
  'test/patchReviewOutlineJump.test.tsx',
  'test/storyDecisionEnvelopeRouting.test.tsx',
  'test/wave3bOutlineMirrorAndPrecheck.test.tsx',
  'test/wave7DeleteValveOutline.test.tsx',
];

const DOM_COMPAT_TESTS = [...DOM_COMPAT_TS_TESTS, ...DOM_COMPAT_TSX_TESTS];

const parsedEnvMaxWorkers = Number.parseInt(process.env.VITEST_MAX_WORKERS ?? '', 10);
// Cap default worker concurrency on Windows to prevent V8 Commit Charge OOM
// when running alongside turbo --concurrency=2 (overridable via VITEST_MAX_WORKERS or CLI --maxWorkers).
const defaultMaxWorkers =
  Number.isFinite(parsedEnvMaxWorkers) && parsedEnvMaxWorkers > 0
    ? parsedEnvMaxWorkers
    : process.platform === 'win32'
      ? process.env.CI
        ? 2
        : 4
      : undefined;

export default defineConfig({
  plugins: [i18nPrecompilePlugin()],
  resolve: {
    dedupe: [
      'react',
      'react-dom',
      '@fluentui/react-motion',
      '@fluentui/react-shared-contexts',
      '@fluentui/react-utilities',
    ],
    alias: [
      {
        find: 'electron',
        replacement: resolve(import.meta.dirname, '../shell/node_modules/electron/index.js'),
      },
      ...resolveFluentSingletonAliases(),
    ],
  },
  test: {
    ...(defaultMaxWorkers !== undefined ? { maxWorkers: defaultMaxWorkers } : {}),
    setupFiles: ['./test/setup.ts'],
    server: {
      deps: {
        inline: FLUENT_MOTION_INLINE_DEPS,
      },
    },
    // agent/shell 两包先例（C3.2 超时漂移教训 + 08-28 shell 同款）：turbo 并行全量时
    // worker CPU 争用会把慢测（设置页 user-event 族 / 整页 WorkspaceLayout / Atlas 抽屉）
    // 顶过 vitest 默认 5s testTimeout——单包独跑无症状、并行即假红。本地放宽 30s，
    // 低核 CI 并行跑全仓时放宽至 60s；断言失败不受影响。hookTimeout 同族防线一并放宽。
    testTimeout: process.env.CI ? 60_000 : 30_000,
    hookTimeout: process.env.CI ? 60_000 : 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          pool: 'vmThreads',
          vmMemoryLimit: '512MiB',
          include: ['test/**/*.test.ts'],
          exclude: [...UNIT_I18N_TS_TESTS, ...DOM_TS_TESTS, ...DOM_COMPAT_TS_TESTS],
        },
      },
      {
        extends: true,
        test: {
          name: 'unit-i18n',
          environment: 'node',
          pool: 'vmThreads',
          vmMemoryLimit: '512MiB',
          env: { CLOSURE_PRELOAD_I18N: '1' },
          include: UNIT_I18N_TS_TESTS,
        },
      },
      {
        extends: true,
        test: {
          name: 'dom',
          environment: 'jsdom',
          pool: 'vmForks',
          // Cap per-worker VM heap at 1.5 GiB (default 1/maxWorkers = ~5.3 GiB on 32 GB
          // hosts lets 6 vmForks children bloat into pagefile thrashing & GC timeouts).
          vmMemoryLimit: '1536MiB',
          include: ['test/**/*.test.tsx', ...DOM_TS_TESTS],
          exclude: DOM_COMPAT_TSX_TESTS,
        },
      },
      {
        extends: true,
        test: {
          name: 'dom-compat',
          environment: 'jsdom',
          pool: 'threads',
          include: DOM_COMPAT_TESTS,
        },
      },
    ],
  },
});
