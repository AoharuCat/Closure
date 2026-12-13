import type {
  AuthorAnswer,
  PendingQuestionEventData,
  PendingQuestionState,
  QuestionResolvedEventData,
  RuntimeEventPayload,
} from '../types';
import { logger } from '../logger';

interface PendingQuestionEntry {
  state: PendingQuestionState;
  resolve: (answer: AuthorAnswer) => void;
  /** abort 监听句柄——settle 时摘除（resolve 路径防监听泄漏；{once:true} 下 abort 自_fire后摘除为 no-op）。 */
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface PendingQuestionChannelOptions {
  /** 事件出口（question_pending / question_resolved）——缺省不发（库内默认静默）。 */
  emit?: (sessionId: string, event: RuntimeEventPayload) => void;
  /** meta 镜像写点（注册/解除/中止三处回调；空表 = 全清语义）。缺省不持久化。 */
  persist?: (sessionId: string, questions: PendingQuestionState[]) => void;
}

export interface PendingQuestionChannel {
  refresh(sessionId: string, questionId: string): void;
  /**
   * 登记提问并返回挂起 promise。abort 信号传入时：信号已竖 → 立即以 aborted 解挂；
   * 后续 abort → 监听解挂（监听在 settle 时摘除，无泄漏）。
   */
  register(
    sessionId: string,
    question: Omit<PendingQuestionState, 'sessionId'>,
    abort?: AbortSignal,
  ): Promise<AuthorAnswer>;
  /** 提交答案解挂（候选/自写/aborted 均走此）。找不到该 questionId → 响亮抛错（mirror permission.resolvePending）。 */
  resolve(sessionId: string, questionId: string, answer: AuthorAnswer): AuthorAnswer;
  listPending(sessionId: string): PendingQuestionState[];
  hasPending(sessionId: string): boolean;
  /** 中止/清理该会话全部 pending（逐条以 aborted 解挂 + 清 meta 镜像 + 逐条发 resolved 事件）。幂等。 */
  abortSession(sessionId: string): void;
}

function toPendingEventData(state: PendingQuestionState): PendingQuestionEventData {
  return {
    questionId: state.questionId,
    question: state.question,
    ...(state.readContextChoices !== undefined
      ? { readContextChoices: state.readContextChoices }
      : {}),
    ...(state.ordinalDomains !== undefined ? { ordinalDomains: state.ordinalDomains } : {}),
    ...(state.readContextQuestion !== undefined
      ? { readContextQuestion: state.readContextQuestion }
      : {}),
    ...(state.discussionPlan ? { discussionPlan: state.discussionPlan } : {}),
    ...(state.candidates ? { candidates: state.candidates } : {}),
    projectPath: state.projectPath,
  };
}

function toResolvedEventData(
  state: PendingQuestionState,
  answered: boolean,
): QuestionResolvedEventData {
  return {
    questionId: state.questionId,
    projectPath: state.projectPath,
    answered,
  };
}

/**
 * CR-4（2026-09-23 CR 批 A，回调防护）：emit/persist 消费者异常不打断通道链。settle 的
 * 解挂→清写→广播链与 abortSession 的逐条循环必须走完——回调抛错若上抛，abortSession 循环
 * 中断 → 余下 pending 成孤儿（工具 promise 永不 settle，run 永卡）。warn 留痕（「不破循环」
 * 不等于无痕迹——系统性死通道须可从日志辨认，mirror 链观测发射纪律）。
 */
function safeChannelCallback(stage: 'emit' | 'persist', invoke: () => void): void {
  try {
    invoke();
  } catch (err) {
    logger.warn(
      { stage, err: err instanceof Error ? err.message : String(err) },
      'questionChannel consumer callback failed (ignored — channel chain continues)',
    );
  }
}

export function createQuestionChannel(
  options: PendingQuestionChannelOptions = {},
): PendingQuestionChannel {
  const pendingBySession = new Map<string, Map<string, PendingQuestionEntry>>();
  const { emit, persist } = options;

  const listPending = (sessionId: string): PendingQuestionState[] =>
    [...(pendingBySession.get(sessionId)?.values() ?? [])].map((entry) => entry.state);

  /** 单条解挂（唯一出口——Map 清除 / 监听摘除 / persist 清写 / resolved 事件全在此，防路径分叉漂移）。 */
  const settle = (sessionId: string, entry: PendingQuestionEntry, answer: AuthorAnswer): void => {
    const map = pendingBySession.get(sessionId);
    if (!map || map.get(entry.state.questionId) !== entry) return; // 已解挂 / 非本通道条目——幂等静默
    map.delete(entry.state.questionId);
    if (map.size === 0) pendingBySession.delete(sessionId);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    entry.resolve(answer);
    if (persist) safeChannelCallback('persist', () => persist(sessionId, listPending(sessionId)));
    if (emit) {
      safeChannelCallback('emit', () =>
        emit(sessionId, {
          type: 'question_resolved',
          data: toResolvedEventData(entry.state, answer.kind !== 'aborted'),
        }),
      );
    }
  };

  return {
    refresh(sessionId, questionId) {
      const current = pendingBySession.get(sessionId)?.get(questionId);
      if (!current) return; // It may already have been answered or cancelled after publication.
      if (emit)
        safeChannelCallback('emit', () =>
          emit(sessionId, { type: 'question_pending', data: toPendingEventData(current.state) }),
        );
    },
    register(sessionId, question, abort) {
      const state: PendingQuestionState = { ...question, sessionId };
      const existing = pendingBySession.get(sessionId)?.get(state.questionId);
      if (existing) {
        settle(sessionId, existing, { kind: 'aborted' });
      }
      let entry!: PendingQuestionEntry;
      const promise = new Promise<AuthorAnswer>((resolve) => {
        entry = { state, resolve };
      });
      const map = pendingBySession.get(sessionId) ?? new Map<string, PendingQuestionEntry>();
      pendingBySession.set(sessionId, map);
      map.set(state.questionId, entry);

      if (abort) {
        if (abort.aborted) {
          // 信号先于登记已竖（竞态窗）：直接按中止解挂——不 emit pending（无人会答）。
          settle(sessionId, entry, { kind: 'aborted' });
          return promise;
        }
        const onAbort = (): void => settle(sessionId, entry, { kind: 'aborted' });
        entry.signal = abort;
        entry.onAbort = onAbort;
        abort.addEventListener('abort', onAbort, { once: true });
      }

      if (persist) safeChannelCallback('persist', () => persist(sessionId, listPending(sessionId)));
      if (emit) {
        safeChannelCallback('emit', () =>
          emit(sessionId, { type: 'question_pending', data: toPendingEventData(state) }),
        );
      }
      return promise;
    },

    resolve(sessionId, questionId, answer) {
      const map = pendingBySession.get(sessionId);
      const entry = map?.get(questionId);
      if (!entry) {
        throw new Error(`pending question "${questionId}" not found for session "${sessionId}"`);
      }
      settle(sessionId, entry, answer);
      return answer;
    },

    listPending,

    hasPending(sessionId) {
      return (pendingBySession.get(sessionId)?.size ?? 0) > 0;
    },

    abortSession(sessionId) {
      const map = pendingBySession.get(sessionId);
      if (!map) return;
      // settle 会删 map 条目——迭代副本防遍历突变。
      for (const entry of [...map.values()]) {
        settle(sessionId, entry, { kind: 'aborted' });
      }
    },
  };
}
