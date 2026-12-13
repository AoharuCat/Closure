import { describe, expect, it } from 'vitest';
import { resolveChildAncestorGate, type LiveAncestorLookup } from './nativeWorkflowFixture';
import {
  assertToolAllowed,
  classifyTool,
  stricterMode,
  type SessionPermissionMode,
} from '../src/runtime/toolPolicy';

// ── MR-3 D2-I01 fixture：child 车道活祖先资格门（纯函数面）──
//
// 复制的 child state 不追父收紧——权限交集/祖先取消必须在受影响的下一 dispatch 前
// 对**当前**会话树重算（workflow.ts resolveChildAncestorGate，逐 leaf 调用）。
// 本文件全内存 lookup map 驱动：零 DB、零 electron。锚定语义（源 workflow.ts:1063-1106
// / toolPolicy.ts:379-417）：
//   - dialogue 车道（lane !== 'child'）直通：effectiveMode === sessionMode，父树不看。
//   - child 车道：从 parentSessionId ?? sessionParentId 沿 parentId 上行（帽
//     MAX_ANCESTOR_WALK=16）；任一祖先 status==='aborted' → blocked（reason
//     `ancestor session <id> aborted`，零 mode 泄漏）；permissionMode 取严折叠。
//   - lookup 缺失（undefined）→ walk 停，不伪造折叠。
// 消费对：gate.effectiveMode → assertToolAllowed（写类 + readonly = typed 拒）。

type AncestorNode = { status?: string; permissionMode?: SessionPermissionMode; parentId?: string };

function lookupOver(map: Map<string, AncestorNode>): LiveAncestorLookup {
  return (sessionId) => map.get(sessionId);
}

describe('MR-3 D2-I01 resolveChildAncestorGate (pure live ancestor gate)', () => {
  it('dialogue lane passthrough: parent tree ignored even when parent is aborted/tightened', () => {
    const map = new Map<string, AncestorNode>([
      ['p1', { status: 'aborted', permissionMode: 'readonly' }],
    ]);
    const lookup = lookupOver(map);
    for (const lane of ['session' as const, undefined]) {
      const result = resolveChildAncestorGate({
        lane,
        sessionMode: 'auto',
        parentSessionId: 'p1',
        sessionParentId: undefined,
        lookup,
      });
      expect(result).toEqual({ blocked: false, effectiveMode: 'auto' });
    }
  });

  it('child lane live recompute: parent tightened AFTER child snapshot changes the SAME call verdict', () => {
    const map = new Map<string, AncestorNode>([['p1', { permissionMode: 'auto' }]]);
    const lookup = lookupOver(map);
    const call = () =>
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'suggest',
        parentSessionId: 'p1',
        sessionParentId: undefined,
        lookup,
      });
    // 父 'auto' × 子 'suggest' → 交集 'suggest'（snapshot 时点）。
    expect(call()).toEqual({ blocked: false, effectiveMode: 'suggest' });
    // 父收紧为 'readonly'——同一入参重调立即返回 'readonly'（live 重算，本门的存在意义）。
    map.get('p1')!.permissionMode = 'readonly';
    expect(call()).toEqual({ blocked: false, effectiveMode: 'readonly' });
  });

  it('ancestor chain folds across generations: grandparent readonly via parent auto wins; deeper chains fold', () => {
    const map = new Map<string, AncestorNode>([
      ['p1', { permissionMode: 'auto', parentId: 'gp1' }],
      ['gp1', { permissionMode: 'readonly' }],
    ]);
    const lookup = lookupOver(map);
    expect(
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'auto',
        parentSessionId: 'p1',
        sessionParentId: undefined,
        lookup,
      }),
    ).toEqual({ blocked: false, effectiveMode: 'readonly' });

    // 更深链（4 祖先）逐层折叠：a1 auto × a2 auto × a3 suggest → 'suggest'。
    const deep = new Map<string, AncestorNode>([
      ['a1', { permissionMode: 'auto', parentId: 'a2' }],
      ['a2', { permissionMode: 'auto', parentId: 'a3' }],
      ['a3', { permissionMode: 'suggest' }],
    ]);
    expect(
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'auto',
        parentSessionId: 'a1',
        sessionParentId: undefined,
        lookup: lookupOver(deep),
      }),
    ).toEqual({ blocked: false, effectiveMode: 'suggest' });

    // 顺序无关：父已是 'readonly'，祖父 'auto' 不放松（取严交集非最末值）。
    const ordered = new Map<string, AncestorNode>([
      ['p1', { permissionMode: 'readonly', parentId: 'gp1' }],
      ['gp1', { permissionMode: 'auto' }],
    ]);
    expect(
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'auto',
        parentSessionId: 'p1',
        sessionParentId: undefined,
        lookup: lookupOver(ordered),
      }),
    ).toEqual({ blocked: false, effectiveMode: 'readonly' });
  });

  it('aborted ancestor blocks with typed reason and zero effectiveMode leak (parent or grandparent)', () => {
    // 父 aborted。
    const parentAborted = new Map<string, AncestorNode>([
      ['p1', { status: 'aborted', permissionMode: 'auto' }],
    ]);
    const r1 = resolveChildAncestorGate({
      lane: 'child',
      sessionMode: 'auto',
      parentSessionId: 'p1',
      sessionParentId: undefined,
      lookup: lookupOver(parentAborted),
    });
    expect(r1.blocked).toBe(true);
    if (r1.blocked) {
      expect(r1.reason).toBe('ancestor session p1 aborted');
      expect(r1.reason).toContain('ancestor session');
      expect(r1.reason).toContain('aborted');
      // 零 mode 泄漏：blocked 结果不携带 effectiveMode。
      expect('effectiveMode' in r1).toBe(false);
    }

    // 祖父 aborted（父健康）——链上任意祖先即阻断。
    const grandAborted = new Map<string, AncestorNode>([
      ['p1', { permissionMode: 'auto', parentId: 'gp1' }],
      ['gp1', { status: 'aborted' }],
    ]);
    const r2 = resolveChildAncestorGate({
      lane: 'child',
      sessionMode: 'auto',
      parentSessionId: 'p1',
      sessionParentId: undefined,
      lookup: lookupOver(grandAborted),
    });
    expect(r2.blocked).toBe(true);
    if (r2.blocked) {
      expect(r2.reason).toBe('ancestor session gp1 aborted');
      expect('effectiveMode' in r2).toBe(false);
    }
  });

  it('walk cap: 17-ancestor chain terminates; deeper-than-cap tightening/abort is simply not folded', () => {
    // 17 祖先链 a1..a17（帽 16 → a17 不入折叠）。a17 = 'readonly' 不生效。
    const chain = new Map<string, AncestorNode>();
    for (let i = 1; i <= 17; i++) {
      chain.set(`a${i}`, { permissionMode: 'auto', ...(i < 17 ? { parentId: `a${i + 1}` } : {}) });
    }
    chain.get('a17')!.permissionMode = 'readonly';
    const capped = resolveChildAncestorGate({
      lane: 'child',
      sessionMode: 'suggest',
      parentSessionId: 'a1',
      sessionParentId: undefined,
      lookup: lookupOver(chain),
    });
    expect(capped).toEqual({ blocked: false, effectiveMode: 'suggest' });

    // 帽外祖先 aborted 同样不阻断（walk 未达）。
    chain.get('a17')!.status = 'aborted';
    expect(
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'suggest',
        parentSessionId: 'a1',
        sessionParentId: undefined,
        lookup: lookupOver(chain),
      }),
    ).toEqual({ blocked: false, effectiveMode: 'suggest' });

    // parentId 环：双向环 + 自环都在帽内终止（不挂起；完成即证明）。
    const cycle = new Map<string, AncestorNode>([
      ['b1', { permissionMode: 'auto', parentId: 'b2' }],
      ['b2', { permissionMode: 'auto', parentId: 'b1' }],
    ]);
    expect(
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'auto',
        parentSessionId: 'b1',
        sessionParentId: undefined,
        lookup: lookupOver(cycle),
      }),
    ).toEqual({ blocked: false, effectiveMode: 'auto' });

    const self = new Map<string, AncestorNode>([
      ['c1', { permissionMode: 'readonly', parentId: 'c1' }],
    ]);
    expect(
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'auto',
        parentSessionId: 'c1',
        sessionParentId: undefined,
        lookup: lookupOver(self),
      }),
    ).toEqual({ blocked: false, effectiveMode: 'readonly' });
  });

  it('missing ancestor id stops the walk unblocked without fabricating a fold', () => {
    // 起点即缺失。
    const empty = lookupOver(new Map<string, AncestorNode>());
    expect(
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'auto',
        parentSessionId: 'ghost',
        sessionParentId: undefined,
        lookup: empty,
      }),
    ).toEqual({ blocked: false, effectiveMode: 'auto' });

    // 链中断在中间：p1 的 'suggest' 折叠，ghost 缺失即停。
    const broken = new Map<string, AncestorNode>([
      ['p1', { permissionMode: 'suggest', parentId: 'ghost' }],
    ]);
    expect(
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'auto',
        parentSessionId: 'p1',
        sessionParentId: undefined,
        lookup: lookupOver(broken),
      }),
    ).toEqual({ blocked: false, effectiveMode: 'suggest' });
  });

  it('parentSessionId takes precedence over sessionParentId when both are set', () => {
    // 若 sessionParentId（pb，aborted）被采用 → blocked；实际采用 parentSessionId（pa）→ 放行。
    const map = new Map<string, AncestorNode>([
      ['pa', { permissionMode: 'suggest' }],
      ['pb', { status: 'aborted', permissionMode: 'readonly' }],
    ]);
    expect(
      resolveChildAncestorGate({
        lane: 'child',
        sessionMode: 'auto',
        parentSessionId: 'pa',
        sessionParentId: 'pb',
        lookup: lookupOver(map),
      }),
    ).toEqual({ blocked: false, effectiveMode: 'suggest' });
  });

  it('consumption pair: gate.effectiveMode at the policy seam stops the child leaf on parent tightening', () => {
    // 父收紧 'readonly' → gate 'readonly' → write_file 在 assertToolAllowed typed 拒。
    const tightened = new Map<string, AncestorNode>([['p1', { permissionMode: 'readonly' }]]);
    const gate = resolveChildAncestorGate({
      lane: 'child',
      sessionMode: 'auto',
      parentSessionId: 'p1',
      sessionParentId: undefined,
      lookup: lookupOver(tightened),
    });
    expect(gate).toEqual({ blocked: false, effectiveMode: 'readonly' });
    if (!gate.blocked) {
      expect(() =>
        assertToolAllowed({ toolName: 'write_file', sessionMode: gate.effectiveMode }),
      ).toThrow('tool "write_file" requires an authorized execution scope');
    }

    // 父 'execution'（无收紧）→ gate 'execution' → write_file 放行。
    const loose = new Map<string, AncestorNode>([['p1', { permissionMode: 'execution' }]]);
    const gateExec = resolveChildAncestorGate({
      lane: 'child',
      sessionMode: 'execution',
      parentSessionId: 'p1',
      sessionParentId: undefined,
      lookup: lookupOver(loose),
    });
    expect(gateExec).toEqual({ blocked: false, effectiveMode: 'execution' });
    if (!gateExec.blocked) {
      expect(() =>
        assertToolAllowed({ toolName: 'write_file', sessionMode: gateExec.effectiveMode }),
      ).not.toThrow();
    }

    // 档位中点：交集 'suggest' → 写类仍拒（requires an authorized execution scope）——折叠链中每一档都收口。
    const suggest = new Map<string, AncestorNode>([['p1', { permissionMode: 'suggest' }]]);
    const gateSuggest = resolveChildAncestorGate({
      lane: 'child',
      sessionMode: 'execution',
      parentSessionId: 'p1',
      sessionParentId: undefined,
      lookup: lookupOver(suggest),
    });
    if (!gateSuggest.blocked) {
      expect(() =>
        assertToolAllowed({ toolName: 'write_file', sessionMode: gateSuggest.effectiveMode }),
      ).toThrow('tool "write_file" requires an authorized execution scope');
    }

    // 分类锚：write_file 是写类；read 类名缺省归 read（档位面不拦读）。
    expect(classifyTool('write_file')).toBe('write');
    expect(classifyTool('read_file')).toBe('read');
    expect(() =>
      assertToolAllowed({ toolName: 'read_file', sessionMode: 'readonly' }),
    ).not.toThrow();

    // stricterMode 折叠原语（门内逐祖先消费）：rank readonly < suggest < auto 取严。
    expect(stricterMode('auto', 'readonly')).toBe('readonly');
    expect(stricterMode('suggest', 'auto')).toBe('suggest');
    expect(stricterMode('readonly', 'auto')).toBe('readonly');
    expect(stricterMode('suggest')).toBe('suggest');
  });
});
