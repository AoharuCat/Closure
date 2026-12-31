import { describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
  },
}));

import {
  VisualPipelineService,
  createNovelAiAnlasBalanceReader,
  parseNovelAiSubscriptionResponse,
  type AnlasBalanceReadResult,
} from '@closure/media-research/imageStudio/visualPipelineService';

function makeNovelAiConfig(
  baseUrl = 'https://image.novelai.net',
  apiKey = 'pst-live-test-key',
): ModelConfig {
  return {
    keys: [
      {
        id: 'key-nai',
        name: 'NovelAI',
        protocol: 'openai-compatible',
        baseUrl,
        apiKey,
        models: [
          {
            id: 'nai-diffusion-5-full',
            alias: 'NovelAI V5 Full',
            capability: 'image',
            imageApi: 'novelai',
            enabled: true,
          },
        ],
      },
    ],
  };
}

describe('Wave A1 · Real NovelAI Anlas balance reader & Fail-Closed stopAnlas circuit breaker', () => {
  it('createNovelAiAnlasBalanceReader queries /user/subscription and parses real Anlas + tier', async () => {
    const fetchMock = vi.fn(
      async (
        url: string,
        init: { method: string; headers: Record<string, string>; redirect: string },
      ) => {
        expect(url).toBe('https://api.novelai.net/user/subscription');
        expect(init.method).toBe('GET');
        expect(init.headers.Authorization).toBe('Bearer pst-live-test-key');
        expect(init.redirect).toBe('error');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tier: 2,
            active: true,
            trainingStepsLeft: {
              fixedTrainingStepsLeft: 1000,
              purchasedTrainingSteps: 350,
            },
          }),
        };
      },
    );

    const reader = createNovelAiAnlasBalanceReader({
      readModelConfig: () => makeNovelAiConfig(),
      fetchImpl: fetchMock,
      syncSubscriptionSnapshot: false,
      now: () => new Date('2026-11-21T12:00:00.000Z'),
    });

    const res = await reader();
    expect(res).toEqual({
      status: 'ok',
      balance: 1350,
      subscription: {
        active: true,
        tier: 2,
        tierName: 'Scroll',
        isOpus: false,
        trainingStepsLeft: 1000,
        purchasedTrainingSteps: 350,
        totalAnlas: 1350,
        fixedAnlas: 1000,
        verifiedAt: '2026-11-21T12:00:00.000Z',
      },
    });
  });

  it('returns { status: "unknown" } without fabricating Opus/10000 on missing key, HTTP error, network error, or malformed payload', async () => {
    const noKeyReader = createNovelAiAnlasBalanceReader({
      readModelConfig: () => ({ keys: [] }),
      syncSubscriptionSnapshot: false,
    });
    expect(await noKeyReader()).toMatchObject({ status: 'unknown', reason: 'no-novelai-key' });

    const httpErrReader = createNovelAiAnlasBalanceReader({
      readModelConfig: () => makeNovelAiConfig(),
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      syncSubscriptionSnapshot: false,
    });
    expect(await httpErrReader()).toMatchObject({
      status: 'unknown',
      reason: 'http-error',
      httpStatus: 503,
    });

    const relayErrReader = createNovelAiAnlasBalanceReader({
      readModelConfig: () => makeNovelAiConfig('https://relay.example.invalid'),
      fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
      syncSubscriptionSnapshot: false,
    });
    expect(await relayErrReader()).toMatchObject({
      status: 'unknown',
      reason: 'relay-unsupported',
      httpStatus: 404,
    });

    const netErrReader = createNovelAiAnlasBalanceReader({
      readModelConfig: () => makeNovelAiConfig(),
      fetchImpl: async () => {
        throw new Error('ECONNRESET');
      },
      syncSubscriptionSnapshot: false,
    });
    expect(await netErrReader()).toMatchObject({ status: 'unknown', reason: 'network-error' });

    const badPayloadReader = createNovelAiAnlasBalanceReader({
      readModelConfig: () => makeNovelAiConfig(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ tier: 3, active: true }),
      }),
      syncSubscriptionSnapshot: false,
    });
    expect(await badPayloadReader()).toMatchObject({
      status: 'unknown',
      reason: 'invalid-payload',
    });
    expect(
      parseNovelAiSubscriptionResponse({ broken: true }, '2026-11-21T12:00:00.000Z'),
    ).toBeNull();
  });

  it('halts Fail-Closed with ZERO dispatches when stopAnlas > 0 and live balance is unknown', async () => {
    const service = new VisualPipelineService();
    const proposal = service.proposeOperation({
      projectId: '00001',
      operationKind: 'batch_covers',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '余额未知 Fail-Closed 验证',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-1',
      targetSlot: 'portrait',
      sampleCount: 3,
      maxImages: 3,
      estimatedAnlas: 45,
      stopAnlas: 100,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
    });

    const executeSpy = vi.fn();
    const job = await service.approveAndRun({
      proposalId: proposal.proposalId,
      authorActionId: 'author-act-fc-1',
      stopAnlas: 100,
      readAnlasBalance: async (): Promise<AnlasBalanceReadResult> => ({
        status: 'unknown',
        reason: 'network-error',
        detail: '无法连接 NovelAI 订阅接口',
      }),
      executeItem: executeSpy,
    });

    expect(executeSpy).not.toHaveBeenCalled();
    expect(job.opStatus).toBe('stopped_by_anlas_limit');
    expect(job.errorCode).toBe('ANLAS_BALANCE_UNKNOWN_FAIL_CLOSED');
    expect(job.completedItems).toBe(0);
    expect(job.lastObservedAnlas).toBeNull();

    // P0-1: Re-approving an already-stopped proposal with a new authorActionId is rejected
    await expect(
      service.approveAndRun({
        proposalId: proposal.proposalId,
        authorActionId: 'author-act-fc-dup',
        stopAnlas: 50,
        executeItem: executeSpy,
      }),
    ).rejects.toMatchObject({ code: 'VISUAL_PIPELINE_INVALID_TRANSITION' });

    // Missing reader + missing initialAnlas with stopAnlas > 0 on a fresh proposal also fails closed
    const proposal2 = service.proposeOperation({
      projectId: '00001',
      operationKind: 'batch_covers',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '余额未知 Fail-Closed 验证 2',
      targetSubjectKind: 'character',
      targetSubjectId: 'char-1',
      targetSlot: 'portrait',
      sampleCount: 3,
      maxImages: 3,
      estimatedAnlas: 45,
      stopAnlas: 50,
      opusFreeEligible: false,
      width: 832,
      height: 1216,
    });
    const job2 = await service.approveAndRun({
      proposalId: proposal2.proposalId,
      authorActionId: 'author-act-fc-2',
      stopAnlas: 50,
      executeItem: executeSpy,
    });
    expect(executeSpy).not.toHaveBeenCalled();
    expect(job2.opStatus).toBe('stopped_by_anlas_limit');
    expect(job2.errorCode).toBe('ANLAS_BALANCE_UNKNOWN_FAIL_CLOSED');
    service.dispose();
  });

  it('reconciles true post-generation Anlas spend from live balance snapshots and trips stopAnlas before next item', async () => {
    const service = new VisualPipelineService();
    const proposal = service.proposeOperation({
      projectId: '00001',
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '生成前后余额账本核对验证',
      targetSubjectKind: 'scene',
      targetSubjectId: 'scene-1',
      targetSlot: 'illustration',
      sampleCount: 3,
      maxImages: 3,
      estimatedAnlas: 0,
      stopAnlas: 100,
      opusFreeEligible: false,
      width: 1024,
      height: 1024,
    });

    let liveBalance = 120;
    const dispatched: number[] = [];
    const job = await service.approveAndRun({
      proposalId: proposal.proposalId,
      authorActionId: 'author-act-reconcile-1',
      stopAnlas: 100,
      readAnlasBalance: async (): Promise<AnlasBalanceReadResult> => ({
        status: 'ok',
        balance: liveBalance,
        subscription: {
          active: true,
          tier: 2,
          tierName: 'Scroll',
          isOpus: false,
          trainingStepsLeft: liveBalance,
          purchasedTrainingSteps: 0,
          totalAnlas: liveBalance,
          fixedAnlas: liveBalance,
          verifiedAt: '2026-11-21T12:00:00.000Z',
        },
      }),
      executeItem: async ({ itemIndex }) => {
        dispatched.push(itemIndex);
        // Provider actually deducted 28 Anlas even though executor estimate was 0!
        liveBalance -= 28;
        return {
          status: 'completed',
          assetId: `asset-${itemIndex}`,
          spentAnlas: 0,
        };
      },
    });

    expect(dispatched).toEqual([0]);
    expect(job.opStatus).toBe('stopped_by_anlas_limit');
    expect(job.errorCode).toBe('ANLAS_STOP_LIMIT_REACHED');
    expect(job.completedItems).toBe(1);
    expect(job.spentAnlas).toBe(28);
    expect(job.lastObservedAnlas).toBe(92);

    const ledger = service.getAnlasLedger(job.jobId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      itemIndex: 0,
      assetId: 'asset-0',
      preBalance: 120,
      postBalance: 92,
      estimatedSpent: 0,
      reconciledSpent: 28,
      verified: true,
    });
    service.dispose();
  });

  it('halts Fail-Closed before item 1 if post-generation live balance probe fails after item 0', async () => {
    const service = new VisualPipelineService();
    const proposal = service.proposeOperation({
      projectId: '00001',
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '生成后余额失联熔断验证',
      targetSubjectKind: 'scene',
      targetSubjectId: 'scene-2',
      targetSlot: 'illustration',
      sampleCount: 2,
      maxImages: 2,
      estimatedAnlas: 20,
      stopAnlas: 100,
      opusFreeEligible: false,
      width: 1024,
      height: 1024,
    });

    let readCount = 0;
    const dispatched: number[] = [];
    const job = await service.approveAndRun({
      proposalId: proposal.proposalId,
      authorActionId: 'author-act-post-unknown',
      stopAnlas: 100,
      readAnlasBalance: async (): Promise<AnlasBalanceReadResult> => {
        readCount += 1;
        if (readCount === 1) {
          return {
            status: 'ok',
            balance: 200,
            subscription: {
              active: true,
              tier: 2,
              tierName: 'Scroll',
              isOpus: false,
              trainingStepsLeft: 200,
              purchasedTrainingSteps: 0,
              totalAnlas: 200,
              fixedAnlas: 200,
              verifiedAt: '2026-11-21T12:00:00.000Z',
            },
          };
        }
        return {
          status: 'unknown',
          reason: 'http-error',
          httpStatus: 502,
          detail: '订阅服务临时不可用',
        };
      },
      executeItem: async ({ itemIndex }) => {
        dispatched.push(itemIndex);
        return { status: 'completed', assetId: `asset-${itemIndex}`, spentAnlas: 10 };
      },
    });

    expect(dispatched).toEqual([0]);
    expect(job.completedItems).toBe(1);
    expect(job.opStatus).toBe('stopped_by_anlas_limit');
    expect(job.errorCode).toBe('ANLAS_BALANCE_UNKNOWN_FAIL_CLOSED');
    expect(job.lastObservedAnlas).toBeNull();
    service.dispose();
  });
});
