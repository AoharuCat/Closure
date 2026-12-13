// ── MR-3 D5 leaf B 独立验证（GLM5.3 独立上下文）：来源权威 / 累计预算 / fresh-process committed replay / 正常 native 宿主 ──
//
// 独立复验冻结合同（不修改任何 production 代码；全新独立 fixture，与既有 d5 族 /
// leafA 零文件共享，仅只读参考其 harness 模式）：
//   1. 正常宿主首建库即 production ownerId；关闭重开 = 同 owner 续链（epoch 保持 1，
//      绝无 takeover）。
//   2. 同 conversation 累计预算：one-shot businessId `oneshot:<source>:<invocationKey>`
//      跨 attempt 共享一个 native conversation——刻意修复（attempt 2）= 同谱系新子调用
//      （新物理派发、非 replay、无隐式预算重置）；closure_pi_attempts 台账在同一
//      conversation 上累计（A+B），per-call usage 投影不冒充累计；attempt 1 同载荷
//      交错重放 = committed 结果读回，零新物理 attempt 行。
//   3. origin 来源绑定：runNativeOneShot 的 origin（sessionId/lane）经 sourceRevisions
//      签入权威行 revisions；同 id（同 requestId）origin 漂移（改值 / 整体缺席）=
//      typed conflict，零新物理派发、权威行零变更。
//   4. fresh process（真实子进程，freshProcess harness 模式）：同 id + 同 canonical
//      载荷（含 origin）→ 读回 committed 结果（replayed:true、内容/usage/nativeEntryId
//      逐字一致），子进程 dispatch 计数 0 + 父侧 DB 复查 attempts/bindings 零新行；
//      owner 同链续约（epoch 保持 1）。
//
// 运行要求：ABI136 Electron runner（better-sqlite3 native；plain node 会
// NODE_MODULE_VERSION 127≠136 失败——需 Electron ABI136 runner）。
//
// 本文件同时是 fresh-process 子 runner：父测试经 spawn(electron.exe, vitest.mjs run
// <本文件>) 以 LEAF_B_CHILD_MODE='replay' 驱动自身——子模式经 describe.skipIf 门只执行
// child 场景（观察写 LEAF_B_CHILD_OUT JSON，断言全在父侧），父模式 describe 全 skip。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（先例：d5OneShotHost.test.ts
// 同形 mock——piDurable 测试族零 electron 依赖）。leaf B 不 import 路由模块，
// 两导出 mock 齐备。
vi.mock('../../../main/ipc/modelGatewayIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../main/ipc/modelGatewayIpc')>();
  const config = {
    keys: [
      {
        id: 'leafb-oneshot-key',
        name: 'Owned native responder',
        protocol: 'openai-compatible' as const,
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'synthetic',
        models: [
          {
            id: 'leafb-oneshot-model',
            alias: 'Owned responder',
            capability: 'text' as const,
            enabled: true,
          },
        ],
      },
    ],
  };
  return {
    resolveModel: (ref: { keyId: string; modelId: string }) => actual.resolveModel(ref, config),
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'leafB fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'leafB fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  };
});

import type {
  PiNativeOneShotInput,
  PiNativeUsage,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import {
  closureDialogueOwnerId,
  openClosureDialogueHost,
} from '../../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../../main/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '../../../main/runtime/piDurable/modelsGateway';

// ── 子 runner 门（父运行时三变量全空 → child describe skip；正常全量套件同形静默跳过）──
const CHILD_MODE = process.env.LEAF_B_CHILD_MODE ?? '';
const CHILD_PROJECT = process.env.LEAF_B_CHILD_PROJECT ?? '';
const CHILD_OUT = process.env.LEAF_B_CHILD_OUT ?? '';

// ── 载荷常量（父/子同模块引用 = canonical 载荷逐字节一致的结构保证）──
const KEY_ID = 'leafb-oneshot-key';
const MODEL_ID = 'leafb-oneshot-model';
const SOURCE = 'leafb-material-generate';
const DEFAULT_INVOCATION_KEY = 'leafb-doc-42:rev7';
const USAGE_A = { promptTokens: 110, completionTokens: 22, totalTokens: 132 } as const;
const USAGE_B = { promptTokens: 55, completionTokens: 11, totalTokens: 66 } as const;
// fresh-process 场景专用身份（与进程内场景互不串扰）。
const FRESH_INVOCATION_KEY = 'leafb-fp-doc:rev1';
const FRESH_CONTENT = '叶B 跨进程 committed replay 载荷';
const FRESH_SYSTEM = '叶B 跨进程系统前缀';
const FRESH_ORIGIN_SESSION = 'leafb-fp-origin-session';
const FRESH_ORIGIN_LANE = 'material-generate';

const T0 = 1_750_000_000_000;

// ── 独立 fixture 根（模块级构造：test 收集后、执行前就绪）──
const root = mkdtempSync(path.join(tmpdir(), 'mr3-d5-leafb-'));
const openedHosts: ClosureDialogueHost[] = [];

async function openHost(
  projectPath: string,
  dispatch: (call: GatewayDispatchCall) => Promise<TextGenerationResponse>,
): Promise<ClosureDialogueHost> {
  const host = await openClosureDialogueHost({
    projectPath,
    authorApplication: true,
    gateway: createGatewayModels({ gatewayDispatch: dispatch }),
  });
  openedHosts.push(host);
  return host;
}

afterEach(async () => {
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
});

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并发负载下 EPERM：尽力清理（piDurableFixture.rmBestEffort 同款语义）。
  }
});

// ══ 独立 dispatch fixture：脚本响应器耗尽即响亮拒绝后续派发 ══

type LeafBResponder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class LeafBDispatch {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly responders: LeafBResponder[] = [];

  reply(
    text: string,
    usage: { promptTokens: number; completionTokens: number; totalTokens: number },
  ): void {
    this.responders.push(async () => ({
      model: MODEL_ID,
      text,
      finishReason: 'stop' as const,
      usage: { ...usage },
    }));
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafB fixture: unexpected physical dispatch #${this.calls.length} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: SOURCE,
    invocationKey: DEFAULT_INVOCATION_KEY,
    attempt: 1,
    systemPrompt: '叶B 独立验证系统前缀',
    userContent,
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

// ══ 只读 DB 观察面（第二连接 plain SELECT；不动 fence / 不经 runtime）══

function dbPathOf(projectPath: string): string {
  return path.join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
}

function readRows<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbPath);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function readOwnerRow(dbPath: string): { owner_id: string; owner_epoch: number } {
  const rows = readRows<{ owner_id: string; owner_epoch: number }>(
    dbPath,
    'SELECT owner_id, owner_epoch FROM closure_pi_owner WHERE singleton = 1',
  );
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

function readOneshotConversationId(dbPath: string, businessId: string): string {
  const rows = readRows<{ conversation_id: string }>(
    dbPath,
    `SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'oneshot' AND business_id = ?`,
    businessId,
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.conversation_id;
}

// ══ fresh-process harness（freshProcess.test.ts 模式）══

const selfPath = fileURLToPath(import.meta.url);
// 本文件在 pkg/test/piDurable/independent/ 下——比 freshProcess 深一层（三次 ..）。
const pkgDir = path.resolve(path.dirname(selfPath), '..', '..', '..');
const vitestCli = path.join(pkgDir, 'node_modules', 'vitest', 'vitest.mjs');
const selfFile = path.relative(pkgDir, selfPath).split(path.sep).join('/');

/** 父运行形态即 Electron-as-Node（process.execPath = electron.exe）；留 .pnpm 兜底。 */
function resolveElectronExe(): string | undefined {
  if (process.env.ELECTRON_RUN_AS_NODE === '1' && /electron/i.test(process.execPath)) {
    return process.execPath;
  }
  const pnpmDir = path.join(pkgDir, '..', '..', '..', '..', 'node_modules', '.pnpm');
  try {
    const hit = readdirSync(pnpmDir).find((name) => {
      if (!/^electron@/.test(name)) return false;
      const exe = path.join(pnpmDir, name, 'node_modules', 'electron', 'dist', 'electron.exe');
      return existsSync(exe) ? exe : false;
    });
    return hit === undefined
      ? undefined
      : path.join(pnpmDir, hit, 'node_modules', 'electron', 'dist', 'electron.exe');
  } catch {
    return undefined;
  }
}

/** 子进程观察面（child 写 LEAF_B_CHILD_OUT；断言全在父侧）。 */
interface ChildObservation {
  pid: number;
  calls: number;
  replayed?: boolean;
  content?: string;
  usage?: PiNativeUsage; // 契约 usage（可选数值字段）——父侧 toEqual USAGE_A 断言语义不变
  nativeEntryId?: string;
  error?: string;
}

// ══════════ 父模式 suite（子模式运行时整体 skip）═════════

describe.skipIf(CHILD_MODE !== '')(
  'MR-3 D5 leaf B：来源权威 / 累计预算 / fresh-process committed replay 独立复验',
  () => {
    it('正常宿主首建库即 production ownerId；关闭重开 = 同 owner 续链（epoch 保持 1，无 takeover）', async () => {
      const projectPath = path.join(root, 'leafb-normal-host');
      const dispatch = new LeafBDispatch(); // 零响应器：任何物理派发都会响亮失败
      const dbPath = dbPathOf(projectPath);

      const first = await openHost(projectPath, dispatch.dispatch);
      try {
        // 强制真实开库（ensureHost + fence acquire）——typed 拒探针，零派发。
        await expect(
          first.ports.runNativeOneShot(
            oneShot(projectPath, '叶B 首建库探针', { modelRef: undefined }),
          ),
        ).rejects.toThrow('pi one-shot: generation-controls-invalid');
        // Invalid input now refuses before storage admission. Open the inert
        // production lane explicitly to test owner acquisition, with no model call.
        await first.ensureAuthorApplicationLane();
        expect(readOwnerRow(dbPath)).toMatchObject({
          owner_id: closureDialogueOwnerId(projectPath),
          owner_epoch: 1,
        });
      } finally {
        await first.close();
      }
      // Clean-close relinquish retires the epoch (+1) while preserving owner_id (no takeover).
      expect(readOwnerRow(dbPath)).toMatchObject({
        owner_id: closureDialogueOwnerId(projectPath),
        owner_epoch: 2,
      });

      const second = await openHost(projectPath, dispatch.dispatch);
      try {
        await expect(
          second.ports.runNativeOneShot(
            oneShot(projectPath, '叶B 重开探针', { modelRef: undefined }),
          ),
        ).rejects.toThrow('pi one-shot: generation-controls-invalid');
        await second.ensureAuthorApplicationLane();
        // 同 owner 续链：reopen inherits epoch 2 without takeover increment.
        expect(readOwnerRow(dbPath)).toMatchObject({
          owner_id: closureDialogueOwnerId(projectPath),
          owner_epoch: 2,
        });
      } finally {
        await second.close();
      }
      // Second clean-close relinquish retires epoch 2 -> 3 (same owner_id, zero takeover).
      expect(readOwnerRow(dbPath)).toMatchObject({
        owner_id: closureDialogueOwnerId(projectPath),
        owner_epoch: 3,
      });
      expect(dispatch.calls.length).toBe(0);
    }, 120_000);

    it('同 conversation 跨 attempt 累计用量：attempt 2 = 同谱系新子调用（无隐式预算重置），台账累计 A+B；attempt 1 交错重放零新账', async () => {
      const projectPath = path.join(root, 'leafb-cumulative');
      const dispatch = new LeafBDispatch();
      dispatch.reply('叶B 第一稿答案', USAGE_A);
      dispatch.reply('叶B 修复稿答案', USAGE_B);
      const host = await openHost(projectPath, dispatch.dispatch);
      const origin = { sessionId: 'leafb-cum-origin-session', lane: 'dialogue' } as const;

      const attempt1 = await host.ports.runNativeOneShot(
        oneShot(projectPath, '叶B 累计预算第一稿', { origin }),
      );
      expect(dispatch.calls.length).toBe(1);
      expect(attempt1.replayed).toBe(false);
      expect(attempt1.usage).toEqual(USAGE_A); // per-call 投影
      expect(attempt1.nativeEntryId).toMatch(/^\d+$/);

      // 刻意修复（attempt 递增）：同 conversation businessId 的新子调用——新物理派发、
      // 非 replay、无隐式预算重置（累计谱系见下方台账断言）。
      const attempt2 = await host.ports.runNativeOneShot(
        oneShot(projectPath, '叶B 按评审意见修复', { attempt: 2, origin }),
      );
      expect(dispatch.calls.length).toBe(2);
      expect(attempt2.replayed).toBe(false);
      expect(attempt2.usage).toEqual(USAGE_B); // per-call（不是累计回吐）
      expect(attempt2.nativeEntryId).not.toBe(attempt1.nativeEntryId);

      const dbPath = dbPathOf(projectPath);
      // 两 attempt 共享一个 native conversation（businessId 不含 attempt）。
      const mapRows = readRows<{ business_id: string; conversation_id: string }>(
        dbPath,
        `SELECT business_id, conversation_id FROM closure_pi_session_map WHERE map_kind = 'oneshot'`,
      );
      expect(mapRows.map((r) => r.business_id)).toEqual([
        `oneshot:${SOURCE}:${DEFAULT_INVOCATION_KEY}`,
      ]);
      const conversationId = mapRows[0]!.conversation_id;

      // 累计预算权威 = 本 conversation 已 settle 物理请求的 attempts 台账（A+B 累计，
      // 无重置；usage_json 单源是 pi Usage 键）。
      const attempts = readRows<{ attempt_id: string; status: string; usage_json: string | null }>(
        dbPath,
        `SELECT attempt_id, status, usage_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY attempt_id`,
        conversationId,
      );
      expect(attempts).toHaveLength(2); // 两次物理 attempt 都入账同一 conversation
      expect(attempts.every((r) => r.status === 'settled')).toBe(true);
      const sum = { input: 0, output: 0, totalTokens: 0 };
      for (const row of attempts) {
        const usage = JSON.parse(row.usage_json ?? '{}') as {
          input?: number;
          output?: number;
          totalTokens?: number;
        };
        sum.input += usage.input ?? 0;
        sum.output += usage.output ?? 0;
        sum.totalTokens += usage.totalTokens ?? 0;
      }
      expect(sum).toEqual({
        input: USAGE_A.promptTokens + USAGE_B.promptTokens,
        output: USAGE_A.completionTokens + USAGE_B.completionTokens,
        totalTokens: USAGE_A.totalTokens + USAGE_B.totalTokens,
      });

      // 消费绑定：两个 attempt 各自的 requestId（#1/#2）都锚在同一 conversation。
      const bindings = readRows<{ request_id: string }>(
        dbPath,
        `SELECT request_id FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY request_id`,
        conversationId,
      );
      expect(bindings.map((r) => r.request_id)).toEqual([
        `oneshot:${SOURCE}:${DEFAULT_INVOCATION_KEY}#1`,
        `oneshot:${SOURCE}:${DEFAULT_INVOCATION_KEY}#2`,
      ]);

      // attempt 1 同全载荷交错重放（attempt 2 已提交之后）：committed 结果读回。
      const attempt1Replay = await host.ports.runNativeOneShot(
        oneShot(projectPath, '叶B 累计预算第一稿', { origin }),
      );
      expect(dispatch.calls.length).toBe(2); // 零新物理派发
      expect(attempt1Replay.replayed).toBe(true);
      expect(attempt1Replay.content).toBe('叶B 第一稿答案');
      expect(attempt1Replay.nativeEntryId).toBe(attempt1.nativeEntryId);
      // 台账零新行（durable：replay 不产生新物理 attempt）。
      const attemptsAfter = readRows<{
        attempt_id: string;
        status: string;
        usage_json: string | null;
      }>(
        dbPath,
        `SELECT attempt_id, status, usage_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY attempt_id`,
        conversationId,
      );
      expect(attemptsAfter).toEqual(attempts);
    }, 120_000);

    it('origin 来源绑定：origin 签入权威行 revisions；同 id origin 漂移（改值 / 整体缺席）→ typed conflict，零新物理派发、权威行零变更', async () => {
      const projectPath = path.join(root, 'leafb-origin');
      const dispatch = new LeafBDispatch();
      dispatch.reply('叶B origin 首答', USAGE_A);
      const host = await openHost(projectPath, dispatch.dispatch);
      const invocationKey = 'leafb-origin-doc:rev3';
      const origin = { sessionId: 'leafb-origin-session-1', lane: 'dialogue' };

      const first = await host.ports.runNativeOneShot(
        oneShot(projectPath, '叶B 来源绑定载荷', { invocationKey, origin }),
      );
      expect(dispatch.calls.length).toBe(1);
      expect(first.replayed).toBe(false);

      const dbPath = dbPathOf(projectPath);
      const conversationId = readOneshotConversationId(
        dbPath,
        `oneshot:${SOURCE}:${invocationKey}`,
      );
      // origin 经 sourceRevisions 签入权威行（来源事实绑定，不是自由文本）。
      const authority = readRows<{ revisions_json: string }>(
        dbPath,
        `SELECT revisions_json FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?`,
        conversationId,
      );
      expect(authority).toHaveLength(1);
      const revisions = JSON.parse(authority[0]!.revisions_json);
      expect(revisions).toEqual({
        'origin-session': 'leafb-origin-session-1',
        'origin-lane': 'dialogue',
        'closure.assignment': expect.stringMatching(/^[0-9a-f]{64}$/),
        'closure.turn-controls': expect.any(String),
      });
      expect(JSON.parse(revisions['closure.turn-controls'])).toMatchObject({
        modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
        maxRounds: 1,
        toolManifest: [],
        permissionMode: 'suggest',
      });

      // 漂移 ①：同 id（同 requestId）origin.sessionId 改值 → typed conflict。
      await expect(
        host.ports.runNativeOneShot(
          oneShot(projectPath, '叶B 来源绑定载荷', {
            invocationKey,
            origin: { sessionId: 'leafb-origin-session-2', lane: 'dialogue' },
          }),
        ),
      ).rejects.toThrow(/pi one-shot: .*conflict/u);

      // 漂移 ②：同 id origin 整体缺席（present→absent）→ 同样 typed conflict。
      await expect(
        host.ports.runNativeOneShot(oneShot(projectPath, '叶B 来源绑定载荷', { invocationKey })),
      ).rejects.toThrow(/pi one-shot: .*conflict/u);

      expect(dispatch.calls.length).toBe(1); // 零新物理派发

      // 被拒漂移零共享态变更：权威行 revisions 原样（未被静默接受、未被覆盖）。
      const authorityAfter = readRows<{ revisions_json: string }>(
        dbPath,
        `SELECT revisions_json FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?`,
        conversationId,
      );
      expect(authorityAfter[0]!.revisions_json).toBe(authority[0]!.revisions_json);
    }, 120_000);

    it('fresh process（真实子进程）：同 id 同 canonical 载荷（含 origin）读回 committed 结果，零新物理调用；owner 同链无 takeover', async () => {
      const exe = resolveElectronExe();
      expect(
        exe,
        'electron.exe not resolvable (parent must run via Electron-as-Node)',
      ).toBeTruthy();
      expect(existsSync(vitestCli), `vitest CLI missing at ${vitestCli}`).toBe(true);

      const projectPath = path.join(root, 'leafb-freshprocess');
      const dispatch = new LeafBDispatch();
      dispatch.reply('跨进程已提交答案', USAGE_A);
      const host = await openHost(projectPath, dispatch.dispatch);
      const freshInput = (project: string): PiNativeOneShotInput =>
        oneShot(project, FRESH_CONTENT, {
          invocationKey: FRESH_INVOCATION_KEY,
          systemPrompt: FRESH_SYSTEM,
          origin: { sessionId: FRESH_ORIGIN_SESSION, lane: FRESH_ORIGIN_LANE },
        });

      const committed = await host.ports.runNativeOneShot(freshInput(projectPath));
      expect(dispatch.calls.length).toBe(1);
      expect(committed.replayed).toBe(false);
      expect(committed.content).toBe('跨进程已提交答案');
      expect(committed.usage).toEqual(USAGE_A);

      const dbPath = dbPathOf(projectPath);
      const conversationId = readOneshotConversationId(
        dbPath,
        `oneshot:${SOURCE}:${FRESH_INVOCATION_KEY}`,
      );
      const attemptsBefore = readRows<{
        attempt_id: string;
        status: string;
        usage_json: string | null;
      }>(
        dbPath,
        `SELECT attempt_id, status, usage_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY attempt_id`,
        conversationId,
      );
      const bindingsBefore = readRows<{ request_id: string; payload_hash: string }>(
        dbPath,
        `SELECT request_id, payload_hash FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY request_id`,
        conversationId,
      );
      await host.close(); // 释放宿主连接：子进程接手同库

      // ── 真实第二 OS 进程：electron.exe + vitest.mjs run <本文件>（replay 子模式）──
      const outPath = path.join(root, 'leafb-child-replay.json');
      rmSync(outPath, { force: true });
      const spawned = spawnSync(exe!, [vitestCli, 'run', selfFile], {
        cwd: pkgDir,
        encoding: 'utf-8',
        timeout: 120_000,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          LEAF_B_CHILD_MODE: 'replay',
          LEAF_B_CHILD_PROJECT: projectPath,
          LEAF_B_CHILD_OUT: outPath,
        },
      });
      if (spawned.status !== 0 || !existsSync(outPath)) {
        const tail = (spawned.stdout ?? '').split('\n').slice(-40).join('\n');
        const errTail = (spawned.stderr ?? '').split('\n').slice(-20).join('\n');
        throw new Error(
          `leafB fresh-process child (replay) failed: status=${spawned.status} signal=${spawned.signal}\n` +
            `stdout tail:\n${tail}\nstderr tail:\n${errTail}`,
        );
      }
      const child = JSON.parse(readFileSync(outPath, 'utf-8')) as ChildObservation;

      // 子进程观察：真实独立进程、零物理派发、committed 结果逐字读回。
      expect(child.pid).not.toBe(process.pid);
      expect(child.error).toBeUndefined();
      expect(child.calls).toBe(0); // 零新物理调用（子进程 dispatch 计数）
      expect(child.replayed).toBe(true); // durable 派生（跨进程成立）
      expect(child.content).toBe(committed.content);
      expect(child.usage).toEqual(USAGE_A); // committed usage 自 native entry 回读
      expect(child.nativeEntryId).toBe(committed.nativeEntryId);

      // 父侧 DB 复查：零新物理 attempt、消费绑定未变、owner 同链续约（epoch 1）。
      const attemptsAfter = readRows<{
        attempt_id: string;
        status: string;
        usage_json: string | null;
      }>(
        dbPath,
        `SELECT attempt_id, status, usage_json FROM closure_pi_attempts WHERE conversation_id = ? ORDER BY attempt_id`,
        conversationId,
      );
      const bindingsAfter = readRows<{ request_id: string; payload_hash: string }>(
        dbPath,
        `SELECT request_id, payload_hash FROM closure_pi_bindings WHERE conversation_id = ? ORDER BY request_id`,
        conversationId,
      );
      expect(attemptsAfter).toEqual(attemptsBefore);
      expect(bindingsAfter).toEqual(bindingsBefore);
      expect(readOwnerRow(dbPath)).toMatchObject({
        owner_id: closureDialogueOwnerId(projectPath),
        // Parent clean close relinquished 1 -> 2; child resumed at epoch 2 (same owner, no takeover) and relinquished 2 -> 3.
        owner_epoch: 3,
      });
    }, 240_000);
  },
);

// ══════════ 子模式 runner（LEAF_B_CHILD_MODE='replay' 时唯一活跃 suite）═════════

describe.skipIf(!(CHILD_MODE === 'replay' && CHILD_PROJECT !== '' && CHILD_OUT !== ''))(
  'leaf B fresh-process child runner（观察写 LEAF_B_CHILD_OUT；断言全在父侧）',
  () => {
    it('同 id 同 canonical 载荷重发 → committed 结果读回（零物理派发）', async () => {
      const calls: GatewayDispatchCall[] = [];
      const dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
        calls.push(call);
        // 刻意可辨识的漂移答案：若子进程发生任何物理派发，父侧 content 断言 +
        //   calls 断言双面暴露（不会静默通过）。
        return {
          model: MODEL_ID,
          text: '子进程意外物理派发产生的答案',
          finishReason: 'stop' as const,
          usage: { ...USAGE_B },
        };
      };
      const observation: ChildObservation = { pid: process.pid, calls: 0 };
      try {
        const host = await openClosureDialogueHost({
          projectPath: CHILD_PROJECT,
          gateway: createGatewayModels({ gatewayDispatch: dispatch }),
        });
        try {
          const result = await host.ports.runNativeOneShot(
            oneShot(CHILD_PROJECT, FRESH_CONTENT, {
              invocationKey: FRESH_INVOCATION_KEY,
              systemPrompt: FRESH_SYSTEM,
              origin: { sessionId: FRESH_ORIGIN_SESSION, lane: FRESH_ORIGIN_LANE },
            }),
          );
          observation.calls = calls.length;
          observation.replayed = result.replayed;
          observation.content = result.content;
          observation.usage = result.usage;
          observation.nativeEntryId = result.nativeEntryId;
        } finally {
          await host.close();
        }
      } catch (error) {
        observation.calls = calls.length;
        observation.error = error instanceof Error ? error.message : String(error);
      }
      writeFileSync(CHILD_OUT, JSON.stringify(observation), 'utf-8');
    }, 120_000);
  },
);
