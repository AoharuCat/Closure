import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { createAssistantMessageEventStream, fauxAssistantMessage } from '@earendil-works/pi-ai';
import {
  BetterSqliteAdapter,
  ModelAdmissionDeniedError,
  PiGatewayServices,
  applyClosurePiHostSchema,
  wrapModelsForAdmission,
} from '../../main/runtime/piDurable';
import {
  carrierMetadata,
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  openRuntimeFixture,
  rmBestEffort,
  scriptAnswer,
} from './piDurableFixture';

// ── MR-3 D1 P-01（D-PORT-01）：模型物理请求硬准入与 attempt 账 ──
//
// 拒绝 = 零 I/O（faux callCount 证明 fetch 0）；每物理请求独立 attempt 行；
// 无 carrier 调用原样透传（R-02 default 等价）；error 终止 → unknown 不自动重放；
// latch fail-closed。E-D03/E-D09 的 D1 部分。

const dir = makeTempDir('pi-durable-models-');
afterAll(() => rmBestEffort(dir));

function userContext(text: string): TranscriptContext {
  return {
    messages: [{ role: 'user', content: text, timestamp: 1 }],
  } as unknown as TranscriptContext;
}

function carrier(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: 101,
    task: 202,
    phase: 'generation',
    model: { provider: 'faux', modelId: 'faux-1' },
    ...overrides,
  };
}

interface AttemptRow {
  attempt_id: string;
  conversation_id: string;
  phase: string;
  status: string;
  usage_json: string | null;
  outcome_json: string | null;
  denial_reason: string | null;
}

async function collect(stream: AsyncIterable<object>): Promise<object[]> {
  const events: object[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('wrapped models admission (unit)', () => {
  it.each([
    'open-throws',
    'settlement-refused',
    'done-then-cleanup-throws',
    'abort-then-cleanup-throws',
  ] as const)('delivers one terminal without double settlement (%s)', async (mode) => {
    const adapter = BetterSqliteAdapter.open(dbPathIn(dir, `${mode}.sqlite`));
    try {
      adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      await SqliteStorage.open(adapter);
      const services = new PiGatewayServices(adapter, { actor: 'terminal-test' });
      services.authority.setAuthority({
        scope: 'conversation',
        scopeId: '101',
        actor: 'terminal-test',
        projectPath: 'terminal-unit',
      });
      const settle = vi.spyOn(services, 'settleModelAttempt');
      if (mode === 'settlement-refused')
        settle.mockImplementation(() => {
          throw new Error('synthetic persistence acknowledgement unavailable');
        });
      const { models, faux } = makeFauxModels();
      const message = fauxAssistantMessage('First and only terminal.', {
        stopReason: mode === 'abort-then-cleanup-throws' ? 'aborted' : 'stop',
      });
      const inner = createAssistantMessageEventStream();
      const stream = Object.assign(inner, {
        async *[Symbol.asyncIterator]() {
          try {
            yield mode === 'abort-then-cleanup-throws'
              ? { type: 'error' as const, reason: 'aborted' as const, error: message }
              : { type: 'done' as const, reason: 'stop' as const, message };
          } finally {
            // eslint-disable-next-line no-unsafe-finally -- Deliberately exercise a failing iterator return after its terminal was yielded.
            throw new Error('synthetic iterator cleanup failed');
          }
        },
      });
      vi.spyOn(models, 'streamSimple').mockImplementation(() => {
        if (mode === 'open-throws' || mode === 'settlement-refused')
          throw new Error('synthetic native preparation refusal');
        return stream;
      });
      const out = wrapModelsForAdmission(models, services).streamSimple(
        faux.models[0]!,
        userContext('bounded unit'),
        carrierMetadata(carrier()),
      );
      const events = await collect(out);
      const result = await out.result();
      expect(events).toHaveLength(1);
      expect(settle).toHaveBeenCalledOnce();
      const rows = await adapter.all<AttemptRow>('SELECT * FROM closure_pi_attempts');
      expect(rows).toHaveLength(1);
      if (mode === 'done-then-cleanup-throws') {
        expect(events[0]).toMatchObject({ type: 'done' });
        expect(result.content).toEqual(message.content);
        expect(rows[0].status).toBe('settled');
      } else {
        expect(events[0]).toMatchObject({ type: 'error' });
        expect(rows[0].status).toBe(
          mode === 'settlement-refused'
            ? 'dispatching'
            : mode === 'open-throws'
              ? 'unknown'
              : 'aborted',
        );
        if (mode === 'open-throws')
          expect(result.errorMessage).toBe('synthetic native preparation refusal');
        if (mode === 'settlement-refused')
          expect(result.errorMessage).toBe(
            'synthetic native preparation refusal; attempt settlement unavailable',
          );
      }
    } finally {
      await adapter.close();
    }
  });
  it('guard deny throws synchronously with a denied audit row and zero provider calls', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'deny.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      // The wrapper now consults canonical native task metadata even for standalone ledger units.
      await SqliteStorage.open(a);
      const services = new PiGatewayServices(a, {
        modelAdmissionGuard: () => ({ ok: false, reason: 'budget-exhausted' }),
      });
      const { models, faux } = makeFauxModels();
      const wrapped = wrapModelsForAdmission(models, services);
      scriptAnswer(faux, 'never', 'r-deny');
      expect(() =>
        wrapped.streamSimple(faux.models[0]!, userContext('q'), carrierMetadata(carrier())),
      ).toThrow(ModelAdmissionDeniedError);
      // 零 I/O：内层 stream 从未创建，faux 一个请求都没发。
      expect(faux.state.callCount).toBe(0);
      expect(faux.getPendingResponseCount()).toBe(1);
      const denied = await a.all<AttemptRow>(
        "SELECT * FROM closure_pi_attempts WHERE status = 'denied'",
      );
      expect(denied.length).toBe(1);
      expect(denied[0]?.denial_reason).toBe('budget-exhausted');
      expect(denied[0]?.conversation_id).toBe('101');
    } finally {
      await a.close();
    }
  });

  it('admitted generation settles an attempt row with real usage keys; error terminal settles unknown', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'settle.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      // The wrapper now consults canonical native task metadata even for standalone ledger units.
      await SqliteStorage.open(a);
      const services = new PiGatewayServices(a, { actor: 'test-actor' });
      // G1-I01：attempt 准入同事务裁决 conversation authority——直连单元显式签发。
      for (const conversationId of ['101', '102']) {
        services.authority.setAuthority({
          scope: 'conversation',
          scopeId: conversationId,
          actor: 'test-actor',
          projectPath: 'test-project',
        });
      }
      const { models, faux } = makeFauxModels();
      const wrapped = wrapModelsForAdmission(models, services);

      // 正常完成：done 事件的 message.usage（faux withUsageEstimate 真实形态）入账。
      scriptAnswer(faux, 'ok answer', 'r-ok');
      const done = await collect(
        wrapped.streamSimple(faux.models[0]!, userContext('q1'), carrierMetadata(carrier())),
      );
      expect(
        done.some((e) => (e as { type?: string }).type === 'done'),
        JSON.stringify(done),
      ).toBe(true);
      const settled = await a.all<AttemptRow>(
        "SELECT * FROM closure_pi_attempts WHERE status = 'settled'",
      );
      expect(settled.length).toBe(1);
      const usage = JSON.parse(settled[0]?.usage_json ?? 'null') as Record<string, unknown>;
      expect(typeof usage.input).toBe('number');
      expect(typeof usage.output).toBe('number');
      expect(typeof usage.totalTokens).toBe('number');
      // 未知费用不是 0 的前提：字段以真实 Usage 形态存在（unknown ≠ 0 纪律的键面）。

      // error 终止：attempt 转 unknown，不自动重放（无第二次 provider 调用）。
      const callsBefore = faux.state.callCount;
      faux.setResponses([
        fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'provider exploded' }),
      ]);
      const failed = await collect(
        wrapped.streamSimple(
          faux.models[0]!,
          userContext('q2'),
          carrierMetadata(carrier({ conversationId: 102 })),
        ),
      );
      expect(failed.some((e) => (e as { type?: string }).type === 'error')).toBe(true);
      expect(faux.state.callCount).toBe(callsBefore + 1); // 只有一次物理请求，没有隐式重试
      const unknown = await a.all<AttemptRow>(
        "SELECT * FROM closure_pi_attempts WHERE status = 'unknown' AND conversation_id = '102'",
      );
      expect(unknown.length).toBe(1);
      expect(JSON.parse(unknown[0]?.outcome_json ?? 'null')).toMatchObject({
        reason: 'provider exploded',
      });
      expect(services.isUnknownPresent('102')).toBe(true);

      // 迟到 usage 只补账：unknown 状态不翻转、费用不归零/不释放（unknown ≠ 0）。
      const unknownAttemptId = String(unknown[0]?.attempt_id);
      services.updateAttemptUsage(unknownAttemptId, {
        input: 7,
        output: 3,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 10,
        cost: { input: 0.07, output: 0.03, cacheRead: 0, cacheWrite: 0, total: 0.1 },
      });
      const late = services.readAttempt(unknownAttemptId);
      expect(late?.status).toBe('unknown');
      expect(JSON.parse(late?.usage_json ?? 'null')).toMatchObject({
        input: 7,
        output: 3,
        totalTokens: 10,
      });
      expect(services.isUnknownPresent('102')).toBe(true);
    } finally {
      await a.close();
    }
  });

  it('invalid carrier shape fails closed with zero provider calls', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'invalid.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      // The wrapper now consults canonical native task metadata even for standalone ledger units.
      await SqliteStorage.open(a);
      const services = new PiGatewayServices(a);
      const { models, faux } = makeFauxModels();
      const wrapped = wrapModelsForAdmission(models, services);
      scriptAnswer(faux, 'x', 'r-invalid');
      expect(() =>
        wrapped.streamSimple(
          faux.models[0]!,
          userContext('q'),
          carrierMetadata({ phase: 'generation' } as Record<string, unknown>),
        ),
      ).toThrow(ModelAdmissionDeniedError);
      expect(faux.state.callCount).toBe(0);
    } finally {
      await a.close();
    }
  });

  it('no-carrier options pass through untouched (stock default equivalence) and latch blocks all admissions', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'passthrough.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      // The wrapper now consults canonical native task metadata even for standalone ledger units.
      await SqliteStorage.open(a);
      const services = new PiGatewayServices(a, { actor: 'test-actor' });
      const { models, faux } = makeFauxModels();
      const wrapped = wrapModelsForAdmission(models, services);
      scriptAnswer(faux, 'passthrough answer', 'r-pass');
      const events = await collect(
        wrapped.streamSimple(faux.models[0]!, userContext('q'), undefined),
      );
      expect(events.some((e) => (e as { type?: string }).type === 'done')).toBe(true);
      const attempts = await a.all<AttemptRow>('SELECT * FROM closure_pi_attempts');
      expect(attempts.length).toBe(0); // 宿主未配置 carrier：纯委托，不产生 attempt 账

      // latch（关键保存失败）后：带 carrier 的请求一律拒绝。
      services.latchAdmission('save failed mid-commit');
      expect(() =>
        wrapped.streamSimple(faux.models[0]!, userContext('q'), carrierMetadata(carrier())),
      ).toThrow(/admission-latch: save failed mid-commit/);
      services.unlatchAdmission();
      // 解闩后的 carrier 调用走 authority 裁决：补签 conversation '101'。
      services.authority.setAuthority({
        scope: 'conversation',
        scopeId: '101',
        actor: 'test-actor',
        projectPath: 'test-project',
      });
      scriptAnswer(faux, 'after unlatch', 'r-unlatch');
      const events2 = await collect(
        wrapped.streamSimple(faux.models[0]!, userContext('q'), carrierMetadata(carrier())),
      );
      expect(
        events2.some((e) => (e as { type?: string }).type === 'done'),
        JSON.stringify(events2),
      ).toBe(true);
    } finally {
      await a.close();
    }
  });
});

describe('e2e generation carrier injection (patched call sites)', () => {
  it('a full conversation run produces settled generation attempts bound to the real conversation', async () => {
    const { models, faux } = makeFauxModels();
    const rt = await openRuntimeFixture({ dbPath: dbPathIn(dir, 'e2e.sqlite'), models });
    try {
      const ctx = BACKGROUND_CONTEXT;
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(faux) } });
      scriptAnswer(faux, 'generated answer', 'resp-e2e');
      const submission = await conv.submit(
        { type: 'input', content: 'run', requestId: 'gen-1' },
        ctx,
      );
      await submission.wait(ctx);
      // 补丁在真实 generation 调用点注入 carrier → 包装层记账（非说明性声明）。
      const attempts = await rt.adapter.all<AttemptRow>(
        "SELECT * FROM closure_pi_attempts WHERE phase = 'generation' AND status = 'settled'",
      );
      expect(attempts.length).toBeGreaterThanOrEqual(1);
      expect(attempts[0]?.conversation_id).toBe(String(conv.id));
      const usage = JSON.parse(attempts[0]?.usage_json ?? 'null') as Record<string, unknown>;
      expect(typeof usage.totalTokens).toBe('number');
    } finally {
      await rt.close();
    }
  });
});
