import { describe, expect, it, vi } from 'vitest';
import {
  planImageOperation,
  IMAGE_PLANNING_ROLE,
  type ImagePlanningInput,
  type ImagePlanningNativePorts,
} from '@closure/media-research/imageStudio/imageOperationPlanning';
import {
  DEFAULT_IMAGE_INTERVAL,
  imageIntervalPreferences,
  imageOperationPacing,
  type ConnectionGateView,
  type EffectiveVisualPlan,
} from '@closure/media-research/imageStudio/imageOperationPacing';
import type {
  PiNativeOneShotResult,
  PiNativeOperationCapture,
} from '../../../../../packages/shared-contracts/src/contracts/piDialoguePorts';

// Controlled external native-router boundary only. These values prove no account/model execution.
const planningId = '10000000-0000-4000-8000-000000000001';
const operation = {
  projectPath: 'C:/controlled/project',
  sessionId: 'native-fixture',
  originalRequestId: 'fixture-request',
};
const effective: EffectiveVisualPlan = {
  subject: 'two established characters',
  scene: 'rainy reunion',
  purpose: 'scene',
  composition: 'eye-level medium shot',
  outfit: 'established wool coats',
  lighting: 'night',
  style: 'ink',
  references: 'no image operands',
  operation: 'generate',
  detailChange: 'minor',
};
function input(): ImagePlanningInput {
  return {
    planningId,
    projectPath: operation.projectPath,
    source: {
      ref: {
        work: { namespace: 'project', workId: 'novel-1', registryId: '10001' },
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '12',
        contentHash: 'actual-fixture-source-hash',
      },
      horizon: 'chapter-2',
      storyTime: 'winter-evening',
      viewpoint: 'character-a',
    },
    materials: [
      {
        id: 'character-a',
        label: '甲',
        revision: 'card-r8',
        kind: 'fact',
        text: '青年，无伤疤；衣物来自本地羊毛工艺。',
      },
      {
        id: 'design-a',
        label: '可撤销视觉提案',
        revision: 'proposal-r1',
        kind: 'proposal',
        text: '轮廓尚未定稿。',
      },
    ],
    baseWorkVersionId: 'actual-saved-upstream-version',
    baseRecipe: { model: 'nai-diffusion-5-full', prompt: 'manual base', seed: null },
    target: {
      carrier: 'http',
      connectionId: 'chosen-image',
      configurationRevision: 'config-r7',
      modelId: 'image-model',
      executionIdentity: 'http-fixture',
    },
    intent: '为雨夜重逢设计两种构图，不改变已定服装。',
    purpose: 'scene',
    directionCount: 2,
    variantsPerDirection: 3,
    maxSamples: 3,
    remainingImages: 6,
    abort: new AbortController().signal,
  };
}
function draft() {
  return {
    brief: {
      summary: '雨夜重逢，有来源的设计',
      claims: [
        { kind: 'fact', text: '青年没有伤疤', sourceIds: ['character-a'] },
        { kind: 'proposal', text: '用湿石倒影表现犹豫', sourceIds: [] },
      ],
      identity: '保持甲身份',
      outfit: '原羊毛外衣',
      style: '可撤销墨线提案',
      era: '青年时期',
      sceneState: '雨夜，此刻',
      keep: ['无伤疤', '衣物'],
      avoid: ['后章内容'],
      checks: ['两人', '服装未变'],
    },
    directions: ['眼神中景', '屋檐远景'].map((title, index) => ({
      title,
      description: '同一事实下的构图提案',
      prompt: `画两人在雨夜克制地重逢，保留原有服装。${index ? '屋檐侧面远景。' : '平视眼神中景。'}`,
      negativePrompt: '文字、后章伤疤',
      keep: ['身份', '服装'],
      change: ['镜头'],
      effectivePlan: {
        ...effective,
        composition: index ? 'wide side view' : effective.composition,
      },
    })),
  };
}
function fixture() {
  let content = JSON.stringify(draft());
  let current = true;
  const answer = (): PiNativeOneShotResult => ({
    operation,
    content,
    nativeEntryId: 'fixture-answer-entry',
    modelRef: { keyId: 'selected-text', modelId: 'configured-text' },
    replayed: false,
  });
  const native: ImagePlanningNativePorts = {
    capture: vi.fn((): PiNativeOperationCapture => ({ kind: 'native-operation-capture' })),
    root: vi.fn(async (request) => {
      await request.validateSource?.();
      return answer();
    }),
    oneShot: vi.fn(async (request) => {
      await request.validateSource?.();
      return answer();
    }),
  };
  const assertCurrent = vi.fn(() => {
    if (!current) throw new Error('actual-source-changed');
  });
  return {
    native,
    assertCurrent,
    answer,
    setContent: (next: string) => {
      content = next;
    },
    invalidate: () => {
      current = false;
    },
  };
}

describe('native image intent planning boundary', () => {
  it('routes author intent through the configured tools-empty native role and returns source-qualified directions', async () => {
    const h = fixture(),
      source = input();
    const result = await planImageOperation(source, h);
    expect(h.native.capture).toHaveBeenCalledWith({
      projectPath: source.projectPath,
      authorIntake: true,
      roles: {
        [IMAGE_PLANNING_ROLE]: {
          slot: 'configured-default',
          generation: { responseMode: 'json' },
          toolCandidates: [],
          maxRounds: 1,
        },
      },
    });
    expect(h.native.oneShot).not.toHaveBeenCalled();
    const request = vi.mocked(h.native.root).mock.calls[0][0];
    expect(request).toMatchObject({
      source: 'image-operation-planning',
      role: IMAGE_PLANNING_ROLE,
      invocationKey: `image:${planningId}:plan`,
      rootCallKey: `image:${planningId}:plan#1`,
      attempt: 1,
      abort: source.abort,
    });
    expect(request).not.toHaveProperty('origin');
    expect(JSON.parse(request.userContent as string)).toMatchObject({
      intent: source.intent,
      source: source.source,
      baseWorkVersionId: source.baseWorkVersionId,
      target: source.target,
      materials: source.materials,
    });
    expect(result).toMatchObject({
      source: source.source,
      baseWorkVersionId: source.baseWorkVersionId,
      requestedCount: 6,
      native: { operation, nativeEntryId: 'fixture-answer-entry', replayed: false },
    });
    expect(result.directions.map((direction) => direction.requestedCount)).toEqual([3, 3]);
    expect(new Set(result.directions.map((direction) => direction.id)).size).toBe(2);
    expect(result.directions.every((direction) => !('workVersionId' in direction))).toBe(true);
  });
  it('forwards a genuine native parent without capturing a new author root or fabricating an occurrence', async () => {
    const h = fixture();
    await planImageOperation(input(), h, { operation });
    expect(h.native.capture).not.toHaveBeenCalled();
    expect(h.native.root).not.toHaveBeenCalled();
    const request = vi.mocked(h.native.oneShot).mock.calls[0][0];
    expect(request.operation).toBe(operation);
    expect(request).not.toHaveProperty('toolOccurrence');
    expect(request).not.toHaveProperty('origin');
    expect(request.role).toBe(IMAGE_PLANNING_ROLE);
  });
  it('refuses sample capability and total-image limit overflow before native capture', async () => {
    for (const patch of [
      { maxSamples: 1 as const },
      { remainingImages: 5 },
      { directionCount: 0 },
      { directionCount: 1.5 },
    ]) {
      const h = fixture();
      await expect(planImageOperation({ ...input(), ...patch }, h)).rejects.toThrow(
        'count-outside-native-limit',
      );
      expect(h.native.capture).not.toHaveBeenCalled();
      expect(h.native.root).not.toHaveBeenCalled();
    }
  });
  it('aborts before capture without spending or saving a plan', async () => {
    const h = fixture(),
      controller = new AbortController();
    controller.abort();
    await expect(planImageOperation({ ...input(), abort: controller.signal }, h)).rejects.toThrow();
    expect(h.native.capture).not.toHaveBeenCalled();
    expect(h.native.root).not.toHaveBeenCalled();
  });
  it('carries the original source guard into the actual native dispatch boundary', async () => {
    const h = fixture();
    vi.mocked(h.native.root).mockImplementation(async (request) => {
      h.invalidate();
      await request.validateSource?.();
      return h.answer();
    });
    await expect(planImageOperation(input(), h)).rejects.toThrow('actual-source-changed');
    expect(h.native.root).toHaveBeenCalledTimes(1);
  });
  it('rejects a late planning result after source or caller qualification changes', async () => {
    const h = fixture();
    vi.mocked(h.native.root).mockImplementation(async () => {
      h.invalidate();
      return h.answer();
    });
    await expect(planImageOperation(input(), h)).rejects.toThrow('actual-source-changed');
    expect(h.native.root).toHaveBeenCalledTimes(1);
  });
  it('does not retry malformed truncated or unknown native results', async () => {
    for (const mode of ['malformed', 'length', 'missing-native', 'unknown']) {
      const h = fixture();
      if (mode === 'malformed') h.setContent('a model answer without JSON');
      if (mode === 'length')
        vi.mocked(h.native.root).mockResolvedValue({ ...h.answer(), finishReason: 'length' });
      if (mode === 'missing-native')
        vi.mocked(h.native.root).mockResolvedValue({ ...h.answer(), nativeEntryId: '' });
      if (mode === 'unknown')
        vi.mocked(h.native.root).mockRejectedValue(new Error('native-outcome-unknown'));
      await expect(planImageOperation(input(), h)).rejects.toThrow();
      expect(h.native.root).toHaveBeenCalledTimes(1);
      expect(h.native.oneShot).not.toHaveBeenCalled();
    }
  });
  it('refuses invented citations and proposal-to-canon laundering while retaining reversible proposals', async () => {
    for (const sourceIds of [[], ['foreign-material'], ['design-a']]) {
      const h = fixture(),
        payload = draft();
      payload.brief.claims[0].sourceIds = sourceIds;
      h.setContent(JSON.stringify(payload));
      await expect(planImageOperation(input(), h)).rejects.toThrow('claim-source-mismatch');
    }
    const result = await planImageOperation(input(), fixture());
    expect(result.brief.claims[1]).toMatchObject({ kind: 'proposal', sourceIds: [] });
    expect(result.brief).toMatchObject({
      identity: '保持甲身份',
      outfit: '原羊毛外衣',
      era: '青年时期',
    });
  });
  it('refuses missing directions and seed-only paraphrases instead of inventing completed directions', async () => {
    const h = fixture(),
      payload = draft();
    payload.directions.pop();
    h.setContent(JSON.stringify(payload));
    await expect(planImageOperation(input(), h)).rejects.toThrow('direction-count-mismatch');
    const h2 = fixture(),
      repeated = draft();
    repeated.directions[1].effectivePlan = { ...repeated.directions[0].effectivePlan };
    h2.setContent(JSON.stringify(repeated));
    await expect(planImageOperation(input(), h2)).rejects.toThrow('directions-not-distinct');
  });
  it('freezes actual source recipe and selected target before asynchronous intake', async () => {
    const h = fixture(),
      source = input();
    h.assertCurrent.mockImplementationOnce(() => {
      source.target.modelId = 'later-model';
      Object.assign(source.materials[0], { text: 'later fact' });
    });
    const result = await planImageOperation(source, h);
    expect(result.target.modelId).toBe('image-model');
    expect(result.materials[0].text).toContain('青年');
    expect(
      JSON.parse(vi.mocked(h.native.root).mock.calls[0][0].userContent as string).target.modelId,
    ).toBe('image-model');
  });
  it('preserves actual replay and usage provenance without fabricating image or vision success', async () => {
    const h = fixture();
    vi.mocked(h.native.root).mockResolvedValue({
      ...h.answer(),
      replayed: true,
      usage: { promptTokens: 123, completionTokens: 45 },
    });
    const result = await planImageOperation(input(), h);
    expect(result.native).toMatchObject({
      replayed: true,
      usage: { promptTokens: 123, completionTokens: 45 },
      modelRef: { keyId: 'selected-text', modelId: 'configured-text' },
    });
    expect(result).not.toHaveProperty('images');
    expect(result).not.toHaveProperty('selectedCandidateId');
    expect((await planImageOperation(input(), fixture())).native).not.toHaveProperty('usage');
  });
});

const gate: ConnectionGateView = {
  connectionId: 'chosen-image',
  inFlight: false,
  unknownOutcome: false,
  cancelled: false,
  lastCompletedAt: 1000,
  serviceState: 'ready',
  retryAt: null,
};
function pace(patch: Partial<Parameters<typeof imageOperationPacing>[0]> = {}) {
  return imageOperationPacing({
    connectionId: 'chosen-image',
    reservation: { kind: 'held', connectionId: 'chosen-image' },
    gate,
    previous: effective,
    next: effective,
    now: 2000,
    ...patch,
  });
}
describe('native image connection-gate policy boundary (no artificial cooldown)', () => {
  it('uses zero-delay defaults and silently ignores legacy interval preferences without throwing', () => {
    expect(imageIntervalPreferences()).toBe(DEFAULT_IMAGE_INTERVAL);
    expect(DEFAULT_IMAGE_INTERVAL).toEqual({
      enabled: false,
      minor: 0,
      major: 0,
      'new-composition': 0,
    });
    expect(
      imageIntervalPreferences({
        enabled: true,
        minorSeconds: 5,
        majorSeconds: 30,
        newCompositionSeconds: 60,
      }),
    ).toEqual(DEFAULT_IMAGE_INTERVAL);
    expect(
      imageIntervalPreferences({
        enabled: true,
        minorSeconds: -1,
        majorSeconds: 20,
        newCompositionSeconds: 40,
      }),
    ).toEqual(DEFAULT_IMAGE_INTERVAL);
  });
  it('classifies effective visual semantics while dispatching immediately with zero local cooldown wait', () => {
    expect(pace().checkpoint.change).toBe('minor');
    expect(pace({ next: { ...effective, lighting: 'day' } }).checkpoint.change).toBe('major');
    expect(pace({ next: { ...effective, detailChange: 'uncertain' } }).checkpoint.change).toBe(
      'major',
    );
    expect(pace({ next: { ...effective, subject: 'different character' } }).checkpoint.change).toBe(
      'new-composition',
    );
    const decision = pace({
      next: { ...effective, composition: 'over-the-shoulder closeup' },
      preferences: { enabled: true, minor: 5_000, major: 30_000, 'new-composition': 60_000 },
    });
    expect(decision.window).toEqual({ kind: 'ready' });
    expect(decision.checkpoint).toMatchObject({
      phase: 'queued',
      remainingMs: 0,
      until: null,
      reason: null,
    });
  });
  it('adds zero artificial delay for first or subsequent batches', () => {
    expect(pace({ now: 1001 }).window.kind).toBe('ready');
    expect(pace({ previous: null, gate: { ...gate, lastCompletedAt: null } }).window.kind).toBe(
      'ready',
    );
    expect(pace().checkpoint).toMatchObject({ phase: 'queued', remainingMs: 0, until: null });
  });
  it('requires the actual caller reservation and never treats a free snapshot as a lease', () => {
    expect(
      pace({ reservation: { connectionId: 'chosen-image', kind: 'busy' } }).checkpoint,
    ).toMatchObject({ phase: 'queued', reason: 'in-flight' });
    expect(pace({ reservation: { connectionId: 'chosen-image', kind: 'unknown' } }).window).toEqual(
      { kind: 'blocked', reason: 'unknown-outcome' },
    );
    expect(pace({ reservation: { connectionId: 'other', kind: 'held' } }).window).toEqual({
      kind: 'blocked',
      reason: 'connection-mismatch',
    });
  });
  it('honors remote service retry-after and in-flight/denied limits while adding zero local delay', () => {
    expect(pace().window.kind).toBe('ready');
    expect(pace({ gate: { ...gate, serviceState: 'limited', retryAt: 9000 } }).window).toEqual({
      kind: 'wait',
      until: 9000,
      remainingMs: 7000,
    });
    expect(pace({ gate: { ...gate, inFlight: true } }).window).toEqual({
      kind: 'blocked',
      reason: 'in-flight',
    });
    expect(pace({ gate: { ...gate, serviceState: 'denied' } }).window).toEqual({
      kind: 'blocked',
      reason: 'service-denied',
    });
  });
  it('preserves cancellation unknown service and clock refusals rather than scheduling automatic resend', () => {
    for (const [patch, reason] of [
      [{ cancelled: true }, 'cancelled'],
      [{ unknownOutcome: true }, 'unknown-outcome'],
      [{ serviceState: 'limited' as const }, 'service-limited'],
      [{ lastCompletedAt: 3000 }, 'invalid-clock'],
    ] as const)
      expect(pace({ gate: { ...gate, ...patch } }).window).toEqual({ kind: 'blocked', reason });
  });
  it('re-evaluates live reservation and source-side cancellation before native admission without interval sleep', () => {
    expect(pace({ now: 1000 }).checkpoint).toMatchObject({
      phase: 'queued',
      remainingMs: 0,
      until: null,
    });
    expect(pace({ now: 1000, gate: { ...gate, cancelled: true } }).window).toEqual({
      kind: 'blocked',
      reason: 'cancelled',
    });
    expect(
      pace({ now: 1000, reservation: { connectionId: gate.connectionId, kind: 'unknown' } }).window,
    ).toEqual({ kind: 'blocked', reason: 'unknown-outcome' });
  });
});
