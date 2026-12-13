// ── MR-5 M5_CODEMODE：许可本地工具端口与目录投影（MR-5-AC-02/04）──
//
// 脚本可见面 = 宿主投影的白名单 stub（prelude 按 WorkerToolSpec 构造）。
// 脚本拿不到：addTools、raw execute、宿主 fs/process/fetch/env/secrets、
// Tx/Session/Harness 控制（capability 负控见 test/codeMode）。工具执行
// 一律回 CodeModeLeafRouter 三明治；MCP leaf 由 runner 经
// executeMcpToolCall 同走 gateway（本文件只做目录指纹与投影）。

import { createHash } from 'node:crypto';
import type { CatalogToolEntry } from '../../mcp/catalog';
import { mcpManifestRevision } from '../../mcp/durableBinding';
import type { McpCallOutcome } from '../../mcp/callWrapper';
import type { CodeModeLeafExecuteContext } from './gateway';
import { toCodeModeIdentifier } from './protocol';
import type { CodeModeWorkerToolSpec } from './protocol';

/** 宿主接线的一个有界本地工具（leafKind 'tool'）。 */
export interface CodeModeLocalTool {
  /** 目录名（脚本调用名；建议 identifier 安全形式）。 */
  readonly name: string;
  /** authority tool id：`codemode.local.<name>` 约定（manifest 登记同 id）。 */
  readonly toolId: string;
  readonly manifestRevision: string;
  readonly description: string;
  /** Trusted local writer capability; never inferred from script args/MCP annotations. */
  readonly workbenchEffect?: {
    readonly kind: 'formal-write';
    readonly targets?: (
      args: unknown,
    ) => readonly import('@closure/shared-contracts').WorkbenchTarget[];
  };
  /** begin 前参数校验（拒绝 = pre-dispatch，零 occurrence 零效果）。 */
  readonly validate?: (args: unknown) => void;
  execute(args: unknown, context: CodeModeLeafExecuteContext): Promise<unknown>;
}

/** MCP leaf 装配输入（service.ts 供 owner-guarded call；三明治在 binding 层）。 */
export interface CodeModeMcpLeaf {
  readonly entry: CatalogToolEntry;
  /** owner-guarded wrapper 派发（executeMcpToolCall 的 input.call）。 */
  call(args: Record<string, unknown>, context: CodeModeLeafExecuteContext): Promise<McpCallOutcome>;
}

/** 全局函数注入（审计必须覆盖——stock host 的 globals 缺口即在此闭合）。 */
export interface CodeModeGlobalTool extends CodeModeLocalTool {
  /** 点分名分组（`a.b`）；不带点 → globalThis 直接注入。 */
  readonly globalName: string;
  readonly spread: boolean;
}

/** 目录指纹输入（排序后 canonical hash：同 identity 不同目录 = 不同 binding）。 */
export function computeToolCatalogDigest(input: {
  localTools: readonly CodeModeLocalTool[];
  globalTools: readonly CodeModeGlobalTool[];
  mcpLeaves: readonly CodeModeMcpLeaf[];
}): string {
  const lines: string[] = [];
  for (const tool of input.localTools) {
    lines.push(`local|${tool.name}|${tool.toolId}|${tool.manifestRevision}`);
  }
  for (const global of input.globalTools) {
    lines.push(
      `global|${global.globalName}|${global.toolId}|${global.manifestRevision}|${global.spread ? 'spread' : 'single'}`,
    );
  }
  for (const leaf of input.mcpLeaves) {
    lines.push(`mcp|${leaf.entry.hostId}|${mcpManifestRevision(leaf.entry.catalogRevision)}`);
  }
  lines.sort();
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

/** store/load 宿主 leaf 的工具目录描述（进 binding 指纹；权限 tool id）。 */
export const CODEMODE_STORE_TOOL_ID = 'codemode.store';
export const CODEMODE_LOAD_TOOL_ID = 'codemode.load';
export const CODEMODE_STORE_MANIFEST_REVISION = 'cm-1';

export function storeLoadCatalogLines(): string[] {
  return [
    `local|store_value|${CODEMODE_STORE_TOOL_ID}|${CODEMODE_STORE_MANIFEST_REVISION}`,
    `local|load_value|${CODEMODE_LOAD_TOOL_ID}|${CODEMODE_STORE_MANIFEST_REVISION}`,
  ];
}

/** worker 工具投影（store/load + 本地 + MCP；jsName 同 prelude identifier 规则）。 */
export function projectWorkerTools(input: {
  includeStoreLeaves: boolean;
  localTools: readonly CodeModeLocalTool[];
  mcpLeaves: readonly CodeModeMcpLeaf[];
}): CodeModeWorkerToolSpec[] {
  const specs: CodeModeWorkerToolSpec[] = [];
  if (input.includeStoreLeaves) {
    specs.push({
      name: 'store_value',
      jsName: 'store_value',
      description:
        'Durable host-gated store: persist a JSON value under a run-scoped key (host-committed ACK).',
    });
    specs.push({
      name: 'load_value',
      jsName: 'load_value',
      description:
        'Durable host-gated load: read a run-scoped stored value under current authority.',
    });
  }
  for (const tool of input.localTools) {
    specs.push({
      name: tool.name,
      jsName: toCodeModeIdentifier(tool.name),
      description: tool.description,
    });
  }
  for (const leaf of input.mcpLeaves) {
    specs.push({
      name: leaf.entry.remoteName,
      jsName: toCodeModeIdentifier(leaf.entry.providerSafeName || leaf.entry.remoteName),
      description: leaf.entry.description ?? '',
    });
  }
  return specs;
}
