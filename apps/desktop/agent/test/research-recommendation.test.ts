import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { generate as Generate } from '../src/provider/ipc-provider';

import {
  RESEARCH_PRECHECK_TASK_TYPE,
  __clearResearchRecommendationCachesForTest,
  _setResearchFailureTtlForTest,
  _setKaoguCoverageTtlForTest,
  buildResearchJudgeInput,
  extractSubstantiveRecentUserMessages,
  fetchKaoguCoverageForExam,
  generateResearchRecommendation,
  invalidateKaoguCoverageCache,
  lookupResearchRecommendation,
  projectAssetCardSummaries,
  researchRecommendationSchema,
  type AssetCardSummary,
} from '../src/runtime/researchRecommendation';
import { registry } from '../src/tool/registry';
import { defineTool } from '../src/tool/define';

// ─────────────────────────────────────────────────────────────────────────────
// E9.6 W4（design D4.1）：真实性预检单发判定模块——考卷装配 + 指纹 + schema +
// 重试/降级 + 缓存/inflight + 考据覆盖对照检索（registry 直调五路降级）。
// 纯模块级测试：generate 注入 mock（文件级单 spy 范式）；模块级缓存 beforeEach 清空；
// registry query_craft 桩 beforeEach 注册 / afterEach 清空。
// ─────────────────────────────────────────────────────────────────────────────

const BASE_CARDS: AssetCardSummary[] = [
  { name: '林晚', summary: '急诊科住院医师', tier: 'core' },
  { name: '仁济医院', summary: '三甲综合医院' },
];
const BASE_TITLES = ['第一集 深夜急诊', '第二集 手术台上的抉择'];

function makeDeps(overrides: Partial<Parameters<typeof buildResearchJudgeInput>[0]> = {}) {
  return {
    rawRequirement: '都市文写急诊科女医生，急救流程和手术细节要经得起内行看',
    assetCardSummaries: BASE_CARDS,
    episodeTitles: BASE_TITLES,
    kaoguCoverage: '',
    ...overrides,
  };
}

/** 合法判定输出（generate mock 用）。 */
const VALID_JUDGE_JSON = JSON.stringify({
  suggestions: [
    {
      domain: '医学',
      point: '现代急诊抢救流程与手法',
      covered: false,
      reason: '主角是急诊医生，抢救场面是核心场面，外行笔法会被内行读者一眼看穿',
    },
  ],
});

describe('researchRecommendation — 考卷装配（纯函数）', () => {
  it('确定性：同输入同指纹、同考卷文本；考卷含灵感/设定卡/集纲标题/考据对照四段', () => {
    const a = buildResearchJudgeInput(makeDeps());
    const b = buildResearchJudgeInput(makeDeps());
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.userPrompt).toBe(a.userPrompt);
    expect(a.userPrompt).toContain('## 灵感原文');
    expect(a.userPrompt).toContain('都市文写急诊科女医生');
    expect(a.userPrompt).toContain('## 设定卡摘要');
    expect(a.userPrompt).toContain('林晚（核心卡：急诊科住院医师）');
    expect(a.userPrompt).toContain('仁济医院（三甲综合医院）');
    expect(a.userPrompt).toContain('## 大纲标题层');
    expect(a.userPrompt).toContain('第一集 深夜急诊');
    expect(a.userPrompt).toContain('## 已有考据条目');
    expect(a.userPrompt).toContain('· （暂无命中）');
    expect(a.userPrompt).toContain('只输出 JSON');
  });

  it('指纹敏感性：灵感 / 设定卡 / 集纲标题 / 考据对照 各变更各变指纹', () => {
    const base = buildResearchJudgeInput(makeDeps());

    const rawChanged = buildResearchJudgeInput(makeDeps({ rawRequirement: '换一个灵感' }));
    expect(rawChanged.fingerprint).not.toBe(base.fingerprint);

    const cardsChanged = buildResearchJudgeInput(
      makeDeps({ assetCardSummaries: [...BASE_CARDS, { name: '新卡' }] }),
    );
    expect(cardsChanged.fingerprint).not.toBe(base.fingerprint);

    const titlesChanged = buildResearchJudgeInput(
      makeDeps({ episodeTitles: [...BASE_TITLES, '第三集'] }),
    );
    expect(titlesChanged.fingerprint).not.toBe(base.fingerprint);

    const kaoguChanged = buildResearchJudgeInput(
      makeDeps({ kaoguCoverage: '· 急诊抢救流程考据（来源：…）' }),
    );
    expect(kaoguChanged.fingerprint).not.toBe(base.fingerprint);
    // 考据命中进考卷（对照段非「暂无命中」）。
    expect(kaoguChanged.userPrompt).toContain('急诊抢救流程考据');
  });

  it('截断外变更不触发重判定：灵感 4000 界外差异同指纹；卡 cap 20 界外差异同指纹', () => {
    const long = '长'.repeat(4500);
    const a = buildResearchJudgeInput(makeDeps({ rawRequirement: long }));
    expect(a.userPrompt).toContain('（已截断）');
    expect(a.userPrompt).not.toContain(long);
    // 界外差异 → 同考卷同指纹（重算也看不见那部分，必得同答——纯函数性质）。
    const b = buildResearchJudgeInput(makeDeps({ rawRequirement: long.slice(0, 4499) + '异' }));
    expect(b.fingerprint).toBe(a.fingerprint);

    const manyCards: AssetCardSummary[] = Array.from({ length: 25 }, (_, i) => ({
      name: `卡${i}`,
    }));
    const c = buildResearchJudgeInput(makeDeps({ assetCardSummaries: manyCards }));
    expect(c.userPrompt).toContain('还有更多未列出（已截断）');
    expect(c.userPrompt).not.toContain('卡24');
    const d = buildResearchJudgeInput(
      makeDeps({
        assetCardSummaries: manyCards.map((card, i) => (i === 24 ? { name: '界外改名' } : card)),
      }),
    );
    expect(d.fingerprint).toBe(c.fingerprint);
  });

  it('core 优先稳定分区：micro 在前 core 在后的输入序 → 考卷 core 先列（组内保持原序）', () => {
    const input = buildResearchJudgeInput(
      makeDeps({
        assetCardSummaries: [
          { name: '微卡一', tier: 'micro' },
          { name: '核心卡一', tier: 'core' },
          { name: '微卡二', tier: 'micro' },
        ],
      }),
    );
    expect(input.userPrompt.indexOf('核心卡一')).toBeLessThan(input.userPrompt.indexOf('微卡一'));
    expect(input.userPrompt.indexOf('微卡一')).toBeLessThan(input.userPrompt.indexOf('微卡二'));
  });

  it('集纲标题 cap 30 + 去重：第 31 条不进考卷；重复标题保首现', () => {
    const titles = Array.from({ length: 32 }, (_, i) => `第${i}集`);
    const input = buildResearchJudgeInput(makeDeps({ episodeTitles: [...titles, '第0集'] }));
    expect(input.userPrompt).toContain('还有更多未列出（已截断）');
    expect(input.userPrompt).not.toContain('第31集');
    expect(input.userPrompt).toContain('第0集');
    // 去重保首现（重复元素零信息量不进指纹）。
    const deduped = buildResearchJudgeInput(makeDeps({ episodeTitles: ['第0集', '第0集'] }));
    const single = buildResearchJudgeInput(makeDeps({ episodeTitles: ['第0集'] }));
    expect(deduped.fingerprint).toBe(single.fingerprint);
  });

  it('无灵感但有设定卡 → 考卷可装配（灵感段「未记录」）——材料任一非空即成卷', () => {
    const input = buildResearchJudgeInput(makeDeps({ rawRequirement: undefined }));
    expect(input.userPrompt).toContain('（未记录）');
    expect(input.userPrompt).toContain('林晚');
  });

  // ── 09-25 CR 批 CR-8：灵感截断 marker 独立行尾注（干净 slice 进考卷/指纹/检索键三处统一）──

  it('CR-8：灵感截断形干净无 marker；marker 作独立行尾注紧随灵感段（不内联混入正文）', () => {
    const long = '灵感'.repeat(2200); // 4400 字符 > 4000
    const input = buildResearchJudgeInput(makeDeps({ rawRequirement: long }));
    // 干净 slice：截断形 = 前 4000 字符原样（无 marker 后缀）。
    const section = input.userPrompt.split('## 灵感原文')[1] ?? '';
    expect(section).toContain(long.slice(0, 4000));
    expect(section).not.toContain(`${long.slice(0, 4000)}（已截断）`);
    // marker 独立行在场（考卷如实标注截断）。
    expect(section.split('\n')).toContain('（已截断）');
  });

  it('Wave 6B：recentUserMessages 进考卷与指纹，且 extractSubstantiveRecentUserMessages 滤除寒暄短句与刷新命令', () => {
    const extracted = extractSubstantiveRecentUserMessages([
      { role: 'user', content: '写点什么' },
      { role: 'user', kind: 'session_state_note', content: '系统注记不应进入用户原话' },
      { role: 'user', content: '刷新查证推荐' },
      { role: 'user', content: '我想在原创奇幻世界观里融入钢铁雄心4烈焰升腾 Mod 的阵营设定' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '再聊两句' },
    ]);
    expect(extracted).toEqual(['我想在原创奇幻世界观里融入钢铁雄心4烈焰升腾 Mod 的阵营设定']);

    const withoutRecent = buildResearchJudgeInput(makeDeps({ rawRequirement: undefined }));
    const withRecent = buildResearchJudgeInput(
      makeDeps({ rawRequirement: undefined, recentUserMessages: extracted }),
    );
    expect(withRecent.userPrompt).toContain('## 近期用户对话');
    expect(withRecent.userPrompt).toContain('钢铁雄心4烈焰升腾 Mod');
    expect(withRecent.fingerprint).not.toBe(withoutRecent.fingerprint);
  });

  // ── 09-25 CR 批 CR-11：设定卡 summary slice ~200（考卷显示与指纹同截断形）──

  it('CR-11：summary 超 200 字截断进考卷（显示与指纹同形）；界外差异同指纹', () => {
    const longSummary = '细'.repeat(300);
    const input = buildResearchJudgeInput(
      makeDeps({ assetCardSummaries: [{ name: '长卡', summary: longSummary }] }),
    );
    expect(input.userPrompt).toContain(longSummary.slice(0, 200));
    expect(input.userPrompt).not.toContain(longSummary.slice(0, 201));
    // 指纹 = 可见考卷输入的纯函数：界外（200 后）变更不触发重判定。
    const changed = buildResearchJudgeInput(
      makeDeps({
        assetCardSummaries: [{ name: '长卡', summary: longSummary.slice(0, 299) + '异' }],
      }),
    );
    expect(changed.fingerprint).toBe(input.fingerprint);
  });

  // ── 09-25 CR 批 CR-15：coverage 归一（trim）进指纹——纯空白与空串同指纹同考卷 ──

  it('CR-15：whitespace-only coverage 与空 coverage 同指纹同考卷（渲染归一规则对齐）', () => {
    const empty = buildResearchJudgeInput(makeDeps({ kaoguCoverage: '' }));
    const blank = buildResearchJudgeInput(makeDeps({ kaoguCoverage: '   \n\t  ' }));
    expect(blank.fingerprint).toBe(empty.fingerprint);
    expect(blank.userPrompt).toContain('· （暂无命中）');
    // 非空白 coverage 照旧变指纹（对照命中可见性）。
    const hit = buildResearchJudgeInput(makeDeps({ kaoguCoverage: '· 急诊考据' }));
    expect(hit.fingerprint).not.toBe(empty.fingerprint);
  });
});

describe('researchRecommendation — projectAssetCardSummaries（防御投影）', () => {
  it('坏元素跳过（非对象/无名/空白名）+ 同名去重保首现 + summary/tier 类型不符弃字段', () => {
    const projected = projectAssetCardSummaries([
      null,
      42,
      'str',
      [],
      { noName: true },
      { name: '   ' },
      { name: '林晚', summary: '急诊医生', tier: 'core' },
      { name: '林晚', summary: '后来的同名卡' },
      { name: '医院', tier: '宇宙级' },
      { name: '无字段卡' },
    ]);
    expect(projected).toEqual([
      { name: '林晚', summary: '急诊医生', tier: 'core' },
      { name: '医院' },
      { name: '无字段卡' },
    ]);
  });

  it('undefined → []', () => {
    expect(projectAssetCardSummaries(undefined)).toEqual([]);
  });
});

describe('researchRecommendation — schema 与解析严格性', () => {
  it('schema：suggestions 1-3 / 字段非空 / covered 布尔 / reason ≤200', () => {
    expect(
      researchRecommendationSchema.safeParse({
        suggestions: [{ domain: '医学', point: '抢救流程', covered: false, reason: '理由' }],
      }).success,
    ).toBe(true);
    expect(researchRecommendationSchema.safeParse({ suggestions: [] }).success).toBe(false);
    expect(
      researchRecommendationSchema.safeParse({
        suggestions: [1, 2, 3, 4].map(() => ({
          domain: 'a',
          point: 'b',
          covered: true,
          reason: 'r',
        })),
      }).success,
    ).toBe(false);
    expect(
      researchRecommendationSchema.safeParse({
        suggestions: [{ domain: 'a', point: 'b', covered: 'yes', reason: 'r' }],
      }).success,
    ).toBe(false);
    expect(
      researchRecommendationSchema.safeParse({
        suggestions: [{ domain: 'a', point: 'b', reason: 'r' }],
      }).success,
    ).toBe(false);
  });
});

describe('researchRecommendation — 判定调用（mock generate）', () => {
  beforeEach(() => {
    __clearResearchRecommendationCachesForTest();
  });

  afterEach(() => {
    __clearResearchRecommendationCachesForTest();
    vi.restoreAllMocks();
  });

  function makeCall(overrides: Partial<Parameters<typeof generateResearchRecommendation>[1]> = {}) {
    return {
      generate: vi.fn(async () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' })),
      modelRef: { keyId: 'k', modelId: 'm' },
      sessionId: 'sess-1',
      ...overrides,
    };
  }

  it('成功：opts 带 sessionId + taskType=research-precheck（C3.1 计量选标）+ modelRef；成功写 ok 缓存', async () => {
    const generate = vi.fn<typeof Generate>(async () => ({
      content: VALID_JUDGE_JSON,
      finishReason: 'stop',
    }));
    const input = buildResearchJudgeInput(makeDeps());
    const items = await generateResearchRecommendation(input, {
      generate,
      modelRef: { keyId: 'k', modelId: 'm' },
      sessionId: 'sess-1',
    });

    expect(items).toEqual([
      {
        domain: '医学',
        point: '现代急诊抢救流程与手法',
        covered: false,
        reason: expect.any(String),
      },
    ]);
    expect(generate).toHaveBeenCalledTimes(1);
    const opts = generate.mock.calls[0]![4]!;
    expect(opts.sessionId).toBe('sess-1');
    expect(opts.taskType).toBe(RESEARCH_PRECHECK_TASK_TYPE);
    expect(opts.modelRef).toEqual({ keyId: 'k', modelId: 'm' });
    expect(lookupResearchRecommendation(input.fingerprint)?.kind).toBe('ok');
  });

  it('解析失败重试一次；二次成功 → items（围栏/杂文容错：首 { 到末 } 子串退路）', async () => {
    const contents = [
      '好的，这是判断：\n```json\n' + VALID_JUDGE_JSON + '\n```\n以上。',
      '不会到这',
    ];
    const generate = vi.fn(async () => ({
      content: contents.shift() ?? 'not-json',
      finishReason: 'stop',
    }));
    const items = await generateResearchRecommendation(
      buildResearchJudgeInput(makeDeps()),
      makeCall({ generate }),
    );
    expect(generate).toHaveBeenCalledTimes(1); // 首试围栏形态即解析成功
    expect(items).toHaveLength(1);
  });

  it('双解析失败 → undefined + 同指纹失败缓存（TTL 内 caller 门零 LLM）', async () => {
    const generate = vi.fn(async () => ({ content: '不是 JSON', finishReason: 'stop' }));
    const input = buildResearchJudgeInput(makeDeps());
    const items = await generateResearchRecommendation(input, makeCall({ generate }));
    expect(items).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(2); // 重试一次后仍败
    const cached = lookupResearchRecommendation(input.fingerprint);
    expect(cached?.kind).toBe('failed');
    if (cached?.kind === 'failed') {
      expect(cached).toEqual({ kind: 'failed', failedAt: expect.any(Number) });
    }
  });

  it('重试上下文形态：assistant 无效输出先进上下文再发反馈 user 消息（无双连续 user）+ 错误脱敏', async () => {
    const SECRET = 'http://secret-endpoint.example.com/v1 key=sk-XYZ';
    const producers: Array<() => { content: string; finishReason: string } | never> = [
      () => {
        throw new Error(`provider 500 from ${SECRET}`);
      },
      () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' }),
    ];
    const generate = vi.fn<typeof Generate>(async () => {
      const producer = producers.shift();
      return producer ? producer() : { content: VALID_JUDGE_JSON, finishReason: 'stop' };
    });
    const items = await generateResearchRecommendation(
      buildResearchJudgeInput(makeDeps()),
      makeCall({ generate }),
    );
    expect(items).toBeDefined();
    expect(generate).toHaveBeenCalledTimes(2);
    const retryMessages = generate.mock.calls[1]![0]!;
    // 抛错路径无 assistant 输出可回显——错误只带分类档，原文零进 prompt。
    for (const message of retryMessages) {
      expect(String(message.content)).not.toContain(SECRET);
      expect(String(message.content)).not.toContain('secret-endpoint');
    }
    expect(retryMessages[retryMessages.length - 1]!.content).toContain('网络或服务错误');

    // 解析失败路径回显形态（user 考卷 → assistant 无效输出 → user 反馈）。
    const contents = ['抱歉我输出的不是 JSON', VALID_JUDGE_JSON];
    const generate2 = vi.fn<typeof Generate>(async () => ({
      content: contents.shift() ?? '',
      finishReason: 'stop',
    }));
    __clearResearchRecommendationCachesForTest();
    await generateResearchRecommendation(
      buildResearchJudgeInput(makeDeps({ rawRequirement: '另一个语境' })),
      makeCall({ generate: generate2 }),
    );
    const retryMessages2 = generate2.mock.calls[1]![0]!;
    expect(retryMessages2.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(retryMessages2[1]!.content).toBe('抱歉我输出的不是 JSON');
    expect(retryMessages2[2]!.content).toContain('只输出符合要求的纯 JSON');
  });

  it('同域同点去重保首现；空白 domain/point/reason 视同 parse 失败 → 重试 → 降级', async () => {
    const dedupJson = JSON.stringify({
      suggestions: [
        { domain: '医学', point: '抢救流程', covered: false, reason: '第一条理由' },
        { domain: '医学', point: '抢救流程', covered: true, reason: '重复条' },
      ],
    });
    const generate = vi.fn(async () => ({ content: dedupJson, finishReason: 'stop' }));
    const items = await generateResearchRecommendation(
      buildResearchJudgeInput(makeDeps()),
      makeCall({ generate }),
    );
    expect(items).toHaveLength(1);
    expect(items![0]!.covered).toBe(false);

    __clearResearchRecommendationCachesForTest();
    const blankJson = JSON.stringify({
      suggestions: [{ domain: '   ', point: '点', covered: false, reason: '理由' }],
    });
    const generate2 = vi.fn(async () => ({ content: blankJson, finishReason: 'stop' }));
    const failed = await generateResearchRecommendation(
      buildResearchJudgeInput(makeDeps({ rawRequirement: '再一个语境' })),
      makeCall({ generate: generate2 }),
    );
    expect(failed).toBeUndefined();
    expect(generate2).toHaveBeenCalledTimes(2);
  });

  it('generate 抛错 → 降级 undefined + 失败缓存（降级不炸）', async () => {
    const generate = vi.fn(async () => {
      throw new Error('generateText not initialized');
    });
    const input = buildResearchJudgeInput(makeDeps());
    const items = await generateResearchRecommendation(input, makeCall({ generate }));
    expect(items).toBeUndefined();
    expect(lookupResearchRecommendation(input.fingerprint)?.kind).toBe('failed');
  });

  it('调用方短限退出最后订阅：中止 producer，不把放弃写成共享失败缓存', async () => {
    const generate = vi.fn(
      () =>
        new Promise<{ content: string; finishReason: string }>((resolve) => {
          setTimeout(() => resolve({ content: VALID_JUDGE_JSON, finishReason: 'stop' }), 5000);
        }),
    );
    const input = buildResearchJudgeInput(makeDeps());
    const startedAt = Date.now();
    const items = await generateResearchRecommendation(
      input,
      makeCall({ generate, timeoutMs: 60 }),
    );
    expect(items).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(2000); // 60ms 预算胜出，非等满 5s
    expect(lookupResearchRecommendation(input.fingerprint)).toBeUndefined();
  });

  it('inflight 去重：同指纹并发判定共享同一 promise（generate 恰一次）', async () => {
    const resolvers: Array<(value: { content: string; finishReason: string }) => void> = [];
    const generate = vi.fn(
      () =>
        new Promise<{ content: string; finishReason: string }>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const input = buildResearchJudgeInput(makeDeps());
    const p1 = generateResearchRecommendation(input, makeCall({ generate }));
    const p2 = generateResearchRecommendation(input, makeCall({ generate }));
    expect(generate).toHaveBeenCalledTimes(1);
    resolvers[0]!({ content: VALID_JUDGE_JSON, finishReason: 'stop' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
  });

  it('LRU cap 32：33 个互异指纹 → 最旧逐出，最新仍在', async () => {
    const generate = vi.fn(async () => ({ content: VALID_JUDGE_JSON, finishReason: 'stop' }));
    const fingerprints: string[] = [];
    for (let index = 0; index < 33; index += 1) {
      const input = buildResearchJudgeInput(makeDeps({ rawRequirement: `灵感 ${index}` }));
      fingerprints.push(input.fingerprint);
      const items = await generateResearchRecommendation(input, makeCall({ generate }));
      expect(items).toBeDefined();
    }
    expect(lookupResearchRecommendation(fingerprints[0]!)).toBeUndefined();
    expect(lookupResearchRecommendation(fingerprints[1]!)?.kind).toBe('ok');
    expect(lookupResearchRecommendation(fingerprints[32]!)?.kind).toBe('ok');
  });

  it('失败缓存 TTL：TTL 内命中 failed 拦重试；过期即 miss（同指纹可自然重试）', async () => {
    vi.useFakeTimers();
    try {
      const contents = ['not-json', 'still-not-json'];
      const generate = vi.fn(async () => ({
        content: contents.shift() ?? 'not-json',
        finishReason: 'stop',
      }));
      const input = buildResearchJudgeInput(makeDeps());
      const first = await generateResearchRecommendation(input, makeCall({ generate }));
      expect(first).toBeUndefined();
      expect(lookupResearchRecommendation(input.fingerprint)?.kind).toBe('failed');

      vi.setSystemTime(Date.now() + 14 * 60 * 1000);
      expect(lookupResearchRecommendation(input.fingerprint)?.kind).toBe('failed');

      vi.setSystemTime(Date.now() + 2 * 60 * 1000);
      expect(lookupResearchRecommendation(input.fingerprint)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('researchRecommendation — fetchKaoguCoverageForExam（registry 直调五路降级 + CR-1 TTL 微缓存）', () => {
  beforeEach(() => {
    registry.__clearForTest();
    __clearResearchRecommendationCachesForTest();
  });

  afterEach(() => {
    registry.__clearForTest();
    vi.restoreAllMocks();
  });

  /** 可控行为桩（execute 收参面断言 + 行为切换）。 */
  function registerQueryCraftStub(
    execute: (
      params: Record<string, unknown>,
      ctx: { projectPath: string },
    ) => Promise<{ title: string; output: string; metadata?: Record<string, unknown> }>,
  ): void {
    registry.register(
      defineTool({
        id: 'query_craft',
        description: 'stub',
        parameters: z.object({}),
        execute: execute as never,
      }),
    );
  }

  it('成功路：query = rawRequirement 前 4000 字符**干净截断**（CR-8：无 marker——不污染 embed/FTS）+ craft_type=kaogu + k≤10 + projectPath 透传；output 原样返回', async () => {
    const long = '急诊'.repeat(2200); // 4400 字符 → 干净截断 4000（无标注后缀）
    const seen: Array<{ params: Record<string, unknown>; projectPath: string }> = [];
    registerQueryCraftStub(async (params, ctx) => {
      seen.push({ params, projectPath: ctx.projectPath });
      return { title: 'craft', output: '· 急诊抢救流程考据条目', metadata: { count: 1 } };
    });
    const result = await fetchKaoguCoverageForExam('C:\\proj', long, 1000);
    expect(result.coverage).toBe('· 急诊抢救流程考据条目');
    expect(result.fetchedAt).toBeUndefined(); // 新鲜检索（非缓存命中）
    expect(seen).toHaveLength(1);
    expect(seen[0]!.params.craft_type).toBe('kaogu');
    expect(seen[0]!.params.k).toBe(10);
    expect(String(seen[0]!.params.query)).toBe(long.slice(0, 4000));
    expect(String(seen[0]!.params.query)).not.toContain('（已截断）');
    expect(seen[0]!.projectPath).toBe('C:\\proj');
  });

  it('Wave 6B：无 rawRequirement 时仍可通过 extraContext（近期用户对话/设定卡/集纲）构造考据覆盖检索键', async () => {
    const seenQueries: string[] = [];
    registerQueryCraftStub(async (params) => {
      seenQueries.push(String(params.query ?? ''));
      return { title: 'craft', output: '· 烈焰升腾 Mod 阵营考据', metadata: { count: 1 } };
    });
    const res = await fetchKaoguCoverageForExam('C:\\proj', undefined, 1000, {
      recentUserMessages: ['我想在原创奇幻中融入烈焰升腾 Mod 设定'],
      assetCardSummaries: [{ name: '罗德岛', summary: '制药公司', tier: 'core' }],
      episodeTitles: ['第一集 铁幕降临'],
    });
    expect(res.coverage).toBe('· 烈焰升腾 Mod 阵营考据');
    expect(seenQueries).toHaveLength(1);
    expect(seenQueries[0]).toContain('烈焰升腾 Mod');
    expect(seenQueries[0]).toContain('罗德岛');
    expect(seenQueries[0]).toContain('第一集 铁幕降临');
  });

  it('检索键空（无灵感/纯空白）→ 零 execute 调用直接返空串（handler 双空拒绝面不走）', async () => {
    let calls = 0;
    registerQueryCraftStub(async () => {
      calls += 1;
      return { title: '', output: 'x', metadata: { count: 1 } };
    });
    expect((await fetchKaoguCoverageForExam('C:\\proj', undefined, 1000)).coverage).toBe('');
    expect((await fetchKaoguCoverageForExam('C:\\proj', '   ', 1000)).coverage).toBe('');
    expect(calls).toBe(0);
  });

  it('五路降级：未注册 / execute 抛 / 超时 / handler error / output 坏形 → 全空串不炸', async () => {
    // ① 未注册（beforeEach 已清空 registry）。
    expect((await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000)).coverage).toBe('');

    // ② execute 抛。
    registerQueryCraftStub(async () => {
      throw new Error('boom');
    });
    expect((await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000)).coverage).toBe('');

    // ③ 超时（execute 挂起不resolve，race sentinel 胜出）。
    registry.__clearForTest();
    registerQueryCraftStub(
      () =>
        new Promise(() => {
          /* 永挂 */
        }) as never,
    );
    const startedAt = Date.now();
    expect((await fetchKaoguCoverageForExam('C:\\proj', '灵感', 40)).coverage).toBe('');
    expect(Date.now() - startedAt).toBeLessThan(2000);

    // ④ handler error（never-throws 契约：metadata.error 回传）。
    registry.__clearForTest();
    registerQueryCraftStub(async () => ({
      title: '',
      output: '检索失败: db 未初始化',
      metadata: { error: 'db 未初始化' },
    }));
    expect((await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000)).coverage).toBe('');

    // ⑤ output 坏形（count>0 而 output 纯空白）/ 零命中 count=0（合法 miss）。
    registry.__clearForTest();
    registerQueryCraftStub(async () => ({ title: '', output: '   ', metadata: { count: 2 } }));
    expect((await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000)).coverage).toBe('');
    registry.__clearForTest();
    registerQueryCraftStub(async () => ({ title: '', output: '任何', metadata: { count: 0 } }));
    expect((await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000)).coverage).toBe('');
  });

  // ── 09-25 CR 批 CR-1①：kaogu 覆盖 5min TTL 微缓存（键 = capped rawRequirement 干净截断形）──

  it('CR-1①：TTL 内同键命中——零重复检索 + fetchedAt 在场（新鲜度标注源）；异键各自检索', async () => {
    let calls = 0;
    registerQueryCraftStub(async () => {
      calls += 1;
      return { title: '', output: '· 考据命中', metadata: { count: 1 } };
    });
    const first = await fetchKaoguCoverageForExam('C:\\proj', '灵感原文', 1000);
    expect(first.fetchedAt).toBeUndefined();
    const second = await fetchKaoguCoverageForExam('C:\\proj', '灵感原文', 1000); // 同键 TTL 内
    expect(second.coverage).toBe('· 考据命中');
    expect(second.fetchedAt).toBeDefined();
    expect(calls).toBe(1); // 命中零重复检索
    // 界外差异同检索键（干净截断形同）→ 也命中（键 = cap 后形）。
    const longKey = '灵感'.repeat(2200); // 4400 字符 > 4000
    await fetchKaoguCoverageForExam('C:\\proj', longKey, 1000);
    await fetchKaoguCoverageForExam('C:\\proj', `${longKey}界外尾巴`, 1000);
    expect(calls).toBe(2); // 第 2 次 = longKey 截断键；第 3 次同键命中零调用
    // 异键 → 各自检索。
    await fetchKaoguCoverageForExam('C:\\proj', '另一个灵感', 1000);
    expect(calls).toBe(3);
  });

  it('CR-1①：零命中（count=0）是定局产出同样缓存（TTL 内复用）；infra 降级不缓存（下 turn 自然重试）', async () => {
    let mode: 'zero' | 'throw' = 'zero';
    let calls = 0;
    registerQueryCraftStub(async () => {
      calls += 1;
      if (mode === 'throw') throw new Error('boom');
      return { title: '', output: '', metadata: { count: 0 } };
    });
    const zero1 = await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000);
    expect(zero1.coverage).toBe('');
    const zero2 = await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000);
    expect(zero2.fetchedAt).toBeDefined(); // 零命中缓存命中
    expect(calls).toBe(1);

    // infra 失败（execute 抛）→ 不缓存：紧接同键重试再执行。
    __clearResearchRecommendationCachesForTest();
    mode = 'throw';
    calls = 0;
    expect((await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000)).coverage).toBe('');
    expect((await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000)).coverage).toBe('');
    expect(calls).toBe(2); // 降级不缓存——两次都真调
  });

  it('CR-1①：TTL 过期 → 缓存 miss 自然重检索（_setKaoguCoverageTtlForTest 测试缝）', async () => {
    _setKaoguCoverageTtlForTest(50);
    let calls = 0;
    registerQueryCraftStub(async () => {
      calls += 1;
      return { title: '', output: '· 考据', metadata: { count: 1 } };
    });
    await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000);
    await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000);
    expect(calls).toBe(1); // TTL 内命中
    await new Promise((resolve) => setTimeout(resolve, 60)); // 过期
    await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000);
    expect(calls).toBe(2); // 过期即 miss → 重检索
  });

  it('CR-1②：invalidateKaoguCoverageCache → 即刻失效（策展写穿；命中态不可能错过新收藏）', async () => {
    let output = '· 旧考据';
    registerQueryCraftStub(async () => ({ title: '', output, metadata: { count: 1 } }));
    await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000);
    const cached = await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000);
    expect(cached.fetchedAt).toBeDefined(); // 命中
    invalidateKaoguCoverageCache(); // 模拟 save_craft_doc(craft_type=kaogu) 完成
    output = '· 新考据'; // 检索面已变
    const fresh = await fetchKaoguCoverageForExam('C:\\proj', '灵感', 1000);
    expect(fresh.coverage).toBe('· 新考据'); // 失效 → 重检索取到新值
    expect(fresh.fetchedAt).toBeUndefined();
  });
});

describe('researchRecommendation — TTL 测试缝', () => {
  it('_setResearchFailureTtlForTest 覆写生效（短 TTL 过期即 miss）+ __clear 复原', async () => {
    _setResearchFailureTtlForTest(50);
    const generate = vi.fn(async () => ({ content: 'not-json', finishReason: 'stop' }));
    const input = buildResearchJudgeInput(makeDeps());
    await generateResearchRecommendation(input, {
      generate,
      modelRef: undefined,
    });
    // 直接走真实时钟边界：50ms TTL——await 后通常已过。
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(lookupResearchRecommendation(input.fingerprint)).toBeUndefined();
    __clearResearchRecommendationCachesForTest();
  });
});
