import { afterAll, describe, expect, it } from 'vitest';
import {
  BetterSqliteAdapter,
  EvidenceRejectedError,
  LeafAuthorityRefusedError,
  LeafOccurrenceConflictError,
  PiGatewayServices,
  applyClosurePiHostSchema,
} from '../../main/runtime/piDurable';
import { dbPathIn, makeTempDir, rmBestEffort } from './piDurableFixture';

// ── MR-3 D1 A-01/A-02（trusted leaf）+ S-05 子集 ──
//
// occurrence 首铸/复用/冲突矩阵、confirmed 的可信证据合同、unknown 保 claim、
// latch 持久化（跨实例水合）。E-D05/E-D08/E-D09 的 D1 部分（真实 MCP/VM 程序化
// adapter 消费同一合同由 M2/M5 后续验证）。

const dir = makeTempDir('pi-durable-leaf-');
afterAll(() => rmBestEffort(dir));

function leafInput(overrides: Record<string, unknown> = {}) {
  return {
    occurrenceKey: 'leaf-1',
    toolId: 'write_chapter',
    origin: 'model',
    sessionId: 'session-1',
    params: { chapter: 3, text: 'hello' },
    manifestRevision: 'rev-1',
    ...overrides,
  };
}

// G1-I01：leaf/model 准入都在提交事务内做 authority 裁决——直连 adapter 的单元
// 测试显式签发资格（session 域 leaf 权限 + manifest 锚定 + conversation 域供
// model attempt）；factory 场景由 ensureConversationAuthorities 自动播种。
function makeServices(adapter: BetterSqliteAdapter): PiGatewayServices {
  const services = new PiGatewayServices(adapter, { actor: 'test-actor' });
  services.authority.setAuthority({
    scope: 'session',
    scopeId: 'session-1',
    actor: 'test-actor',
    projectPath: 'test-project',
    permissions: ['tool:write_chapter'],
  });
  services.authority.registerToolManifest({ toolId: 'write_chapter', revision: 'rev-1' });
  return services;
}

describe('leaf occurrence lifecycle', () => {
  it('started → dispatching → confirmed with trusted evidence → reused returns stored result with zero re-dispatch', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'lifecycle.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = makeServices(a);
      const begin = services.beginLeafOccurrence(leafInput());
      expect(begin.status).toBe('started');
      services.markLeafDispatching(leafInput());
      let dispatches = 0;
      const dispatch = (): { ok: boolean; written: number } => {
        dispatches += 1;
        return { ok: true, written: 12 };
      };
      const ioResult = dispatch();
      services.settleLeafOccurrence('leaf-1', {
        status: 'confirmed',
        evidence: { kind: 'fs-write', path: 'chapter-003.md', bytes: 12 },
        result: ioResult,
      });
      // 重投递：同 occurrence 同参数 → reused，handler 零执行（零新 I/O）。
      const again = services.beginLeafOccurrence(leafInput());
      expect(again).toEqual({ status: 'reused', result: ioResult });
      expect(dispatches).toBe(1);
      expect(services.readOccurrence('leaf-1')?.status).toBe('confirmed');
    } finally {
      await a.close();
    }
  });

  it('args-mismatch and manifest-revision drift are typed conflicts; dispatching blocks re-entry in-flight', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'conflict.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = makeServices(a);
      services.beginLeafOccurrence(leafInput());
      services.markLeafDispatching(leafInput());
      // 同 key 异参数：args-mismatch（资格通过后去重比对）。
      expect(() =>
        services.beginLeafOccurrence(leafInput({ params: { chapter: 3, text: 'CHANGED' } })),
      ).toThrow(LeafOccurrenceConflictError);
      // G1-I01：caller 自报 revision 不在宿主 manifest 目录 → 资格裁决先行
      // （LeafAuthorityRefusedError: manifest-mismatch，effects 0）。
      try {
        services.beginLeafOccurrence(leafInput({ manifestRevision: 'rev-2' }));
        expect.unreachable('unanchored revision claim must refuse');
      } catch (error) {
        expect(error).toBeInstanceOf(LeafAuthorityRefusedError);
        expect((error as LeafAuthorityRefusedError).code).toBe('manifest-mismatch');
      }
      // dispatching 中：in-flight 保守拒绝（unknown 窗不重放副作用）——typed throw。
      try {
        services.beginLeafOccurrence(leafInput());
        expect.unreachable('in-flight begin must throw');
      } catch (error) {
        expect(error).toBeInstanceOf(LeafOccurrenceConflictError);
        expect((error as LeafOccurrenceConflictError).conflictReason).toBe('in-flight');
      }
      // 宿主目录换版后按新 revision 重投同 key：资格通过，但与首铸记录冲突
      // （manifest-revision-mismatch 走 occurrence 去重面）。
      services.authority.registerToolManifest({ toolId: 'write_chapter', revision: 'rev-2' });
      try {
        services.beginLeafOccurrence(leafInput({ manifestRevision: 'rev-2' }));
        expect.unreachable('re-delivery against a re-versioned manifest must conflict');
      } catch (error) {
        expect(error).toBeInstanceOf(LeafOccurrenceConflictError);
        expect((error as LeafOccurrenceConflictError).conflictReason).toBe(
          'manifest-revision-mismatch',
        );
      }
    } finally {
      await a.close();
    }
  });

  it('confirmed without trusted evidence is rejected and status is unchanged; {ok:false} is not application proof', async () => {
    const a = BetterSqliteAdapter.open(dbPathIn(dir, 'evidence.sqlite'));
    try {
      a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
      const services = makeServices(a);
      services.beginLeafOccurrence(leafInput({ occurrenceKey: 'leaf-ev' }));
      services.markLeafDispatching(leafInput({ occurrenceKey: 'leaf-ev' }));
      // schema-valid {ok:false}：不是应用证据。
      expect(() =>
        services.settleLeafOccurrence('leaf-ev', { status: 'confirmed', result: { ok: false } }),
      ).toThrow(EvidenceRejectedError);
      // 无证据 / 空对象 / 空 kind：全部拒绝。
      expect(() => services.settleLeafOccurrence('leaf-ev', { status: 'confirmed' })).toThrow(
        EvidenceRejectedError,
      );
      expect(() =>
        services.settleLeafOccurrence('leaf-ev', { status: 'confirmed', evidence: {} }),
      ).toThrow(EvidenceRejectedError);
      // 状态保持 dispatching：调用方应转 unknown，不能悄悄确认。
      expect(services.readOccurrence('leaf-ev')?.status).toBe('dispatching');
      // 转 unknown：保留 claim（足迹不释放）。
      services.settleLeafOccurrence('leaf-ev', {
        status: 'unknown',
        claim: { footprint: ['project:docs/chapter-003.md'] },
      });
      const unknown = services.readOccurrence('leaf-ev');
      expect(unknown?.status).toBe('unknown');
      // unknown 不释放：重投递仍 in-flight 拒绝，claim 不因重试消失。
      try {
        services.beginLeafOccurrence(leafInput({ occurrenceKey: 'leaf-ev' }));
        expect.unreachable('unknown begin must throw');
      } catch (error) {
        expect((error as LeafOccurrenceConflictError).conflictReason).toBe('in-flight');
      }
    } finally {
      await a.close();
    }
  });

  it('latch persists across service instances on the same store (fresh-process equivalent)', async () => {
    const dbPath = dbPathIn(dir, 'latch-persist.sqlite');
    const a = BetterSqliteAdapter.open(dbPath);
    a.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
    const first = new PiGatewayServices(a, { actor: 'test-actor' });
    first.latchAdmission('storage poison at commit 42');
    await a.close();
    // 新进程/新实例水合同一 latch 行：fail-closed 不随重启消失。
    const b = BetterSqliteAdapter.open(dbPath);
    try {
      const second = new PiGatewayServices(b, { actor: 'test-actor' });
      expect(second.isLatched()).toBe(true);
      expect(second.latchReason()).toBe('storage poison at commit 42');
      expect(() =>
        second.beginModelAttempt({
          conversationId: '1',
          task: '2',
          phase: 'generation',
          model: { provider: 'faux', modelId: 'faux-1' },
        }),
      ).toThrow(/admission-latch: storage poison at commit 42/);
      // 解闩后恢复准入（conversation '1' 的 authority 随解闩一并签发——model
      // attempt 准入在同事务裁决该行）。
      second.unlatchAdmission();
      second.authority.setAuthority({
        scope: 'conversation',
        scopeId: '1',
        actor: 'test-actor',
        projectPath: 'test-project',
      });
      const admission = second.beginModelAttempt({
        conversationId: '1',
        task: '2',
        phase: 'generation',
        model: { provider: 'faux', modelId: 'faux-1' },
      });
      expect(admission.attemptId).toBeTruthy();
    } finally {
      await b.close();
    }
  });
});
