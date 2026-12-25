import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { utf8ByteLength, type ModelConfig } from '@closure/shared-contracts';
import {
  isDeconContextRejection,
  runAdaptiveDeconRequests,
} from '@closure/creative-domains/decon/adaptiveDeconSplit';
import {
  DECON_ACP_CHUNK_MAX_UTF8_BYTES,
  DECON_ACP_P5_SYNTH_MAX_UTF8_BYTES,
  isDeconSlotAntigravityAcp,
  reduceDeconP5SynthDrafts,
  runDeconP5GroupedDraftsAndSynth,
  shouldTriggerDeconAdaptiveSplit,
  splitDeconArcGroupsByUtf8Bytes,
} from '@closure/creative-domains/decon/deconAcpBudget';
import { enrichSlotAssignment } from '../main/ipc/modelGatewayIpc';

const tempDirs: string[] = [];

function createTempModelDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-decon-acp-'));
  mkdirSync(path.join(dir, 'keys'), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Decon ACP UTF-8 budget alignment, real YAML/vault detection & adaptive bisection recovery', () => {
  it('detects key_001 antigravity-cli vs openai-compatible across nested YAML, flat YAML, inline comments, and decision keys', () => {
    const dir = createTempModelDir();
    // Nested YAML with inline comments + decision key excluded from auto-pick
    writeFileSync(
      path.join(dir, 'task-models.yaml'),
      [
        'extraction:',
        '  keyId: key_001 # built-in AGY',
        '  modelId: gemini-4-neon-high',
        'review-judge.keyId: key_002 # direct HTTP',
        'review-judge.modelId: gpt-5',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'keys', 'key_000_decision.yaml'),
      [
        'id: key_000',
        'protocol: antigravity-cli',
        'decision:',
        '  provider: internal',
        'models:',
        '  - id: dec-1',
        '    enabled: true',
        '    capability: decision',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'keys', 'key_001.yaml'),
      [
        'id: key_001 # AGY key',
        'protocol: antigravity-cli # ACP transport',
        'models:',
        '  - id: gemini-4-neon-high',
        '    enabled: true',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'keys', 'key_002.yaml'),
      [
        'id: key_002',
        'protocol: openai-compatible',
        'models.0.id: gpt-5',
        'models.0.enabled: true',
      ].join('\n'),
      'utf8',
    );

    expect(isDeconSlotAntigravityAcp('extraction', undefined, dir)).toBe(true);
    expect(isDeconSlotAntigravityAcp('review-judge', undefined, dir)).toBe(false);
    // Unassigned writer-draft skips key_000 (decision) and auto-picks key_001 (antigravity-cli).
    expect(isDeconSlotAntigravityAcp('writer-draft', undefined, dir)).toBe(true);

    // When key_001 is openai-compatible, unassigned auto-pick returns false.
    writeFileSync(
      path.join(dir, 'keys', 'key_001.yaml'),
      [
        'id: key_001',
        'protocol: openai-compatible',
        'models:',
        '  - id: gpt-5',
        '    enabled: true',
      ].join('\n'),
      'utf8',
    );
    expect(isDeconSlotAntigravityAcp('extraction', undefined, dir)).toBe(false);
    expect(isDeconSlotAntigravityAcp('writer-draft', undefined, dir)).toBe(false);
  });

  it('enriches SlotAssignment with authoritative protocol in modelGatewayIpc (including key_001 and default fallback)', () => {
    const cfg = {
      keys: [
        {
          id: 'key_decision',
          name: 'Decision',
          protocol: 'openai-compatible',
          decision: { kind: 'builtin' },
          models: [{ id: 'dec-1', enabled: true, capability: 'decision' }],
        },
        {
          id: 'key_001',
          name: 'AGY',
          protocol: 'antigravity-cli',
          models: [
            { id: 'gemini-4-neon-high', enabled: true, defaults: { contextWindow: 1_000_000 } },
          ],
        },
      ],
    } as unknown as ModelConfig;

    const explicit = enrichSlotAssignment({ keyId: 'key_001', modelId: 'gemini-4-neon-high' }, cfg);
    expect(explicit?.protocol).toBe('antigravity-cli');
    expect(explicit?.contextWindowTokens).toBe(1_000_000);

    const fallback = enrichSlotAssignment({ keyId: 'default', modelId: 'default' }, cfg);
    expect(fallback?.protocol).toBe('antigravity-cli');
  });

  it('recognizes ACP/overflow rejections without misfiring on author/authority/oauth words', () => {
    expect(isDeconContextRejection(new Error('cli-acp-input-transfer-unqualified: 210KB'))).toBe(
      true,
    );
    expect(isDeconContextRejection(new Error('413 request_too_large'))).toBe(true);
    expect(isDeconContextRejection(new Error('input exceeds 180000 byte limit'))).toBe(true);
    // Structured HTTP 413 (e.g. ProtocolHttpError('Entity Too Large', 413)) fast-hits even without keywords!
    class ProtocolHttpError extends Error {
      readonly status: number;
      constructor(message: string, status: number) {
        super(message);
        this.name = 'ProtocolHttpError';
        this.status = status;
      }
    }
    expect(isDeconContextRejection(new ProtocolHttpError('Entity Too Large', 413))).toBe(true);
    expect(isDeconContextRejection({ statusCode: 413, message: 'Payload rejected' })).toBe(true);
    expect(isDeconContextRejection({ code: '413', message: 'Rejected' })).toBe(true);
    // Word-boundary check: author/authority/oauth must NOT be swallowed as auth errors!
    expect(isDeconContextRejection(new Error('ask_author: input exceeds 180000 byte limit'))).toBe(
      true,
    );
    expect(
      isDeconContextRejection(
        new Error('authority validation failed: cli-acp-input-transfer-unqualified'),
      ),
    ).toBe(true);
    expect(isDeconContextRejection(new Error('invalid_api_token: 401 unauthorized'))).toBe(false);
    expect(isDeconContextRejection(new Error('403 forbidden auth error'))).toBe(false);

    expect(
      shouldTriggerDeconAdaptiveSplit({
        ok: false,
        kind: 'error',
        note: 'p4 调用失败：cli-acp-input-transfer-unqualified',
      }),
    ).toBe(true);
    expect(shouldTriggerDeconAdaptiveSplit({ ok: false, kind: 'length', note: 'truncated' })).toBe(
      true,
    );
    expect(
      shouldTriggerDeconAdaptiveSplit({
        ok: false,
        kind: 'error',
        note: 'network reset ECONNRESET',
      }),
    ).toBe(false);
  });

  it('auto-bisects on cli-acp-input-transfer-unqualified and completes losslessly', async () => {
    const source = Array.from({ length: 40 }, (_, i) => `第${i + 1}段剧情发展清晰推进。`).join(
      '\n',
    );
    let calls = 0;

    const answers = await runAdaptiveDeconRequests({
      source,
      inputLimit: null,
      maxSplitDepth: 4,
      maxTotalCalls: 12,
      buildMessages: (sel) => [{ role: 'user', content: sel.part }],
      invoke: async (msgs, sel) => {
        calls += 1;
        if (utf8ByteLength(msgs[0]!.content) > 700) {
          throw new Error('cli-acp-input-transfer-unqualified: exceeds safe chunk bytes');
        }
        return {
          raw: JSON.stringify({ range: [sel.start, sel.end], ok: true }),
          finishReason: 'stop',
        };
      },
    });

    expect(calls).toBeGreaterThan(2);
    expect(answers.length).toBeGreaterThan(1);
    expect(answers.map((a) => a.selection.part).join('')).toBe(source);
  });

  it('splits huge arc lists into contiguous UTF-8 groups each <= 140,000 B (beyond legacy 5-group cap)', () => {
    const hugeArcs = Array.from({ length: 16 }, () => 50_000);
    const hugeGroups = splitDeconArcGroupsByUtf8Bytes(hugeArcs, DECON_ACP_CHUNK_MAX_UTF8_BYTES);
    expect(hugeGroups.length).toBe(8);
    expect(hugeGroups.flat()).toEqual(Array.from({ length: 16 }, (_, i) => i));
    for (const group of hugeGroups) {
      const sum = group.reduce((acc, idx) => acc + hugeArcs[idx]!, 0);
      expect(sum).toBeLessThanOrEqual(DECON_ACP_CHUNK_MAX_UTF8_BYTES);
    }
  });

  it('reduces P5 synthUser in multi-round UTF-8 batches under ACP (deducting systemPromptBytes) and bypasses on 1M HTTP', async () => {
    const drafts = Array.from(
      { length: 6 },
      (_, i) => `第${i + 1}组核心拆解结论：${'剧情与节奏细化分析'.repeat(1_650)}`,
    );

    // Direct 1M HTTP (`maxSynthBytes: undefined`) invokes final synthesis directly without reduction.
    const httpMergeSpy = vi.fn();
    const httpFinalSpy = vi.fn(async () => ({ ok: true as const, text: 'HTTP完整终稿' }));
    const httpOutcome = await reduceDeconP5SynthDrafts({
      drafts,
      maxSynthBytes: undefined,
      buildSynthUser: (ds) => ds.join('\n'),
      buildBatchMergeUser: (ds) => ds.join('\n'),
      invokeBatchMerge: httpMergeSpy,
      invokeFinalSynth: httpFinalSpy,
    });
    expect(httpOutcome).toEqual({ ok: true, text: 'HTTP完整终稿' });
    expect(httpMergeSpy).not.toHaveBeenCalled();
    expect(httpFinalSpy).toHaveBeenCalledTimes(1);

    // ACP mode (`maxSynthBytes: 135_000` + `systemPromptBytes: 10_000`) bounds system+user <= 135 KB!
    const observedMergeBytes: number[] = [];
    const observedFinalBytes: number[] = [];
    const sysBytes = 10_000;
    const outcome = await reduceDeconP5SynthDrafts({
      drafts,
      maxSynthBytes: DECON_ACP_P5_SYNTH_MAX_UTF8_BYTES,
      systemPromptBytes: sysBytes,
      batchMergeSystemPromptBytes: sysBytes,
      buildSynthUser: (ds) =>
        `【书级汇总头】\n${ds.map((d, i) => `### 第${i + 1}组\n${d}`).join('\n')}`,
      buildBatchMergeUser: (ds, round, bi, total) =>
        `【第${round}轮归并 ${bi}/${total}】\n${ds.join('\n')}`,
      invokeBatchMerge: async (user, round, bi) => {
        observedMergeBytes.push(utf8ByteLength(user) + sysBytes);
        return { ok: true as const, text: `归并结果R${round}B${bi}：保留核心章节锚点。` };
      },
      invokeFinalSynth: async (user) => {
        observedFinalBytes.push(utf8ByteLength(user) + sysBytes);
        return { ok: true as const, text: '最终全书读法报告' };
      },
    });

    expect(outcome).toEqual({ ok: true, text: '最终全书读法报告' });
    expect(observedMergeBytes.length).toBeGreaterThanOrEqual(2);
    for (const bytes of observedMergeBytes) {
      expect(bytes).toBeLessThanOrEqual(DECON_ACP_P5_SYNTH_MAX_UTF8_BYTES);
    }
    expect(observedFinalBytes).toHaveLength(1);
    expect(observedFinalBytes[0]!).toBeLessThanOrEqual(DECON_ACP_P5_SYNTH_MAX_UTF8_BYTES);
  });

  it('reactively bisects both multi-arc groups AND a single huge arc by chapter range on ACP rejection', async () => {
    const invokeGroup = vi.fn(async (user: string) => {
      if (user === 'ARC[0..9]') {
        return {
          ok: false as const,
          kind: 'failed' as const,
          message: '调用失败：cli-acp-input-transfer-unqualified',
        };
      }
      return { ok: true as const, text: `draft(${user})` };
    });

    const res = await runDeconP5GroupedDraftsAndSynth({
      initialGroups: [[{ fromChapter: 0, toChapter: 9 }]],
      splitSingleItem: (arc) => {
        if (arc.toChapter <= arc.fromChapter) return null;
        const mid = Math.floor((arc.fromChapter + arc.toChapter) / 2);
        return [
          { fromChapter: arc.fromChapter, toChapter: mid },
          { fromChapter: mid + 1, toChapter: arc.toChapter },
        ];
      },
      buildGroupUser: (arcs) => arcs.map((a) => `ARC[${a.fromChapter}..${a.toChapter}]`).join('+'),
      invokeGroup,
      buildSynthUser: (ds) => ds.join('|'),
      buildBatchMergeUser: (ds) => ds.join('|'),
      invokeBatchMerge: async (u) => ({ ok: true as const, text: u }),
      invokeFinalSynth: async (u) => ({ ok: true as const, text: `FINAL:${u}` }),
    });

    expect(invokeGroup).toHaveBeenCalledTimes(3); // 1 failed [0..9] + 2 succeeded [0..4], [5..9]
    expect(res).toEqual({ ok: true, text: 'FINAL:draft(ARC[0..4])|draft(ARC[5..9])' });
  });
});
