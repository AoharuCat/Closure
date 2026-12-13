import { describe, expect, it } from 'vitest';
import {
  RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  RECOMMENDED_LOCAL_DECISION_MODEL_ID,
  RECOMMENDED_LOCAL_DECISION_QUANT,
  MANAGED_LOCAL_DECISION_KEY_ID,
  type LocalLlamaResourceStatus,
  type ModelConfig,
} from '@closure/shared-contracts';
import {
  deriveGuideAudience,
  deriveGuideReadiness,
  guideProgressForVersion,
  isCliDiscoveryReady,
  type GuideOwners,
} from '../src/features/onboarding/readiness';
import { deriveModelReadinessSummary } from '../src/features/onboarding/steps/Step2ModelConnect';
import { embeddingStatus } from './localEmbeddingFixtures';

const available = <T>(value: T) => ({ state: 'available' as const, value });

function llamaFixture(overrides: Partial<LocalLlamaResourceStatus> = {}): LocalLlamaResourceStatus {
  return {
    state: 'missing',
    modelId: RECOMMENDED_LOCAL_DECISION_MODEL_ID,
    displayName: RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
    quantization: RECOMMENDED_LOCAL_DECISION_QUANT,
    keyId: MANAGED_LOCAL_DECISION_KEY_ID,
    serverAvailable: true,
    weightsPresent: false,
    operationId: null,
    boundAsDefaultDecision: false,
    boundAsClassifier: false,
    boundAsEvaluator: false,
    ...overrides,
  };
}

function owners(): GuideOwners {
  return {
    models: available({ keys: [] }),
    projects: available(0),
    chatGPT: available({
      connections: [],
      planNoticeRequired: true,
      catalog: { status: 'idle', models: [] },
    }),
    embedding: { state: 'unavailable' },
    reranker: { state: 'unavailable' },
    localLlama: { state: 'unavailable' },
    parser: { state: 'unavailable' },
    images: available([]),
  };
}

describe('onboarding derives actual owner state', () => {
  it('recognizes new, existing and unavailable provenance without treating missing guide data as new', () => {
    const input = owners();
    expect(deriveGuideAudience({ preferences: 'absent', ...input })).toBe('new');
    expect(deriveGuideAudience({ preferences: 'present', ...input })).toBe('existing');
    expect(deriveGuideAudience({ preferences: 'absent', ...input, projects: available(1) })).toBe(
      'existing',
    );
    expect(
      deriveGuideAudience({ preferences: 'absent', ...input, projects: { state: 'unavailable' } }),
    ).toBe('unknown');
  });

  it('preserves partial download cancellation and keeps guide completion separate from readiness', () => {
    const input = owners();
    const status = embeddingStatus({ backend: 'local' });
    input.embedding = available({
      ...status,
      artifacts: {
        ...status.artifacts,
        phase: 'cancelled',
        operationId: 'existing-download',
        receivedBytes: 125,
      },
    });
    expect(deriveGuideReadiness(input).find((row) => row.id === 'embedding')).toMatchObject({
      state: 'cancelled',
      receivedBytes: 125,
    });
    expect(
      guideProgressForVersion(
        { contentVersion: 'v1', status: 'completed', sections: { resources: 'seen' } },
        'v1',
      ).status,
    ).toBe('completed');
    expect(deriveGuideReadiness(input).find((row) => row.id === 'embedding')?.state).toBe(
      'cancelled',
    );
    expect(deriveGuideReadiness(input).find((row) => row.id === 'mineru')?.state).toBe(
      'unavailable',
    );
  });

  it('does not turn downloaded files or an unadmitted runtime into ready', () => {
    const input = owners();
    const status = embeddingStatus({ backend: 'local' });
    input.embedding = available({
      ...status,
      artifacts: { ...status.artifacts, phase: 'downloaded' },
    });
    expect(deriveGuideReadiness(input).find((row) => row.id === 'embedding')?.state).toBe(
      'verified',
    );
    input.embedding = available({ ...status, runtime: { phase: 'ready', errorCode: null } });
    expect(deriveGuideReadiness(input).find((row) => row.id === 'embedding')?.state).toBe(
      'configured',
    );
  });

  it('reports built-in SQLite graph as ready and distinguishes Lite missing vs Full bundled vs bound H2O-Lightning-4B', () => {
    const input = owners();
    expect(deriveGuideReadiness(input).find((row) => row.id === 'sqliteGraph')).toMatchObject({
      state: 'ready',
      runtimeAvailable: true,
    });
    expect(deriveGuideReadiness(input).find((row) => row.id === 'localLlama')?.state).toBe(
      'unavailable',
    );

    // Lite bundle: weights not yet downloaded
    input.localLlama = available(llamaFixture({ state: 'missing', weightsPresent: false }));
    expect(deriveGuideReadiness(input).find((row) => row.id === 'localLlama')).toMatchObject({
      state: 'missing',
      weightsPresent: false,
      boundAsDefaultDecision: false,
    });

    // Full bundle: weights present on disk, not yet bound to lightweight routing
    input.localLlama = available(
      llamaFixture({ state: 'downloaded', weightsPresent: true, boundAsDefaultDecision: false }),
    );
    expect(deriveGuideReadiness(input).find((row) => row.id === 'localLlama')).toMatchObject({
      state: 'verified',
      weightsPresent: true,
      boundAsDefaultDecision: false,
    });

    // Loaded & bound as default decision router
    input.localLlama = available(
      llamaFixture({ state: 'loaded', weightsPresent: true, boundAsDefaultDecision: true }),
    );
    expect(deriveGuideReadiness(input).find((row) => row.id === 'localLlama')).toMatchObject({
      state: 'ready',
      weightsPresent: true,
      boundAsDefaultDecision: true,
    });
  });

  it('retires saved Codex writing without treating the dedicated image channel as writing or verified', () => {
    const input = owners();
    const config: ModelConfig = {
      keys: [
        {
          id: 'saved-codex',
          name: 'Saved Codex',
          protocol: 'codex-cli',
          models: [
            { id: 'old-writing', alias: 'Old writing', capability: 'text', enabled: true },
            { id: 'studio-image', alias: 'Studio image', capability: 'image', enabled: true },
          ],
        },
      ],
    };
    input.models = available(config);
    input.images = available([
      {
        connectionId: 'saved-codex',
        modelId: 'studio-image',
        label: 'Saved Studio image',
        capabilities: null,
      },
    ]);
    const readiness = deriveGuideReadiness(input);
    expect(readiness.find((row) => row.id === 'codex')?.state).toBe('retired');
    expect(readiness.find((row) => row.id === 'images')?.state).toBe('configured');
    expect(config.keys[0].models.map((model) => model.id)).toEqual(['old-writing', 'studio-image']);

    input.models = available({
      keys: [
        {
          ...config.keys[0],
          models: config.keys[0].models.filter((model) => model.capability === 'image'),
        },
      ],
    });
    expect(deriveGuideReadiness(input).find((row) => row.id === 'codex')?.state).toBe(
      'unconfigured',
    );
    input.models = { state: 'unavailable', reason: 'read-failed' };
    expect(deriveGuideReadiness(input).find((row) => row.id === 'codex')).toMatchObject({
      state: 'unavailable',
      reason: 'read-failed',
    });
  });

  it('recognizes stale guide content without replacing current configuration', () => {
    expect(
      guideProgressForVersion(
        { contentVersion: 'old', status: 'completed', sections: { resources: 'seen' } },
        'new',
      ),
    ).toEqual({
      contentVersion: 'new',
      status: 'not-started',
      sections: {},
    });
  });

  it('aligns Antigravity & Claude CLI readiness strictly with live CLI binary discovery (never marking missing/isolated PATH ready)', () => {
    const savedAgyConfig: ModelConfig = {
      keys: [
        {
          id: 'agy-saved',
          name: 'Antigravity CLI',
          protocol: 'antigravity-cli',
          models: [
            { id: 'gemini-4-neon-high', alias: 'Neon High', capability: 'text', enabled: true },
          ],
        },
      ],
    };

    // 1. Isolated PATH: CLI binary missing even though a saved antigravity-cli entry exists
    const isolatedInput = owners();
    isolatedInput.models = available(savedAgyConfig);
    isolatedInput.antigravityCli = available({
      protocol: 'antigravity-cli',
      status: 'not-installed',
      checkedAt: 1000,
      models: [],
    });
    isolatedInput.claudeCli = available({
      protocol: 'claude-code-cli',
      status: 'not-installed',
      checkedAt: 1000,
      models: [],
    });
    const isolatedRows = deriveGuideReadiness(isolatedInput);
    expect(isolatedRows.find((row) => row.id === 'antigravity')).toMatchObject({
      state: 'missing',
      reason: 'not-installed',
    });
    const isolatedSummary = deriveModelReadinessSummary(
      new Map(isolatedRows.map((r) => [r.id, r])),
      savedAgyConfig,
    );
    expect(isolatedSummary.isAgyReady).toBe(false);
    expect(isolatedSummary.ready).toBe(false);
    expect(isolatedSummary.connectedLabels).toEqual([]);

    // 2. Unauthenticated or unsupported CLI must not report ready either
    expect(
      isCliDiscoveryReady('antigravity-cli', {
        protocol: 'antigravity-cli',
        status: 'not-authenticated',
        checkedAt: 1000,
        models: [],
      }),
    ).toBe(false);
    expect(
      isCliDiscoveryReady('antigravity-cli', {
        protocol: 'antigravity-cli',
        status: 'unsupported-version',
        checkedAt: 1000,
        models: [],
      }),
    ).toBe(false);

    // 3. Verified ready / catalog / authenticated-catalog-pending reports ready cleanly
    const readyInput = owners();
    readyInput.antigravityCli = available({
      protocol: 'antigravity-cli',
      status: 'ready',
      executable: 'C:/agy/agy.cmd',
      checkedAt: 2000,
      models: [{ id: 'gemini-4-neon-high', name: 'Neon High', availability: 'available' }],
    });
    readyInput.claudeCli = available({
      protocol: 'claude-code-cli',
      status: 'catalog',
      executable: 'C:/claude/claude.exe',
      checkedAt: 2000,
      models: [{ id: 'claude-sonnet', name: 'Sonnet', availability: 'catalog' }],
    });
    const readyRows = deriveGuideReadiness(readyInput);
    expect(readyRows.find((row) => row.id === 'antigravity')?.state).toBe('ready');
    expect(readyRows.find((row) => row.id === 'claude')?.state).toBe('ready');
    const readySummary = deriveModelReadinessSummary(new Map(readyRows.map((r) => [r.id, r])), {
      keys: [],
    });
    expect(readySummary.isAgyReady).toBe(true);
    expect(readySummary.isClaudeReady).toBe(true);
    expect(readySummary.ready).toBe(true);
    expect(readySummary.connectedLabels).toEqual(['Antigravity CLI', 'Claude CLI']);

    // 4. Probe unavailable / omitted falls back safely without falsely claiming ready
    const unavailableInput = owners();
    unavailableInput.models = available(savedAgyConfig);
    unavailableInput.antigravityCli = { state: 'unavailable', reason: 'read-failed' };
    const unavailableRows = deriveGuideReadiness(unavailableInput);
    const unavailableSummary = deriveModelReadinessSummary(
      new Map(unavailableRows.map((r) => [r.id, r])),
      savedAgyConfig,
    );
    expect(unavailableSummary.isAgyReady).toBe(false);
    expect(unavailableSummary.ready).toBe(false);
  });
});
