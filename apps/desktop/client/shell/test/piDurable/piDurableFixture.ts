import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import type { Models, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';

// ── MR-3 D1 测试夹具：隔离 temp DB + faux provider 模型集合（无网络、无凭据）──
//
// 纪律（testing-discipline）：假 projectPath 一律 mkdtempSync(os.tmpdir()) 隔离根；
// 文件级共享根 + afterAll rmBestEffort 清理。faux provider 不发网络请求（D1 禁真实
// provider 调用）；wire 级验证走 jsonTransport.test.ts 的局部 fetch capture。

export function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function rmBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并行负载下 EPERM：尽力清理，不阻断测试收尾。
  }
}

export function dbPathIn(dir: string, name = 'runs.sqlite'): string {
  return path.join(dir, name);
}

/** faux provider 模型集合：零网络；state.callCount 证明 fetch 数为 0。 */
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

/** 默认 harness settings：关 retry/compaction（受控确定性；compaction 走专项夹具）。 */
export const NO_RETRY_NO_COMPACTION = {
  retry: { enabled: false },
  compaction: { enabled: false },
} as const;

export interface OpenFixtureOptions {
  readonly dbPath: string;
  readonly ownerId?: string;
  readonly actor?: string;
  readonly models?: Models;
  readonly context?: Context;
  readonly now?: () => number;
  /**
   * settings 增量覆写（producer 轮）：与 NO_RETRY_NO_COMPACTION 浅合并——
   * native CompactionTask 端到端夹具开启 retry/compaction 时逐键覆盖默认关闭值。
   */
  readonly settings?: Record<string, unknown>;
}

/** 打开完整 D1 runtime（existing-only 语义由 openMode:'create' 显式首接纳）。 */
export async function openRuntimeFixture(
  options: OpenFixtureOptions,
): Promise<ClosurePiDurableRuntime> {
  const faux = options.models === undefined ? makeFauxModels() : undefined;
  return openClosurePiDurableRuntime({
    dbPath: options.dbPath,
    openMode: 'create',
    ownerId: options.ownerId ?? 'test-owner-a',
    actor: options.actor ?? 'test-actor',
    models: options.models ?? faux!.models,
    settings: { ...NO_RETRY_NO_COMPACTION, ...options.settings },
    context: options.context ?? BACKGROUND_CONTEXT,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

export function scriptAnswer(faux: FauxModels['faux'], text: string, requestId: string): void {
  faux.setResponses([fauxAssistantMessage(text, { responseId: requestId })]);
}

/** conversation agent 的模型引用（faux 默认模型）。 */
export function fauxModelRef(faux: FauxModels['faux']): { provider: string; modelId: string } {
  const first = faux.models[0]!;
  return { provider: first.provider, modelId: first.id };
}

/** 直接调用 wrapped models 用的 carrier metadata（模拟上游补丁注入形态）。 */
export function carrierMetadata(
  carrier: Record<string, unknown>,
): { metadata: Record<string, unknown> } & SimpleStreamOptions {
  return { metadata: { 'org.closure.invocation': carrier } } as {
    metadata: Record<string, unknown>;
  } & SimpleStreamOptions;
}
