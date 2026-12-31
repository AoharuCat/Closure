// ── MR-2 M2_BINDING 测试夹具（binding 专属；不 import MR-3 的 piDurableFixture
// 以免跨 owner 测试文件耦合——模式同源，文件独立）──
//
// 组成：
// - 隔离 temp 目录（testing-discipline：mkdtempSync(tmpdir) 文件级根 + afterAll 清理）。
// - faux provider 模型集合（零网络零凭据；与 piDurableFixture 同构）。
// - openBindingRuntime：真实 openClosurePiDurableRuntime（openMode:'create'，
//   关 retry/compaction；projectPath 与 service 同值——expectedProjectPath 比对链路
//   以生产形态行使）。actor 用导出常量 BINDING_ACTOR：runtime 与 service 必须
//   同一字面量（service 注释里的 same-literal seam）。
// - Map/Failure 合成凭据 store（seam：McpCredentialStore；ops 记录可断言）。
// - config JSON 构造器（v2 显式 transport 形态）+ stdio 生命周期日志解析。
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels, fauxProvider } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import type { ClosurePiDurableRuntime } from '../../main/runtime/piDurable';
import { McpProjectService } from '@closure/pi-runtime-host/mcp/service';
import type { McpProjectServiceOptions } from '@closure/pi-runtime-host/mcp/service';
import { PLAINTEXT_TEST_CODEC } from '@closure/pi-runtime-host/mcp/oauthStore';
import { McpOAuthStoreError } from '@closure/pi-runtime-host/mcp/oauthProvider';
import type { McpCredentialStore } from '@closure/pi-runtime-host/mcp/oauthProvider';
import type { McpCallOutcome } from '@closure/pi-runtime-host/mcp/callWrapper';
import type { McpNetworkPolicy } from '@closure/pi-runtime-host/mcp/scopedFetch';

/** runtime actor 与 service actor 必须同一字面量（authority 同事务字面比对）。 */
export const BINDING_ACTOR = 'mr2-binding-actor';
export const BINDING_OWNER = 'mr2-binding-owner';

export function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function rmBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并行负载 EPERM：尽力清理。
  }
}

export function dbPathIn(dir: string, name = 'runs.sqlite'): string {
  return path.join(dir, name);
}

// ── faux models（同 piDurableFixture 模式）──

export interface FauxModels {
  readonly models: Models;
  readonly faux: ReturnType<typeof fauxProvider>;
}

export function makeFauxModels(): FauxModels {
  const faux = fauxProvider();
  const models = createModels({
    authContext: {
      env: async () => undefined,
      fileExists: async () => false,
    },
  });
  models.setProvider(faux.provider);
  return { models, faux };
}

/** 打开真实 Durable runtime（create 首接纳；projectPath 与 service 同值）。 */
export async function openBindingRuntime(options: {
  dbPath: string;
  projectPath: string;
  ownerId?: string;
  actor?: string;
  models?: Models;
}): Promise<ClosurePiDurableRuntime> {
  const faux = options.models === undefined ? makeFauxModels() : undefined;
  return openClosurePiDurableRuntime({
    dbPath: options.dbPath,
    openMode: 'create',
    ownerId: options.ownerId ?? BINDING_OWNER,
    actor: options.actor ?? BINDING_ACTOR,
    projectPath: options.projectPath,
    models: options.models ?? faux!.models,
    settings: { retry: { enabled: false }, compaction: { enabled: false } },
    context: BACKGROUND_CONTEXT,
  });
}

/** conversation agent 的模型引用（faux 默认模型）。 */
export function fauxModelRef(faux: FauxModels['faux']): { provider: string; modelId: string } {
  const first = faux.models[0]!;
  return { provider: first.provider, modelId: first.id };
}

// ── 合成凭据 store（seam：McpCredentialStore）──

/** 内存 store：ops 记录每次调用；peek/has 直读（测试断言用）。 */
export class MapCredentialStore implements McpCredentialStore {
  private readonly map = new Map<string, unknown>();
  readonly ops: Array<{ op: 'get' | 'set' | 'delete' | 'list'; key?: string }> = [];

  async get(key: string): Promise<unknown | undefined> {
    this.ops.push({ op: 'get', key });
    return this.map.get(key);
  }

  async set(key: string, value: unknown): Promise<void> {
    this.ops.push({ op: 'set', key });
    this.map.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<void> {
    this.ops.push({ op: 'delete', key });
    this.map.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    this.ops.push({ op: 'list' });
    return [...this.map.keys()].filter((k) => k.startsWith(prefix));
  }

  peek(key: string): unknown | undefined {
    return this.map.get(key);
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  keyCount(): number {
    return this.map.size;
  }
}

/** 故障注入 store：命中 failPrefixes 的操作抛 McpOAuthStoreError（fail closed）。 */
export class FailureCredentialStore implements McpCredentialStore {
  failing = true;
  readonly failures: Array<{ op: string; key: string }> = [];

  constructor(
    private readonly inner: McpCredentialStore,
    private readonly failPrefixes: readonly string[],
  ) {}

  private check(op: string, key: string): void {
    if (this.failing && this.failPrefixes.some((p) => key.startsWith(p))) {
      this.failures.push({ op, key });
      throw new McpOAuthStoreError(`注入故障：${op} ${key}`);
    }
  }

  async get(key: string): Promise<unknown | undefined> {
    this.check('get', key);
    return this.inner.get(key);
  }

  async set(key: string, value: unknown): Promise<void> {
    this.check('set', key);
    await this.inner.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.check('delete', key);
    await this.inner.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    // list 在 seam 上是可选能力（生产 store 支持；不支持时保守返回空）。
    return this.inner.list?.(prefix) ?? [];
  }
}

/**
 * 断言并收窄 McpCallOutcome 变体（期望外直接抛错让测试红——比 optional
 * chaining 访问联合体上不存在的字段更准确：unknown/pre-send-reject 根本没有
 * envelope/view 属性）。
 */
export function narrowOutcome<T extends McpCallOutcome['kind']>(
  outcome: McpCallOutcome | undefined,
  kind: T,
): Extract<McpCallOutcome, { kind: T }> {
  if (outcome === undefined || outcome.kind !== kind) {
    throw new Error(`期望 outcome.kind=${kind}，实际 ${outcome?.kind ?? 'undefined'}`);
  }
  // 上面运行时已核 kind；泛型 Extract 的静态收窄需要显式断言。
  return outcome as Extract<McpCallOutcome, { kind: T }>;
}

// ── service 装配 ──

export interface MakeServiceOptions {
  runtime: ClosurePiDurableRuntime;
  projectPath: string;
  credentialRootDir: string;
  credentialStore?: McpCredentialStore;
  networkPolicy?: McpNetworkPolicy;
  oauthRedirectUrl?: string;
  onOAuthRedirect?: McpProjectServiceOptions['onOAuthRedirect'];
  callTimeoutMs?: number;
  callHardTotalMs?: number;
  connectTimeoutMs?: number;
  drainTimeoutMs?: number;
}

export interface BindingService {
  service: McpProjectService;
  store: MapCredentialStore;
}

/** McpProjectService + 内存 store + 明文 codec（凭据不出 shell 的 seam 形态）。
 * credentialStore 未显式注入时新建 MapCredentialStore 并原样返回（测试可 peek）；
 * 注入 FailureCredentialStore 时测试自持被包裹的 Map 引用。 */
export function makeService(options: MakeServiceOptions): BindingService {
  const store = options.credentialStore === undefined ? new MapCredentialStore() : null;
  const service = new McpProjectService({
    projectPath: options.projectPath,
    actor: BINDING_ACTOR, // 与 openBindingRuntime 默认 actor 同字面量
    services: options.runtime.services,
    authority: options.runtime.authority,
    credentialRootDir: options.credentialRootDir,
    codec: PLAINTEXT_TEST_CODEC,
    ...(options.credentialStore !== undefined ? { credentialStore: options.credentialStore } : {}),
    ...(options.networkPolicy !== undefined ? { networkPolicy: options.networkPolicy } : {}),
    ...(options.oauthRedirectUrl !== undefined
      ? { oauthRedirectUrl: options.oauthRedirectUrl }
      : {}),
    ...(options.onOAuthRedirect !== undefined ? { onOAuthRedirect: options.onOAuthRedirect } : {}),
    ...(options.callTimeoutMs !== undefined ? { callTimeoutMs: options.callTimeoutMs } : {}),
    ...(options.callHardTotalMs !== undefined ? { callHardTotalMs: options.callHardTotalMs } : {}),
    ...(options.connectTimeoutMs !== undefined
      ? { connectTimeoutMs: options.connectTimeoutMs }
      : {}),
    ...(options.drainTimeoutMs !== undefined ? { drainTimeoutMs: options.drainTimeoutMs } : {}),
  });
  return { service, store: store as MapCredentialStore };
}

// ── config JSON 构造（v2 显式 transport）──

export function stdioFixtureServerPath(): string {
  return fileURLToPath(new URL('./stdioFixtureServer.mjs', import.meta.url));
}

export interface StdioFixtureServerOptions {
  role?: 'echo' | 'grandchild' | 'grandchild-heartbeat';
  marker?: string;
  /** 声明进 transport.processMarker（true = 用 marker 值；E11 整树回收用）。 */
  processMarker?: string | true;
  lifecycleLog?: string;
  heartbeatFile?: string;
  extraEnv?: Record<string, string>;
}

/** 单个 stdio server 的 v2 servers 条目（spawn 本测试目录的 fixture server）。 */
export function stdioServerEntry(options: StdioFixtureServerOptions = {}): Record<string, unknown> {
  const role = options.role ?? 'echo';
  const marker = options.marker ?? `mr2-binding-${role}`;
  const processMarker = options.processMarker === true ? marker : options.processMarker;
  const env: Record<string, string> = {
    // ABI136 runner 下 process.execPath 是 electron.exe：SDK 的 Windows 安全
    // env 子集不继承 ELECTRON_RUN_AS_NODE，子进程会以 GUI 形态启动（不读
    // stdin/stdout → 握手超时）。显式传 1；plain node 环境忽略此值。
    ELECTRON_RUN_AS_NODE: '1',
    ...(options.lifecycleLog !== undefined ? { MR2_LIFECYCLE_LOG: options.lifecycleLog } : {}),
    ...(options.heartbeatFile !== undefined ? { MR2_HEARTBEAT_FILE: options.heartbeatFile } : {}),
    ...(options.extraEnv ?? {}),
  };
  return {
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [stdioFixtureServerPath(), role, `--mr2-marker=${marker}`],
      env,
      protocolMode: 'legacy',
      ...(processMarker !== undefined ? { processMarker } : {}),
    },
  };
}

/** 单个 HTTP server 的 v2 servers 条目。 */
export function httpServerEntry(
  url: string,
  auth: { mode: 'none' } | { mode: 'oauth'; scopes?: string[]; pinnedIssuer?: string } = {
    mode: 'none',
  },
  headers: Record<string, string> = {},
): Record<string, unknown> {
  return {
    transport: {
      type: 'http',
      url,
      headers,
      protocolMode: 'auto',
      ...(auth.mode === 'oauth' ? { auth } : {}),
    },
  };
}

/** 包成 .orison/mcp.json 全文。 */
export function projectMcpJson(servers: Record<string, Record<string, unknown>>): string {
  return JSON.stringify({ version: 2, servers });
}

// ── stdio 生命周期日志 ──

export interface LifecycleEvent {
  event: string;
  role: string;
  pid: number;
  ppid: number;
  [key: string]: unknown;
}

export function readLifecycleEvents(logPath: string): LifecycleEvent[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as LifecycleEvent);
}

/** server 侧实际受理的 tools/call 次数（派发事实的独立佐证）。 */
export function countServerToolCalls(events: readonly LifecycleEvent[]): number {
  return events.filter((e) => e['event'] === 'responded' && e['method'] === 'tools/call').length;
}

// ── 轮询助手 ──

/** 轮询断言条件（Windows stdio 收割/文件落盘有延迟）。 */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
  intervalMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** 等待 pid 退出（进程表查询；不 kill——只观察）。 */
export async function waitForPidExit(pid: number | undefined, timeoutMs = 8_000): Promise<boolean> {
  if (pid === undefined) return true;
  return waitFor(() => !processExists(pid), timeoutMs, 100);
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 等待心跳文件出现（grandchild 存活证明）。 */
export async function waitForHeartbeat(file: string, timeoutMs = 8_000): Promise<boolean> {
  return waitFor(() => existsSync(file), timeoutMs, 100);
}
