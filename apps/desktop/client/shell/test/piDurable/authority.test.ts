import { afterAll, describe, expect, it } from 'vitest';
import {
  BetterSqliteAdapter,
  LeafAuthorityRefusedError,
  LeafDispatchRefusedError,
  ModelAdmissionDeniedError,
  PiAdmissionAuthorityError,
  PiGatewayServices,
  applyClosurePiHostSchema,
  newDecisionId,
} from '../../main/runtime/piDurable';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { dbPathIn, makeTempDir, rmBestEffort } from './piDurableFixture';

// ── MR-3 D1 G1-I01（A-02 + follow-up）：同事务 current authority 裁决正负控制 ──
//
// beginLeafOccurrence / markLeafDispatching / beginModelAttempt 都在同一提交事务
// 内对 closure_pi_authority DB 行裁决（wrong-actor / wrong-project / required-decision /
// stale-decision / manifest / cancel / input revision）。资格拒绝 = typed throw +
// effects 0（occurrence 不落盘；model attempt 落 denied 审计行但零 admitted）+
// boundary hold 行随事务留痕。重复同 payload 在去重之前重验完整资格——资格失效
// 即拒绝复用（E-D06/E-D07 的 D1 部分）。
//
// follow-up 收口：确认决定由**宿主 manifest**（requiresConfirmation）判定、按宿主
// 对实际生效参数的 canonical hash 检索——caller 无从携带独立 hash 或靠省略可选
// 决定字段放行强制确认工具；authority 行单调失效（re-issue 不重置 cancel/input，
// 任一写 bump basis_epoch，旧决定 stale-decision）。
//
// R01（post-reboot）：决定签发时锚定宿主 manifest 目录当前 revision
// （granted_tool_revision）；begin/dispatch 共用 evaluate 比较当前目录 revision——
// 目录换版后旧批准 stale-decision；同 revision 重注册不失效（比较相等即通过）；
// v3 未锚定历史行（NULL）fail-closed（detail 报 <unanchored>）；未登记工具
// 签发决定直接拒签（tool-unregistered，事务回滚零行）。

const dir = makeTempDir('pi-durable-authority-');
afterAll(() => rmBestEffort(dir));

const PARAMS_A = { chapter: 3, text: 'hello' };
const PARAMS_B = { chapter: 4, text: 'hello' };
const HASH_A = canonicalJsonHash(PARAMS_A);
const HASH_B = canonicalJsonHash(PARAMS_B);

function leafInput(overrides: Record<string, unknown> = {}) {
  return {
    occurrenceKey: 'leaf-1',
    toolId: 'write_chapter',
    origin: 'model',
    sessionId: 'session-1',
    params: PARAMS_A,
    manifestRevision: 'rev-1',
    ...overrides,
  };
}

interface BoundaryRow {
  conversation_id: string;
  kind: string;
  action: string;
  reason: string;
  detail_json: string | null;
}

interface AuthorityEpochRow {
  cancelled: number;
  input_revision: number;
  basis_epoch: number;
}

describe('same-transaction authority adjudication (G1-I01)', () => {
  it('wrong actor refuses leaf and model attempts with zero effects and audit rows', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'wrong-actor.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      // 宿主资格行签发给另一 actor：当前消费点 attribution 不匹配。
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'grant-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.registerToolManifest({ toolId: 'write_chapter', revision: 'rev-1' });
      services.authority.setAuthority({
        scope: 'conversation',
        scopeId: 'conv-9',
        actor: 'grant-actor',
        projectPath: 'test-project',
      });

      // leaf：typed 拒绝，occurrence 不落盘（effects 0）。
      let leafError: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput());
        expect.unreachable('wrong-actor begin must refuse');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) leafError = error;
        else throw error;
      }
      expect(leafError?.code).toBe('wrong-actor');
      expect(services.readOccurrence('leaf-1')).toBeUndefined();

      // model attempt：denied 审计行落盘（reason 前缀），零 admitted。
      let modelError: ModelAdmissionDeniedError | undefined;
      try {
        services.beginModelAttempt({
          conversationId: 'conv-9',
          task: 't1',
          phase: 'generation',
          model: { provider: 'faux', modelId: 'faux-1' },
        });
        expect.unreachable('wrong-actor model attempt must refuse');
      } catch (error) {
        if (error instanceof ModelAdmissionDeniedError) modelError = error;
        else throw error;
      }
      expect(modelError?.message).toContain('authority-wrong-actor');
      const denied = await a.all<{ denial_reason: string }>(
        "SELECT denial_reason FROM closure_pi_attempts WHERE status = 'denied'",
      );
      expect(denied.length).toBe(1);
      expect(denied[0]?.denial_reason).toMatch(/^authority-wrong-actor/);
      const admitted = await a.all<{ attempt_id: string }>(
        "SELECT attempt_id FROM closure_pi_attempts WHERE status = 'admitted'",
      );
      expect(admitted).toHaveLength(0);

      // leaf 拒绝的 boundary hold 行随事务留痕（审计出处）。
      const boundary = await a.get<BoundaryRow>(
        "SELECT * FROM closure_pi_boundary WHERE kind = 'leaf-authority' AND action = 'hold'",
      );
      expect(boundary?.conversation_id).toBe('session-1');
      expect(boundary?.reason).toMatch(/^authority-wrong-actor/);
    } finally {
      await a.close();
    }
  });

  it('wrong current project refuses leaf and model attempts (configured identity is authoritative)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'wrong-project.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      // 宿主配置 projectPath：authority 行的 projectPath 必须与之一致。
      const services = new PiGatewayServices(a, {
        actor: 'host-actor',
        projectPath: 'proj-expected',
      });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'some-other-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.registerToolManifest({ toolId: 'write_chapter', revision: 'rev-1' });
      services.authority.setAuthority({
        scope: 'conversation',
        scopeId: 'conv-9',
        actor: 'host-actor',
        projectPath: 'some-other-project',
      });

      let leafError: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput());
        expect.unreachable('wrong-project begin must refuse');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) leafError = error;
        else throw error;
      }
      expect(leafError?.code).toBe('wrong-project');
      expect(services.readOccurrence('leaf-1')).toBeUndefined();

      let modelError: ModelAdmissionDeniedError | undefined;
      try {
        services.beginModelAttempt({
          conversationId: 'conv-9',
          task: 't1',
          phase: 'generation',
          model: { provider: 'faux', modelId: 'faux-1' },
        });
        expect.unreachable('wrong-project model attempt must refuse');
      } catch (error) {
        if (error instanceof ModelAdmissionDeniedError) modelError = error;
        else throw error;
      }
      expect(modelError?.message).toContain('authority-wrong-project');
      expect(
        await a.all<{ attempt_id: string }>(
          "SELECT attempt_id FROM closure_pi_attempts WHERE status = 'admitted'",
        ),
      ).toHaveLength(0);
    } finally {
      await a.close();
    }
  });

  it('required decision is manifest-driven and keyed to canonical effective args; expiry re-closes; other-payload approval never unblocks', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'decision.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      // 强制确认来自宿主 manifest：caller 输入里没有可选决定字段可省略/伪造。
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-1',
        requiresConfirmation: true,
      });

      // 无决定：decision-required，occurrence 零落盘。
      let refused: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput());
        expect.unreachable('required decision without host decision must refuse');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) refused = error;
        else throw error;
      }
      expect(refused?.code).toBe('decision-required');
      expect(services.readOccurrence('leaf-1')).toBeUndefined();

      // 宿主批准（同 actor、绑定参数 A 的 canonical hash）：准入打开。
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
        actor: 'host-actor',
        decision: 'approved',
      });
      const begin = services.beginLeafOccurrence(leafInput());
      expect(begin.status).toBe('started');

      // approved A / request B：批准绑定参数 A，不得解锁参数 B 的执行。
      let wrongPayload: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput({ occurrenceKey: 'leaf-b', params: PARAMS_B }));
        expect.unreachable('approval for payload A must not unlock payload B');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) wrongPayload = error;
        else throw error;
      }
      expect(wrongPayload?.code).toBe('decision-required');
      expect(services.readOccurrence('leaf-b')).toBeUndefined();

      // 过期决定：decision-invalid（approved ≠ 永久资格）。
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_B,
        actor: 'host-actor',
        decision: 'approved',
        expiresAtMs: 1,
      });
      let expired: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput({ occurrenceKey: 'leaf-2', params: PARAMS_B }));
        expect.unreachable('expired decision must refuse');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) expired = error;
        else throw error;
      }
      expect(expired?.code).toBe('decision-invalid');
      expect(services.readOccurrence('leaf-2')).toBeUndefined();
    } finally {
      await a.close();
    }
  });

  it('unregistered tool and manifest revision drift are typed refusals (real manifest anchoring)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'manifest.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter', 'tool:probe_tool'],
      });
      services.authority.registerToolManifest({ toolId: 'write_chapter', revision: 'rev-1' });

      // 权限已授予但 manifest 未登记：宿主目录才是 revision/effects 锚。
      let unregistered: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput({ toolId: 'probe_tool' }));
        expect.unreachable('unregistered tool must refuse');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) unregistered = error;
        else throw error;
      }
      expect(unregistered?.code).toBe('tool-unregistered');

      // caller 自报 revision 与宿主 manifest 不符：不接受自报版本。
      let drift: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput({ manifestRevision: 'rev-9' }));
        expect.unreachable('manifest revision drift must refuse');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) drift = error;
        else throw error;
      }
      expect(drift?.code).toBe('manifest-mismatch');
      expect(services.readOccurrence('leaf-1')).toBeUndefined();
    } finally {
      await a.close();
    }
  });

  it('duplicate same-payload delivery re-verifies full qualification before dedupe (revoked decision refuses reuse)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'dup-reverify.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-1',
        requiresConfirmation: true,
      });
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
        actor: 'host-actor',
        decision: 'approved',
      });

      const input = leafInput();
      const begin = services.beginLeafOccurrence(input);
      expect(begin.status).toBe('started');
      services.markLeafDispatching(input);

      // 撤销决定后重投递同 payload：去重之前重验资格 → 拒绝复用，不返回 stored result。
      services.authority.revokeDecision({
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
      });
      let refused: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(input);
        expect.unreachable('duplicate with revoked decision must refuse, not reuse');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) refused = error;
        else throw error;
      }
      expect(refused?.code).toBe('decision-required');
      // 首次 begin 的 occurrence 原样（effects 0：无新增行，状态不被拒绝推进）。
      const occurrence = services.readOccurrence('leaf-1');
      expect(occurrence?.status).toBe('dispatching');
      const rows = await a.all<{ occurrence_key: string }>(
        "SELECT occurrence_key FROM closure_pi_occurrences WHERE occurrence_key = 'leaf-1'",
      );
      expect(rows).toHaveLength(1);
    } finally {
      await a.close();
    }
  });

  it('stale-decision: approval does not survive authority updates (input bump or re-issue); fresh decision re-unblocks', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'stale-decision.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-1',
        requiresConfirmation: true,
      });
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
        actor: 'host-actor',
        decision: 'approved',
      });
      expect(services.beginLeafOccurrence(leafInput({ occurrenceKey: 'leaf-s1' })).status).toBe(
        'started',
      );

      // 输入修订推进（authority 写 → basis_epoch +1）：旧批准 stale-decision。
      services.authority.bumpInputRevision('session', 'session-1');
      let staleAfterBump: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput({ occurrenceKey: 'leaf-s2' }));
        expect.unreachable('approval must not survive input revision bump');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) staleAfterBump = error;
        else throw error;
      }
      expect(staleAfterBump?.code).toBe('stale-decision');

      // 换代后重新签发决定 → 准入恢复。
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
        actor: 'host-actor',
        decision: 'approved',
      });
      expect(services.beginLeafOccurrence(leafInput({ occurrenceKey: 'leaf-s3' })).status).toBe(
        'started',
      );

      // authority re-issue（完整重签，同 actor 同内容）同样是 authority 写：批准再次失效。
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      let staleAfterReissue: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput({ occurrenceKey: 'leaf-s4' }));
        expect.unreachable('approval must not survive authority re-issue');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) staleAfterReissue = error;
        else throw error;
      }
      expect(staleAfterReissue?.code).toBe('stale-decision');
      expect(services.readOccurrence('leaf-s4')).toBeUndefined();
    } finally {
      await a.close();
    }
  });

  it('authority re-issue is monotonic: cancelled/input state and basis epoch survive (no reset bypass)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'monotonic.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.registerToolManifest({ toolId: 'write_chapter', revision: 'rev-1' });

      // 取消后的 re-issue 不复活：cancelled 保持，basis_epoch 单调 +1。
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.cancelAuthority('session', 'session-1');
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      let reissued: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput());
        expect.unreachable('re-issued authority must stay cancelled');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) reissued = error;
        else throw error;
      }
      expect(reissued?.code).toBe('conversation-cancelled');
      const cancelledRow = await a.get<AuthorityEpochRow>(
        "SELECT cancelled, input_revision, basis_epoch FROM closure_pi_authority WHERE scope = 'session' AND scope_id = 'session-1'",
      );
      expect(cancelledRow?.cancelled).toBe(1);
      expect(Number(cancelledRow?.basis_epoch)).toBeGreaterThanOrEqual(3);

      // input revision 推进后的 re-issue 不回退：expected 修订按当前行裁决。
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-2',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.bumpInputRevision('session', 'session-2');
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-2',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      const verdict = a.transactionSync((tx) =>
        services.authority.adjudicateInTx(tx, 'session', 'session-2', {
          actor: 'host-actor',
          expectedInputRevision: 1,
        }),
      );
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.code).toBe('stale-input');
      const bumpedRow = await a.get<AuthorityEpochRow>(
        "SELECT cancelled, input_revision, basis_epoch FROM closure_pi_authority WHERE scope = 'session' AND scope_id = 'session-2'",
      );
      // 推进不被 re-issue 重置（input_revision 停在 2，basis_epoch 单调）。
      expect(Number(bumpedRow?.input_revision)).toBe(2);
      expect(Number(bumpedRow?.basis_epoch)).toBeGreaterThanOrEqual(3);
    } finally {
      await a.close();
    }
  });

  it('authority cancelled between begin and dispatch refuses dispatch (typed, no I/O window)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'cancel-window.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.registerToolManifest({ toolId: 'write_chapter', revision: 'rev-1' });

      const input = leafInput();
      expect(services.beginLeafOccurrence(input).status).toBe('started');
      // begin 与 dispatch 之间宿主取消：同事务重验堵住 intent 提交窗。
      services.authority.cancelAuthority('session', 'session-1');
      let dispatchRefused: LeafDispatchRefusedError | undefined;
      try {
        services.markLeafDispatching(input);
        expect.unreachable('cancelled authority must refuse dispatch');
      } catch (error) {
        if (error instanceof LeafDispatchRefusedError) dispatchRefused = error;
        else throw error;
      }
      expect(dispatchRefused?.code).toBe('conversation-cancelled');
      // 未派发：occurrence 停在 prepared（外部 I/O 未被授权）。
      expect(services.readOccurrence('leaf-1')?.status).toBe('prepared');
      // dispatch 期拒绝的 boundary 行带 phase 标记。
      const boundary = await a.get<BoundaryRow>(
        'SELECT * FROM closure_pi_boundary WHERE kind = \'leaf-authority\' AND detail_json LIKE \'%"phase":"dispatch"%\'',
      );
      expect(boundary?.reason).toMatch(/^authority-conversation-cancelled/);
      // 取消后的重投递同样拒绝（重复重验面）。
      let beginRefused: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(input);
        expect.unreachable('cancelled authority must refuse begin too');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) beginRefused = error;
        else throw error;
      }
      expect(beginRefused?.code).toBe('conversation-cancelled');
    } finally {
      await a.close();
    }
  });
});

// ── MR-3 D1 G1-R01（post-reboot）：决定锚定宿主 manifest 目录 revision ──
//
// recordDecision 同事务读取宿主目录（closure_pi_tool_manifest）并把当前真实
// revision 锚进决定行（granted_tool_revision）；消费点（begin/dispatch 共用
// evaluate）比较当前目录 revision——目录换版后旧批准按 stale-decision 拒绝。
// registerToolManifest 不主动失效任何行（失效由比较达成），同 revision 重注册
// 不使决定失效。观察 stale-decision 而非 manifest-mismatch 的前提：请求自报
// revision 与目录当前一致、决定锚定的是更旧 revision。
describe('tool manifest revision anchoring (G1-R01)', () => {
  it('catalog revision bump invalidates prior approval at begin face (stale-decision, zero effects, boundary hold)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'r01-begin-stale.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-1',
        requiresConfirmation: true,
      });
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
        actor: 'host-actor',
        decision: 'approved',
      });
      // 目录换版 rev-2；请求自报 rev-2 与目录一致（绕开 manifest-mismatch 面），
      // 但批准锚定的是 rev-1 → R01 门按 stale-decision 拒绝。
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-2',
        requiresConfirmation: true,
      });

      let refused: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput({ manifestRevision: 'rev-2' }));
        expect.unreachable('rev-1 approval must not survive catalog revision bump');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) refused = error;
        else throw error;
      }
      expect(refused?.code).toBe('stale-decision');
      // detail 同时给出新旧两侧 revision（锚定代 vs 目录当前代）。
      expect(refused?.detail).toContain('rev-1');
      expect(refused?.detail).toContain('rev-2');
      // 零 effects：occurrence 不落盘。
      const occurrences = await a.all<{ occurrence_key: string }>(
        "SELECT occurrence_key FROM closure_pi_occurrences WHERE occurrence_key = 'leaf-1'",
      );
      expect(occurrences).toHaveLength(0);
      // 拒绝的 boundary hold 行随事务留痕（审计出处；reason 内嵌双 revision）。
      const boundary = await a.get<BoundaryRow>(
        "SELECT * FROM closure_pi_boundary WHERE kind = 'leaf-authority' AND action = 'hold'",
      );
      expect(boundary?.conversation_id).toBe('session-1');
      expect(boundary?.reason).toMatch(/^authority-stale-decision/);
      expect(boundary?.reason).toContain('rev-1');
      expect(boundary?.reason).toContain('rev-2');
    } finally {
      await a.close();
    }
  });

  it('fresh decision re-anchored to the current revision unblocks begin (started)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'r01-refresh.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-1',
        requiresConfirmation: true,
      });
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
        actor: 'host-actor',
        decision: 'approved',
      });
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-2',
        requiresConfirmation: true,
      });

      // 换版后的旧批准先拒绝（前置状态与 begin-face 用例一致）。
      let refused: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput({ manifestRevision: 'rev-2' }));
        expect.unreachable('stale approval must refuse before refresh');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) refused = error;
        else throw error;
      }
      expect(refused?.code).toBe('stale-decision');

      // 宿主对同 payload 重新签发：签发事务内锚定目录当前 rev-2。
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
        actor: 'host-actor',
        decision: 'approved',
      });
      const latest = await a.get<{ granted_tool_revision: string | null }>(
        `SELECT granted_tool_revision FROM closure_pi_decisions
         WHERE scope = 'session' AND scope_id = 'session-1' AND tool_id = 'write_chapter' AND payload_hash = ?
         ORDER BY granted_at_ms DESC, rowid DESC LIMIT 1`,
        HASH_A,
      );
      expect(latest?.granted_tool_revision).toBe('rev-2');
      // 之前被拒的 occurrence 从未落盘 → fresh 决定放行即 started（非 reused）。
      expect(services.beginLeafOccurrence(leafInput({ manifestRevision: 'rev-2' })).status).toBe(
        'started',
      );
    } finally {
      await a.close();
    }
  });

  it('catalog revision bump between begin and dispatch refuses dispatch (stale-decision, stays prepared)', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'r01-dispatch-stale.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-1',
        requiresConfirmation: true,
      });
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
        actor: 'host-actor',
        decision: 'approved',
      });

      // 目录 + 决定对齐 rev-1：begin 放行，occurrence prepared。
      expect(services.beginLeafOccurrence(leafInput()).status).toBe('started');
      // begin 与 dispatch 之间目录换版：dispatch 同事务重验按 stale-decision 拒绝
      //（请求自报 rev-2 与目录一致，决定锚定 rev-1）。
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-2',
        requiresConfirmation: true,
      });
      let refused: LeafDispatchRefusedError | undefined;
      try {
        services.markLeafDispatching(leafInput({ manifestRevision: 'rev-2' }));
        expect.unreachable('dispatch after catalog revision bump must refuse');
      } catch (error) {
        if (error instanceof LeafDispatchRefusedError) refused = error;
        else throw error;
      }
      expect(refused?.code).toBe('stale-decision');
      expect(refused?.detail).toContain('rev-1');
      expect(refused?.detail).toContain('rev-2');
      // 未派发外部 I/O：occurrence 停在 prepared。
      expect(services.readOccurrence('leaf-1')?.status).toBe('prepared');
      // dispatch 期拒绝的 boundary 行带 phase 标记。
      const boundary = await a.get<BoundaryRow>(
        'SELECT * FROM closure_pi_boundary WHERE kind = \'leaf-authority\' AND detail_json LIKE \'%"phase":"dispatch"%\'',
      );
      expect(boundary?.reason).toMatch(/^authority-stale-decision/);
    } finally {
      await a.close();
    }
  });

  it('same-revision re-register preserves approval; unanchored legacy decision fails closed; unregistered tool refuses decision signing', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'r01-anchor-misc.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = new PiGatewayServices(a, { actor: 'host-actor' });
      services.authority.setAuthority({
        scope: 'session',
        scopeId: 'session-1',
        actor: 'host-actor',
        projectPath: 'test-project',
        permissions: ['tool:write_chapter'],
      });
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-1',
        requiresConfirmation: true,
      });
      services.authority.recordDecision({
        decisionId: newDecisionId(),
        scope: 'session',
        scopeId: 'session-1',
        toolId: 'write_chapter',
        payloadHash: HASH_A,
        actor: 'host-actor',
        decision: 'approved',
      });

      // (a) 同 revision 重注册（无换代）：比较相等即通过，已签发决定不被失效——
      // confirmed occurrence 的重复投递照常 reused。
      const input = leafInput();
      expect(services.beginLeafOccurrence(input).status).toBe('started');
      services.settleLeafOccurrence('leaf-1', {
        status: 'confirmed',
        evidence: { kind: 'test-adapter-evidence' },
      });
      services.authority.registerToolManifest({
        toolId: 'write_chapter',
        revision: 'rev-1',
        requiresConfirmation: true,
      });
      expect(services.beginLeafOccurrence(input).status).toBe('reused');

      // (b) v3 历史行模拟：granted_tool_revision 置 NULL（未锚定）→ fail-closed，
      // detail 报 <unanchored>。
      a.transactionSync((tx) =>
        tx.runSync(
          'UPDATE closure_pi_decisions SET granted_tool_revision = NULL WHERE payload_hash = ?',
          HASH_A,
        ),
      );
      let unanchored: LeafAuthorityRefusedError | undefined;
      try {
        services.beginLeafOccurrence(leafInput({ occurrenceKey: 'leaf-legacy' }));
        expect.unreachable('unanchored legacy decision must fail closed');
      } catch (error) {
        if (error instanceof LeafAuthorityRefusedError) unanchored = error;
        else throw error;
      }
      expect(unanchored?.code).toBe('stale-decision');
      expect(unanchored?.detail).toContain('<unanchored>');
      expect(services.readOccurrence('leaf-legacy')).toBeUndefined();

      // (c) 未登记工具签发决定：tool-unregistered 拒签，事务回滚零行。
      let signing: PiAdmissionAuthorityError | undefined;
      try {
        services.authority.recordDecision({
          decisionId: newDecisionId(),
          scope: 'session',
          scopeId: 'session-1',
          toolId: 'ghost_tool',
          payloadHash: HASH_A,
          actor: 'host-actor',
          decision: 'approved',
        });
        expect.unreachable('decision for unregistered tool must refuse signing');
      } catch (error) {
        if (error instanceof PiAdmissionAuthorityError) signing = error;
        else throw error;
      }
      expect(signing?.code).toBe('tool-unregistered');
      const orphan = await a.all<{ decision_id: string }>(
        "SELECT decision_id FROM closure_pi_decisions WHERE tool_id = 'ghost_tool'",
      );
      expect(orphan).toHaveLength(0);
    } finally {
      await a.close();
    }
  });
});
