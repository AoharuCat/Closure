import type { ModelRef } from '@closure/shared-contracts';

/** Independent wall-clock budgets per pre-write consultation stage (research and council each start a fresh timer). */
export const PREWRITE_CONSULTATION_LIMITS = {
  researchMaxRounds: 8,
  councilMaxRounds: 4,
  researchTimeoutMs: 240_000,
  councilTimeoutMs: 240_000,
} as const;

export function resolveEffectiveMaxRounds(
  budgetMaxRounds: number,
  requestedMaxRounds?: number,
): number {
  if (
    typeof requestedMaxRounds === 'number' &&
    Number.isInteger(requestedMaxRounds) &&
    requestedMaxRounds >= 1
  ) {
    return Math.min(budgetMaxRounds, requestedMaxRounds);
  }
  return budgetMaxRounds;
}

export function combineAbortSignals(
  a: AbortSignal,
  b?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!b || a === b) return { signal: a, cleanup: () => {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([a, b]), cleanup: () => {} };
  }
  const controller = new AbortController();
  const forward = (src: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(src.reason);
  };
  if (a.aborted) {
    forward(a);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (b.aborted) {
    forward(b);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onA = () => forward(a);
  const onB = () => forward(b);
  a.addEventListener('abort', onA, { once: true });
  b.addEventListener('abort', onB, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a.removeEventListener('abort', onA);
      b.removeEventListener('abort', onB);
    },
  };
}

export function createStageTimeoutSignal(
  parentSignal: AbortSignal,
  timeoutMs?: number,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { signal: parentSignal, didTimeout: () => false, cleanup: () => {} };
  }
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    if (!parentSignal.aborted) {
      timedOut = true;
      timeoutController.abort(new DOMException('pre-write consultation timed out', 'TimeoutError'));
    }
  }, Math.floor(timeoutMs));
  const combined = combineAbortSignals(parentSignal, timeoutController.signal);
  return {
    signal: combined.signal,
    didTimeout: () => timedOut && !parentSignal.aborted,
    cleanup: () => {
      clearTimeout(timer);
      combined.cleanup();
    },
  };
}

export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException('chain consultation aborted', 'AbortError'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('chain consultation aborted', 'AbortError'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export interface CouncilMemberDigest {
  perspective: string;
  direction?: string;
  reasoning?: string;
  elaboration?: string;
  raw: string;
  modelRef?: ModelRef;
}

export function parseCouncilMemberLines(
  perspective: string,
  raw: string,
  modelRef?: ModelRef,
): CouncilMemberDigest {
  const dirMatch = raw.match(/(?:^|\n)\s*方向[：:]\s*(.+)/);
  const reasonMatch = raw.match(
    /(?:^|\n)\s*理由[：:]\s*([^\n]+(?:\n(?!\s*(?:方向|展开)[：:])[^\n]+)*)/,
  );
  const elabMatch = raw.match(
    /(?:^|\n)\s*展开[：:]\s*([^\n]+(?:\n(?!\s*(?:方向|理由)[：:])[^\n]+)*)/,
  );
  return {
    perspective,
    ...(dirMatch?.[1]?.trim() ? { direction: dirMatch[1].trim() } : {}),
    ...(reasonMatch?.[1]?.trim() ? { reasoning: reasonMatch[1].trim() } : {}),
    ...(elabMatch?.[1]?.trim() ? { elaboration: elabMatch[1].trim() } : {}),
    raw: raw.trim(),
    ...(modelRef ? { modelRef } : {}),
  };
}

export function synthesizePlotCouncilResolution(
  topic: string,
  opinions: readonly CouncilMemberDigest[],
): string {
  const lines: string[] = [
    '《议会会诊决议》',
    `- 会诊议题：${topic.trim()}`,
    `- 参会席位：共 ${opinions.length} 席只读多视角联合会诊`,
    '',
  ];
  for (let i = 0; i < opinions.length; i++) {
    const op = opinions[i]!;
    const modelNote = op.modelRef ? `（${op.modelRef.modelId}）` : '';
    lines.push(`### 席位 ${i + 1} · ${op.perspective}${modelNote}`);
    if (op.direction) lines.push(`- 方向：${op.direction}`);
    if (op.reasoning) lines.push(`- 理由：${op.reasoning}`);
    if (op.elaboration) lines.push(`- 执行细节：${op.elaboration}`);
    if (!op.direction && !op.reasoning) {
      lines.push(`- 意见摘要：${op.raw.slice(0, 600)}`);
    }
    lines.push('');
  }
  const actionPoints = opinions
    .map((o, i) => `(${i + 1}) [${o.perspective}] ${o.direction ?? o.raw.slice(0, 140)}`)
    .join('；');
  lines.push(`- 综合执行收束：写作与终审须同时兼顾以上三视角关键锚点——${actionPoints}`);
  return lines.join('\n');
}
