import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  ASSET_CARD_TYPE_VALUES,
  RENAMABLE_ENTITY_KIND_VALUES,
  assetCardTypeSchema,
  type ClosureDesktopApi,
  type RenamableEntityKindDto,
} from '@closure/shared-contracts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SHELL_ROOT = path.resolve(__dirname, '..');

const mockAppState = vi.hoisted(() => ({
  isPackaged: false,
  appPath: '',
  userData: '',
  capturedEmbeddingOpts: undefined as
    | { packageRoot: string; runtimeDirectory: string; rerankerWritableRoot: string }
    | undefined,
}));

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return mockAppState.isPackaged;
    },
    getAppPath: () => mockAppState.appPath,
    getPath: (name: string) =>
      name === 'userData' ? mockAppState.userData : mockAppState.userData,
  },
  utilityProcess: { fork: vi.fn() },
}));

vi.mock('../main/model/embeddingSettings', () => ({
  EmbeddingSettings: class {
    constructor(opts: {
      packageRoot: string;
      runtimeDirectory: string;
      rerankerWritableRoot: string;
    }) {
      mockAppState.capturedEmbeddingOpts = opts;
    }
  },
}));

vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
  updateModelConfigFromMain: vi.fn(),
  setEmbeddingConfigurationChanged: vi.fn(),
}));
vi.mock('../main/runtime/localResources', () => ({ createLocalResources: vi.fn(() => ({})) }));
vi.mock('../main/db/registryStateRoot', () => ({
  resolveRegistryStateRoot: () => '/mock-registry-root',
}));
vi.mock('../main/db/index', () => ({ getDb: vi.fn() }));
vi.mock('../main/db/projectRepository', () => ({ listProjects: () => [] }));
vi.mock('../main/db/craftKbPaths', () => ({ listCraftMdFiles: () => [] }));
vi.mock('../main/db/vectorIntegration', () => ({
  installVectorIntegration: vi.fn(),
  pendingVectorGeneration: () => undefined,
  prepareTargetVectorGeneration: vi.fn(),
  publishedVectorIntegrationOwner: () => undefined,
  retireVectorIntegration: vi.fn(),
  runGlobalMaterialDerivedIndex: vi.fn(),
}));
vi.mock('../main/fs/sourceObserver', () => ({
  captureGlobalLaneSourceManifest: () => ({ materials: [] }),
}));
vi.mock('../main/db/materialIndexer', () => ({ admitGlobalMaterialDerivedIndex: vi.fn() }));
vi.mock('../main/runtime/piDurable/globalMaterialDerivedIndex', () => ({
  GlobalMaterialDerivedIndexAdmissionError: class extends Error {},
}));

import { productionRerankerRoots } from '../main/model/rerankerResourcesProduction';
import { createProductionEmbeddingSettings } from '../main/model/embeddingSettingsProduction';
import { assetUrls } from '../main/research/vendor/search-boost/upstream/pdf.js';

interface ElectronBuilderExtraResourceEntry {
  from?: string;
  to?: string;
  filter?: string[];
}

interface ElectronBuilderConfig {
  files?: string[];
  win?: {
    extraResources?: ElectronBuilderExtraResourceEntry[];
  };
}

describe('Wave 10 Line 5 — Packaging parity, single-source 8-card enums, Dev paths & pdf.js CJS fallback', () => {
  const originalResourcesDesc = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

  afterEach(() => {
    if (originalResourcesDesc) {
      Object.defineProperty(process, 'resourcesPath', originalResourcesDesc);
    } else {
      Reflect.deleteProperty(process, 'resourcesPath');
    }
    mockAppState.isPackaged = false;
    mockAppState.capturedEmbeddingOpts = undefined;
  });

  it('[S4-P0-2] keeps research-engine excluded from app.asar and copied to win.extraResources across all 4 electron-builder configs', () => {
    const configs = [
      'electron-builder.yml',
      'electron-builder.lite.yml',
      'electron-builder.portable.yml',
      'electron-builder.portable.lite.yml',
    ] as const;

    for (const fileName of configs) {
      const raw = readFileSync(path.join(SHELL_ROOT, fileName), 'utf8');
      const parsed = parseYaml(raw) as ElectronBuilderConfig;

      expect(
        parsed.files,
        `${fileName} must exclude resources/research-engine from app.asar`,
      ).toContain('!resources/research-engine/**');

      const resourcesEntry = parsed.win?.extraResources?.find(
        (entry) => entry.from === 'resources' && entry.to === '.',
      );
      expect(
        resourcesEntry?.filter,
        `${fileName} win.extraResources must include research-engine/**/*`,
      ).toContain('research-engine/**/*');
    }
  });

  it('[S4-P1-1] keeps 8 canonical asset card types and 8+codex rename kinds in single-source parity with assetCardTypeSchema', () => {
    expect([...ASSET_CARD_TYPE_VALUES]).toEqual([...assetCardTypeSchema.options]);
    expect(ASSET_CARD_TYPE_VALUES).toHaveLength(8);
    expect(ASSET_CARD_TYPE_VALUES).toEqual(
      expect.arrayContaining([
        'character',
        'location',
        'prop',
        'organization',
        'rule',
        'visual_motif',
        'lore',
        'golden_finger',
      ]),
    );
    expect([...RENAMABLE_ENTITY_KIND_VALUES]).toEqual([...assetCardTypeSchema.options, 'codex']);

    // Compile-time check that RenamableEntityKindDto includes visual_motif, golden_finger, location, codex
    const sampleKinds: readonly RenamableEntityKindDto[] = [
      'character',
      'location',
      'prop',
      'organization',
      'rule',
      'visual_motif',
      'lore',
      'golden_finger',
      'codex',
    ];
    expect(sampleKinds).toHaveLength(9);
  });

  it('[S4-P1-4] aligns ClosureDesktopApi.agent.setAgentSessionMode and createAgentSession with all 5 SessionPermissionMode states', () => {
    type SetModeParam = Parameters<ClosureDesktopApi['agent']['setAgentSessionMode']>[2];
    type CreateModeParam = NonNullable<
      Parameters<ClosureDesktopApi['agent']['createAgentSession']>[0]['mode']
    >;

    const allFiveSetModes: readonly SetModeParam[] = [
      'discussion',
      'execution',
      'readonly',
      'suggest',
      'auto',
    ];
    const allFiveCreateModes: readonly CreateModeParam[] = [
      'discussion',
      'execution',
      'readonly',
      'suggest',
      'auto',
    ];
    expect(allFiveSetModes).toHaveLength(5);
    expect(allFiveCreateModes).toHaveLength(5);
  });

  it('[S4-P1-5] resolves local-embedding / reranker roots from app.getAppPath()/resources in Dev and process.resourcesPath when packaged', () => {
    mockAppState.appPath = path.resolve('/mock-dev-app');
    mockAppState.userData = path.resolve('/mock-user-data');
    const fakePackagedResources = path.resolve('/packaged-electron-resources');
    Object.defineProperty(process, 'resourcesPath', {
      configurable: true,
      value: fakePackagedResources,
    });

    // Dev mode (unpacked): MUST read from <appRoot>/resources, NOT process.resourcesPath
    mockAppState.isPackaged = false;
    const devReranker = productionRerankerRoots();
    expect(devReranker.packageRoot).toBe(
      path.join(mockAppState.appPath, 'resources', 'local-embedding', 'reranker'),
    );

    createProductionEmbeddingSettings();
    expect(mockAppState.capturedEmbeddingOpts?.packageRoot).toBe(
      path.join(mockAppState.appPath, 'resources', 'local-embedding', 'model'),
    );
    expect(mockAppState.capturedEmbeddingOpts?.runtimeDirectory).toBe(
      path.join(mockAppState.appPath, 'resources', 'local-embedding', 'runtime'),
    );

    // Packaged mode: MUST read from process.resourcesPath
    mockAppState.isPackaged = true;
    const packagedReranker = productionRerankerRoots();
    expect(packagedReranker.packageRoot).toBe(
      path.join(fakePackagedResources, 'local-embedding', 'reranker'),
    );

    createProductionEmbeddingSettings();
    expect(mockAppState.capturedEmbeddingOpts?.packageRoot).toBe(
      path.join(fakePackagedResources, 'local-embedding', 'model'),
    );
    expect(mockAppState.capturedEmbeddingOpts?.runtimeDirectory).toBe(
      path.join(fakePackagedResources, 'local-embedding', 'runtime'),
    );

    // Verify mineruRuntimeProduction.ts delegates to resolveRuntimeResourcesRoot, which branches on isPackagedRuntime (no bare process.resourcesPath in Dev)
    const mineruSrc = readFileSync(
      path.join(SHELL_ROOT, 'main/model/mineruRuntimeProduction.ts'),
      'utf8',
    );
    expect(mineruSrc).toContain('resolveRuntimeResourcesRoot');
    const devRootSrc = readFileSync(
      path.join(SHELL_ROOT, 'main/model/devRuntimeResourcesRoot.ts'),
      'utf8',
    );
    expect(devRootSrc).toMatch(
      /if\s*\(isPackagedRuntime\(app\)\)\s*return\s*process\.resourcesPath;/,
    );
    expect(devRootSrc).toMatch(/path\.join\(baseAppRoot,\s*'resources'\)/);
  });

  it('[S4-P1-7] resolves pdfjs-dist CMaps and standard fonts with CJS createRequire/require.resolve fallback', () => {
    const urls = assetUrls();
    expect(urls.cMapUrl).toMatch(/\/cmaps\/$/);
    expect(urls.standardFontDataUrl).toMatch(/\/standard_fonts\/$/);

    const pdfJsSrc = readFileSync(
      path.join(SHELL_ROOT, 'main/research/vendor/search-boost/upstream/pdf.js'),
      'utf8',
    );
    expect(pdfJsSrc).toContain("createRequire(import.meta.url).resolve('pdfjs-dist/package.json')");
    expect(pdfJsSrc).toContain("require.resolve('pdfjs-dist/package.json')");
  });
});
