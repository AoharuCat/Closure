import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PiNativeEnhancedGoalRunResult, ResolvedModel } from '@closure/shared-contracts';
import { DocSummaryEnhancedPendingError, resolveDocSummary } from '../main/db/docSummary';
import {
  getDocSummaryNativeRouter,
  setDocSummaryNativeRouter,
} from '../main/db/docSummaryNativeRoute';
import type {
  DocSummaryIndexPublication,
  DocSummaryTarget,
  DocSummaryNativeContext,
  DocSummaryNativeRouter,
} from '../main/db/docSummaryNativeRoute';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn }) }));

const model: ResolvedModel = {
  keyId: 'fixture-key',
  modelId: 'fixture-summary',
  protocol: 'openai-compatible',
  baseUrl: 'http://localhost:0',
  apiKey: 'fixture-only',
  capability: 'text',
};
const body = '# Reference\nSource material';
const empty = { text: null, source: null, hash: null };

function context(): DocSummaryNativeContext {
  return {
    projectPath: path.resolve('native-summary-fixture'),
    originalRequestId: 'original-turn-fixture',
    origin: { sessionId: 'original-session-fixture', requireNativeParent: true },
    runPlan: { planId: 'original-plan-fixture' },
    abortSignal: new AbortController().signal,
    maxOutputTokens: 128,
  };
}

const target: DocSummaryTarget = {
  version: 1,
  kind: 'setting-md',
  projectId: 'project',
  settingId: 'reference',
  filePath: path.resolve('native-summary-fixture/settings/reference.md'),
  relativePath: 'settings/reference.md',
  fileSha256: 'a'.repeat(64),
  bodySha256: createHash('sha256').update(body).digest('hex'),
  assemblyHash: 'b'.repeat(64),
  baselineSha256: 'c'.repeat(64),
  source: '{}',
  baseline: { projection: 'null', vectors: '[]' },
};
function publication(): DocSummaryIndexPublication {
  return {
    assertCurrent() {},
    publish: vi.fn(async () => ({ committed: true })),
    validatePublished: vi.fn(async () => true),
  };
}
function input(nativeContext: DocSummaryNativeContext = context()) {
  return {
    curated: undefined,
    body,
    existing: undefined,
    resolveModel: () => model,
    nativeRoute: {
      projectPath: nativeContext.projectPath,
      docKey: 'reference',
      context: nativeContext,
      target,
      indexPublication: publication(),
    },
    logLabel: 'summary fixture',
  };
}

afterEach(() => {
  setDocSummaryNativeRouter(undefined);
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('native document summary caller contract (wiring fixtures, no host authority claim)', () => {
  it('preserves curated and current generated summaries without resolving a model or authority', async () => {
    const resolveModel = vi.fn(() => {
      throw new Error('Must not resolve');
    });
    const summaryHash = createHash('sha256').update(body).digest('hex');
    expect(
      await resolveDocSummary({
        ...input(),
        curated: 'Curated',
        resolveModel,
        nativeRoute: undefined,
      }),
    ).toEqual({
      text: 'Curated',
      source: 'curated',
      hash: summaryHash,
    });
    expect(
      await resolveDocSummary({
        ...input(),
        resolveModel,
        nativeRoute: undefined,
        existing: {
          summary_text: 'Cached',
          summary_source: 'generated',
          summary_hash: summaryHash,
        },
      }),
    ).toEqual({ text: 'Cached', source: 'generated', hash: summaryHash });
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it.each(['curated', 'generated'])(
    'does not reuse a removed or stale %s summary',
    async (source) => {
      const result = await resolveDocSummary({
        ...input(),
        nativeRoute: undefined,
        existing: {
          summary_text: 'Stale',
          summary_source: source,
          summary_hash:
            source === 'curated'
              ? createHash('sha256').update(body).digest('hex')
              : 'old-body-hash',
        },
      });
      expect(result).toEqual(empty);
    },
  );

  it('preserves blank-body and missing-model behavior', async () => {
    const router = vi.fn<DocSummaryNativeRouter>(async () => ({
      kind: 'candidate',
      text: 'Must not run',
    }));
    setDocSummaryNativeRouter(router);
    expect(await resolveDocSummary({ ...input(), body: ' \n ' })).toEqual(empty);
    expect(await resolveDocSummary({ ...input(), resolveModel: () => null })).toEqual(empty);
    expect(router).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('forwards the original references and body, normalizes text, and fingerprints the actual source', async () => {
    const original = context();
    const router = vi.fn<DocSummaryNativeRouter>(async () => ({
      kind: 'candidate',
      text: ' One\n line \nsummary ',
    }));
    setDocSummaryNativeRouter(router);
    const result = await resolveDocSummary(input(original));
    expect(result).toEqual({
      text: 'One line summary',
      source: 'generated',
      hash: createHash('sha256').update(body).digest('hex'),
    });
    expect(router).toHaveBeenCalledOnce();
    const routed = router.mock.calls[0]![0];
    expect(routed).toMatchObject({
      projectPath: original.projectPath,
      docKey: 'reference',
      originalRequestId: original.originalRequestId,
      origin: original.origin,
      runPlan: original.runPlan,
      maxOutputTokens: 128,
      model,
      body,
    });
    expect(routed.origin).toBe(original.origin);
    expect(routed.runPlan).toBe(original.runPlan);
    expect(routed.abortSignal.aborted).toBe(false);
  });

  it.each([
    ['no association', (value: ReturnType<typeof input>) => ({ ...value, nativeRoute: undefined })],
    [
      'no original context',
      (value: ReturnType<typeof input>) => ({
        ...value,
        nativeRoute: { ...value.nativeRoute, context: undefined },
      }),
    ],
  ] as const)(
    'silently short-circuits background rescan with zero warn for %s',
    async (_name, change) => {
      const router = vi.fn<DocSummaryNativeRouter>(async () => ({
        kind: 'candidate',
        text: 'Must not run',
      }));
      setDocSummaryNativeRouter(router);
      expect(await resolveDocSummary(change(input()))).toEqual(empty);
      expect(router).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'foreign project',
      'project-association-mismatch',
      (value: ReturnType<typeof input>) => ({
        ...value,
        nativeRoute: { ...value.nativeRoute, projectPath: path.resolve('other-project') },
      }),
    ],
    [
      'blank source key',
      'project-association-mismatch',
      (value: ReturnType<typeof input>) => ({
        ...value,
        nativeRoute: { ...value.nativeRoute, docKey: '' },
      }),
    ],
  ] as const)('degrades before routing for %s', async (_name, reason, change) => {
    const router = vi.fn<DocSummaryNativeRouter>(async () => ({
      kind: 'candidate',
      text: 'Must not run',
    }));
    setDocSummaryNativeRouter(router);
    expect(await resolveDocSummary(change(input()))).toEqual(empty);
    expect(router).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[0]?.err).toBeInstanceOf(Error);
    expect((warn.mock.calls[0]?.[0]?.err as Error).message).toBe(`doc-summary:${reason}`);
    expect(warn.mock.calls[0]?.[1]).toBe('doc-summary-failed');
  });

  it.each(['session', 'plan', 'request', 'parent', 'cap'] as const)(
    'refuses missing/invalid original %s before routing',
    async (kind) => {
      const original = context();
      const invalid =
        kind === 'session'
          ? { ...original, origin: { ...original.origin, sessionId: '' } }
          : kind === 'plan'
            ? { ...original, runPlan: { planId: '' } }
            : kind === 'request'
              ? { ...original, originalRequestId: '' }
              : kind === 'parent'
                ? { ...original, origin: { ...original.origin, requireNativeParent: false } }
                : { ...original, maxOutputTokens: Infinity };
      const router = vi.fn<DocSummaryNativeRouter>(async () => ({
        kind: 'candidate',
        text: 'Must not run',
      }));
      setDocSummaryNativeRouter(router);
      expect(await resolveDocSummary(input(invalid as DocSummaryNativeContext))).toEqual(empty);
      expect(router).not.toHaveBeenCalled();
    },
  );

  it('degrades on model resolution or missing native router without throwing', async () => {
    expect(
      await resolveDocSummary({
        ...input(),
        resolveModel: () => {
          throw new Error('model-resolution-failed');
        },
      }),
    ).toEqual(empty);
    expect(warn.mock.calls[0]?.[0]?.err).toBeInstanceOf(Error);
    expect((warn.mock.calls[0]?.[0]?.err as Error).message).toBe('model-resolution-failed');
    expect(warn.mock.calls[0]?.[1]).toBe('doc-summary-failed');
    expect(await resolveDocSummary(input())).toEqual(empty);
    expect(warn.mock.calls[1]?.[0]?.err).toBeInstanceOf(Error);
    expect((warn.mock.calls[1]?.[0]?.err as Error).message).toBe(
      'doc-summary:native-router-unavailable',
    );
    expect(warn.mock.calls[1]?.[1]).toBe('doc-summary-failed');
  });

  it.each([
    undefined,
    ' \n ',
    new Error('provider-unavailable'),
    new Error('doc-summary:original-request-reference-unsupported'),
  ])('preserves unarmed best-effort without a second call: %s', async (response) => {
    const router = vi.fn<DocSummaryNativeRouter>(async () => {
      if (response instanceof Error) throw response;
      return response === undefined ? undefined : { kind: 'candidate', text: response };
    });
    setDocSummaryNativeRouter(router);
    expect(await resolveDocSummary(input())).toEqual(empty);
    expect(router).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[1]).toBe('doc-summary-failed');
    if (response instanceof Error) {
      expect(warn.mock.calls[0]?.[0]?.err).toBe(response);
    }
  });

  it.each([
    'pi one-shot: run-budget-exceeded: original ceiling',
    'pi one-shot: model request admission denied: run-budget-accounting-indeterminable',
    'pi one-shot: turn-parent-conversation-cancelled',
    'pi one-shot: aborted',
  ])('propagates the actual native control boundary in an unarmed call: %s', async (message) => {
    const failure = new Error(message);
    setDocSummaryNativeRouter(async () => {
      throw failure;
    });
    await expect(resolveDocSummary(input())).rejects.toBe(failure);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the ordinary single-shot 30s policy and treats its timeout as best-effort', async () => {
    const controller = new AbortController();
    const timeout = AbortSignal.abort(new DOMException('Single shot expired', 'TimeoutError'));
    const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout);
    const router = vi.fn<DocSummaryNativeRouter>(async () => ({
      kind: 'candidate',
      text: 'Late text',
    }));
    setDocSummaryNativeRouter(router);
    try {
      expect(
        await resolveDocSummary(input({ ...context(), abortSignal: controller.signal })),
      ).toEqual(empty);
      expect(timer).toHaveBeenCalledWith(30_000);
      expect(router).not.toHaveBeenCalled();
      expect(controller.signal.aborted).toBe(false);
    } finally {
      timer.mockRestore();
    }
  });

  it.each(['pi one-shot: aborted', 'pi one-shot: run-budget-exceeded: original ceiling'])(
    'distinguishes an expired ordinary single shot from real native control: %s',
    async (message) => {
      const original = context();
      const deadline = new AbortController();
      const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
      const failure = new Error(message);
      setDocSummaryNativeRouter(async () => {
        deadline.abort(new DOMException('Single shot expired', 'TimeoutError'));
        throw failure;
      });
      try {
        const pending = resolveDocSummary(input(original));
        if (message === 'pi one-shot: aborted') expect(await pending).toEqual(empty);
        else await expect(pending).rejects.toBe(failure);
        expect(original.abortSignal.aborted).toBe(false);
      } finally {
        timer.mockRestore();
      }
    },
  );

  it('refuses a cancelled original operation before routing', async () => {
    const controller = new AbortController();
    controller.abort(new Error('original-operation-cancelled'));
    const router = vi.fn<DocSummaryNativeRouter>(async () => ({
      kind: 'candidate',
      text: 'Must not run',
    }));
    setDocSummaryNativeRouter(router);
    await expect(
      resolveDocSummary(input({ ...context(), abortSignal: controller.signal })),
    ).rejects.toThrow('original-operation-cancelled');
    expect(router).not.toHaveBeenCalled();
  });

  it('propagates cancellation while the native call is pending', async () => {
    const controller = new AbortController();
    setDocSummaryNativeRouter(
      async ({ abortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        }),
    );
    const pending = resolveDocSummary(input({ ...context(), abortSignal: controller.signal }));
    controller.abort(new Error('original-operation-cancelled'));
    await expect(pending).rejects.toThrow('original-operation-cancelled');
  });

  it('does not publish late text after the original operation is cancelled', async () => {
    const controller = new AbortController();
    setDocSummaryNativeRouter(async () => {
      controller.abort(new Error('original-operation-cancelled'));
      return { kind: 'candidate', text: 'Late text' };
    });
    await expect(
      resolveDocSummary(input({ ...context(), abortSignal: controller.signal })),
    ).rejects.toThrow('original-operation-cancelled');
  });
});

function enhancedResult(completed = true): PiNativeEnhancedGoalRunResult {
  return {
    view: {
      ref: {
        operation: {
          projectPath: context().projectPath,
          sessionId: 'original-session',
          originalRequestId: 'original-request',
        },
        goalKey: 'summary',
      },
      family: 'setting-summary',
      running: false,
      completed,
      stage: completed ? 'validating' : 'resource-paused',
      revision: 1,
      publication: completed ? 'confirmed' : 'pending',
      canContinue: !completed,
    },
    ...(completed ? { data: { summary: 'Validated summary' }, receipt: { committed: true } } : {}),
  };
}

describe('enhanced summary native boundary', () => {
  it('leaves the entire enhanced goal on the original parent signal without a single-shot timer', async () => {
    const original = { ...context(), enhancedArmed: true };
    const timer = vi.spyOn(AbortSignal, 'timeout');
    const router = vi.fn<DocSummaryNativeRouter>(async () => ({
      kind: 'enhanced',
      result: enhancedResult(),
    }));
    setDocSummaryNativeRouter(router);
    try {
      await resolveDocSummary(input(original));
      expect(router.mock.calls[0]?.[0].abortSignal).toBe(original.abortSignal);
      expect(timer).not.toHaveBeenCalled();
    } finally {
      timer.mockRestore();
    }
  });
  it('routes an armed actual cache once and exposes the same publication capability', async () => {
    const args = input({ ...context(), enhancedArmed: true });
    const result = enhancedResult();
    const router = vi.fn<DocSummaryNativeRouter>(async () => ({ kind: 'enhanced', result }));
    setDocSummaryNativeRouter(router);
    const resolved = await resolveDocSummary({
      ...args,
      existing: {
        summary_text: 'Actual cached prose',
        summary_source: 'generated',
        summary_hash: target.bodySha256,
      },
    });
    expect(router).toHaveBeenCalledOnce();
    expect(router.mock.calls[0]?.[0]).toMatchObject({
      target,
      cachedText: 'Actual cached prose',
      enhancedArmed: true,
    });
    expect(router.mock.calls[0]?.[0].indexPublication).toBe(args.nativeRoute.indexPublication);
    expect(resolved.publication).toBe(result);
    expect(args.nativeRoute.indexPublication.publish).not.toHaveBeenCalled();
  });

  it('retains pending host state instead of treating it as a successful empty summary', async () => {
    const result = enhancedResult(false);
    setDocSummaryNativeRouter(async () => ({ kind: 'enhanced', result }));
    const failure = await resolveDocSummary(input({ ...context(), enhancedArmed: true })).catch(
      (error) => error,
    );
    expect(failure).toBeInstanceOf(DocSummaryEnhancedPendingError);
    expect(failure.result).toBe(result);
  });

  it.each(['candidate', 'missing', 'readback'] as const)(
    'fails closed for armed %s',
    async (kind) => {
      const args = input({ ...context(), enhancedArmed: true });
      if (kind === 'readback')
        args.nativeRoute.indexPublication.validatePublished = vi.fn(async () => false);
      setDocSummaryNativeRouter(async () =>
        kind === 'candidate'
          ? { kind: 'candidate', text: 'Unvalidated' }
          : kind === 'missing'
            ? undefined
            : { kind: 'enhanced', result: enhancedResult() },
      );
      await expect(resolveDocSummary(args)).rejects.toThrow('doc-summary:');
    },
  );

  it('preserves the original private budget failure by identity', async () => {
    const cause = new Error('budget-held');
    setDocSummaryNativeRouter(async () => {
      throw cause;
    });
    await expect(resolveDocSummary(input({ ...context(), enhancedArmed: true }))).rejects.toBe(
      cause,
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('startup installs the exact registry summary route without wrapping or dispatching it', () => {
    const startupSource = readFileSync(new URL('../main/index.ts', import.meta.url), 'utf8');
    expect(startupSource).toMatch(
      /import\s*\{[^}]*\brouteNativeDocSummaryForProject\b[^}]*\}\s*from\s*['"]\.\/runtime\/piDurable\/dialogueHostRegistry['"]/,
    );
    const installation = startupSource.match(
      /^\s*setDocSummaryNativeRouter\(routeNativeDocSummaryForProject\);$/gm,
    );
    expect(installation).toHaveLength(1);
    // Wiring identity only: native parent/occurrence authority is tested by the host owner.
    const registryRoute = vi.fn<DocSummaryNativeRouter>();
    new Function('setDocSummaryNativeRouter', 'routeNativeDocSummaryForProject', installation![0]!)(
      setDocSummaryNativeRouter,
      registryRoute,
    );
    expect(getDocSummaryNativeRouter()).toBe(registryRoute);
    expect(registryRoute).not.toHaveBeenCalled();
  });
});
