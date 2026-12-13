import { describe, expect, it, vi } from 'vitest';
import type { AuthorAnswer, PendingQuestionState, RuntimeEventPayload } from '../src/types';
import { createQuestionChannel } from '../src/runtime/questionChannel';

// ─────────────────────────────────────────────────────────────────────────────
// 9.3 强制选择互动（task 09-22-e9-3 W2 / design §2.2）：ask_author 提问通道单测。
// 覆盖：pending-resolve 往返（候选/自写两态）/ multi-slot 并存 / abort 必 resolve（信号
// 监听 + 先于登记已竖竞态 + abortSession 全清）/ resolve 后监听摘除（无二次解挂）/ 未知
// questionId 响亮抛错 / persist 三写点（注册/解除/中止）与 emit 两变体载荷。
// ─────────────────────────────────────────────────────────────────────────────

function makeQuestion(
  overrides?: Partial<Omit<PendingQuestionState, 'sessionId'>>,
): Omit<PendingQuestionState, 'sessionId'> {
  return {
    questionId: `q-${Math.random().toString(36).slice(2, 8)}`,
    question: '主角的困境选哪条？',
    candidates: [
      { headline: '人为谋略阻碍', detail: '对手设局，剧情张力走人际线' },
      { headline: '内心自身阻碍', axisTag: '阻碍·内心自身' },
    ],
    projectPath: '/proj',
    createdAt: Date.now(),
    ...overrides,
  };
}

describe('questionChannel — pending-resolve 往返', () => {
  it('register 挂起不 settle → resolve(candidate) 解挂并原样回传答案', async () => {
    const channel = createQuestionChannel();
    const question = makeQuestion();
    const promise = channel.register('s1', question);
    expect(channel.hasPending('s1')).toBe(true);

    const answer: AuthorAnswer = { kind: 'candidate', index: 2, text: '内心自身阻碍' };
    const resolved = channel.resolve('s1', question.questionId, answer);
    await expect(promise).resolves.toBe(answer);
    expect(resolved).toBe(answer);
    expect(channel.hasPending('s1')).toBe(false);
    expect(channel.listPending('s1')).toEqual([]);
  });

  it('resolve(write) 与 resolve(aborted) 同一出口（平级解挂语义）', async () => {
    const channel = createQuestionChannel();
    const q1 = makeQuestion();
    const q2 = makeQuestion();
    const p1 = channel.register('s1', q1);
    const p2 = channel.register('s1', q2);
    channel.resolve('s1', q1.questionId, { kind: 'write', text: '我自己写：两难合并' });
    channel.resolve('s1', q2.questionId, { kind: 'aborted' });
    await expect(p1).resolves.toEqual({ kind: 'write', text: '我自己写：两难合并' });
    await expect(p2).resolves.toEqual({ kind: 'aborted' });
    expect(channel.hasPending('s1')).toBe(false);
  });

  it('未知 questionId / 未知会话 → 响亮抛错（mirror permission.resolvePending）', () => {
    const channel = createQuestionChannel();
    expect(() => channel.resolve('s1', 'nope', { kind: 'aborted' })).toThrow(/not found/);
    const q = makeQuestion();
    channel.register('s1', q);
    expect(() => channel.resolve('s1', 'nope', { kind: 'aborted' })).toThrow(/not found/);
    expect(() => channel.resolve('s2', q.questionId, { kind: 'aborted' })).toThrow(/not found/);
  });
});

describe('questionChannel — multi-slot 并存（w1-probe T1④）', () => {
  it('同会话多问并存，逐问独立解挂互不干扰', async () => {
    const channel = createQuestionChannel();
    const questions = [makeQuestion(), makeQuestion(), makeQuestion()];
    const promises = questions.map((q) => channel.register('s1', q));
    expect(channel.listPending('s1')).toHaveLength(3);

    channel.resolve('s1', questions[1].questionId, { kind: 'write', text: '中间答案' });
    expect(channel.listPending('s1').map((q) => q.questionId)).toEqual([
      questions[0].questionId,
      questions[2].questionId,
    ]);

    channel.resolve('s1', questions[0].questionId, { kind: 'candidate', index: 1, text: '首个' });
    channel.resolve('s1', questions[2].questionId, { kind: 'aborted' });
    const answers = await Promise.all(promises);
    expect(answers[0]).toEqual({ kind: 'candidate', index: 1, text: '首个' });
    expect(answers[1]).toEqual({ kind: 'write', text: '中间答案' });
    expect(answers[2]).toEqual({ kind: 'aborted' });
    expect(channel.hasPending('s1')).toBe(false);
  });

  it('不同会话各自键控（会话隔离）', async () => {
    const channel = createQuestionChannel();
    const q1 = makeQuestion();
    const q2 = makeQuestion();
    const p1 = channel.register('s1', q1);
    const p2 = channel.register('s2', q2);
    expect(channel.hasPending('s1')).toBe(true);
    expect(channel.hasPending('s2')).toBe(true);
    channel.abortSession('s1');
    await expect(p1).resolves.toEqual({ kind: 'aborted' });
    expect(channel.hasPending('s1')).toBe(false);
    expect(channel.hasPending('s2')).toBe(true);
    channel.resolve('s2', q2.questionId, { kind: 'write', text: 'x' });
    await expect(p2).resolves.toEqual({ kind: 'write', text: 'x' });
  });
});

describe('questionChannel — abort 必 resolve（w1-probe T1①/③）', () => {
  it('信号后置：abort 触发 → pending 以 {kind:"aborted"} 解挂 + 条目清空', async () => {
    const channel = createQuestionChannel();
    const controller = new AbortController();
    const promise = channel.register('s1', makeQuestion(), controller.signal);
    controller.abort();
    await expect(promise).resolves.toEqual({ kind: 'aborted' });
    expect(channel.hasPending('s1')).toBe(false);
  });

  it('信号先于登记已竖（竞态窗）：立即按中止解挂，不 emit pending', async () => {
    const events: RuntimeEventPayload[] = [];
    const channel = createQuestionChannel({ emit: (_sid, event) => events.push(event) });
    const controller = new AbortController();
    controller.abort();
    const promise = channel.register('s1', makeQuestion(), controller.signal);
    await expect(promise).resolves.toEqual({ kind: 'aborted' });
    expect(events.some((e) => e.type === 'question_pending')).toBe(false);
    expect(events.some((e) => e.type === 'question_resolved')).toBe(true);
  });

  it('abortSession 全清：逐条 aborted + map 清空（迭代副本防突变）', async () => {
    const channel = createQuestionChannel();
    const promises = [makeQuestion(), makeQuestion(), makeQuestion()].map((q) =>
      channel.register('s1', q),
    );
    channel.abortSession('s1');
    for (const promise of promises) {
      await expect(promise).resolves.toEqual({ kind: 'aborted' });
    }
    expect(channel.listPending('s1')).toEqual([]);
    // 幂等：再清一次零异常。
    expect(() => channel.abortSession('s1')).not.toThrow();
  });

  it('resolve 后监听已摘除：事后 abort 不二次解挂/不二次 persist/emit', async () => {
    const events: RuntimeEventPayload[] = [];
    const persists: number[] = [];
    const channel = createQuestionChannel({
      emit: (_sid, event) => events.push(event),
      persist: (_sid, questions) => persists.push(questions.length),
    });
    const controller = new AbortController();
    const q = makeQuestion();
    const promise = channel.register('s1', q, controller.signal);
    channel.resolve('s1', q.questionId, { kind: 'write', text: '答案' });
    await expect(promise).resolves.toEqual({ kind: 'write', text: '答案' });

    const eventCount = events.length;
    const persistCount = persists.length;
    controller.abort();
    expect(events.length).toBe(eventCount);
    expect(persists.length).toBe(persistCount);
    await expect(promise).resolves.toEqual({ kind: 'write', text: '答案' });
  });
});

describe('questionChannel — persist 三写点 + emit 两变体载荷', () => {
  it('注册/解除/中止都回调 persist，空表 = 全清（0 条）', () => {
    const persistLengths: number[] = [];
    const channel = createQuestionChannel({
      persist: (_sid, questions) => persistLengths.push(questions.length),
    });
    const q1 = makeQuestion();
    const q2 = makeQuestion();
    channel.register('s1', q1);
    channel.register('s1', q2);
    channel.resolve('s1', q1.questionId, { kind: 'aborted' });
    channel.abortSession('s1');
    expect(persistLengths).toEqual([1, 2, 1, 0]);
  });

  it('emit 载荷：question_pending 带 projectPath/candidates；question_resolved 带 answered 语义', () => {
    const events: RuntimeEventPayload[] = [];
    const channel = createQuestionChannel({ emit: (_sid, event) => events.push(event) });
    const q = makeQuestion();
    channel.register('s1', q);
    channel.resolve('s1', q.questionId, { kind: 'candidate', index: 1, text: 'x' });

    const pendingEvent = events.find((e) => e.type === 'question_pending');
    expect(pendingEvent).toBeDefined();
    if (pendingEvent?.type === 'question_pending') {
      expect(pendingEvent.data.questionId).toBe(q.questionId);
      expect(pendingEvent.data.projectPath).toBe('/proj');
      expect(pendingEvent.data.candidates).toHaveLength(2);
    }

    const resolvedEvent = events.find((e) => e.type === 'question_resolved');
    expect(resolvedEvent).toBeDefined();
    if (resolvedEvent?.type === 'question_resolved') {
      expect(resolvedEvent.data.answered).toBe(true);
      expect(resolvedEvent.data.projectPath).toBe('/proj');
    }
  });

  it('中止路径 resolved 事件 answered=false（UI 清卡判据）', () => {
    const events: RuntimeEventPayload[] = [];
    const channel = createQuestionChannel({ emit: (_sid, event) => events.push(event) });
    const controller = new AbortController();
    channel.register('s1', makeQuestion(), controller.signal);
    controller.abort();
    const resolved = events.find((e) => e.type === 'question_resolved');
    expect(resolved?.type === 'question_resolved' && resolved.data.answered).toBe(false);
  });

  it('缺省 options：零 emit / 零 persist 不炸（库内默认静默）', async () => {
    const channel = createQuestionChannel();
    const spy = vi.fn();
    const q = makeQuestion();
    const promise = channel.register('s1', q);
    channel.resolve('s1', q.questionId, { kind: 'write', text: 'y' });
    await expect(promise).resolves.toEqual({ kind: 'write', text: 'y' });
    expect(spy).not.toHaveBeenCalled();
  });
});

// ── CR-4（2026-09-23 CR 批 A，回调防护）+ CR-5（重复注册孤儿 promise）──
describe('questionChannel — CR-4 消费者异常不打断通道链 / CR-5 重复登记', () => {
  it('CR-4：emit/persist 消费者抛错 → register/resolve 照常走完（promise 正常解挂）', async () => {
    const channel = createQuestionChannel({
      emit: () => {
        throw new Error('emit consumer boom');
      },
      persist: () => {
        throw new Error('persist consumer boom');
      },
    });
    const q = makeQuestion();
    const promise = channel.register('s1', q); // register 内 persist/emit 抛错 → 被吞，登记完成
    expect(channel.hasPending('s1')).toBe(true);
    channel.resolve('s1', q.questionId, { kind: 'write', text: '答案' }); // settle 内抛错 → 被吞
    await expect(promise).resolves.toEqual({ kind: 'write', text: '答案' });
    expect(channel.hasPending('s1')).toBe(false);
    expect(channel.listPending('s1')).toEqual([]);
  });

  it('CR-4：abortSession 循环不被消费者异常打断——逐条都解挂（孤儿拦截）', async () => {
    let emitCalls = 0;
    const channel = createQuestionChannel({
      emit: () => {
        emitCalls += 1;
        throw new Error('boom');
      },
    });
    const promises = [makeQuestion(), makeQuestion(), makeQuestion()].map((q) =>
      channel.register('s1', q),
    );
    expect(() => channel.abortSession('s1')).not.toThrow();
    for (const promise of promises) {
      await expect(promise).resolves.toEqual({ kind: 'aborted' });
    }
    expect(emitCalls).toBeGreaterThan(0); // 消费者确实抛了——循环是被防护住而非没触发
    expect(channel.hasPending('s1')).toBe(false);
  });

  it('CR-4：信号后置 abort 路径同样防护（监听触发的 settle 抛错不上抛进 AbortSignal 流程）', async () => {
    const channel = createQuestionChannel({
      persist: () => {
        throw new Error('persist boom');
      },
    });
    const controller = new AbortController();
    const promise = channel.register('s1', makeQuestion(), controller.signal);
    expect(() => controller.abort()).not.toThrow();
    await expect(promise).resolves.toEqual({ kind: 'aborted' });
    expect(channel.hasPending('s1')).toBe(false);
  });

  it('CR-5：同 questionId 重复登记 → 旧 promise 以 aborted 解挂（无孤儿）+ 新 pending 生效', async () => {
    const events: RuntimeEventPayload[] = [];
    const channel = createQuestionChannel({ emit: (_sid, event) => events.push(event) });
    const question = makeQuestion();
    const oldPromise = channel.register('s1', question);
    const newPromise = channel.register('s1', question); // 同 id 再登记（重复面）
    // 旧 promise 解挂（aborted）——等它的是上一次工具 await，永不 settle = run 永卡。
    await expect(oldPromise).resolves.toEqual({ kind: 'aborted' });
    expect(channel.hasPending('s1')).toBe(true);
    expect(channel.listPending('s1')).toHaveLength(1);
    // 新 pending 正常等答。
    channel.resolve('s1', question.questionId, { kind: 'write', text: '新答案' });
    await expect(newPromise).resolves.toEqual({ kind: 'write', text: '新答案' });
    // 事件面：新 pending 一次 + 旧 aborted resolved + 新答案 resolved。
    const pendingEvents = events.filter((e) => e.type === 'question_pending');
    expect(pendingEvents).toHaveLength(2);
    const resolvedEvents = events.filter((e) => e.type === 'question_resolved');
    expect(resolvedEvents).toHaveLength(2);
    expect(resolvedEvents[0]?.type === 'question_resolved' && resolvedEvents[0].data.answered).toBe(
      false,
    );
    expect(resolvedEvents[1]?.type === 'question_resolved' && resolvedEvents[1].data.answered).toBe(
      true,
    );
  });
});
