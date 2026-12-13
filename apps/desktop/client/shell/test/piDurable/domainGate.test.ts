import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { DomainBoundaryDecision } from '@earendil-works/pi-durable';
import {
  BetterSqliteAdapter,
  HostFactBuffer,
  PiDomainGate,
  PiGatewayServices,
  PiSubmissionConflictError,
  applyClosurePiHostSchema,
} from '../../main/runtime/piDurable';
import {
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  openRuntimeFixture,
  rmBestEffort,
  scriptAnswer,
} from './piDurableFixture';

// ── MR-3 D1 P-02/P-03（D-PORT-02/03）：admission 绑定门与领域屏障 ──
//
// 单元层直接驱动 gate（asHook 形态，与 harness 装配同一函数）；e2e 层验证
// author-waiting 真实截断 generation 后继（boundary 行留痕）。E-D04/E-D13 的 D1 部分。

const dir = makeTempDir('pi-durable-gate-');
afterAll(() => rmBestEffort(dir));

interface BoundaryRow {
  conversation_id: string;
  kind: string;
  action: string;
  reason: string | null;
}

async function makeGate(
  dbName: string,
  policy?: ConstructorParameters<typeof PiDomainGate>[0]['policy'],
) {
  const a = BetterSqliteAdapter.open(dbPathIn(dir, dbName));
  a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
  const services = new PiGatewayServices(a, { actor: 'test-actor' });
  // G1-I01：admission 决定走 authority 镜像初判 + drain 断言——直连单元显式签发
  // 本组用到的 conversation 域（barrier 决定不咨询 authority，无需签发）。
  for (const conversationId of ['1', '2', '3']) {
    services.authority.setAuthority({
      scope: 'conversation',
      scopeId: conversationId,
      actor: 'test-actor',
      projectPath: 'test-project',
    });
  }
  const facts = new HostFactBuffer();
  const gate = new PiDomainGate({ services, facts, actor: 'test-actor', policy });
  // drain 形态与 factory 装配一致：beforeCommit drain / onRollback discard+rollback。
  a.setTransactionHooks({
    beforeCommit: (tx) => facts.drain(tx),
    onRollback: () => {
      facts.discard();
      gate.rollbackStagedBindings();
    },
  });
  return { a, services, facts, gate };
}

function admissionDecision(
  conversationId: number,
  submission: Record<string, unknown>,
): DomainBoundaryDecision {
  return {
    kind: 'admission',
    conversationId: conversationId as never,
    submission: submission as never,
  };
}

function finalDecision(conversationId: number, message: unknown = {}): DomainBoundaryDecision {
  return {
    kind: 'final',
    conversationId: conversationId as never,
    taskId: 1 as never,
    message: message as never,
  };
}

describe('admission gate (D-PORT-02)', () => {
  it('same key same payload is idempotent; changed payload throws conflict with zero staged rows', async () => {
    const { a, facts, gate } = await makeGate('admission.sqlite');
    try {
      const hook = gate.asHook();
      const first = hook(
        admissionDecision(1, { type: 'input', content: 'hello', requestId: 'req-1' }),
      );
      expect(first).toEqual({ action: 'proceed' });
      // 幂等重投递：同 key 同载荷 proceed，不重复 stage 绑定。
      const again = hook(
        admissionDecision(1, { type: 'input', content: 'hello', requestId: 'req-1' }),
      );
      expect(again).toEqual({ action: 'proceed' });
      expect(facts.size).toBe(2); // 绑定 1 + admission boundary 1（幂等路径不重复 stage 绑定）

      // 同 key 异载荷：typed conflict。
      expect(() =>
        hook(admissionDecision(1, { type: 'input', content: 'CHANGED', requestId: 'req-1' })),
      ).toThrow(PiSubmissionConflictError);
      // 镜像/暂存未被冲突推进（事实计数不变）。
      expect(facts.size).toBe(2);
      expect(gate.bindingHashFor('1', 'req-1')).toBeTruthy();
    } finally {
      await a.close();
    }
  });

  it('rollback reverts staged binding mirrors (no phantom dedup after failed commit)', async () => {
    const { a, gate } = await makeGate('rollback.sqlite');
    try {
      const hook = gate.asHook();
      hook(admissionDecision(2, { type: 'input', content: 'x', requestId: 'req-r' }));
      expect(gate.bindingHashFor('2', 'req-r')).toBeTruthy();
      // 模拟整批回滚（onRollback 钩子已装）：镜像回退，重试可重新 stage。
      gate.rollbackStagedBindings();
      expect(gate.bindingHashFor('2', 'req-r')).toBeUndefined();
      const retry = hook(admissionDecision(2, { type: 'input', content: 'x', requestId: 'req-r' }));
      expect(retry).toEqual({ action: 'proceed' });
    } finally {
      await a.close();
    }
  });

  it('latch / unknown / author-waiting hold admissions with truthful reasons', async () => {
    const { a, services, gate } = await makeGate('hold.sqlite');
    try {
      const hook = gate.asHook();
      services.latchAdmission('save failed mid-commit');
      expect(hook(admissionDecision(3, { type: 'input', content: 'a', requestId: 'r1' }))).toEqual({
        action: 'hold',
        reason: 'admission-latch: save failed mid-commit',
      });
      services.unlatchAdmission();
      services.markUnknownPresent('3');
      expect(hook(admissionDecision(3, { type: 'input', content: 'a', requestId: 'r1' }))).toEqual({
        action: 'hold',
        reason: 'unknown-effect-pending',
      });
      services.clearUnknownPresent('3');
      services.markAuthorWaiting('3', 'author must confirm ending');
      expect(hook(admissionDecision(3, { type: 'input', content: 'a', requestId: 'r1' }))).toEqual({
        action: 'hold',
        reason: 'author-waiting: author must confirm ending',
      });
      // 意图不消费：hold 期间没有绑定被 stage（trustedBlock 早于 stageBinding）。
      expect(gate.bindingHashFor('3', 'r1')).toBeUndefined();
      services.clearAuthorWaiting('3');
      expect(hook(admissionDecision(3, { type: 'input', content: 'a', requestId: 'r1' }))).toEqual({
        action: 'proceed',
      });
    } finally {
      await a.close();
    }
  });
});

describe('barrier gate (D-PORT-03)', () => {
  it('policy end ends; wait waits; hold degrades to wait at barriers; boundary rows persist', async () => {
    const { a, services, gate } = await makeGate('barrier.sqlite', (decision) => {
      if (decision.kind !== 'final') return undefined;
      if ((decision.message as { tail?: string } | null)?.tail === 'end-it')
        return { action: 'end' };
      return { action: 'hold', reason: 'policy-hold' };
    });
    try {
      const hook = gate.asHook();
      expect(hook(finalDecision(10, { tail: 'end-it' }))).toEqual({ action: 'end' });
      expect(hook(finalDecision(10, { tail: 'other' }))).toEqual({
        action: 'wait',
        reason: 'policy-hold',
      });
      // latch 优先于 policy：fail-closed 拦截一切 barrier 后继。
      services.latchAdmission('storage poison');
      expect(hook(finalDecision(10, { tail: 'end-it' }))).toEqual({
        action: 'hold',
        reason: 'admission-latch: storage poison',
      });
      services.unlatchAdmission();

      // boundary 决策经 drain 落盘（与 factory 同批语义）：一次提交把 staged 行写库。
      await a.transaction(async () => undefined);
      const rows = await a.all<BoundaryRow>(
        'SELECT * FROM closure_pi_boundary WHERE conversation_id = ? ORDER BY rowid',
        '10',
      );
      expect(rows.length).toBe(3);
      expect(rows[0]).toMatchObject({ kind: 'final', action: 'end', reason: null });
      expect(rows[1]).toMatchObject({ kind: 'final', action: 'wait', reason: 'policy-hold' });
      expect(rows[2]).toMatchObject({
        kind: 'final',
        action: 'hold',
        reason: 'admission-latch: storage poison',
      });
    } finally {
      await a.close();
    }
  });

  it('tools barrier consults the same trusted state (unknown present blocks successor rounds)', async () => {
    const { a, services, gate } = await makeGate('tools.sqlite');
    try {
      const hook = gate.asHook();
      const toolsDecision: DomainBoundaryDecision = {
        kind: 'tools',
        conversationId: 20 as never,
        taskId: 5 as never,
        assistant: 1 as never,
        results: [2 as never, 3 as never],
        terminate: false,
        handoff: false,
      };
      expect(hook(toolsDecision)).toEqual({ action: 'proceed' });
      services.markUnknownPresent('20');
      expect(hook(toolsDecision)).toEqual({ action: 'hold', reason: 'unknown-effect-pending' });
    } finally {
      await a.close();
    }
  });
});

describe('e2e author-waiting barrier (D-PORT-03 through real runtime)', () => {
  it('marking author waiting holds admission; the queued intent is not consumed by a new generation', async () => {
    const { models, faux } = makeFauxModels();
    const rt = await openRuntimeFixture({ dbPath: dbPathIn(dir, 'e2e-wait.sqlite'), models });
    try {
      const ctx = BACKGROUND_CONTEXT;
      const conv = await rt.harness.root(ctx, { agent: { model: fauxModelRef(faux) } });
      // 第一轮正常完成（无等待）。
      scriptAnswer(faux, 'first answer', 'resp-w1');
      const first = await conv.submit({ type: 'input', content: 'q1', requestId: 'w-1' }, ctx);
      await first.wait(ctx);

      // 作者等待置位后：新提交被 hold，意图保留（不发起新 generation）。
      // held 提交停为 queued（不消费、不 settle）——不能对它 wait()，直接查状态。
      rt.services.markAuthorWaiting(String(conv.id), 'author must answer the question');
      scriptAnswer(faux, 'should never be consumed', 'resp-w2');
      const held = await conv.submit({ type: 'input', content: 'q2', requestId: 'w-2' }, ctx);
      const heldRecord = await held.status(ctx);
      expect(heldRecord.status).toBe('queued');
      const attempts = await rt.adapter.all<{ attempt_id: string }>(
        'SELECT attempt_id FROM closure_pi_attempts WHERE conversation_id = ?',
        String(conv.id),
      );
      // 只有第一轮的一笔物理请求：第二轮被 barrier 拦住，faux 队列未被消费。
      expect(attempts.length).toBe(1);
      expect(faux.getPendingResponseCount()).toBe(1);
      // hold 决策的 boundary 行随 admission commit 本身落盘（decideBoundary 在
      // session.commitWith 内执行，beforeCommit drain 同批写库）——无需额外提交。
      const heldRows = await rt.adapter.all<BoundaryRow>(
        "SELECT * FROM closure_pi_boundary WHERE conversation_id = ? AND reason LIKE 'author-waiting%' ORDER BY rowid",
        String(conv.id),
      );
      expect(heldRows.length).toBeGreaterThanOrEqual(1);
      expect(heldRows[0]?.action).toMatch(/hold|wait/);
    } finally {
      await rt.close();
    }
  });
});
