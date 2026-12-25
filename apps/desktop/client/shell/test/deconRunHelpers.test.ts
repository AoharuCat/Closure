import { rmBestEffort } from './rmBestEffort';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DeconJob, DeconProgressEvent, Material } from '@closure/shared-contracts';

// dogfood R3 修复批 W1a（C3/C4/C5）：deconRun 新 helpers 单测——runDeconLlmCall（截断升帽
// 重试两径 + 预算门每 attempt 过门 + actual 各记各的）/ loadExtractableMaterial（中间态恢复
// vs 真零章诚实失败）/ buildDeconChapterHeadings + 标签族（真实章标行解析——F19 章号错位）。
// ABI 门控 + throwaway home（mirror deconP3Label.test.ts；runDeconLlmCall 面需 db——
// writeDeconCost 落 job 行）。

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-decon-runhelpers',
);

// home 单源 = os.homedir()：与 electron getPath mock 同一 TEST_HOME——真 ~/.orison 零触碰。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => TEST_HOME,
    isPackaged: false,
  },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  resolveTaskModel: vi.fn(),
  assignmentThinkingControl: vi.fn(),
}));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  generateText: vi.fn(),
  generateEmbeddings: vi.fn(),
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  getDeconJob,
  getDeconPassState,
  upsertDeconJob,
} from '@closure/storage-engine/db/closure-decon';
import type { DeconGenerateText } from '@closure/creative-domains/decon/deconLlmCore';
import {
  DECON_LLM_RETRY_ESCALATE,
  DECON_MATERIAL_FAILED_STREAK,
  DECON_MATERIAL_LOAD_RETRY_ATTEMPTS,
  applyDeconCostUpdate,
  loadExtractableMaterial,
  pauseDeconJobOnAvalanche,
  runDeconLlmCall,
  skipDeconUnitWithError,
} from '../main/decon/deconRun';
import { estimateDeconCallTokens } from '../main/decon/deconRun';
import {
  DECON_CONTENT_FILTER_SAFE_NOTE,
  classifyDeconUnitError,
  computeDeconBackoffMs,
  createDeconAvalancheBreaker,
} from '../main/decon/deconErrorClassifier';
import {
  DeconBudgetReservationGate,
  resolveEffectiveDeconConcurrency,
  runWindowedDeconUnits,
} from '../main/decon/deconConcurrencyPool';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function clean() {
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
}

beforeAll(() => {
  if (sqliteUsable) {
    rmBestEffort(TEST_HOME);
    getDb();
  }
});

afterAll(() => {
  clean();
});

const maybe = sqliteUsable ? describe : describe.skip;

// ── C4-F12：材料读点有限重试（deps.getMaterialRow 注入——零 db 依赖）──

function mat(status: Material['status'], chapters: number): Material {
  return {
    materialId: 'mat-000000000009',
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: '重试测试小说',
    format: 'txt',
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: 'novel.txt',
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: '2026-09-12T00:00:00.000Z',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 1000,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: Array.from({ length: chapters }, (_, i) => ({
      index: i,
      title: `第${i + 1}章`,
      charStart: i * 100,
      charEnd: i * 100 + 100,
      paraStart: 0,
      paraEnd: 0,
      confidence: 'high' as const,
      method: 'regex' as const,
    })),
    chunkSpans: [],
    contentHash: `sha256:${'d'.repeat(64)}`,
    status,
  };
}

describe('loadExtractableMaterial（C4-F12 中间态有限重试）', () => {
  it('行在且 ≥1 章 → 立即 ok（零等待）', async () => {
    let waits = 0;
    const result = await loadExtractableMaterial('mat-000000000009', {
      getMaterialRow: () => mat('ready', 3),
      waitMs: async () => {
        waits += 1;
      },
    });
    expect(result.ok).toBe(true);
    expect(waits).toBe(0);
  });

  it('中间态零章（pending）→ 轮询等待，第 3 次探针恢复 → ok（F12 竞态窗口收敛）', async () => {
    let probes = 0;
    let waits = 0;
    const result = await loadExtractableMaterial('mat-000000000009', {
      getMaterialRow: () => {
        probes += 1;
        return probes < 3 ? mat('pending', 0) : mat('ready', 98);
      },
      waitMs: async () => {
        waits += 1;
      },
    });
    expect(result.ok).toBe(true);
    expect(probes).toBe(3);
    expect(waits).toBe(2); // 探针间隔各等一次
  });

  it('真删除（行恒缺）→ 重试窗口耗尽诚实失败（等待 attempts-1 次）', async () => {
    let waits = 0;
    const result = await loadExtractableMaterial('gone-000000000009', {
      getMaterialRow: () => null,
      waitMs: async () => {
        waits += 1;
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('不存在');
    expect(waits).toBe(DECON_MATERIAL_LOAD_RETRY_ATTEMPTS - 1);
  });

  it('中间态零章（pending）重试不收敛 → 耗尽诚实失败（CR-5：pending 仍走全窗口——重登记真在途）', async () => {
    const result = await loadExtractableMaterial('mat-000000000009', {
      getMaterialRow: () => mat('pending', 0),
      waitMs: async () => {},
      attempts: 3,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('仍为空');
  });

  it('CR-5：durable failed 零章且行快照连续 3 次相同 → 提前诚实失败（不等全窗口）', async () => {
    let probes = 0;
    let waits = 0;
    const result = await loadExtractableMaterial('mat-000000000009', {
      getMaterialRow: () => {
        probes += 1;
        return mat('failed', 0); // contentHash/章数/状态 恒同
      },
      waitMs: async () => {
        waits += 1;
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('摄取已失败且无变化');
      expect(result.message).toContain('请先重摄取');
    }
    expect(probes).toBe(DECON_MATERIAL_FAILED_STREAK);
    expect(waits).toBe(DECON_MATERIAL_FAILED_STREAK - 1); // 末次探针命中快败不再等
  });

  it('CR-5：failed 但行快照在变（重登记真在途）→ 快败不触发走全窗口', async () => {
    let probes = 0;
    const result = await loadExtractableMaterial('mat-000000000009', {
      getMaterialRow: () => {
        probes += 1;
        // 每次探针指纹不同——streak 永远重置（摄取失败行正在被重写）
        return { ...mat('failed', 0), contentHash: `sha256:${'d'.repeat(63)}${probes}` };
      },
      waitMs: async () => {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('仍为空');
    expect(probes).toBe(DECON_MATERIAL_LOAD_RETRY_ATTEMPTS + 1); // 全窗口 + 终读
  });

  it('真零章（ready 且零章）→ 立即诚实失败零重试（终局需人工校对/重摄取，非竞态）', async () => {
    let waits = 0;
    const result = await loadExtractableMaterial('mat-000000000009', {
      getMaterialRow: () => mat('ready', 0),
      waitMs: async () => {
        waits += 1;
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('请先重摄取');
    expect(waits).toBe(0);
  });

  it('low-confidence 零章同终局处理（立即失败）', async () => {
    const result = await loadExtractableMaterial('mat-000000000009', {
      getMaterialRow: () => mat('low-confidence', 0),
      waitMs: async () => {},
    });
    expect(result.ok).toBe(false);
  });

  it('CR-3：收敛恰落在末次探针与终读之间 → 终读复查章列表如实返回 ok（不假报「仍为空」）', async () => {
    let probes = 0;
    let waits = 0;
    const result = await loadExtractableMaterial('mat-000000000009', {
      getMaterialRow: () => {
        probes += 1;
        // 全窗口探针恒 pending 零章；终读（第 attempts+1 次）恰逢相 B 回填恢复。
        return probes <= DECON_MATERIAL_LOAD_RETRY_ATTEMPTS ? mat('pending', 0) : mat('ready', 98);
      },
      waitMs: async () => {
        waits += 1;
      },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.material.chapters.length).toBe(98);
    expect(probes).toBe(DECON_MATERIAL_LOAD_RETRY_ATTEMPTS + 1);
    expect(waits).toBe(DECON_MATERIAL_LOAD_RETRY_ATTEMPTS - 1);
  });
});

// ── C3：runDeconLlmCall（截断升帽重试脚手架——db 面：writeDeconCost 落行）──

const NOW_ISO = '2026-09-12T08:00:00.000Z';

function seedJob(jobId: string, budgetTotal: number | null): DeconJob {
  const job: DeconJob = {
    jobId,
    materialRef: 'global:mat-000000000009',
    tier: 'coarse',
    dimensions: [],
    status: 'running',
    budget: { totalTokens: budgetTotal, perPass: {} },
    cost: { totalTokens: 0, calls: 0, byPass: {}, estimated: true },
    materialContentHash: `sha256:${'e'.repeat(64)}`,
    derivedHash: `sha256:${'f'.repeat(64)}`,
    error: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
  upsertDeconJob(job);
  return job;
}

const CALL_BASE = {
  jobId: 'decon-00000000000a',
  pass: 'p3a',
  unit: '0',
  slot: 'extraction' as const,
  system: 'SYS',
  user: 'USER',
  maxTokens: 1_000,
  label: '测试调用',
  nowIso: () => NOW_ISO,
};

maybe('runDeconLlmCall（C3 截断升帽重试脚手架）', () => {
  it('正常路径：单次调用 ok——usage 真值记账落 job 行（CR-13）', async () => {
    const job = seedJob(CALL_BASE.jobId, null);
    const gen: DeconGenerateText = async () => ({
      text: '正文',
      finishReason: 'stop',
      usage: { totalTokens: 123 },
    });
    const call = await runDeconLlmCall({
      ...CALL_BASE,
      budget: job.budget,
      cost: job.cost,
      job,
      generate: gen,
    });
    expect(call.ok).toBe(true);
    if (!call.ok) return;
    expect(call.text).toBe('正文');
    expect(call.cost.calls).toBe(1);
    const row = getDeconJob(CALL_BASE.jobId);
    expect(row?.cost.totalTokens).toBe(123);
    // estimated 是 sticky OR（CR-13）——seed 的空 cost 已 true，单笔真值不回翻；只断言记账数值面。
    expect(row?.cost.byPass['p3a']).toEqual({ tokens: 123, calls: 1 });
  });

  it('截断→升帽重试→过：二次调用帽 ×2、notify note 相位可见、actual 各记各的（两次落行）', async () => {
    const job = seedJob(CALL_BASE.jobId, null);
    const caps: number[] = [];
    const notes: DeconProgressEvent[] = [];
    const gen: DeconGenerateText = async (input) => {
      caps.push(input.maxTokens ?? -1);
      return caps.length === 1
        ? { text: '半程', finishReason: 'length', usage: { totalTokens: 500 } }
        : { text: '完整输出', finishReason: 'stop', usage: { totalTokens: 900 } };
    };
    const call = await runDeconLlmCall({
      ...CALL_BASE,
      budget: job.budget,
      cost: job.cost,
      job,
      generate: gen,
      notify: (e) => notes.push(e),
    });
    expect(call.ok).toBe(true);
    expect(caps).toEqual([1_000, 1_000 * DECON_LLM_RETRY_ESCALATE]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.note).toContain('升帽重试 1/1');
    expect(notes[0]?.pass).toBe('p3a');
    const row = getDeconJob(CALL_BASE.jobId);
    expect(row?.cost.calls).toBe(2); // 重试不绕记账——两笔 actual 各记各的
    expect(row?.cost.totalTokens).toBe(1_400);
  });

  it('截断→升帽重试→仍截断：kind=length 交调用方裁决（helper 不落状态）、两笔已记账', async () => {
    const job = seedJob(CALL_BASE.jobId, null);
    const gen: DeconGenerateText = async () => ({ text: '半程', finishReason: 'length' });
    const call = await runDeconLlmCall({
      ...CALL_BASE,
      budget: job.budget,
      cost: job.cost,
      job,
      generate: gen,
    });
    expect(call.ok).toBe(false);
    if (call.ok) return;
    expect(call.kind).toBe('length');
    expect(call.note).toContain('已升帽重试一次仍截断');
    expect(getDeconJob(CALL_BASE.jobId)?.status).toBe('running'); // 状态落库归调用方语义
    expect(getDeconJob(CALL_BASE.jobId)?.cost.calls).toBe(2);
  });

  it('预算门（首尝试）：超限即 capped 不烧 token——generate 零调用', async () => {
    const job = seedJob(CALL_BASE.jobId, 1); // 极小预算
    let calls = 0;
    const gen: DeconGenerateText = async () => {
      calls += 1;
      return { text: 'x' };
    };
    const call = await runDeconLlmCall({
      ...CALL_BASE,
      budget: job.budget,
      cost: job.cost,
      job,
      generate: gen,
    });
    expect(call.ok).toBe(false);
    if (call.ok) return;
    expect(call.kind).toBe('budget-capped');
    expect(call.note).toContain('预算超限');
    expect(calls).toBe(0);
  });

  it('预算门（重试 est 同样过门）：首尝试放行、升帽 est 超限 → capped 且首笔已记账', async () => {
    const job = seedJob(CALL_BASE.jobId, null);
    // 预算取「首帽 est 恰过、升帽 est 超限」的窄带（est = 输入折算 + 帽）。
    const inputTokens = estimateDeconCallTokens('SYS', 'USER', 0);
    const budget = { totalTokens: inputTokens + 1_500, perPass: {} };
    let calls = 0;
    const gen: DeconGenerateText = async () => {
      calls += 1;
      return { text: '半程', finishReason: 'length', usage: { totalTokens: 100 } };
    };
    const call = await runDeconLlmCall({
      ...CALL_BASE,
      budget,
      cost: job.cost,
      job,
      generate: gen,
    });
    expect(call.ok).toBe(false);
    if (call.ok) return;
    expect(call.kind).toBe('budget-capped');
    expect(call.note).toContain('升帽重试预算超限');
    expect(calls).toBe(1);
    expect(getDeconJob(CALL_BASE.jobId)?.cost.calls).toBe(1); // 首笔已记——重试被门拦下零新烧
  });

  it('generate 抛错 → kind=error（note 含原因，未记账未重试）', async () => {
    const job = seedJob(CALL_BASE.jobId, null);
    const gen: DeconGenerateText = async () => {
      throw new Error('网络炸了');
    };
    const call = await runDeconLlmCall({
      ...CALL_BASE,
      budget: job.budget,
      cost: job.cost,
      job,
      generate: gen,
    });
    expect(call.ok).toBe(false);
    if (call.ok) return;
    expect(call.kind).toBe('error');
    expect(call.note).toContain('网络炸了');
  });

  it('推理模型思考块耗尽输出预算抛错（cut at its length）→ 视同 length 记账并升帽 ×2 重试通过（#S4-25）', async () => {
    const job = seedJob(CALL_BASE.jobId, null);
    const caps: number[] = [];
    const notes: DeconProgressEvent[] = [];
    const gen: DeconGenerateText = async (input) => {
      caps.push(input.maxTokens ?? -1);
      if (caps.length === 1) {
        throw new Error(
          'pi one-shot: unanswered: model_error: DeepSeek: an empty reply (the model answered nothing; try again) — cut at its length, the whole output spent on reasoning',
        );
      }
      return { text: '{"ok":true}', finishReason: 'stop', usage: { totalTokens: 1_800 } };
    };
    const call = await runDeconLlmCall({
      ...CALL_BASE,
      budget: job.budget,
      cost: job.cost,
      job,
      generate: gen,
      notify: (e) => notes.push(e),
    });
    expect(call.ok).toBe(true);
    if (!call.ok) return;
    expect(call.text).toBe('{"ok":true}');
    expect(caps).toEqual([1_000, 1_000 * DECON_LLM_RETRY_ESCALATE]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.note).toContain('升帽重试 1/1');
    const row = getDeconJob(CALL_BASE.jobId);
    expect(row?.cost.calls).toBe(2);
    expect(row?.cost.totalTokens).toBeGreaterThan(1_800);
  });

  it('推理模型连续两次思考块耗尽输出预算 → 返回 kind=length（可续跑 capped 而非硬 failed，#S4-25）', async () => {
    const job = seedJob(CALL_BASE.jobId, null);
    const gen: DeconGenerateText = async () => {
      throw new Error(
        'pi one-shot: unanswered: model_error: DeepSeek: an empty reply — cut at its length, the whole output spent on reasoning',
      );
    };
    const call = await runDeconLlmCall({
      ...CALL_BASE,
      budget: job.budget,
      cost: job.cost,
      job,
      generate: gen,
    });
    expect(call.ok).toBe(false);
    if (call.ok) return;
    expect(call.kind).toBe('length');
    expect(getDeconJob(CALL_BASE.jobId)?.cost.calls).toBe(2);
  });

  it('空回复 → kind=empty（调用方按本 pass 语义处置——p6 走候选丢弃）', async () => {
    const job = seedJob(CALL_BASE.jobId, null);
    const gen: DeconGenerateText = async () => ({ text: '   ' });
    const call = await runDeconLlmCall({
      ...CALL_BASE,
      budget: job.budget,
      cost: job.cost,
      job,
      generate: gen,
    });
    expect(call.ok).toBe(false);
    if (call.ok) return;
    expect(call.kind).toBe('empty');
    expect(call.note).toContain('空回复');
  });

  it('job 行已删（在途 delete 竞态）→ writeDeconCost 抛 DeconJobGoneError 沿调用链上抛', async () => {
    const job = seedJob(CALL_BASE.jobId, null);
    getDb().prepare('DELETE FROM closure_decon_job WHERE job_id=?').run(CALL_BASE.jobId);
    const gen: DeconGenerateText = async () => ({ text: 'x', usage: { totalTokens: 5 } });
    await expect(
      runDeconLlmCall({ ...CALL_BASE, budget: job.budget, cost: job.cost, job, generate: gen }),
    ).rejects.toThrow('已删除');
  });

  it('skipDeconUnitWithError 与 pauseDeconJobOnAvalanche 落库隔离状态且不丢失断点', () => {
    const job = seedJob('decon-bbbbbbbb0001', null);
    skipDeconUnitWithError(
      job.jobId,
      'p1b',
      '2',
      'content_filter',
      DECON_CONTENT_FILTER_SAFE_NOTE,
      '2026-09-12T00:01:00.000Z',
    );
    const state = getDeconPassState(job.jobId, 'p1b', '2');
    expect(state?.status).toBe('skipped_error');
    expect(state?.errorKind).toBe('content_filter');
    expect(state?.errorNote).toBe(DECON_CONTENT_FILTER_SAFE_NOTE);
    expect(getDeconJob(job.jobId)?.status).toBe('running');

    expect(
      pauseDeconJobOnAvalanche(job.jobId, '连续 5 个单元异常跳过', '2026-09-12T00:02:00.000Z'),
    ).toBe(true);
    const paused = getDeconJob(job.jobId);
    expect(paused?.status).toBe('paused');
    expect(paused?.error).toContain('连续 5 个单元异常跳过');
  });
});

describe('deconErrorClassifier（五类错误分类、退避与防雪崩熔断）', () => {
  it('准确细分 5 类单章错误且 content_filter 绝不落原始敏感正文', () => {
    const sensitive = '原始敏感段落文本-SECRET_STORY_BODY';
    const cf = classifyDeconUnitError(new Error(`content_filter blocked: ${sensitive}`), {
      finishReason: 'content_filter',
    });
    expect(cf.kind).toBe('content_filter');
    expect(cf.retryable).toBe(false);
    expect(cf.abortJob).toBe(false);
    expect(cf.sanitizedNote).toBe(DECON_CONTENT_FILTER_SAFE_NOTE);
    expect(cf.sanitizedNote).not.toContain(sensitive);

    const rl = classifyDeconUnitError(
      Object.assign(new Error('429 Too Many Requests'), { status: 429 }),
    );
    expect(rl.kind).toBe('rate_limit');
    expect(rl.maxRetries).toBe(3);
    expect(rl.triggerAimdBackoff).toBe(true);

    const net = classifyDeconUnitError(
      Object.assign(new Error('503 service unavailable'), { status: 503 }),
    );
    expect(net.kind).toBe('network_transient');
    expect(net.maxRetries).toBe(3);

    const parse = classifyDeconUnitError(new SyntaxError('Unexpected token } in JSON'));
    expect(parse.kind).toBe('parse_or_schema');
    expect(parse.maxRetries).toBe(1);

    const fatal = classifyDeconUnitError(
      Object.assign(new Error('401 invalid api key sk-1234567890abcd'), { status: 401 }),
    );
    expect(fatal.kind).toBe('fatal_config');
    expect(fatal.abortJob).toBe(true);
    expect(fatal.sanitizedNote).not.toContain('sk-1234567890abcd');
  });

  it('退避时延符合 2s/6s/18s（网络）与 5s/15s/45s（429）且审核/致命为 0', () => {
    expect([0, 1, 2].map((i) => computeDeconBackoffMs('network_transient', i, () => 0))).toEqual([
      2_000, 6_000, 18_000,
    ]);
    expect([0, 1, 2].map((i) => computeDeconBackoffMs('rate_limit', i, () => 0))).toEqual([
      5_000, 15_000, 45_000,
    ]);
    expect(computeDeconBackoffMs('content_filter', 0)).toBe(0);
    expect(computeDeconBackoffMs('fatal_config', 0)).toBe(0);
    expect(computeDeconBackoffMs('parse_or_schema', 0)).toBe(500);
    expect(computeDeconBackoffMs('parse_or_schema', 1)).toBe(0);
  });

  it('防雪崩熔断：非 content_filter 连续 5 错触发暂停，content_filter 不计连错，>20% 且 >=10 触发暂停', () => {
    const breaker = createDeconAvalancheBreaker();
    for (let i = 0; i < 4; i += 1) {
      expect(breaker.recordSkippedError('network_transient').tripped).toBe(false);
    }
    expect(breaker.recordSkippedError('content_filter').tripped).toBe(false);
    const fifth = breaker.recordSkippedError('rate_limit');
    expect(fifth.tripped).toBe(true);
    expect(fifth.consecutiveNonFilterErrors).toBe(5);

    const ratioBreaker = createDeconAvalancheBreaker();
    for (let i = 0; i < 10; i += 1) {
      ratioBreaker.recordSuccess();
      ratioBreaker.recordSuccess();
      const snap = ratioBreaker.recordSkippedError('content_filter');
      if (i < 9) expect(snap.tripped).toBe(false);
      else expect(snap.tripped).toBe(true);
    }
  });
});

describe('deconConcurrencyPool（并发裁决、预留预算门、首包串行与顺序提交不变量）', () => {
  it('resolveEffectiveDeconConcurrency：云端默认 3，ACP/CLI/本地回环/预算不足强制降 1', () => {
    expect(
      resolveEffectiveDeconConcurrency({
        slot: 'extraction',
        isAcp: false,
        protocol: 'openai-compatible',
      }),
    ).toBe(3);
    expect(
      resolveEffectiveDeconConcurrency({
        requested: 5,
        slot: 'extraction',
        isAcp: false,
        protocol: 'openai-compatible',
        providerUrl: 'https://api.example.com/v1',
      }),
    ).toBe(5);
    expect(
      resolveEffectiveDeconConcurrency({ requested: 5, slot: 'extraction', isAcp: true }),
    ).toBe(1);
    expect(
      resolveEffectiveDeconConcurrency({
        requested: 4,
        slot: 'extraction',
        isAcp: false,
        protocol: 'codex-cli',
      }),
    ).toBe(1);
    expect(
      resolveEffectiveDeconConcurrency({
        requested: 4,
        slot: 'extraction',
        isAcp: false,
        providerUrl: 'http://127.0.0.1:11434/v1',
      }),
    ).toBe(1);
    expect(
      resolveEffectiveDeconConcurrency({
        requested: 4,
        slot: 'extraction',
        isAcp: false,
        remainingBudgetTokens: 1_500,
        estUnitTokens: 1_000,
      }),
    ).toBe(1);
  });

  it('DeconBudgetReservationGate 预扣防止并发击穿 totalTokens 上限，结算释放配额', () => {
    const gate = new DeconBudgetReservationGate(
      { totalTokens: 2_500, perPass: { p1b: 2_200 } },
      { totalTokens: 0, calls: 0, byPass: {}, estimated: false },
    );
    const r1 = gate.tryReserve('p1b', 1_000);
    const r2 = gate.tryReserve('p1b', 1_000);
    const r3 = gate.tryReserve('p1b', 1_000);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(false);
    if (r1.ok) {
      gate.settle(r1.token, {
        totalTokens: 600,
        calls: 1,
        byPass: { p1b: { tokens: 600, calls: 1 } },
        estimated: false,
      });
    }
    const r4 = gate.tryReserve('p1b', 500);
    expect(r4.ok).toBe(true);
    if (r2.ok) gate.release(r2.token);
    if (r4.ok) gate.release(r4.token);
    expect(gate.getSnapshot().reservedTotalTokens).toBe(0);
  });

  it('runWindowedDeconUnits：首包串行 + 乱序返回仍严格按 nextCommitIdx 顺序提交 + 429 AIMD 降速', async () => {
    const events: string[] = [];
    const committed: number[] = [];
    const delays = [30, 50, 10, 40, 5];

    const outcome = await runWindowedDeconUnits({
      items: [0, 1, 2, 3, 4],
      initialConcurrency: 3,
      serialRootAdmission: true,
      executeUnit: async (item, idx, ctx) => {
        events.push(`start:${idx}`);
        await new Promise((r) => setTimeout(r, delays[idx]));
        if (idx === 2) ctx.notifyRateLimit();
        events.push(`done:${idx}`);
        return item * 10;
      },
      commitInOrder: (_item, result, idx) => {
        events.push(`commit:${idx}`);
        committed.push(result);
      },
    });

    expect(outcome.fatalError).toBeUndefined();
    expect(outcome.completedCount).toBe(5);
    expect(outcome.finalConcurrency).toBe(2);
    expect(committed).toEqual([0, 10, 20, 30, 40]);
    expect(events.indexOf('commit:0')).toBeLessThan(events.indexOf('start:1'));
  });

  it('runWindowedDeconUnits：外部 AbortSignal 在等待期触发时立即唤醒退出', async () => {
    const ac = new AbortController();
    const outcome = await runWindowedDeconUnits({
      items: [0, 1],
      initialConcurrency: 2,
      serialRootAdmission: false,
      signal: ac.signal,
      executeUnit: async (_item, idx, ctx) => {
        if (idx === 0) setTimeout(() => ac.abort(), 15);
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) return resolve();
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return idx;
      },
      commitInOrder: () => undefined,
    });
    expect(outcome.aborted).toBe(true);
    expect(outcome.completedCount).toBe(0);
  });
});

describe('审查回归：并发单源记账 + content_filter/length/fatal cause 保留', () => {
  it('applyDeconCostUpdate：nativeCost 并发单调合并不叠算且完整保留 nativeAccounting；callCostDelta 线性累加', () => {
    const acc1 = {
      complete: true as const,
      knownSettledTokens: 1200,
      heldTokens: 0,
      hasUnknown: false,
      hasViolation: false,
      nativeOperations: [{ sessionId: 's1', originalRequestId: 'r1' }],
    };
    const acc2 = {
      complete: true as const,
      knownSettledTokens: 2500,
      heldTokens: 0,
      hasUnknown: false,
      hasViolation: false,
      nativeOperations: [{ sessionId: 's1', originalRequestId: 'r1' }],
    };
    const initial = { totalTokens: 0, calls: 0, byPass: {}, estimated: true };
    const after1 = applyDeconCostUpdate(initial, 'p1b', {
      nativeCost: {
        totalTokens: 1200,
        calls: 1,
        byPass: { p1b: { tokens: 1200, calls: 1 } },
        estimated: false,
        nativeAccounting: acc1,
      },
    });
    const after2 = applyDeconCostUpdate(after1, 'p1b', {
      nativeCost: {
        totalTokens: 2500,
        calls: 2,
        byPass: { p1b: { tokens: 2500, calls: 2 } },
        estimated: false,
        nativeAccounting: acc2,
      },
    });
    expect(after2.totalTokens).toBe(2500);
    expect(after2.calls).toBe(2);
    expect(after2.nativeAccounting).toEqual(acc2);
    // 较旧的并发回报乱序到达时，绝不倒退 totalTokens 也绝不丢 nativeAccounting
    const afterStale = applyDeconCostUpdate(after2, 'p1b', {
      nativeCost: {
        totalTokens: 1200,
        calls: 1,
        byPass: { p1b: { tokens: 1200, calls: 1 } },
        estimated: false,
        nativeAccounting: acc1,
      },
    });
    expect(afterStale.totalTokens).toBe(2500);
    expect(afterStale.nativeAccounting).toEqual(acc2);

    const delta1 = applyDeconCostUpdate(initial, 'p1b', {
      callCostDelta: { tokens: 300, calls: 1, estimated: false },
    });
    const delta2 = applyDeconCostUpdate(delta1, 'p1b', {
      callCostDelta: { tokens: 450, calls: 1, estimated: true },
    });
    expect(delta2.totalTokens).toBe(750);
    expect(delta2.calls).toBe(2);
    expect(delta2.estimated).toBe(true);
  });

  maybe(
    'runDeconLlmCall：deferCostWrite / content_filter+空文本 / cause 透传与 length 分类',
    () => {
      it('deferCostWrite=true 不直接改 SQLite，且 content_filter+空文本返回 content-filter 而非 empty', async () => {
        const job = seedJob('decon-cccccccc0001', null);
        const cf = await runDeconLlmCall({
          ...CALL_BASE,
          jobId: job.jobId,
          budget: job.budget,
          cost: job.cost,
          job,
          deferCostWrite: true,
          generate: async () => ({
            text: '   ',
            finishReason: 'content_filter',
            usage: { totalTokens: 120 },
          }),
        });
        expect(cf.ok).toBe(false);
        if (cf.ok) return;
        expect(cf.kind).toBe('content-filter');
        expect(cf.finishReason).toBe('content_filter');
        expect(cf.callCostDelta).toEqual({ tokens: 120, calls: 1, estimated: false });
        expect(getDeconJob(job.jobId)?.cost.calls).toBe(0);
      });

      it('401/403/LocalOnlyModelBlockedError 透出 cause 且立即分类为 fatal_config（abortJob=true）；length 不误落 network_transient', async () => {
        const job = seedJob('decon-cccccccc0002', null);
        const authErr = Object.assign(new Error('Unauthorized'), { status: 401 });
        const r1 = await runDeconLlmCall({
          ...CALL_BASE,
          jobId: job.jobId,
          budget: job.budget,
          cost: job.cost,
          job,
          deferCostWrite: true,
          generate: async () => {
            throw authErr;
          },
        });
        expect(r1.ok).toBe(false);
        if (r1.ok) return;
        expect(r1.cause).toBe(authErr);
        expect(classifyDeconUnitError(r1.cause).kind).toBe('fatal_config');
        expect(classifyDeconUnitError(r1.cause).abortJob).toBe(true);

        const localErr = Object.assign(new Error('cloud model blocked'), {
          name: 'LocalOnlyModelBlockedError',
        });
        const r2 = await runDeconLlmCall({
          ...CALL_BASE,
          jobId: job.jobId,
          budget: job.budget,
          cost: job.cost,
          job,
          deferCostWrite: true,
          generate: async () => {
            throw localErr;
          },
        });
        expect(r2.ok).toBe(false);
        if (r2.ok) return;
        expect(classifyDeconUnitError(r2.cause).kind).toBe('fatal_config');
        expect(classifyDeconUnitError(r2.cause).abortJob).toBe(true);

        const lenClassified = classifyDeconUnitError(new Error('truncated'), {
          finishReason: 'length',
          kindHint: 'length',
        });
        expect(lenClassified.kind).toBe('parse_or_schema');
        expect(lenClassified.retryable).toBe(false);
        expect(lenClassified.maxRetries).toBe(0);

        for (const staleMsg of [
          'pi operation: decon-source-or-state-stale',
          'pi operation: decon-accounting-original-missing',
        ]) {
          const staleErr = classifyDeconUnitError(new Error(staleMsg));
          expect(staleErr.kind).toBe('fatal_config');
          expect(staleErr.abortJob).toBe(true);
        }
      });
    },
  );
});
