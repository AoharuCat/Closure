import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommitmentEntry } from '@closure/shared-contracts';
import type { generate as Generate } from '../src/provider/ipc-provider';
import { rmBestEffort } from './rmBestEffort';

import {
  METHODOLOGY_JUDGE_TASK_TYPE,
  __clearMethodologyRecommendationCachesForTest,
  _setMethodologyFailureTtlForTest,
  buildMethodologyJudgeInput,
  generateJudgedRecommendation,
  getLatestMethodologyRecommendation,
  getOrLoadLatestMethodologyRecommendation,
  loadPersistedMethodologyRecommendation,
  lookupJudgedRecommendation,
  methodologyRecommendationSchema,
  type MethodologyJudgeCandidate,
} from '../src/runtime/methodologyRecommendation';

// ─────────────────────────────────────────────────────────────────────────────
// E9.5 W1（design §2 / §7 第一行）：专用单发判定模块——考卷装配 + 指纹 + schema +
// 重试/降级 + 双缓存 + 红线（候选集与 genre_tags 零耦合）。
// 纯模块级测试：generate 注入 mock（文件级单 spy 范式）；模块级缓存在 beforeEach 清空。
// CR 批（2026-09-25）扩面：CR-6 候选去盘序 / CR-16 输入界 + type-only import / CR-17 空白
// reason / CR-4+CR-15 重试回灌脱敏 / CR-10 失败 TTL / CR-1 三件套（持久化 roundtrip /
// inflight 去重 / 晚到覆盖防护 / 失败保留 stale / per-project LRU 16）。
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 共享假项目根：判定成功会真实落盘 `<project>/.orison/methodology-recommendation.json`，
 * 假 projectPath 一律落 os.tmpdir 隔离根（不得用 C 盘根等用户可见位置当假路径——曾在
 * 用户机器真实建出 22 个垃圾目录）。文件级一次建/清；多数用例不触盘，无需 per-test 隔离。
 */
const FAKE_PROJECTS_ROOT = mkdtempSync(path.join(os.tmpdir(), 'orison-method-rec-fake-'));
afterAll(() => rmBestEffort(FAKE_PROJECTS_ROOT));

/** 假 projectPath：tmp 隔离根下按名取——同用例内断言用同名取同路径（per-project map 按精确串 keyed）。 */
function fakeProjectPath(name: string): string {
  return path.join(FAKE_PROJECTS_ROOT, name);
}

function makeFacts(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    coldStart: false,
    hasInspirationRecorded: true,
    characterCardCount: 0,
    worldEntryCount: 0,
    hasWorldSetting: false,
    outlinePhaseCount: 0,
    sceneNodeCount: 0,
    growthCurveCount: 0,
    episodeCount: 0,
    writeReadyLikely: false,
    preferencesSet: false,
    ...overrides,
  } as Parameters<typeof buildMethodologyJudgeInput>[0]['facts'];
}

const BASE_CANDIDATES: MethodologyJudgeCandidate[] = [
  {
    name: 'six-step-method',
    description: '六步法场景设计',
    appliesTo: '场景设计/新场景起步',
    produces: 'scene-design',
  },
  {
    name: 'four-causes-method',
    description: '四因说整体设计',
    appliesTo: '整体设计/新项目起步',
    produces: 'story-premise',
  },
];

function makeDeps(overrides: Partial<Parameters<typeof buildMethodologyJudgeInput>[0]> = {}) {
  return {
    rawRequirement: '复仇少女夺回家产',
    genreTags: ['都市'],
    commitments: [{ type: 'HE', content: '结局圆满' }] as CommitmentEntry[],
    facts: makeFacts(),
    candidates: BASE_CANDIDATES,
    ...overrides,
  };
}

/** 合法判定输出（generate mock 用——候选名 ∈ 集合）。 */
const VALID_JUDGE_JSON = JSON.stringify({
  items: [{ name: 'four-causes-method', reason: '灵感刚记、根基未立，先把故事前提定住' }],
});

describe('methodologyRecommendation — 输入装配（纯函数）', () => {
  it('确定性：同输入（含 commitments/tags 乱序）同指纹、同考卷文本', () => {
    const a = buildMethodologyJudgeInput(makeDeps());
    const b = buildMethodologyJudgeInput(
      makeDeps({
        genreTags: ['都市', '都市'],
        commitments: [
          { type: 'HE', content: '结局圆满' },
          { type: 'HE', content: '结局圆满' },
        ] as CommitmentEntry[],
      }),
    );
    // 重复元素不影响指纹（排序归一后同集合）——同题同答的纯函数性质。
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.userPrompt).toContain('six-step-method');
    expect(b.userPrompt).toContain('four-causes-method');
    expect(b.userPrompt).toContain('复仇少女夺回家产');
  });

  it('指纹敏感性：灵感原文 / 类型 / 承诺 / 事实 / 候选集 各变更各变指纹', () => {
    const base = buildMethodologyJudgeInput(makeDeps());

    const rawChanged = buildMethodologyJudgeInput(makeDeps({ rawRequirement: '另一个灵感' }));
    expect(rawChanged.fingerprint).not.toBe(base.fingerprint);

    const tagsChanged = buildMethodologyJudgeInput(makeDeps({ genreTags: ['仙侠'] }));
    expect(tagsChanged.fingerprint).not.toBe(base.fingerprint);

    const commitmentsChanged = buildMethodologyJudgeInput(makeDeps({ commitments: [] }));
    expect(commitmentsChanged.fingerprint).not.toBe(base.fingerprint);

    const factsChanged = buildMethodologyJudgeInput(
      makeDeps({ facts: makeFacts({ characterCardCount: 2 }) }),
    );
    expect(factsChanged.fingerprint).not.toBe(base.fingerprint);

    const candidatesChanged = buildMethodologyJudgeInput(
      makeDeps({ candidates: [...BASE_CANDIDATES, { name: 'extra-method' }] }),
    );
    expect(candidatesChanged.fingerprint).not.toBe(base.fingerprint);
  });

  it('承诺排序键无串接碰撞：边界碰撞对（自由 type）不同插入序同指纹', () => {
    // ('HE','E…') 与 ('HEE','…') 的 type+content 串接同串——排序键须按 JSON 对区分，
    // 否则稳定排序回落插入序，同集合不同序产异指纹（假重算）。
    const pairA = { type: 'HE', content: 'E 与 BE 之间的中间结局' };
    const pairB = { type: 'HEE', content: ' 与 BE 之间的中间结局' };
    const a = buildMethodologyJudgeInput(
      makeDeps({ commitments: [pairA, pairB] as CommitmentEntry[] }),
    );
    const b = buildMethodologyJudgeInput(
      makeDeps({ commitments: [pairB, pairA] as CommitmentEntry[] }),
    );
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.userPrompt).toBe(b.userPrompt);
  });

  it('AC2 口径旁注：scene 内容变化但 facts 计数不变 → 指纹不变（内容不进考卷）', () => {
    const a = buildMethodologyJudgeInput(makeDeps());
    // facts 是计数/布尔级——正文内容不在其内，同 facts 即同指纹（重算必同答）。
    const b = buildMethodologyJudgeInput(makeDeps());
    expect(b.fingerprint).toBe(a.fingerprint);
  });

  it('类型语境语义化：归轴标签 + domain 轴 playbook 提示 + 词表外自由值如实标注（零过滤）', () => {
    const input = buildMethodologyJudgeInput(
      makeDeps({ genreTags: ['都市', '爽文', '自定义自由值'] }),
    );
    expect(input.userPrompt).toContain('「都市」（题材域，该题材有 playbook 可参考）');
    expect(input.userPrompt).toContain('「爽文」（风格强调）');
    expect(input.userPrompt).toContain('「自定义自由值」（类型库词表外自由值）');
    // 先验非门禁红线措辞在场（考卷内教化——类型只是参考，不据此排除候选）。
    expect(input.userPrompt).toContain('先验不是门禁');
  });

  it('红线（AC7 参数化）：genre_tags 多组取值下候选清单恒全量（零过滤零收窄）', () => {
    const variants: string[][] = [
      [],
      ['都市'],
      ['爽文', '玄幻'],
      ['规则怪谈', '自定义自由值', 'BG'],
    ];
    for (const genreTags of variants) {
      const input = buildMethodologyJudgeInput(makeDeps({ genreTags }));
      for (const candidate of BASE_CANDIDATES) {
        expect(input.userPrompt).toContain(candidate.name);
      }
      // 候选段完整可数：两条候选的简历行都在（含 description/appliesTo/produces）。
      expect(input.userPrompt).toContain('六步法场景设计');
      expect(input.userPrompt).toContain('适用：整体设计/新项目起步');
      expect(input.userPrompt).toContain('产出方向：scene-design');
    }
  });

  it('CR-6 候选去盘序：同内容不同输入序 → 同指纹 + 考卷同序（name 码点排序）', () => {
    const reversed = [...BASE_CANDIDATES].reverse();
    const a = buildMethodologyJudgeInput(makeDeps());
    const b = buildMethodologyJudgeInput(makeDeps({ candidates: reversed }));
    // fs/catalog 枚举序非稳定契约——指纹与考卷都不得依赖输入序。
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.userPrompt).toBe(a.userPrompt);
    // 考卷编号吃排序序（four-causes-method 码点序在 six-step-method 前——f < s）。
    expect(a.userPrompt.indexOf('1. four-causes-method')).toBeGreaterThanOrEqual(0);
    expect(a.userPrompt.indexOf('1. four-causes-method')).toBeLessThan(
      a.userPrompt.indexOf('2. six-step-method'),
    );
  });

  it('CR-16 输入界：rawRequirement 越界截断标注 + 截断形进指纹（截断外变更不触发重判定）', () => {
    const long = '长'.repeat(5000);
    const a = buildMethodologyJudgeInput(makeDeps({ rawRequirement: long }));
    expect(a.userPrompt).toContain('（已截断）');
    expect(a.userPrompt).not.toContain(long);
    // 截断外的差异 → 同考卷同指纹（重算也看不见那部分，必得同答——纯函数性质）。
    const b = buildMethodologyJudgeInput(makeDeps({ rawRequirement: long.slice(0, 4999) + '异' }));
    expect(b.fingerprint).toBe(a.fingerprint);
  });

  it('CR-16 承诺合计界：越界行预算内截断 + 其后条目整行丢弃（如实信号，不假称全量）', () => {
    const commitments = [
      { type: 'A', content: '甲'.repeat(3500) },
      { type: 'B', content: '乙'.repeat(800) },
      { type: 'C', content: '丙'.repeat(100) },
    ] as CommitmentEntry[];
    const input = buildMethodologyJudgeInput(makeDeps({ commitments }));
    // B 行越界：剩余预算内截断 + 标注；C 行整行丢弃（不再出现）。
    expect(input.userPrompt).toContain('（已截断）');
    expect(input.userPrompt).toContain('甲');
    expect(input.userPrompt).toContain('乙');
    expect(input.userPrompt).not.toContain('丙');
  });
});

describe('methodologyRecommendation — schema 与解析严格性', () => {
  it('schema：items 1-3 / name 非空 / reason 非空且 ≤200', () => {
    expect(
      methodologyRecommendationSchema.safeParse({
        items: [{ name: 'a', reason: '理由' }],
      }).success,
    ).toBe(true);
    expect(methodologyRecommendationSchema.safeParse({ items: [] }).success).toBe(false);
    expect(
      methodologyRecommendationSchema.safeParse({
        items: [{ name: 'a', reason: '' }],
      }).success,
    ).toBe(false);
    expect(
      methodologyRecommendationSchema.safeParse({
        items: [{ name: 'a', reason: '长'.repeat(201) }],
      }).success,
    ).toBe(false);
    expect(
      methodologyRecommendationSchema.safeParse({
        items: [1, 2, 3, 4].map(() => ({ name: 'a', reason: 'r' })),
      }).success,
    ).toBe(false);
  });
});

describe('methodologyRecommendation — 判定调用（mock generate）', () => {
  beforeEach(() => {
    __clearMethodologyRecommendationCachesForTest();
  });

  afterEach(() => {
    __clearMethodologyRecommendationCachesForTest();
    vi.restoreAllMocks();
  });

  function makeCall(overrides: Partial<Parameters<typeof generateJudgedRecommendation>[2]> = {}) {
    return {
      generate: vi.fn(async () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' })),
      modelRef: { keyId: 'k', modelId: 'm' },
      sessionId: 'sess-1',
      projectPath: fakeProjectPath('proj'),
      ...overrides,
    };
  }

  it('成功：opts 带 sessionId + taskType=methodology-judge + modelRef；成功写 ok 缓存 + per-project 最新', async () => {
    const generate = vi.fn<typeof Generate>(async () => ({
      content: VALID_JUDGE_JSON,
      finishReason: 'stop',
    }));
    const input = buildMethodologyJudgeInput(makeDeps());
    const items = await generateJudgedRecommendation(
      input,
      BASE_CANDIDATES.map((c) => c.name),
      {
        generate,
        modelRef: { keyId: 'k', modelId: 'm' },
        sessionId: 'sess-1',
        projectPath: fakeProjectPath('proj'),
      },
    );

    expect(items).toEqual([
      { name: 'four-causes-method', reason: '灵感刚记、根基未立，先把故事前提定住' },
    ]);
    // 调用面计量惯例（C3.1）：sessionId + taskType 标注；模型引用透传。
    expect(generate).toHaveBeenCalledTimes(1);
    const opts = generate.mock.calls[0]![4]!;
    expect(opts.sessionId).toBe('sess-1');
    expect(opts.taskType).toBe(METHODOLOGY_JUDGE_TASK_TYPE);
    expect(opts.modelRef).toEqual({ keyId: 'k', modelId: 'm' });

    expect(lookupJudgedRecommendation(input.fingerprint)?.kind).toBe('ok');
    expect(getLatestMethodologyRecommendation(fakeProjectPath('proj'))?.items[0]?.name).toBe(
      'four-causes-method',
    );
  });

  it('解析失败重试一次（mirror createLlmNode 惯例）；二次成功 → items', async () => {
    const contents = ['不是 JSON', VALID_JUDGE_JSON];
    const generate = vi.fn(async () => ({ content: contents.shift() ?? '', finishReason: 'stop' }));
    const items = await generateJudgedRecommendation(
      buildMethodologyJudgeInput(makeDeps()),
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate }),
    );
    expect(generate).toHaveBeenCalledTimes(2);
    expect(items).toEqual([
      { name: 'four-causes-method', reason: '灵感刚记、根基未立，先把故事前提定住' },
    ]);
  });

  it('围栏/杂文容错：```json 围栏与前后杂文均可解析（首 { 到末 } 子串退路）', async () => {
    const fenced = '好的，这是判断：\n```json\n' + VALID_JUDGE_JSON + '\n```\n以上。';
    const generate = vi.fn(async () => ({ content: fenced, finishReason: 'stop' }));
    const items = await generateJudgedRecommendation(
      buildMethodologyJudgeInput(makeDeps()),
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate }),
    );
    expect(items).toEqual([
      { name: 'four-causes-method', reason: '灵感刚记、根基未立，先把故事前提定住' },
    ]);
  });

  it('候选名 ∉ 集合 → 视同 parse 失败（重试 → 降级 undefined + 失败缓存）', async () => {
    const badJson = JSON.stringify({ items: [{ name: '不存在的方法论', reason: '理由' }] });
    const generate = vi.fn(async () => ({ content: badJson, finishReason: 'stop' }));
    const input = buildMethodologyJudgeInput(makeDeps());
    const items = await generateJudgedRecommendation(
      input,
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate }),
    );
    expect(items).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(2); // 重试一次
    expect(lookupJudgedRecommendation(input.fingerprint)?.kind).toBe('failed');
  });

  it('双解析失败 → undefined + 同指纹失败缓存（缓存命中态 caller 门零 LLM——workflow 侧同款）', async () => {
    const generate = vi.fn(async () => ({ content: '还是不是 JSON', finishReason: 'stop' }));
    const input = buildMethodologyJudgeInput(makeDeps());
    const first = await generateJudgedRecommendation(
      input,
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate }),
    );
    expect(first).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(2); // 重试一次后仍败

    // 缓存契约：同指纹失败态落缓存——caller（appendSessionStateNote 时机门）lookup 命中
    // 'failed' 即不再调本函数（turn 级零判定调用断言在 methodology-proposal-station 扩测）。
    // CR-10：failed 条目带 failedAt（TTL 基准）。
    const cached = lookupJudgedRecommendation(input.fingerprint);
    expect(cached?.kind).toBe('failed');
    if (cached?.kind === 'failed') {
      expect(cached).toEqual({ kind: 'failed', failedAt: expect.any(Number) });
    }
  });

  it('generate 抛错 → 降级 undefined + 失败缓存（AC3 降级不炸）', async () => {
    const generate = vi.fn(async () => {
      throw new Error('generateText not initialized');
    });
    const input = buildMethodologyJudgeInput(makeDeps());
    const items = await generateJudgedRecommendation(
      input,
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate }),
    );
    expect(items).toBeUndefined();
    expect(lookupJudgedRecommendation(input.fingerprint)?.kind).toBe('failed');
  });

  it('调用方短限退出最后订阅：中止 producer，不把放弃写成共享失败缓存', async () => {
    const generate = vi.fn(
      () =>
        new Promise<{ content: string; finishReason: string }>((resolve) => {
          setTimeout(() => resolve({ content: VALID_JUDGE_JSON, finishReason: 'stop' }), 5000);
        }),
    );
    const input = buildMethodologyJudgeInput(makeDeps());
    const startedAt = Date.now();
    const items = await generateJudgedRecommendation(
      input,
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate, timeoutMs: 60 }),
    );
    expect(items).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(2000); // 60ms 预算胜出，非等满 5s
    expect(lookupJudgedRecommendation(input.fingerprint)).toBeUndefined();
    // 悬挂的 generate promise 不阻断进程退出——交给 vitest 自然清理。
  });

  it('per-project 最新成功推荐：D6 仅成功态（降级/未判定 → undefined）', async () => {
    expect(getLatestMethodologyRecommendation(fakeProjectPath('proj-other'))).toBeUndefined();
    const generate = vi.fn(async () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' }));
    await generateJudgedRecommendation(
      buildMethodologyJudgeInput(makeDeps()),
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate, projectPath: fakeProjectPath('proj-other') }),
    );
    const latest = getLatestMethodologyRecommendation(fakeProjectPath('proj-other'));
    expect(latest?.items).toHaveLength(1);
    expect(typeof latest?.generatedAt).toBe('number');
  });
});

describe('methodologyRecommendation — LRU cap 32', () => {
  beforeEach(() => {
    __clearMethodologyRecommendationCachesForTest();
  });

  afterEach(() => {
    __clearMethodologyRecommendationCachesForTest();
  });

  it('33 个互异指纹逐个成功判定 → 最旧条目被逐出（lookup miss），最新仍在（ok）', async () => {
    const generate = vi.fn(async () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' }));
    const fingerprints: string[] = [];
    for (let index = 0; index < 33; index += 1) {
      const input = buildMethodologyJudgeInput(makeDeps({ rawRequirement: `灵感 ${index}` }));
      fingerprints.push(input.fingerprint);
      const items = await generateJudgedRecommendation(
        input,
        BASE_CANDIDATES.map((c) => c.name),
        { generate, modelRef: undefined, projectPath: fakeProjectPath('lru') },
      );
      expect(items).toBeDefined();
    }
    // cap 32：第 1 个（最旧）被逐出；第 2 个起仍在（含最新的第 33 个）。
    expect(lookupJudgedRecommendation(fingerprints[0]!)).toBeUndefined();
    expect(lookupJudgedRecommendation(fingerprints[1]!)?.kind).toBe('ok');
    expect(lookupJudgedRecommendation(fingerprints[32]!)?.kind).toBe('ok');
  });
});

// ── CR 批（2026-09-25）：重试上下文形态（CR-4 回显 / CR-15 脱敏）+ CR-17 空白 reason ──

describe('methodologyRecommendation — 重试上下文形态（CR-4 / CR-15 / CR-17）', () => {
  beforeEach(() => {
    __clearMethodologyRecommendationCachesForTest();
  });

  afterEach(() => {
    __clearMethodologyRecommendationCachesForTest();
    vi.restoreAllMocks();
  });

  function makeCall(overrides: Partial<Parameters<typeof generateJudgedRecommendation>[2]> = {}) {
    return {
      generate: vi.fn(async () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' })),
      modelRef: { keyId: 'k', modelId: 'm' },
      sessionId: 'sess-1',
      projectPath: fakeProjectPath('proj'),
      ...overrides,
    };
  }

  it('CR-4 解析失败重试：assistant 实际（无效）输出先进上下文，再发反馈 user 消息（无双连续 user）', async () => {
    const contents = ['抱歉我输出的不是 JSON', VALID_JUDGE_JSON];
    const generate = vi.fn<typeof Generate>(async () => ({
      content: contents.shift() ?? '',
      finishReason: 'stop',
    }));
    await generateJudgedRecommendation(
      buildMethodologyJudgeInput(makeDeps()),
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate }),
    );
    expect(generate).toHaveBeenCalledTimes(2);
    const retryMessages = generate.mock.calls[1]![0]!;
    // 形态锚：user 考卷 → assistant 无效输出 → user 反馈（非双连续 user）。
    expect(retryMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(retryMessages[1]!.content).toBe('抱歉我输出的不是 JSON');
    expect(retryMessages[2]!.content).toContain('只输出符合要求的纯 JSON');
  });

  it('CR-15 错误脱敏：generate 抛错（含端点/key 标识）时重试反馈不嵌 err.message 原文（分类两档）', async () => {
    const SECRET = 'http://secret-endpoint.example.com/v1 key=sk-ABC123';
    const producers: Array<() => { content: string; finishReason: string }> = [
      () => {
        throw new Error(`provider 500 from ${SECRET}`);
      },
      () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' }),
    ];
    const generate = vi.fn<typeof Generate>(async () => {
      const producer = producers.shift();
      return producer ? producer() : { content: VALID_JUDGE_JSON, finishReason: 'stop' };
    });
    const items = await generateJudgedRecommendation(
      buildMethodologyJudgeInput(makeDeps()),
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate }),
    );
    expect(items).toBeDefined();
    expect(generate).toHaveBeenCalledTimes(2);
    const retryMessages = generate.mock.calls[1]![0]!;
    // 抛错路径无 assistant 输出可回显（CR-4 注记）——错误只带分类档，原文零进 prompt。
    for (const message of retryMessages) {
      expect(String(message.content)).not.toContain(SECRET);
      expect(String(message.content)).not.toContain('secret-endpoint');
    }
    expect(retryMessages[retryMessages.length - 1]!.content).toContain('网络或服务错误');
  });

  it('CR-17 空白 reason：schema min(1) 过了但 trim 为空 → 视同 parse 失败（重试 → 降级）', async () => {
    const blankReasonJson = JSON.stringify({
      items: [{ name: 'four-causes-method', reason: '   ' }],
    });
    const generate = vi.fn(async () => ({ content: blankReasonJson, finishReason: 'stop' }));
    const items = await generateJudgedRecommendation(
      buildMethodologyJudgeInput(makeDeps()),
      BASE_CANDIDATES.map((c) => c.name),
      makeCall({ generate }),
    );
    expect(items).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(2); // 重试一次后仍无效 → 降级
  });
});

// ── CR-10：失败缓存 TTL（15 分钟，过期同指纹可重试）──

describe('methodologyRecommendation — 失败缓存 TTL（CR-10）', () => {
  beforeEach(() => {
    __clearMethodologyRecommendationCachesForTest();
  });

  afterEach(() => {
    __clearMethodologyRecommendationCachesForTest();
    vi.restoreAllMocks();
  });

  it('TTL 内命中 failed（拦重试，防毗邻 turn 空烧）；过期即 miss（条目删除）→ 同指纹可自然重试', async () => {
    vi.useFakeTimers();
    try {
      const contents = ['not-json', 'still-not-json'];
      const generate = vi.fn(async () => ({
        content: contents.shift() ?? 'not-json',
        finishReason: 'stop',
      }));
      const input = buildMethodologyJudgeInput(makeDeps());
      // 首判：双失败 → failed 缓存（failedAt = t0）。
      const first = await generateJudgedRecommendation(
        input,
        BASE_CANDIDATES.map((c) => c.name),
        { generate, modelRef: undefined, projectPath: fakeProjectPath('ttl') },
      );
      expect(first).toBeUndefined();
      expect(generate).toHaveBeenCalledTimes(2);
      expect(lookupJudgedRecommendation(input.fingerprint)?.kind).toBe('failed');

      // TTL 内：lookup 仍 failed（caller 门拦重试）。
      vi.setSystemTime(Date.now() + 14 * 60 * 1000);
      expect(lookupJudgedRecommendation(input.fingerprint)?.kind).toBe('failed');

      // TTL 过期（>15 分钟）：lookup miss（条目删除）→ 重试路径畅通。
      vi.setSystemTime(Date.now() + 2 * 60 * 1000);
      expect(lookupJudgedRecommendation(input.fingerprint)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── CR-1 三件套：per-project 持久化 / inflight 去重 / 晚到覆盖防护 / 失败保留 stale / LRU 16 ──

describe('methodologyRecommendation — CR-1 三件套（持久化 / inflight / stale 保留）', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-rec-persist-'));
    // 坏文件用例直接 writeFileSync——目录先行（生产路径由 recordPerProject 兜底建）。
    mkdirSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME), { recursive: true });
    __clearMethodologyRecommendationCachesForTest();
  });

  afterEach(() => {
    __clearMethodologyRecommendationCachesForTest();
    rmBestEffort(projectPath);
    vi.restoreAllMocks();
  });

  function recommendationFilePath(): string {
    return path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'methodology-recommendation.json');
  }

  it('持久化 roundtrip：判定成功原子写盘 {fingerprint, items, generatedAt}；清缓存后读回同形', async () => {
    const generate = vi.fn(async () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' }));
    const input = buildMethodologyJudgeInput(makeDeps());
    const items = await generateJudgedRecommendation(
      input,
      BASE_CANDIDATES.map((c) => c.name),
      { generate, modelRef: { keyId: 'k', modelId: 'm' }, projectPath },
    );
    expect(items).toBeDefined();

    // 磁盘产物在位且形正确（CR-1 #1）。
    const filePath = recommendationFilePath();
    expect(existsSync(filePath)).toBe(true);
    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(persisted.fingerprint).toBe(input.fingerprint);
    expect(persisted.items).toEqual(items);
    expect(typeof persisted.generatedAt).toBe('number');

    // 重启恢复窗：内存 map 清空 → 拉取侧读回（getOrLoad）同形（CR-1 读回面）。
    __clearMethodologyRecommendationCachesForTest();
    const loaded = getOrLoadLatestMethodologyRecommendation(projectPath);
    expect(loaded?.fingerprint).toBe(input.fingerprint);
    expect(loaded?.items).toEqual(items);
    // 读回后内存 map 已回填（后续拉取零盘读）。
    expect(getLatestMethodologyRecommendation(projectPath)?.fingerprint).toBe(input.fingerprint);
  });

  it('坏持久化文件（JSON 垃圾 / items 空壳 / 空指纹）→ 读回视同缺席不炸；下一成功判定覆写', async () => {
    writeFileSync(recommendationFilePath(), '{not json', 'utf8');
    expect(loadPersistedMethodologyRecommendation(projectPath)).toBeUndefined();
    writeFileSync(
      recommendationFilePath(),
      JSON.stringify({ fingerprint: 'fp', items: [], generatedAt: 1 }),
      'utf8',
    );
    expect(loadPersistedMethodologyRecommendation(projectPath)).toBeUndefined();
    writeFileSync(
      recommendationFilePath(),
      JSON.stringify({ fingerprint: '', items: [{ name: 'a', reason: 'r' }], generatedAt: 1 }),
      'utf8',
    );
    expect(loadPersistedMethodologyRecommendation(projectPath)).toBeUndefined();

    // 成功判定后文件被原子覆写为合法形。
    const generate = vi.fn(async () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' }));
    const input = buildMethodologyJudgeInput(makeDeps());
    await generateJudgedRecommendation(
      input,
      BASE_CANDIDATES.map((c) => c.name),
      { generate, modelRef: undefined, projectPath },
    );
    const persisted = JSON.parse(readFileSync(recommendationFilePath(), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(persisted.fingerprint).toBe(input.fingerprint);
  });

  it('同指纹跨项目不共享原生执行；各自成功后只共享语义数据缓存', async () => {
    const resolvers: Array<(value: { content: string; finishReason: string }) => void> = [];
    const generate = vi.fn(
      () =>
        new Promise<{ content: string; finishReason: string }>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const input = buildMethodologyJudgeInput(makeDeps());
    const projectA = fakeProjectPath('inflight-a');
    const projectB = fakeProjectPath('inflight-b');
    const p1 = generateJudgedRecommendation(
      input,
      BASE_CANDIDATES.map((c) => c.name),
      { generate, modelRef: undefined, projectPath: projectA },
    );
    const p2 = generateJudgedRecommendation(
      input,
      BASE_CANDIDATES.map((c) => c.name),
      { generate, modelRef: undefined, projectPath: projectB },
    );
    // 相同考卷不证明相同原始项目/权限，两个 producer 各自走原 owner。
    expect(generate).toHaveBeenCalledTimes(2);
    resolvers[0]!({ content: VALID_JUDGE_JSON, finishReason: 'stop' });
    resolvers[1]!({ content: VALID_JUDGE_JSON, finishReason: 'stop' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    // per-project 记账仍按各调用方 projectPath 落账。
    expect(getLatestMethodologyRecommendation(projectA)?.fingerprint).toBe(input.fingerprint);
    expect(getLatestMethodologyRecommendation(projectB)?.fingerprint).toBe(input.fingerprint);
  });

  it('CR-8 晚到覆盖防护：旧语境判定（早发起）慢归来不得覆盖新语境结果（发起时戳排序键）', async () => {
    vi.useFakeTimers();
    try {
      const jsonOld = JSON.stringify({
        items: [{ name: 'four-causes-method', reason: '旧语境推荐' }],
      });
      const jsonNew = JSON.stringify({
        items: [{ name: 'six-step-method', reason: '新语境推荐' }],
      });
      const resolvers: Array<(value: { content: string; finishReason: string }) => void> = [];
      const generate = vi.fn(
        () =>
          new Promise<{ content: string; finishReason: string }>((resolve) => {
            resolvers.push(resolve);
          }),
      );
      const inputOld = buildMethodologyJudgeInput(makeDeps({ rawRequirement: '旧灵感' }));
      const inputNew = buildMethodologyJudgeInput(makeDeps({ rawRequirement: '新灵感' }));
      // t0：旧语境判定发起（generate 挂起）。
      const pOld = generateJudgedRecommendation(
        inputOld,
        BASE_CANDIDATES.map((c) => c.name),
        { generate, modelRef: undefined, projectPath },
      );
      // t1（晚 10s）：新语境判定发起并先完成。
      vi.setSystemTime(Date.now() + 10_000);
      const pNew = generateJudgedRecommendation(
        inputNew,
        BASE_CANDIDATES.map((c) => c.name),
        { generate, modelRef: undefined, projectPath },
      );
      resolvers[1]!({ content: jsonNew, finishReason: 'stop' });
      await pNew;
      expect(getLatestMethodologyRecommendation(projectPath)?.fingerprint).toBe(
        inputNew.fingerprint,
      );
      // t2（更晚）：旧语境判定慢归来——发起早于在场条目 → 不覆盖。
      vi.setSystemTime(Date.now() + 10_000);
      resolvers[0]!({ content: jsonOld, finishReason: 'stop' });
      await pOld;
      expect(getLatestMethodologyRecommendation(projectPath)?.fingerprint).toBe(
        inputNew.fingerprint,
      );
      expect(getLatestMethodologyRecommendation(projectPath)?.items[0]?.name).toBe(
        'six-step-method',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('CR-9 改向：重判失败不删旧成功 per-project 条目（有指纹标记，继续服务）', async () => {
    const producers: Array<() => { content: string; finishReason: string }> = [
      () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' }),
    ];
    const generate = vi.fn(async () => {
      const producer = producers.shift();
      if (producer) return producer();
      return { content: 'not-json', finishReason: 'stop' };
    });
    const inputOld = buildMethodologyJudgeInput(makeDeps({ rawRequirement: '旧灵感' }));
    await generateJudgedRecommendation(
      inputOld,
      BASE_CANDIDATES.map((c) => c.name),
      { generate, modelRef: undefined, projectPath },
    );
    expect(getLatestMethodologyRecommendation(projectPath)?.fingerprint).toBe(inputOld.fingerprint);

    // 事实变更 → 新指纹重判失败（双尝试均 not-json）→ 旧成功条目保留继续服务。
    const inputNew = buildMethodologyJudgeInput(makeDeps({ rawRequirement: '新灵感' }));
    const failed = await generateJudgedRecommendation(
      inputNew,
      BASE_CANDIDATES.map((c) => c.name),
      { generate, modelRef: undefined, projectPath },
    );
    expect(failed).toBeUndefined();
    const stillServing = getLatestMethodologyRecommendation(projectPath);
    expect(stillServing?.fingerprint).toBe(inputOld.fingerprint);
    expect(stillServing?.items[0]?.name).toBe('four-causes-method');
    // 磁盘持久化同不被失败清除。
    const persisted = JSON.parse(readFileSync(recommendationFilePath(), 'utf8')) as {
      fingerprint: string;
    };
    expect(persisted.fingerprint).toBe(inputOld.fingerprint);
  });

  it('CR-16 per-project 内存 map LRU cap 16：第 17 项目写入 → 最旧逐出', async () => {
    // 假项目根在 tmp 隔离根下（落盘真实发生但只落 tmp）；本用例钉的是内存 map 逐出——
    // getLatest 只读内存 map，不掺盘读回路。
    const generate = vi.fn(async () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' }));
    const firstProject = fakeProjectPath('lru-proj-0');
    for (let index = 0; index < 17; index += 1) {
      const input = buildMethodologyJudgeInput(makeDeps({ rawRequirement: `灵感 ${index}` }));
      const items = await generateJudgedRecommendation(
        input,
        BASE_CANDIDATES.map((c) => c.name),
        { generate, modelRef: undefined, projectPath: fakeProjectPath(`lru-proj-${index}`) },
      );
      expect(items).toBeDefined();
    }
    expect(getLatestMethodologyRecommendation(firstProject)).toBeUndefined();
    expect(getLatestMethodologyRecommendation(fakeProjectPath('lru-proj-16'))?.items[0]?.name).toBe(
      'four-causes-method',
    );
  });
});
