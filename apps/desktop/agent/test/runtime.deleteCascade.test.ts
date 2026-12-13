import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
// U-501 W1（design §2）：runtime deleteSession 级联删除——后代闭包枚举（parentId +
// children[] 双源并集，谓词限定 sessionRole === 'child'——fork 绝不级联）+ visited 环守卫
// + children[] 悬空条目幂等跳过 + loadSession 磁盘兜底 + 返回 { deleted } 面。
// 缺省路径（无 opts / cascadeChildren falsy）= 单删现行为（children 存活、deleted 恰含自身）。
//
// 断言口径 = 磁盘三消（jsonl + meta.json + index.db 行——db 直查探针，JSONL-only 环境降级
// 跳过直查），非仅 listSessions 视图（视图与文件双源各自为证）。
import { existsSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

describe('runtime deleteSession cascade (U-501 W1)', { timeout: 30_000 }, () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-delete-cascade-'));
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  // ── fixture / 探针 helpers ──

  function seedOpts(): {
    projectPath: string;
    messages: Array<{ id: string; role: 'user'; content: string; createdAt: number }>;
  } {
    return {
      projectPath,
      messages: [{ id: 'm1', role: 'user', content: 'seed', createdAt: Date.now() }],
    };
  }

  const sessionsDirOf = (root: string) => path.join(root, WORKSPACE_DIRECTORY_NAME, 'sessions');
  const jsonlOf = (root: string, id: string) => path.join(sessionsDirOf(root), `${id}.jsonl`);
  const metaOf = (root: string, id: string) => path.join(sessionsDirOf(root), `${id}.meta.json`);

  /** db 行直查探针（index.db 存在时开只读连接查 sessions 表；JSONL-only 环境返 undefined 降级）。 */
  function dbSessionIds(root: string): string[] | undefined {
    const dbPath = path.join(sessionsDirOf(root), 'index.db');
    if (!existsSync(dbPath)) return undefined;
    let Database: any;
    try {
      Database = createRequire(import.meta.url)('better-sqlite3');
    } catch {
      return undefined;
    }
    const db = new Database(dbPath);
    try {
      const rows = db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>;
      return rows.map((row) => row.id);
    } finally {
      db.close();
    }
  }

  /** 磁盘三消断言：jsonl + meta.json + db 行全消（带 id 定位的失败消息便于定位是哪个会话漏删）。 */
  function expectSessionGone(root: string, id: string): void {
    expect(existsSync(jsonlOf(root, id)), `jsonl should be deleted: ${id}`).toBe(false);
    expect(existsSync(metaOf(root, id)), `meta should be deleted: ${id}`).toBe(false);
    const dbIds = dbSessionIds(root);
    if (dbIds !== undefined) {
      expect(dbIds, `db row should be deleted: ${id}`).not.toContain(id);
    }
  }

  function expectSessionAlive(root: string, id: string): void {
    expect(existsSync(jsonlOf(root, id)), `jsonl should survive: ${id}`).toBe(true);
    expect(existsSync(metaOf(root, id)), `meta should survive: ${id}`).toBe(true);
    const dbIds = dbSessionIds(root);
    if (dbIds !== undefined) {
      expect(dbIds, `db row should survive: ${id}`).toContain(id);
    }
  }

  it('① 勾级联：全部 child 后代磁盘三消（jsonl + meta + db 行），deleted 含全集', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    createSession({
      ...base,
      id: 'lead',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['c1', 'c2'],
    });
    createSession({
      ...base,
      id: 'c1',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'lead',
    });
    createSession({
      ...base,
      id: 'c2',
      agentName: 'story-planner',
      sessionRole: 'child',
      parentId: 'lead',
    });

    const result = runtime.deleteSession('lead', projectPath, { cascadeChildren: true });

    expect(result.deleted[0]).toBe('lead'); // 自身在前（design §2 第 5 步）
    expect([...result.deleted].sort()).toEqual(['c1', 'c2', 'lead']);
    expectSessionGone(projectPath, 'lead');
    expectSessionGone(projectPath, 'c1');
    expectSessionGone(projectPath, 'c2');
    expect(runtime.listSessions(projectPath).sessions).toHaveLength(0);
  });

  it('② 不勾（cascadeChildren: false）：仅删自身，children 存活', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    createSession({
      ...base,
      id: 'lead',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['c1'],
    });
    createSession({
      ...base,
      id: 'c1',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'lead',
    });

    const result = runtime.deleteSession('lead', projectPath, { cascadeChildren: false });

    expect(result).toEqual({ deleted: ['lead'] });
    expectSessionGone(projectPath, 'lead');
    expectSessionAlive(projectPath, 'c1');
  });

  it('③ a→b→a 引用环（parentId + children[] 双源互指）：不死循环、不重复删、双双清除', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    createSession({
      ...base,
      id: 'cycle-a',
      agentName: 'writer',
      sessionRole: 'primary',
      parentId: 'cycle-b',
      children: ['cycle-b'],
    });
    createSession({
      ...base,
      id: 'cycle-b',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'cycle-a',
      children: ['cycle-a'],
    });

    // 环不死循环 = 本用例正常返回（否则 30s testTimeout 红）；deleted 恰两 id = 无重复删。
    const result = runtime.deleteSession('cycle-a', projectPath, { cascadeChildren: true });

    expect(result.deleted).toHaveLength(2);
    expect([...result.deleted].sort()).toEqual(['cycle-a', 'cycle-b']);
    expectSessionGone(projectPath, 'cycle-a');
    expectSessionGone(projectPath, 'cycle-b');
  });

  it('④ 孙代两级覆盖：闭包遍历到 leaf（不只一级）', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    createSession({
      ...base,
      id: 'lead',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['mid'],
    });
    createSession({
      ...base,
      id: 'mid',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'lead',
      children: ['leaf'],
    });
    createSession({
      ...base,
      id: 'leaf',
      agentName: 'story-planner',
      sessionRole: 'child',
      parentId: 'mid',
    });

    const result = runtime.deleteSession('lead', projectPath, { cascadeChildren: true });

    expect([...result.deleted].sort()).toEqual(['lead', 'leaf', 'mid']);
    expectSessionGone(projectPath, 'lead');
    expectSessionGone(projectPath, 'mid');
    expectSessionGone(projectPath, 'leaf');
  });

  it('⑤ 缺省参 = 现行为对拍：无 opts 与显式 {} 均为单删（children 存活、deleted 恰含自身）', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    createSession({
      ...base,
      id: 'lead-a',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['child-a'],
    });
    createSession({
      ...base,
      id: 'child-a',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'lead-a',
    });
    createSession({
      ...base,
      id: 'lead-b',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['child-b'],
    });
    createSession({
      ...base,
      id: 'child-b',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'lead-b',
    });

    // 无 opts（旧调用形态——closureChainIpc re-extract finally / 直删面）。
    expect(runtime.deleteSession('lead-a', projectPath)).toEqual({ deleted: ['lead-a'] });
    expectSessionGone(projectPath, 'lead-a');
    expectSessionAlive(projectPath, 'child-a');
    // 显式空对象（cascadeChildren 缺席 → falsy → 零进级联分支）。
    expect(runtime.deleteSession('lead-b', projectPath, {})).toEqual({ deleted: ['lead-b'] });
    expectSessionGone(projectPath, 'lead-b');
    expectSessionAlive(projectPath, 'child-b');
  });

  it('⑥ fork 后代不级联：child+fork 混合后代仅 child 被删，fork 与 fork 的 child 后代均存活', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    // fork id 会被写进父 children[]（sessionTree.ts attachChild）——fixture 如实携带双源引用。
    createSession({
      ...base,
      id: 'lead',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['cx', 'fy'],
    });
    createSession({
      ...base,
      id: 'cx',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'lead',
    });
    createSession({
      ...base,
      id: 'fy',
      agentName: 'writer',
      sessionRole: 'fork',
      parentId: 'lead',
    });
    // 挂在 fork 下的 child：级联不穿透 fork（fork 存活 ⇒ 其后代一并存活）。
    createSession({
      ...base,
      id: 'fz',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'fy',
    });

    const result = runtime.deleteSession('lead', projectPath, { cascadeChildren: true });

    expect([...result.deleted].sort()).toEqual(['cx', 'lead']);
    expectSessionGone(projectPath, 'cx');
    expectSessionAlive(projectPath, 'fy');
    expectSessionAlive(projectPath, 'fz');
  });

  it('⑦ children[] 悬空条目（指向已删会话）：存在性过滤幂等跳过，不抛不误删', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    createSession({
      ...base,
      id: 'lead',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['ghost-child', 'real-child'],
    });
    createSession({
      ...base,
      id: 'real-child',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'lead',
    });
    // 'ghost-child' 无对应会话行/文件——children[] 悬空引用。

    const result = runtime.deleteSession('lead', projectPath, { cascadeChildren: true });

    expect(result.deleted).toHaveLength(2);
    expect([...result.deleted].sort()).toEqual(['lead', 'real-child']);
  });

  it('⑧ 幽灵根（根内存/磁盘均无而孤儿后代 parentId 指向它）：孤儿仍被清，deleted 如实不含自身', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    createSession({
      ...base,
      id: 'orphan-c',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'ghost-lead',
    });
    // 'ghost-lead' 从未创建——R4 O1「父删子留」孤儿残留的清理形态。

    const result = runtime.deleteSession('ghost-lead', projectPath, { cascadeChildren: true });

    expect(result).toEqual({ deleted: ['orphan-c'] });
    expectSessionGone(projectPath, 'orphan-c');
  });

  it('⑨ 冷启动级联（会话均非内存态）：磁盘枚举 + loadSession 兜底全链三消（链桩根形态）', async () => {
    // 第一实例播种（链桩根：sessionRole undefined——shell IPC 建 stub 的真实形态）。
    const { createSession } = await import('../src/agent/session');
    const base = seedOpts();
    createSession({
      ...base,
      id: 'stub-root',
      agentName: 'chapter-chain-stub',
      children: ['chain-child'],
    });
    createSession({
      ...base,
      id: 'chain-child',
      agentName: 'chapter-chain',
      sessionRole: 'child',
      parentId: 'stub-root',
    });

    // 冷启动：关库 + 换模块实例——会话/内存 LRU 全新，删除只能走磁盘兜底路径。
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    vi.resetModules();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime();

    const result = runtime.deleteSession('stub-root', projectPath, { cascadeChildren: true });

    expect([...result.deleted].sort()).toEqual(['chain-child', 'stub-root']);
    expectSessionGone(projectPath, 'stub-root');
    expectSessionGone(projectPath, 'chain-child');
  });

  it('⑩ 冷启动直删 child（AC2）：磁盘三消，父会话不受扰', async () => {
    const { createSession } = await import('../src/agent/session');
    const base = seedOpts();
    createSession({
      ...base,
      id: 'lead',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['cold-child'],
    });
    createSession({
      ...base,
      id: 'cold-child',
      agentName: 'story-planner',
      sessionRole: 'child',
      parentId: 'lead',
    });

    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    vi.resetModules();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime();

    const result = runtime.deleteSession('cold-child', projectPath);

    expect(result).toEqual({ deleted: ['cold-child'] });
    expectSessionGone(projectPath, 'cold-child');
    expectSessionAlive(projectPath, 'lead');
  });

  // ── U-501 W2：listChildDescendants 只读薄封装（shell 守卫后代枚举单源）──
  // BFS 谓词本体（child 闭包 / fork 不穿透 / 环守卫）已由上方 ①③④⑥ 用例钉死，此处只钉
  // 透传面：同源枚举 + 只读（零删除）+ 缺省零枚举。

  it('⑪ listChildDescendants 与级联删除面同源：child 闭包枚举 + fork 不穿透 + 只读零删除', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    createSession({
      ...base,
      id: 'lead',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['cx', 'fy'],
    });
    createSession({
      ...base,
      id: 'cx',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'lead',
    });
    createSession({
      ...base,
      id: 'fy',
      agentName: 'writer',
      sessionRole: 'fork',
      parentId: 'lead',
    });
    createSession({
      ...base,
      id: 'fz',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'fy',
    });

    expect(runtime.listChildDescendants('lead', projectPath)).toEqual(['cx']);

    // 只读面：枚举后全员存活（磁盘真相不动）。
    for (const id of ['lead', 'cx', 'fy', 'fz']) expectSessionAlive(projectPath, id);
  });

  it('⑫ listChildDescendants 缺省零枚举：无 projectPath / 未知根均返 []', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const base = seedOpts();
    createSession({
      ...base,
      id: 'lead',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['cx'],
    });
    createSession({
      ...base,
      id: 'cx',
      agentName: 'researcher',
      sessionRole: 'child',
      parentId: 'lead',
    });

    expect(runtime.listChildDescendants('lead')).toEqual([]); // projectPath 缺席
    expect(runtime.listChildDescendants('ghost', projectPath)).toEqual([]); // 磁盘无此根
  });

  // ── 三层 CR（2026-09-26）：CR-1 best-effort 容错 + CR-11 先杀 run 次序 + CR-10 wire 钉住 ──

  it('⑬ CR-1 mid-cascade throw best-effort：坏后代删除抛错 → warn 记档 + 其余照删 + deleted 不含坏的 + 不抛', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { createSession } = await import('../src/agent/session');
    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const runtime = createWorkflowRuntime();
      const base = seedOpts();
      createSession({
        ...base,
        id: 'lead',
        agentName: 'writer',
        sessionRole: 'primary',
        children: ['bad-child', 'good-child'],
      });
      createSession({
        ...base,
        id: 'bad-child',
        agentName: 'researcher',
        sessionRole: 'child',
        parentId: 'lead',
      });
      createSession({
        ...base,
        id: 'good-child',
        agentName: 'story-planner',
        sessionRole: 'child',
        parentId: 'lead',
      });

      // 坏后代注入：该 id 的删除原语抛错（磁盘/内存删除故障模拟——级联循环消费的就是
      // runtime.deleteSession 实例方法，实例级覆写即真实抛错注入点，无模块 mock）。
      const originalDelete = runtime.deleteSession.bind(runtime);
      runtime.deleteSession = (id: string, pp?: string, opts?: { cascadeChildren?: boolean }) => {
        if (id === 'bad-child') throw new Error('injected delete failure');
        return originalDelete(id, pp, opts);
      };

      const result = runtime.deleteSession('lead', projectPath, { cascadeChildren: true });

      // 不抛出（best-effort 继续）+ 其余后代与自身照删 + deleted 如实不含坏后代。
      expect([...result.deleted].sort()).toEqual(['good-child', 'lead']);
      expectSessionGone(projectPath, 'lead');
      expectSessionGone(projectPath, 'good-child');
      expectSessionAlive(projectPath, 'bad-child');
      // warn 落档含 descendantId（design R3——不静默吞，半删态有日志可查）。
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ descendantId: 'bad-child' }),
        expect.stringContaining('descendant delete failed'),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('⑭ CR-11 级联「先杀 run 再删文件」：running bg 后代被 cancel（ForParent + ForChildSession 双面）且先于文件删除', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { getBgTaskRegistry } = await import('../src/runtime/bgTasks');
    // hanging generate：挂住直到 abort（cancel/abort 路径驱动器——mirror runtime.bgDispatch 谱）。
    type ProviderGenerate = typeof import('../src/provider/ipc-provider').generate;
    const hangingGenerate = vi.fn<ProviderGenerate>(
      async (_messages, _system, _tools, abortSignal) => {
        await new Promise<void>((_resolve, reject) => {
          if (abortSignal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          abortSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            {
              once: true,
            },
          );
        });
        return { content: 'unreachable', finishReason: 'stop' };
      },
    );
    const runtime = createWorkflowRuntime({ generate: hangingGenerate });
    const { createSession } = await import('../src/agent/session');
    const base = seedOpts();
    // seed message → 父 jsonl 同步落盘（次序探针的在场前提）。
    createSession({
      ...base,
      id: 'lead',
      agentName: 'writer',
      sessionRole: 'primary',
      permissionMode: 'auto',
    });
    const registry = getBgTaskRegistry();
    const handle = runtime.runSubagentBackground('lead', 'researcher', '长任务');
    expect(registry.get(handle.taskId)?.status).toBe('running');

    // 次序探针：实例级覆写 registry.cancel——记录每次调用时点，并在 cancel 时点探测
    // 文件仍在场（cancel 先于文件删除的直接证据；createSession/persistSession 同步写
    // meta.json，parent jsonl 随 seed message 同步落盘，探针无竞态）。
    const cancelEvents: string[] = [];
    const originalCancel = registry.cancel.bind(registry);
    registry.cancel = (taskId: string) => {
      cancelEvents.push(taskId);
      if (taskId === handle.taskId) {
        expect(existsSync(jsonlOf(projectPath, 'lead')), 'cancel 时点父 jsonl 仍在场').toBe(true);
        expect(
          existsSync(metaOf(projectPath, handle.childSessionId)),
          'cancel 时点子 meta 仍在场',
        ).toBe(true);
      }
      return originalCancel(taskId);
    };

    const result = runtime.deleteSession('lead', projectPath, { cascadeChildren: true });

    // bg 任务 cancel 被调 ≥2 次：cancelBgTasksForParent('lead')（父删除起点）+
    // cancelBgTasksForChildSession(childSid)（后代单删内聚面——CR-5 补面）。
    expect(cancelEvents.filter((taskId) => taskId === handle.taskId).length).toBeGreaterThanOrEqual(
      2,
    );
    // bg 子会话在级联面内（parentId 边）。
    expect(result.deleted).toContain(handle.childSessionId);
    expectSessionGone(projectPath, 'lead');
    // kill 生效：任务终态 aborted（outcome 链异步回写——正等待可观测终态）。
    await vi.waitFor(
      () => {
        expect(registry.get(handle.taskId)?.status).toBe('aborted');
      },
      { timeout: 30_000 },
    );
  });

  it('⑮ CR-10 wire 承重字段钉住：list 行含 parentId/children/agentName；getSession 返 agentName（冷启动 roundtrip）', async () => {
    // 三个 UI 功能的承重假设：孤儿徽标 / 级联 N 预估吃 list 行 parentId+children；stub 检视态
    // 推导吃 get-session 返 agentName。shell handler 对两者是纯透传（零字段映射），承重缝在
    // persistence 序列化（children_json 往返）——真持久化 roundtrip 钉住，不 mock 承重字段。
    const { createSession } = await import('../src/agent/session');
    const base = seedOpts();
    createSession({
      ...base,
      id: 'wire-lead',
      agentName: 'writer',
      sessionRole: 'primary',
      children: ['wire-child', 'wire-fork'],
    });
    createSession({
      ...base,
      id: 'wire-child',
      agentName: 'story-planner',
      sessionRole: 'child',
      parentId: 'wire-lead',
    });
    createSession({
      ...base,
      id: 'wire-fork',
      agentName: 'writer',
      sessionRole: 'fork',
      parentId: 'wire-lead',
    });

    // 冷启动：关库 + 换模块实例——wire 字段只能从磁盘读回（children 经 children_json 往返）。
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    vi.resetModules();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime();

    // agent:list-sessions handler 体 = runtime.listSessions(projectPath).sessions（纯透传）。
    const rows = runtime.listSessions(projectPath).sessions;
    const childRow = rows.find((r) => r.id === 'wire-child');
    const leadRow = rows.find((r) => r.id === 'wire-lead');
    expect(childRow?.parentId).toBe('wire-lead');
    expect(childRow?.agentName).toBe('story-planner');
    expect(childRow?.sessionRole).toBe('child');
    expect(leadRow?.children).toEqual(['wire-child', 'wire-fork']); // children_json 往返不丢序不丢项

    // agent:get-session handler 体 = runtime.getSession(id, projectPath)（纯透传）。
    const session = runtime.getSession('wire-child', projectPath);
    expect(session?.agentName).toBe('story-planner');
    expect(session?.parentId).toBe('wire-lead');
    expect(session?.sessionRole).toBe('child');
  });
});
