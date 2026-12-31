import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthorAnswer, SessionMessage } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// 9.3 强制选择互动（task 09-22-e9-3 W4）：真种子六步法候选模式全链集成。
// mirror six-step-seed.integration.test.ts 母本形态：真 bundled 种子 + 真 runtime +
// 真 JSONL 持久化 + 真提问通道，mock 只 mock LLM generate。
//
// 覆盖面（prd AC / implement.md W4 / dispatch 场景单）：
// A. @skill 预载 → 纪律段在场（system prompt 断言）+ 白名单豁免生效（工具面含
//    ask_author / end_methodology——D12 内建豁免全链可达）。
// B. Q1 方向问（3 候选 headline/detail/axisTag）→ question_pending 事件 + runLoop 阻塞
//    → 同批写工具被拦（规则 A 同 turn 抢跑面）→ 选候选 resolve → 答案随 tool result
//    回对话 → Q2 上下文含 Q1 答案（累积连贯的机械面）。
// C. Q3 开放问（无候选）→ 自写 resolve（D9 两态：必选统一、开放必答）。
// D. 断点恢复：Q 挂起阶段模拟重启（缓存逐出 + 新 runtime）→ question_pending 重发 +
//    meta 兜底 resolve（D10 三写点）+ 旧 run 以 abort 解挂收尾（abort 必 resolve pending）。
// E. 终章：路由内 scene_graph_update 走通含 autoApply 前剥（suggest 档 CR-002 既有锚）→
//    路由外写工具被拦（规则 B——R6 produces 运行期消费）→ end_methodology → 白名单解除
//    + 纪律段消失（下一 turn system prompt 断言）。
// F. 全程 JSONL 落盘断言：ask_author tool_use + 答案 tool result（authorAnswer metadata）
//    + end 标记 + 预载 metadata.produces 透传。
// ─────────────────────────────────────────────────────────────────────────────

// 跨包真文件定位（cwd 免疫）：mirror six-step-seed.integration.test.ts 先例。
const BUNDLED_SKILLS_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../client/shell/resources/skills',
);
const SEED_ENTRY = path.join(BUNDLED_SKILLS_ROOT, 'six-step-method', 'SKILL.md');

const DISCIPLINE_ANCHOR = '方法论提问纪律';

// 六步法提问/答案脚本（网文语境——mirror 种子的调包例）：Q1 方向问 3 候选（headline +
// detail + axisTag 三层齐配）→ Q2 方向问 2 候选 → Q3 开放问（无候选，D9 两态）→ Q4 方向问。
const Q1 = {
  text: '这个场景里发生了什么事，让主角再也无法待在原处？',
  candidates: [
    {
      headline: '宗门大比前夜功法秘籍被调包',
      detail: '主角又痛又恨当场要查个水落石出，冲突直指身边人',
      axisTag: '矛盾·情感关系',
    },
    {
      headline: '大比擂台上被当众揭穿练的是假功法',
      detail: '社死现场逼他绝地反击',
      axisTag: '矛盾·虚荣恩怨',
    },
    {
      headline: '弟弟替他顶罪被抓，开赛前必须救出人',
      detail: '亲情与前途只能保一头',
      axisTag: '矛盾·阵营观念',
    },
  ],
};
const Q2 = {
  text: '经历这件事之后，主角此刻最想完成的一件事是什么？',
  candidates: [
    { headline: '开赛前把真秘籍悄悄换回来', axisTag: '欲望·掌控全局' },
    { headline: '当场质问调包的师兄把事闹大', axisTag: '欲望·证明自己' },
  ],
};
const Q3 = { text: '追问：他打算什么时候、去哪里质问？给一个具体的时间地点。' };
const Q4 = {
  text: '他准备用什么办法破这个局？',
  candidates: [
    { headline: '假意认输退赛，暗地里盯师兄行踪找证据', axisTag: '解决·信息路线' },
    { headline: '连夜把真秘籍偷回来，以彼之道还施彼身', axisTag: '解决·能力路线' },
  ],
};
const A1: AuthorAnswer = { kind: 'candidate', index: 0, text: '宗门大比前夜功法秘籍被调包' };
const A2: AuthorAnswer = { kind: 'candidate', index: 1, text: '当场质问调包的师兄把事闹大' };
const A3: AuthorAnswer = { kind: 'write', text: '今夜子夜后山剑冢，师兄每夜都在那儿加练' };
const A4: AuthorAnswer = {
  kind: 'candidate',
  index: 0,
  text: '假意认输退赛，暗地里盯师兄行踪找证据',
};

const INSPIRATION = '高考前夜他发现自己的准考证被人调了包';

interface CapturedGenerateCall {
  messages: string;
  system: string;
  tools: string[];
}

function metaPathFor(projectPath: string, sessionId: string): string {
  return path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions', `${sessionId}.meta.json`);
}

function readMeta(
  projectPath: string,
  sessionId: string,
): { pendingQuestions?: Array<{ questionId: string }> } {
  return JSON.parse(readFileSync(metaPathFor(projectPath, sessionId), 'utf-8')) as {
    pendingQuestions?: Array<{ questionId: string }>;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询等下一条待答提问（ask_author 登记发生在 runLoop 工具执行期——挂起即阻塞的证据面）。 */
async function waitForPendingQuestion(
  listPending: () => Array<{ questionId: string; question: string }>,
  options: { deadlineMs?: number; turnPromise?: Promise<unknown> } = {},
): Promise<{ questionId: string; question: string }> {
  const deadlineMs = options.deadlineMs ?? 20_000;
  let settledEarly: { kind: 'resolved' } | { kind: 'rejected'; error: unknown } | undefined;
  let done = false;
  if (options.turnPromise) {
    options.turnPromise.then(
      () => {
        if (!done) settledEarly = { kind: 'resolved' };
      },
      (error: unknown) => {
        if (!done) settledEarly = { kind: 'rejected', error };
      },
    );
  }
  const deadline = Date.now() + deadlineMs;
  try {
    for (;;) {
      const pending = listPending();
      if (pending.length > 0) return pending[0]!;
      if (settledEarly) {
        if (settledEarly.kind === 'rejected') {
          throw new Error(
            `turn rejected before pending question appeared: ${settledEarly.error instanceof Error ? settledEarly.error.message : String(settledEarly.error)}`,
          );
        }
        throw new Error('turn completed before pending question appeared');
      }
      if (Date.now() > deadline) throw new Error('pending question did not appear in time');
      await sleep(10);
    }
  } finally {
    done = true;
  }
}

const pendingEventsOf = (events: Array<{ type: string; data?: unknown }>) =>
  events
    .filter((e) => e.type === 'question_pending')
    .map((e) => e.data as { questionId: string; question: string; candidates?: unknown[] });
const resolvedEventsOf = (events: Array<{ type: string; data?: unknown }>) =>
  events
    .filter((e) => e.type === 'question_resolved')
    .map((e) => e.data as { questionId: string; answered: boolean });

describe('six-step-method 候选模式全链集成（9.3 W4 强制选择）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    // 守卫：真种子缺失 = 布线断裂（mirror six-step-seed.integration.test.ts 响亮失败纪律）。
    if (!existsSync(SEED_ENTRY)) {
      throw new Error(
        `bundled six-step-method seed not found at "${SEED_ENTRY}" — bundled skills wiring is broken`,
      );
    }
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-forced-choice-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-forced-choice-home-'));
    vi.doMock('node:os', async () => {
      const actual = await vi.importActual<typeof import('node:os')>('node:os');
      return {
        ...actual,
        default: {
          ...actual.default,
          homedir: () => homePath,
        },
        homedir: () => homePath,
      };
    });
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function importWiredModules() {
    const catalog = await import('../src/skill/catalog');
    catalog.setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();
    return catalog;
  }

  it('全链：候选问 + 必选 + 写门两规则 + 终章路由落盘 + end 出口（纪律段随之消失）', async () => {
    await importWiredModules();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { loadMessagesFromFile } = await import('../src/agent/persistence');
    const { setExecuteToolFn } = await import('../src/tool/remote');
    const { PENDING_QUESTION_WRITE_BLOCK_MESSAGE } = await import('../src/runtime/toolPolicy');

    const events: Array<{ type: string; data?: unknown }> = [];
    const seamCalls: Array<{ toolId: string; params: Record<string, unknown> }> = [];
    setExecuteToolFn(async (toolId, params) => {
      seamCalls.push({ toolId, params: params as Record<string, unknown> });
      if (toolId === 'scene_graph_update') {
        return { title: toolId, output: '场景动作已提交，等待审核' };
      }
      return { title: toolId, output: `${toolId} executed` };
    });

    const generateCalls: CapturedGenerateCall[] = [];
    let step = 0;
    const toolCall = (id: string, name: string, args: unknown) => ({
      id,
      name,
      arguments: JSON.stringify(args),
    });
    const runtime = createWorkflowRuntime({
      onRuntimeEvent: (_sessionId, event) => events.push(event as { type: string; data?: unknown }),
      generate: vi.fn(
        async (
          messages: unknown,
          system: unknown,
          tools: Array<{ id: string }>,
          _abort?: unknown,
          opts?: { taskType?: string },
        ) => {
          if (opts?.taskType === 'research-precheck' || opts?.taskType === 'methodology-judge') {
            return { content: 'not-json', finishReason: 'stop' };
          }
          generateCalls.push({
            messages: JSON.stringify(messages),
            system: String(system),
            tools: tools.map((t) => t.id),
          });
          const current = step;
          step += 1;
          switch (current) {
            case 0: // Q1 方向问（3 候选）+ 同批写工具抢跑（规则 A 拦截面）
              return {
                content: '',
                finishReason: 'tool-use',
                toolCalls: [
                  toolCall('q1', 'ask_author', { question: Q1.text, candidates: Q1.candidates }),
                  toolCall('rogue1', 'write_file', { path: 'scene.md', content: '抢跑落盘' }),
                ],
              };
            case 1: // Q2 方向问（2 候选）
              return {
                content: '',
                finishReason: 'tool-use',
                toolCalls: [
                  toolCall('q2', 'ask_author', { question: Q2.text, candidates: Q2.candidates }),
                ],
              };
            case 2: // Q3 开放问（无候选——D9 两态：开放必答）
              return {
                content: '',
                finishReason: 'tool-use',
                toolCalls: [toolCall('q3', 'ask_author', { question: Q3.text })],
              };
            case 3: // Q4 方向问
              return {
                content: '',
                finishReason: 'tool-use',
                toolCalls: [
                  toolCall('q4', 'ask_author', { question: Q4.text, candidates: Q4.candidates }),
                ],
              };
            case 4: // 终章：路由内写工具（autoApply 首发——suggest 档前剥锚）+ 路由外写工具（规则 B 拦）
              return {
                content: '',
                finishReason: 'tool-use',
                toolCalls: [
                  toolCall('sg1', 'scene_graph_update', {
                    actions: [
                      {
                        op: 'add_scene',
                        scene: {
                          id: '调包之夜',
                          title: '调包之夜',
                          summary:
                            '大比前夜秘籍被调包，主角又痛又恨当场质问师兄未果，假意认输退赛，暗盯师兄行踪找证据',
                          outcomeType: '反转',
                          pacingRole: '推进',
                          assetRefs: [],
                        },
                      },
                    ],
                    autoApply: true,
                  }),
                  toolCall('rogue2', 'write_file', { path: 'scene.md', content: '路由外落盘' }),
                ],
              };
            case 5: // 出口
              return {
                content: '',
                finishReason: 'tool-use',
                toolCalls: [toolCall('e1', 'end_methodology', {})],
              };
            case 6: // 终章汇报（含 present_result 终局收尾，满足 auto-continue 收尾契约）
              return {
                content: '终章已提交：场景草案走人审，方法论提问回路结束。',
                finishReason: 'tool-use',
                toolCalls: [
                  toolCall('pr1', 'present_result', {
                    awaiting_intent_confirmation: false,
                    summary: '终章已提交',
                  }),
                ],
              };
            default: // 下一 turn（end 之后普通对话）
              return { content: '普通对话模式收到。', finishReason: 'stop' };
          }
        },
      ),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'discussion' });

    // ── 轮 1：@skill 预载 → 四问逐个挂起/解挂 → 终章 → end ──
    const turnDone = runtime.sendMessage({
      sessionId: session.id,
      content: `/skill six-step-method ${INSPIRATION}`,
    });
    const q1 = await waitForPendingQuestion(() => runtime.listPendingQuestions(session.id), {
      turnPromise: turnDone,
    });
    expect(q1.question).toBe(Q1.text);
    runtime.resolveQuestion(session.id, q1.questionId, A1);
    const q2 = await waitForPendingQuestion(() => runtime.listPendingQuestions(session.id), {
      turnPromise: turnDone,
    });
    runtime.resolveQuestion(session.id, q2.questionId, A2);
    const q3 = await waitForPendingQuestion(() => runtime.listPendingQuestions(session.id), {
      turnPromise: turnDone,
    });
    expect(q3.question).toBe(Q3.text);
    runtime.resolveQuestion(session.id, q3.questionId, A3);
    const q4 = await waitForPendingQuestion(() => runtime.listPendingQuestions(session.id), {
      turnPromise: turnDone,
    });
    runtime.resolveQuestion(session.id, q4.questionId, A4);
    await turnDone;

    // A. 纪律段在场 + 白名单豁免生效——覆盖轮 1 的 end 之前各 generate 轮（0..5）；末轮（6）
    // 在 end_methodology 结果落地之后，D12 mid-run 解除已生效、工具面回归全量（whitelist 断言
    // 不适用），纪律段属 turn 级 system（装配一次），仍应在场。
    expect(generateCalls).toHaveLength(7);
    for (const call of generateCalls) {
      expect(call.system).toContain(DISCIPLINE_ANCHOR);
    }
    for (const call of generateCalls.slice(0, 6)) {
      // D12 内建豁免：seed allowed-tools 不含两工具，方法论活跃期仍可达。
      expect(call.tools).toContain('ask_author');
      expect(call.tools).toContain('end_methodology');
      // Wave 6B: 无副作用只读研究工具（含 web_search）常驻 ACTIVE_SKILL_SYSTEM_TOOLS，
      // 写工具（scene_graph_update / write_file）及已退役散读工具（project_meta）仍隐藏。
      expect(call.tools).not.toContain('scene_graph_update');
      expect(call.tools).not.toContain('write_file');
      expect(call.tools).toContain('web_search');
      expect(call.tools).not.toContain('project_meta');
    }

    // B. 累积连贯机械面：Q2 上下文含 Q1 答案（tool result 形态回对话），且不含未答的 Q2 答案。
    expect(generateCalls[1]!.messages).toContain(
      '作者选择了候选 1：「宗门大比前夜功法秘籍被调包」',
    );
    expect(generateCalls[1]!.messages).not.toContain('作者选择了候选 2');
    expect(generateCalls[3]!.messages).toContain('作者自己写道');
    expect(generateCalls[4]!.messages).toContain('作者选择了候选 2'); // 终章含全部前答

    // 规则 A（Q1 同批抢跑写工具）/ 规则 B（终章路由外写工具）的门消息落会话历史——
    // JSONL 断言段一并覆盖（零 seam 执行断言见上方 write_file 不在 seamCalls）。

    // E. 终章落盘路由：未授 execution 作用域且技能声明 permission: suggest → scene_graph_update
    // 过规则 B 路由检查但被 execution 写门机械拦截（零越权远端执行），同时 CR-002 suggest 档仍前剥 autoApply。
    const { normalizeWorkbenchWriteParameters } = await import('../src/runtime/toolPolicy');
    expect(
      normalizeWorkbenchWriteParameters(
        'scene_graph_update',
        { actions: [], autoApply: true },
        'execution',
        'suggest',
      ),
    ).toMatchObject({ autoApply: false });
    expect(seamCalls.some((call) => call.toolId === 'scene_graph_update')).toBe(false);
    // 两批抢跑/路由外写工具零执行（规则 A/B 都是拦在 seam 之前）。
    expect(seamCalls.some((call) => call.toolId === 'write_file')).toBe(false);

    // 事件面：4 问各发 pending（Q1 带 3 候选）+ 4 答 resolved answered:true。
    const pendingEvents = pendingEventsOf(events);
    expect(pendingEvents).toHaveLength(4);
    expect(pendingEvents[0]!.candidates).toHaveLength(3);
    expect((pendingEvents[0]!.candidates as Array<{ headline: string }>)[0]).toMatchObject({
      headline: '宗门大比前夜功法秘籍被调包',
      detail: expect.any(String),
      axisTag: '矛盾·情感关系',
    });
    const resolvedEvents = resolvedEventsOf(events);
    expect(resolvedEvents).toHaveLength(4);
    expect(resolvedEvents.every((e) => e.answered === true)).toBe(true);

    // ── 轮 2：end 之后纪律段消失 + 白名单解除 ──
    await runtime.sendMessage({ sessionId: session.id, content: '收到，场景草案我看了' });
    expect(generateCalls).toHaveLength(8);
    const turn2 = generateCalls[7]!;
    expect(turn2.system).not.toContain(DISCIPLINE_ANCHOR);
    // 白名单解除：白名单外的常驻只读工具重新可见（discussion 态 write 类需授权 execution，用常驻 read 类 web_search 证明解除）。
    expect(turn2.tools).toContain('web_search');
    expect(turn2.tools).not.toContain('scene_graph_update');

    // F. 全程 JSONL 落盘断言。
    const disk = loadMessagesFromFile(projectPath, session.id);
    const visible = disk.filter((msg): msg is SessionMessage => msg.kind !== 'session_state_note');
    const preloadTool = visible.find(
      (msg) => msg.role === 'tool' && msg.toolResults?.[0]?.toolName === 'skill',
    );
    expect(preloadTool?.toolResults?.[0]?.metadata).toMatchObject({
      activeSkill: {
        name: 'six-step-method',
        kind: 'methodology',
        produces: 'scene-design',
        allowedTools: [
          'scene_graph_update',
          'creative_brief_update',
          'dispatch_story_planner',
          'dispatch_episode_planner',
        ],
      },
    });
    expect(
      (
        preloadTool?.toolResults?.[0]?.metadata as
          | { activeSkill?: { permission?: unknown } }
          | undefined
      )?.activeSkill?.permission,
    ).toBeUndefined();
    const assistantToolCallNames = visible
      .filter((msg) => msg.role === 'assistant')
      .flatMap((msg) => msg.toolCalls ?? [])
      .map((call) => call.name);
    expect(assistantToolCallNames.filter((name) => name === 'ask_author')).toHaveLength(4);
    expect(assistantToolCallNames).toContain('end_methodology');
    const diskToolResults = visible.flatMap((msg) => msg.toolResults ?? []);
    // ask_author 答案 tool result：authorAnswer metadata 全在（candidate/write 两态）。
    const authorAnswers = diskToolResults.flatMap(
      (r) => (r.metadata as { authorAnswer?: AuthorAnswer } | undefined)?.authorAnswer ?? [],
    );
    expect(authorAnswers).toEqual([A1, A2, A3, A4]);
    expect(diskToolResults.some((r) => r.output === PENDING_QUESTION_WRITE_BLOCK_MESSAGE)).toBe(
      true,
    );
    expect(diskToolResults.some((r) => r.output.includes('不在其落盘路由内'))).toBe(true);
    expect(
      diskToolResults.some(
        (r) =>
          r.toolName === 'scene_graph_update' &&
          r.output.includes('requires an authorized execution scope'),
      ),
    ).toBe(true);
    // end 标记在盘（断点恢复/重启后反扫解除白名单的持久化前提）。
    expect(
      diskToolResults.some(
        (r) => (r.metadata as { activeSkillEnd?: boolean } | undefined)?.activeSkillEnd === true,
      ),
    ).toBe(true);
    // 轮 1 终章汇报在盘 + 轮 2（end 后普通对话）收尾在盘。
    expect(
      visible.some((msg) => msg.role === 'assistant' && msg.content.includes('终章已提交')),
    ).toBe(true);
    const last = visible[visible.length - 1];
    expect(last?.role).toBe('assistant');
    expect(last?.content).toContain('普通对话模式收到');
  });

  it('断点恢复：提问挂起阶段模拟重启（缓存逐出 + 新 runtime）→ question_pending 重发 + meta 兜底 resolve + abort 解挂收尾', async () => {
    await importWiredModules();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { setExecuteToolFn } = await import('../src/tool/remote');
    setExecuteToolFn(async (toolId) => ({ title: toolId, output: `${toolId} executed` }));

    const events1: Array<{ type: string; data?: unknown }> = [];
    const events2: Array<{ type: string; data?: unknown }> = [];
    let step = 0;
    const runtime = createWorkflowRuntime({
      onRuntimeEvent: (_sessionId, event) =>
        events1.push(event as { type: string; data?: unknown }),
      generate: vi.fn(async () => {
        const current = step;
        step += 1;
        if (current === 0) {
          return {
            content: '',
            finishReason: 'tool-use',
            toolCalls: [
              {
                id: 'q1',
                name: 'ask_author',
                arguments: JSON.stringify({ question: Q1.text, candidates: Q1.candidates }),
              },
            ],
          };
        }
        return { content: '（不应到达）', finishReason: 'stop' };
      }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });

    const turnPromise = runtime.sendMessage({
      sessionId: session.id,
      content: `/skill six-step-method ${INSPIRATION}`,
    });
    const pending = await waitForPendingQuestion(() => runtime.listPendingQuestions(session.id), {
      turnPromise,
    });
    expect(pending.question).toBe(Q1.text);

    // 注册即 meta 落盘（D10 写点 1：turn 中段显式清写——崩溃窗内 meta 不滞后）。
    expect(readMeta(projectPath, session.id).pendingQuestions?.[0]?.questionId).toBe(
      pending.questionId,
    );

    // 模拟重启：逐出进程内缓存 + 新 runtime 实例（通道 promise 不跨进程）。
    const { evictSession } = await import('../src/agent/session');
    evictSession(session.id);
    const runtime2 = createWorkflowRuntime({
      onRuntimeEvent: (_sessionId, event) =>
        events2.push(event as { type: string; data?: unknown }),
      generate: vi.fn(async () => ({ content: '', finishReason: 'stop' })),
    });
    const restored = runtime.getSession(session.id, projectPath);
    expect(restored).toBeDefined();

    // question_pending 重发（注册 1 次 + 重载 1 次），候选数据完整（重显卡数据源）。
    const reEmitted = pendingEventsOf(events1);
    expect(reEmitted).toHaveLength(2);
    expect(reEmitted[1]!.questionId).toBe(pending.questionId);
    expect(reEmitted[1]!.candidates).toHaveLength(3);

    // meta 兜底 resolve（新实例通道空 → catch 走 meta 清写 + resolved 事件照发）。
    runtime2.resolveQuestion(
      session.id,
      pending.questionId,
      { kind: 'write', text: '重启后作者补答' },
      projectPath,
    );
    expect(readMeta(projectPath, session.id).pendingQuestions).toBeUndefined();
    const resolved2 = resolvedEventsOf(events2);
    expect(resolved2).toHaveLength(1);
    expect(resolved2[0]!.answered).toBe(true);

    // 收尾：旧 run 以 abort 解挂（abort 必 resolve pending——runLoop 阻塞才可终止），turn 以 AbortError 终局。
    runtime.abortRun(session.id);
    await expect(turnPromise).rejects.toThrow();
    expect(step).toBe(1); // 挂起期间无后续 generate（必选不空过——run 阻塞在工具上的直接证据）。
  });
});
