// ── MR-2 M2_BINDING：E11 进程树生命周期（服务面；真实 Windows 进程表）──
//
// 模块级 E11 证据（直系 reap≠整树、PID 复用判定、marker 保守拒绝、隐藏窗口）
// 已由 M2_MECHANICAL 243/0 接受，此处不重复；本文件只证**服务装配层**的新增面：
// 1. SDK spawn 的直系隐藏（windowsHide，服务在真 Windows 进程表可观测）。
// 2. 声明 processMarker 的 server：disconnect 的整树复查在直系被 SDK close
//    收走后，按 marker 扫描并回收孤儿 detached 孙进程（心跳停止增长）。
// 3. 未声明 processMarker 的 server：保守不扫（孙进程存活 = 宁可泄漏不误杀），
//    随后用模块 killProcessTree 手工回收（不影响服务面结论）。
// 4. 直系先行死亡（外部 taskkill）→ disconnect 无异常零副作用（绝不裸 PID kill）。
// 5. config 负控：processMarker 过短（<8）→ 明确拒绝。
import { describe, expect, test, beforeAll, afterAll, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { resolveWindowsTaskkillExecutable } from '@closure/shared-contracts';
import {
  findDescendants,
  isPidAliveWithIdentity,
  isWindowHidden,
  killProcessTree,
  snapshotProcesses,
  type ProcessIdentity,
} from '@closure/pi-runtime-host/mcp/procTree';
import { McpConfigError } from '@closure/pi-runtime-host/mcp/config';
import {
  dbPathIn,
  makeService,
  makeTempDir,
  openBindingRuntime,
  projectMcpJson,
  rmBestEffort,
  stdioServerEntry,
  waitForPidExit,
} from './bindingFixture';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import type { McpProjectService } from '@closure/pi-runtime-host/mcp/service';

const execFileAsync = promisify(execFile);

let root: string;
let projectDir: string;
let runtime: ClosurePiDurableRuntime;
let service: McpProjectService;
/** 本文件各测试用过的 marker（afterAll 尽力回收可能遗留的进程）。 */
const stragglerMarkers: string[] = [];

beforeAll(async () => {
  root = makeTempDir('mr2-bind-e11-');
  projectDir = path.join(root, 'project');
  runtime = await openBindingRuntime({ dbPath: dbPathIn(root), projectPath: projectDir });
  service = makeService({
    runtime,
    projectPath: projectDir,
    credentialRootDir: path.join(root, 'creds'),
  }).service;
});

/** 尽力回收本文件可能遗留的 marker 进程（失败也不阻塞收尾）。 */
async function sweepStragglers(markers: readonly string[]): Promise<void> {
  try {
    const snapshot = await snapshotProcesses();
    for (const proc of snapshot) {
      const marker = markers.find((m) => (proc.commandLine ?? '').includes(m));
      if (marker !== undefined && proc.pid !== process.pid) {
        await killProcessTree(proc.pid, marker).catch(() => undefined);
      }
    }
  } catch {
    /* 尽力而为 */
  }
}

afterAll(async () => {
  try {
    await service.close();
  } catch {
    /* 尽力而为 */
  }
  try {
    await runtime.close();
  } catch {
    /* 尽力而为 */
  }
  await sweepStragglers(stragglerMarkers);
  rmBestEffort(root);
}, 120_000);

function heartbeats(file: string): number {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0).length;
  } catch {
    return 0;
  }
}

/** 轮询进程表找直系后代的 grandchild-heartbeat（每次 CIM 快照数秒，限次轮询）。 */
async function findGrandchild(
  directPid: number,
  marker: string,
): Promise<ProcessIdentity | undefined> {
  for (let i = 0; i < 12; i += 1) {
    const all = await snapshotProcesses();
    const hit = findDescendants(all, directPid).find(
      (p) =>
        (p.commandLine ?? '').includes('grandchild-heartbeat') &&
        (p.commandLine ?? '').includes(marker),
    );
    if (hit !== undefined) return hit;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return undefined;
}

describe('MR-2 M2_BINDING E11 进程树（真实 Windows 进程表）', () => {
  test('config 负控：processMarker 过短 → McpConfigError 明确拒绝', () => {
    const bad = projectMcpJson({
      bad: {
        transport: {
          type: 'stdio',
          command: 'node',
          args: [],
          env: {},
          protocolMode: 'legacy',
          processMarker: 'short',
        },
      },
    });
    expect(() => service.loadConfig(bad)).toThrow(McpConfigError);
    expect(() => service.loadConfig(bad)).toThrow(/processMarker/);
  });

  test('声明 processMarker：直系隐藏 + 孤儿孙进程 marker 回收（心跳停止）', async () => {
    const marker = `mr2-e11-tree-${Date.now()}`;
    stragglerMarkers.push(marker);
    const heartbeat = path.join(root, `beat-tree-${Date.now()}.txt`);
    const SERVER = 'e11-tree-srv';
    service.loadConfig(
      projectMcpJson({
        [SERVER]: stdioServerEntry({
          role: 'grandchild',
          marker,
          processMarker: true,
          heartbeatFile: heartbeat,
        }),
      }),
    );

    const connected = await service.connectServer(SERVER);
    const directPid = connected.status.childPid;
    expect(typeof directPid).toBe('number');
    // SDK spawn 的直系隐藏（win32 windowsHide 的可观测面；POSIX 无 MainWindowHandle 返回 undefined）。
    if (process.platform === 'win32') {
      expect(await isWindowHidden(directPid!)).toBe(true);
    } else {
      expect(await isWindowHidden(directPid!)).toBeUndefined();
    }

    // 孙进程出现（parent 链可追溯时），验证其隐藏 + 心跳。
    const grand = await findGrandchild(directPid!, marker);
    expect(grand).toBeDefined();
    if (process.platform === 'win32') {
      expect(await isWindowHidden(grand!.pid)).toBe(true);
    } else {
      expect(await isWindowHidden(grand!.pid)).toBeUndefined();
    }
    await vi.waitFor(() => expect(heartbeats(heartbeat)).toBeGreaterThan(0), { timeout: 5000 });

    // 正常调用面不受进程树影响（孙进程在场时 echo 照常 confirmed）。
    service.ensureSessionAuthority('sess-e11');
    const entry = connected.entries.find((e) => e.remoteName === 'echo')!;
    const args = { text: 'with-grandchild' };
    service.approveToolCall({ sessionId: 'sess-e11', hostId: entry.hostId, params: args });
    const bound = await service.callTool({
      sessionId: 'sess-e11',
      occurrenceKey: 'e11-tree-1',
      hostId: entry.hostId,
      args,
    });
    expect(bound.settlement).toBe('confirmed');

    // disconnect：revoke → SDK close（只收直系）→ 整树复查按 marker 回收孤儿孙。
    await service.disconnectServer(SERVER, 'e11-done');
    // 直系被 SDK close 收走。
    const directGone = await isPidAliveWithIdentity(directPid!, { commandLineMarker: marker });
    expect(directGone.alive).toBe(false);
    // 孤儿孙进程被 marker 扫描回收（身份 = 捕获的 creationIso + marker）。
    const grandGone = await isPidAliveWithIdentity(grand!.pid, {
      creationIso: grand!.creationIso,
      commandLineMarker: marker,
    });
    expect(grandGone.alive).toBe(false);
    // 回收后心跳停止增长。
    const before = heartbeats(heartbeat);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(heartbeats(heartbeat)).toBe(before);
  }, 120_000);

  test('未声明 processMarker：保守不扫（孙进程存活=宁可泄漏）→ 模块手工回收', async () => {
    const marker = `mr2-e11-nomark-${Date.now()}`;
    stragglerMarkers.push(marker);
    const heartbeat = path.join(root, `beat-nomark-${Date.now()}.txt`);
    const SERVER = 'e11-nomark-srv';
    service.loadConfig(
      projectMcpJson({
        [SERVER]: stdioServerEntry({ role: 'grandchild', marker, heartbeatFile: heartbeat }),
      }),
    );

    const connected = await service.connectServer(SERVER);
    const directPid = connected.status.childPid!;
    const grand = await findGrandchild(directPid, marker);
    expect(grand).toBeDefined();
    await vi.waitFor(() => expect(heartbeats(heartbeat)).toBeGreaterThan(0), { timeout: 5000 });

    await service.disconnectServer(SERVER, 'e11-nomark-done');
    const directGone = await isPidAliveWithIdentity(directPid, { commandLineMarker: marker });
    expect(directGone.alive).toBe(false);
    // 保守边界：无声明 marker ⇒ 服务不扫描孤儿 ⇒ 孙进程存活（不误杀）。
    const orphanAlive = await isPidAliveWithIdentity(grand!.pid, {
      creationIso: grand!.creationIso,
      commandLineMarker: marker,
    });
    expect(orphanAlive.alive).toBe(true);
    // 手工回收（模块面；测试不留真实进程泄漏）。
    const kill = await killProcessTree(grand!.pid, marker);
    expect(kill.refused).toBeUndefined();
    expect(kill.confirmedGone.includes(grand!.pid)).toBe(true);
  }, 120_000);

  test('直系先行死亡（外部 taskkill）→ disconnect 零异常零副作用', async () => {
    const marker = `mr2-e11-predead-${Date.now()}`;
    stragglerMarkers.push(marker);
    const SERVER = 'e11-predead-srv';
    service.loadConfig(
      projectMcpJson({
        [SERVER]: stdioServerEntry({ role: 'echo', marker }),
      }),
    );
    const connected = await service.connectServer(SERVER);
    const directPid = connected.status.childPid!;
    // 外部强杀直系（模拟 crash / 操作员处置）；/T 但 echo 角色无后代。
    if (process.platform === 'win32') {
      await execFileAsync(resolveWindowsTaskkillExecutable(), [
        '/PID',
        String(directPid),
        '/T',
        '/F',
      ]).catch(() => undefined);
    } else {
      try {
        process.kill(directPid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
    expect(await waitForPidExit(directPid, 10_000)).toBe(true);
    // disconnect 对已死直系：身份 not-found → 不扫不杀，正常返回（绝不裸 PID kill）。
    await expect(service.disconnectServer(SERVER, 'predead')).resolves.toBeUndefined();
  }, 60_000);
});
