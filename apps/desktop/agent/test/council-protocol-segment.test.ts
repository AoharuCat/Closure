import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCouncilProtocolSegment } from './nativeWorkflowFixture';

// child 车道捕获用（顶层 mock 防 hoisting 警告——runLoop 透传包装 mirror W1 wiring 测试）。
vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

// ─────────────────────────────────────────────────────────────────────────────
// 9.8 创作模式 W2（design §2.2-§2.3 / implement.md W2）：leader 议会协议段测试。
// 1. 形态库锚点：17 个 V1 形态名逐字在段文本（选择器「按议题命中形态」的文本基础——
//    LLM 只能推荐它看得见的形态条目）。
// 2. V2 形态防幻觉：接龙共创/苏格拉底小组 不以形态条目出现，但段尾「还在开发中」注记在。
// 3. 纪律段锚：派发纪律（N≤3/pool 引用/视角不重复）、主持纪律（原样呈现/主持人按/唱反调/
//    弱发言不重试/换成员组合）、成本提示、收敛四件（分歧两区 → ask_author 拆卡署名 →
//    拼盘自写合成 → story_decisions_update alternatives 登记）、点名与加人。
// 4. 注入面：leader 车道 system 含段（sendMessage 全链捕获，mock generate，抗重构）；
//    child 车道不含（协议是 leader 主持义务，成员不背）。
// ─────────────────────────────────────────────────────────────────────────────

const SEGMENT_HEADER = '## 创作议会（多视角多模型讨论）';

/** V1 首批 17 形态名（design §2.3 词表 V1 档全录——与 COUNCIL_FORM_TEMPLATES 对齐）。 */
const V1_FORM_NAMES = [
  '读者焦点小组',
  '事前验尸',
  '挑剔投资人',
  '红蓝攻防',
  '吃书审计组',
  '一致性比对',
  '辩论赛',
  '唱双簧',
  '魔鬼代言人专场',
  '类型混搭',
  '随机刺激',
  '七透镜翻新',
  '时间旅行者评议会',
  '四因评委会',
  '信息差设计组',
  '欲望对撞局',
  '编辑室退稿会',
];

describe('leader 议会协议段（9.8 W2 design §2.2-§2.3）', () => {
  it('形态库 17 锚点全录——每形态 = 成员构成 + 产出契约措辞（选择器按议题命中的文本基础）', () => {
    const segment = buildCouncilProtocolSegment();
    for (const name of V1_FORM_NAMES) {
      expect(segment, `形态「${name}」缺条目`).toContain(`**${name}**`);
    }
    // 条目数恰 17（19 词表 − 2 个 V2 多轮形态）。
    const entries = segment.match(/^- \*\*.+\*\*：/gm) ?? [];
    expect(entries).toHaveLength(17);
    // 每条带「成员构成 + 产出」措辞（形态三要素：成员配置/互动框架/产出契约的文本形态）。
    expect(segment).toContain('成员');
    expect(segment).toContain('产出');
    expect(segment).toContain('适合');
  });

  it('V2 形态防幻觉：不以形态条目出现，段尾「还在开发中」注记在', () => {
    const segment = buildCouncilProtocolSegment();
    expect(segment).not.toMatch(/^- \*\*接龙共创\*\*/m);
    expect(segment).not.toMatch(/^- \*\*苏格拉底小组\*\*/m);
    expect(segment).toContain('接龙共创');
    expect(segment).toContain('苏格拉底小组');
    expect(segment).toContain('还在开发中');
  });

  it('派发纪律锚：N≤3 同轮 fan-out / pool 池引用 / 视角不重复 / modelOverride', () => {
    const segment = buildCouncilProtocolSegment();
    expect(segment).toContain('2-3 位成员');
    expect(segment).toContain('dispatch_council_member');
    expect(segment).toContain('pool:');
    expect(segment).toContain('modelOverride');
    expect(segment).toContain('同厂商只挑一个');
    // D11：参会者上下文自主检索——topic 只带议题本身，leader 不预组装。
    expect(segment).toContain('workbench_plan_discussion');
    expect(segment).toContain('不可变');
    expect(segment).toContain('每个成员只领取一次');
    // CR-3（2026-09-24 CR 批 α）：方法推荐数对齐 D14 定谳（3-5 取上限）——「2-3」是成员数
    // 措辞（D6 并发帽），推荐形态数不得再回落。
    expect(segment).toContain('推荐 3-5 个');
    expect(segment).not.toContain('推荐 2-3 个');
    // CR-12（2026-09-24 CR 批 α）：池名零发现面——不知道作者配了哪些池直接问（池在设置页）。
    expect(segment).toContain('直接问作者');
    expect(segment).toContain('设置页');
  });

  it('已配置模型池时动态注入池列表，单池时指示默认使用且严禁盲问池名', async () => {
    const { setModelPoolCatalogResolver } = await import('../src/runtime/taskModelRouting');
    try {
      setModelPoolCatalogResolver(() => ({
        '1': [
          { keyId: 'k1', modelId: 'deepseek-v4.1-flash' },
          { keyId: 'k2', modelId: 'gpt-6-astra' },
        ],
      }));
      const segment = buildCouncilProtocolSegment();
      expect(segment).toContain('pool:1');
      expect(segment).toContain('2 个模型');
      expect(segment).toContain('严禁再向作者提问索要模型池名称');
    } finally {
      setModelPoolCatalogResolver(null);
    }
  });

  it('主持纪律锚（D12 Party Mode 移植件）：原声呈现 / 旁白标注 / 唱反调 / 弱发言不重试 / 成员轮换', () => {
    const segment = buildCouncilProtocolSegment();
    expect(segment).toContain('原样呈现');
    expect(segment).toContain('主持人按');
    expect(segment).toContain('唱反调');
    expect(segment).toContain('不重试不重派');
    expect(segment).toContain('换成员组合');
  });

  it('成本提示锚：派发前一句话成本量级（D8 预检提示）', () => {
    const segment = buildCouncilProtocolSegment();
    expect(segment).toContain('成本量级');
    expect(segment).toContain('先派 2 位');
  });

  it('收敛四件锚（D10）：分歧两区先行 / ask_author 拆卡顺序问+模型署名 / 拼盘自写合成 / StoryDecision 登记', () => {
    const segment = buildCouncilProtocolSegment();
    expect(segment).toContain('共识区');
    expect(segment).toContain('分歧区');
    expect(segment).toContain('ask_author');
    expect(segment).toContain('问完一个再问下一个'); // 多卡 = questionChannel 多槽顺序问
    expect(segment).toContain('标明出处成员和模型'); // 候选带模型署名
    expect(segment).toContain('拼盘');
    expect(segment).toContain('story_decisions_update');
    expect(segment).toContain('alternatives');
    expect(segment).toContain('议会成员始终只读，讨论态不能写正式作品');
    expect(segment).toContain('议会许可与方案候选选择均不是正式作品写入许可');
    expect(segment).toContain('普通主助手另行重新向作者请求执行');
    expect(segment).toContain(
      '宿主记录当前任务、story_decisions 目标和 story_decisions_update 工具的精确作者授权',
    );
    expect(segment).toContain('已有原生来源与实际调用校验');
    expect(segment).not.toContain('当前来源适配器未闭合');
  });

  it('点名与加人锚（V1 低配动词识别，D13 种子）+ 与 8.6 大纲协议行区分', () => {
    const segment = buildCouncilProtocolSegment();
    expect(segment).toContain('追加派发');
    expect(segment).toContain('不重跑');
    // 与「大纲与集纲怎么产」段分工（触发区分记档——议会不替代常规生产线）。
    expect(segment).toContain('大纲与集纲怎么产');
    expect(segment).toContain('不要动辄开会');
  });

  it('leader 车道 system 含段（sendMessage 全链捕获；创作模式开启——W3 gating，design D1）', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-council-seg-'));
    try {
      const capturedSystem: string[] = [];
      const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
      const runtime = createWorkflowRuntime({
        generate: vi.fn(async (_messages, system) => {
          if (typeof system === 'string') capturedSystem.push(system);
          return { content: 'done', finishReason: 'stop' as const };
        }),
      });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      // 9.8 W3：协议段 gated on 会话级创作模式——先开启再断言注入。
      expect(runtime.setSessionCreationMode(session.id, true)).toBe(true);
      await runtime.sendMessage({ sessionId: session.id, content: '随便聊聊' });
      expect(capturedSystem.length).toBeGreaterThan(0);
      expect(capturedSystem.join('\n')).toContain(SEGMENT_HEADER);
    } finally {
      const { closeDb } = await import('../src/agent/persistence');
      closeDb(projectPath);
      // Retain exact owned profile fixtures; no directory deletion.
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });

  it('CR-1 工具面门控（wiring）：creationMode off → leader 可见面（system Tools 段）不含 dispatch_council_member；on → 含（LoopOptions 透传 filterToolsForPolicy 判据数据源）', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-council-toolface-'));
    try {
      // resetModules（前一用例 finally）后模块图全新——registry 空壳，先注册内置工具再装配。
      const { registerBuiltinTools } = await import('../src/tool/builtin');
      const { expandDeferredToolsForSession } = await import('../src/tool/progressiveDisclosure');
      registerBuiltinTools();
      const capturedSystem: string[] = [];
      const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
      const nativeFixture = await import('./nativeWorkflowFixture');
      const runtime = createWorkflowRuntime({
        generate: vi.fn(async (_messages, system) => {
          if (typeof system === 'string') capturedSystem.push(system);
          return { content: 'done', finishReason: 'stop' as const };
        }),
      });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      // Wave 16 L1/L2：dispatch_council_member 属 L2 按需展开工具；先将其加入本会话 L2 展开集，
      // 断言 creationMode=off 时即使 L2 已展开仍被 filterToolsForPolicy 拦截，on 时立刻可见。
      expandDeferredToolsForSession(session.id, ['dispatch_council_member']);
      const lastSystem = () => capturedSystem.at(-1) ?? '';

      // off（缺省）：runLoop 每步 filterToolsForPolicy 的可见面不含该工具（镜像 = system
      // Tools 段无条目——opts.tools 是未过滤输入，不是断言面）。
      await runtime.sendMessage({ sessionId: session.id, content: '随便聊聊' });
      expect(
        nativeFixture.lastNativeFixtureInput?.tools.some(
          (tool) => tool.id === 'dispatch_council_member',
        ),
      ).toBe(false);
      expect(nativeFixture.lastNativeFixtureInput?.tools.length).toBeGreaterThan(0); // 对照：Tools 段在（非空壳假绿）
      expect(
        nativeFixture.lastNativeFixtureInput?.tools.some((tool) => tool.id === 'recall_story'),
      ).toBe(true); // 对照：read 类照常可见
      // LoopOptions 透传锚（off 态 = session 标志 undefined 原样）。
      expect(
        nativeFixture.lastNativeFixtureInput?.tools.some(
          (tool) => tool.id === 'dispatch_council_member',
        ),
      ).toBe(false);

      // on：下一 turn 可见面含该工具 + 透传锚翻 true——漏接线即判据恒 off（假绿），在此钉死。
      expect(runtime.setSessionCreationMode(session.id, true)).toBe(true);
      await runtime.sendMessage({ sessionId: session.id, content: '再聊聊' });
      expect(
        nativeFixture.lastNativeFixtureInput?.tools.some(
          (tool) => tool.id === 'dispatch_council_member',
        ),
      ).toBe(true);
      expect(
        nativeFixture.lastNativeFixtureInput?.tools.some(
          (tool) => tool.id === 'dispatch_council_member',
        ),
      ).toBe(true);
    } finally {
      const { closeDb } = await import('../src/agent/persistence');
      closeDb(projectPath);
      // Retain exact owned profile fixtures; no directory deletion.
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });

  it('leader 车道创作模式关闭 → system 不含段（W3 gating 零议会段——普通对话零议会主持义务）', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-council-seg-off-'));
    try {
      const capturedSystem: string[] = [];
      const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
      const runtime = createWorkflowRuntime({
        generate: vi.fn(async (_messages, system) => {
          if (typeof system === 'string') capturedSystem.push(system);
          return { content: 'done', finishReason: 'stop' as const };
        }),
      });
      // 缺省（creationMode undefined = off）。
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      expect(session.creationMode).toBeUndefined();
      await runtime.sendMessage({ sessionId: session.id, content: '随便聊聊' });
      expect(capturedSystem.length).toBeGreaterThan(0);
      expect(capturedSystem.join('\n')).not.toContain(SEGMENT_HEADER);
      // 交互能力段仍在（对照：不是空 system 假绿——system 稳定化恒定区照常装配）。
      expect(capturedSystem.join('\n')).toContain('## Interaction Mode');
    } finally {
      const { closeDb } = await import('../src/agent/persistence');
      closeDb(projectPath);
      // Retain exact owned profile fixtures; no directory deletion.
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });

  it('unbound historical council spawn refuses before any child model call', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-council-seg-child-'));
    try {
      const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
      const generate = vi.fn(async () => ({
        content: '{"ok":true}',
        finishReason: 'stop' as const,
      }));
      const runtime = createWorkflowRuntime({ generate });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      await expect(
        runtime.runAgentWithExplicitSystem(session.id, 'council-member-agent', {
          topic: 't',
          perspective: 'p',
          instruction: 'i',
          round: '1',
          othersOutput: 'o',
        }),
      ).rejects.toThrow('workbench-discussion-exact-plan-required');
      expect(generate).not.toHaveBeenCalled();
    } finally {
      const { closeDb } = await import('../src/agent/persistence');
      closeDb(projectPath);
      // Retain exact owned profile fixtures; no directory deletion.
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });
});
