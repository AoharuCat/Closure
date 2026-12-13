import { randomUUID } from 'node:crypto';
import { parseJsonLoose, type ModelRef } from '@closure/shared-contracts';
import { logger } from '../logger';
import type { generate } from '../provider/ipc-provider';
import type { SessionMessage } from '../types';
import {
  isRecommendationControlFailure,
  withRecommendationDeadline,
  type RecommendationDeadlineCall,
} from './recommendationDeadline';

/** 超时降级后的短冷却 TTL（60s），避免瞬时拥塞把建议型预检锁死 15 分钟。 */
export const RECOMMENDATION_TIMEOUT_COOLDOWN_MS = 60_000;

export interface RecommendationJudgeCall extends RecommendationDeadlineCall {
  generate: typeof generate;
  modelRef: ModelRef | undefined;
  sessionId?: string;
  projectPath?: string;
  timeoutMs?: number;
  /** 同步前置预检可限制为 1 次尝试；默认 2 次且严格共享同一总 deadline。 */
  maxAttempts?: 1 | 2;
  validateSource?: () => void;
}

export type RecommendationJudgeCacheEntry<TItem> =
  | { kind: 'ok'; items: TItem[] }
  | { kind: 'failed'; failedAt: number; ttlMs?: number };

type JudgeFailureKind = 'format' | 'service';

function judgeFailureFeedbackText(kind: JudgeFailureKind, detail: string): string {
  const cause = kind === 'service' ? `调用未成功（${detail}）` : `输出无法采用（${detail}）`;
  return `你上次的${cause}。请只输出符合要求的纯 JSON 对象，不要包含任何解释文字、markdown 代码围栏或多余内容。`;
}

function parseJsonCandidates<TItem, TContext>(
  content: string,
  parseJsonCandidate: (parsed: unknown, context: TContext) => TItem[] | undefined,
  context: TContext,
): TItem[] | undefined {
  let matched: TItem[] | undefined;
  parseJsonLoose(content, {
    root: 'any',
    accept: (parsed) => {
      const items = parseJsonCandidate(parsed, context);
      if (items === undefined) return false;
      matched = items;
      return true;
    },
  });
  return matched;
}

export interface RecommendationJudgeEngineOptions<TItem, TContext = void> {
  logPrefix: string;
  taskType: string;
  systemPrompt: string;
  httpTimeoutMs: number;
  defaultFailureTtlMs: number;
  timeoutFailureTtlMs?: number;
  cacheCap?: number;
  formatFailureDetail: string;
  parseJsonCandidate: (parsed: unknown, context: TContext) => TItem[] | undefined;
}

export interface RecommendationJudgeEngine<TItem, TContext = void> {
  generate(params: {
    fingerprint: string;
    userPrompt: string;
    context: TContext;
    call: RecommendationJudgeCall;
    onSuccess?: (info: { items: TItem[]; startedAt: number }) => void;
  }): Promise<TItem[] | undefined>;
  lookup(fingerprint: string): RecommendationJudgeCacheEntry<TItem> | undefined;
  setFailureTtlForTest(ms: number | undefined): void;
  clearForTest(): void;
}

function awaitWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | undefined> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function createRecommendationJudgeEngine<TItem, TContext = void>(
  options: RecommendationJudgeEngineOptions<TItem, TContext>,
): RecommendationJudgeEngine<TItem, TContext> {
  const cacheCap = options.cacheCap ?? 32;
  const cache = new Map<string, RecommendationJudgeCacheEntry<TItem>>();
  let failureTtlMsForTest: number | undefined;

  interface Producer {
    controller: AbortController;
    owner: RecommendationJudgeCall;
    subscribers: number;
    promise: Promise<TItem[] | undefined>;
  }
  const inflight = new Map<string, Set<Producer>>();

  function recordCache(fingerprint: string, entry: RecommendationJudgeCacheEntry<TItem>): void {
    cache.delete(fingerprint);
    cache.set(fingerprint, entry);
    while (cache.size > cacheCap) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function lookup(fingerprint: string): RecommendationJudgeCacheEntry<TItem> | undefined {
    const entry = cache.get(fingerprint);
    if (!entry) return undefined;
    if (
      entry.kind === 'failed' &&
      Date.now() - entry.failedAt >
        (failureTtlMsForTest ?? entry.ttlMs ?? options.defaultFailureTtlMs)
    ) {
      cache.delete(fingerprint);
      return undefined;
    }
    cache.delete(fingerprint);
    cache.set(fingerprint, entry);
    return entry;
  }

  async function runProducer(
    fingerprint: string,
    userPrompt: string,
    context: TContext,
    call: RecommendationJudgeCall,
  ): Promise<TItem[] | undefined> {
    const attemptWithRetry = async (signal: AbortSignal): Promise<TItem[] | undefined> => {
      const attemptMessages: SessionMessage[] = [
        { id: randomUUID(), role: 'user', content: userPrompt, createdAt: Date.now() },
      ];
      let lastFailureKind: JudgeFailureKind = 'format';
      let lastFailureDetail = '';
      const maxAttempts = call.maxAttempts === 1 ? 1 : 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        signal.throwIfAborted();
        call.validateSource?.();
        let lastAssistantOutput: string | undefined;
        try {
          const result = await call.generate(attemptMessages, options.systemPrompt, [], signal, {
            modelRef: call.modelRef,
            sessionId: call.sessionId,
            taskType: options.taskType,
          });
          signal.throwIfAborted();
          call.validateSource?.();
          const parsed = parseJsonCandidates(result.content, options.parseJsonCandidate, context);
          if (parsed) return parsed;
          lastAssistantOutput = result.content;
          lastFailureKind = 'format';
          lastFailureDetail = options.formatFailureDetail;
        } catch (err) {
          signal.throwIfAborted();
          if (isRecommendationControlFailure(err)) throw err;
          lastFailureKind = 'service';
          lastFailureDetail = '网络或服务错误';
          logger.warn(
            { attempt, err: err instanceof Error ? err.message : String(err) },
            `${options.logPrefix}: attempt failed`,
          );
        }
        if (attempt < maxAttempts) {
          if (lastAssistantOutput !== undefined) {
            attemptMessages.push({
              id: randomUUID(),
              role: 'assistant',
              content: lastAssistantOutput,
              createdAt: Date.now(),
            });
          }
          attemptMessages.push({
            id: randomUUID(),
            role: 'user',
            content: judgeFailureFeedbackText(lastFailureKind, lastFailureDetail),
            createdAt: Date.now(),
          });
        }
      }
      return undefined;
    };

    try {
      const {
        value: raced,
        timeoutMs,
        timedOut,
      } = await withRecommendationDeadline(call, options.httpTimeoutMs, attemptWithRetry);
      call.signal?.throwIfAborted();
      if (timedOut) {
        const cooldownMs = options.timeoutFailureTtlMs ?? RECOMMENDATION_TIMEOUT_COOLDOWN_MS;
        logger.warn(
          { timeoutMs, cooldownMs },
          `${options.logPrefix}: timed out → degraded (短冷却 ${Math.round(cooldownMs / 1000)}s 后可自然重试，不阻塞主对话)`,
        );
        recordCache(fingerprint, { kind: 'failed', failedAt: Date.now(), ttlMs: cooldownMs });
        return undefined;
      }
      if (!raced) {
        recordCache(fingerprint, { kind: 'failed', failedAt: Date.now() });
        return undefined;
      }
      call.validateSource?.();
      recordCache(fingerprint, { kind: 'ok', items: raced });
      return raced;
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        `${options.logPrefix}: generate threw → degraded (同指纹失败缓存)`,
      );
      if (!call.signal?.aborted) recordCache(fingerprint, { kind: 'failed', failedAt: Date.now() });
      return undefined;
    }
  }

  async function generateJudge(params: {
    fingerprint: string;
    userPrompt: string;
    context: TContext;
    call: RecommendationJudgeCall;
    onSuccess?: (info: { items: TItem[]; startedAt: number }) => void;
  }): Promise<TItem[] | undefined> {
    const { fingerprint, userPrompt, context, call, onSuccess } = params;
    if (
      call.signal?.aborted ||
      (call.timeoutMs !== undefined && (!Number.isFinite(call.timeoutMs) || call.timeoutMs <= 0))
    ) {
      return undefined;
    }
    const startedAt = Date.now();
    const group = inflight.get(fingerprint) ?? new Set<Producer>();
    let producer = [...group].find(
      (entry) =>
        entry.owner.signal === call.signal &&
        entry.owner.sessionId === call.sessionId &&
        entry.owner.projectPath === call.projectPath &&
        entry.owner.generate === call.generate &&
        entry.owner.validateSource === call.validateSource &&
        entry.owner.maxAttempts === call.maxAttempts &&
        entry.owner.modelRef?.keyId === call.modelRef?.keyId &&
        entry.owner.modelRef?.modelId === call.modelRef?.modelId,
    );
    if (producer === undefined) {
      const controller = new AbortController();
      const onOwnerAbort = () => controller.abort(call.signal?.reason);
      call.signal?.addEventListener('abort', onOwnerAbort, { once: true });
      const owner = {
        ...call,
        modelRef: call.modelRef === undefined ? undefined : { ...call.modelRef },
      };
      const created: Producer = {
        controller,
        owner,
        subscribers: 0,
        promise: runProducer(fingerprint, userPrompt, context, {
          ...owner,
          signal: controller.signal,
          timeoutMs: undefined,
        }).finally(() => {
          call.signal?.removeEventListener('abort', onOwnerAbort);
          group.delete(created);
          if (group.size === 0 && inflight.get(fingerprint) === group) inflight.delete(fingerprint);
        }),
      };
      group.add(created);
      inflight.set(fingerprint, group);
      producer = created;
    }
    producer.subscribers += 1;
    const shared = producer.promise;
    let items: TItem[] | undefined;
    try {
      items =
        call.timeoutMs !== undefined
          ? (await withRecommendationDeadline(call, options.httpTimeoutMs, () => shared)).value
          : await awaitWithAbortSignal(shared, call.signal);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        `${options.logPrefix}: subscriber cancelled or route unavailable`,
      );
      return undefined;
    } finally {
      producer.subscribers -= 1;
      if (producer.subscribers === 0 && group.has(producer)) {
        group.delete(producer);
        if (group.size === 0 && inflight.get(fingerprint) === group) inflight.delete(fingerprint);
        producer.controller.abort(
          new DOMException('No recommendation subscribers remain', 'AbortError'),
        );
      }
    }
    if (call.signal?.aborted) return undefined;
    if (items !== undefined) {
      call.validateSource?.();
      onSuccess?.({ items, startedAt });
    }
    return items;
  }

  return {
    generate: generateJudge,
    lookup,
    setFailureTtlForTest(ms: number | undefined): void {
      failureTtlMsForTest = ms;
    },
    clearForTest(): void {
      for (const group of inflight.values()) {
        for (const producer of group) producer.controller.abort();
      }
      cache.clear();
      inflight.clear();
      failureTtlMsForTest = undefined;
    },
  };
}
