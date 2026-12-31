// ── MR-5 M5_CODEMODE：Durable registry extension（native outer tool 面）──
//
// 唯一 Durable registry 内的受控 host tool：extension `closure.codemode`、
// 工具 `code_mode`（replay:'unsafe'——任意 JS 脚本不可证重入）。outer 准入
// 只是 outer：每个 nested leaf 仍逐次过 MR-1 gateway（runner/gateway）。
// 持久 critical latch 期间 fail closed；native-turn tools:[] 语义不变
// （安装 ≠ 暴露；消费方显式选择）。产品装配（install 进 runtime registry）
// 由 MR-3 唯一集成 owner 按 boundary proposal 接线。

import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { Extension, ToolExecutionApi, ToolRegistration } from '@earendil-works/pi-durable';
type TSchema = Record<string, unknown>;
import type { Json } from '@closure/shared-contracts';
import type { ClosurePiAuthority } from '../piDurable/authority';
import type { PiGatewayServices } from '../piDurable/gatewayServices';
import type { ClosureCodeModeLayer } from './layer';
import type { CodeModeBudgets } from './caps';
import { CodeModeBudgetExceededError } from './caps';
import type { CodeModeGlobalTool, CodeModeLocalTool, CodeModeMcpLeaf } from './tools';
import { computeToolCatalogDigest } from './tools';
import { runCodeModeScript } from './runner';
import type { CodeModeRunResult } from './runner';

export const CODEMODE_EXTENSION_NAME = 'closure.codemode';
export const CODEMODE_TOOL_NAME = 'code_mode';
/** store/load + outer 自身的 manifest revision 线。 */
export const CODEMODE_OUTER_MANIFEST_REVISION = 'cm-1';

const codeModeParameters = {
  type: 'object',
  properties: {
    script: {
      type: 'string',
      description: 'JavaScript tool orchestration script body; it must `return` its final value.',
    },
    toolNames: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional subset of the permitted tool catalog to expose to this run (never expands it).',
    },
  },
  required: ['script'],
} as unknown as TSchema;

export interface CodeModeExtensionOptions {
  readonly deps: {
    readonly services: PiGatewayServices;
    readonly authority?: ClosurePiAuthority;
  };
  readonly layer: ClosureCodeModeLayer;
  readonly projectPath: string;
  readonly actor: string;
  readonly localTools?: readonly CodeModeLocalTool[];
  readonly globalTools?: readonly CodeModeGlobalTool[];
  readonly mcpLeaves?: readonly CodeModeMcpLeaf[];
  readonly budgets?: Partial<CodeModeBudgets>;
  readonly scriptVersion?: string;
  readonly now?: () => number;
}

/** manifest 登记（outer + 本地/global/store 工具；MCP 由 M2 service 登记）。 */
export function registerCodeModeManifests(
  authority: ClosurePiAuthority,
  options: {
    localTools?: readonly CodeModeLocalTool[];
    globalTools?: readonly CodeModeGlobalTool[];
    requiresConfirmation?: boolean;
  } = {},
): void {
  authority.registerToolManifest({
    toolId: 'codemode.code_mode',
    revision: CODEMODE_OUTER_MANIFEST_REVISION,
    requiresConfirmation: options.requiresConfirmation ?? true,
  });
  for (const tool of options.localTools ?? []) {
    authority.registerToolManifest({
      toolId: tool.toolId,
      revision: tool.manifestRevision,
      requiresConfirmation: options.requiresConfirmation ?? true,
    });
  }
  for (const tool of options.globalTools ?? []) {
    authority.registerToolManifest({
      toolId: tool.toolId,
      revision: tool.manifestRevision,
      requiresConfirmation: options.requiresConfirmation ?? true,
    });
  }
  authority.registerToolManifest({
    toolId: 'codemode.store',
    revision: CODEMODE_OUTER_MANIFEST_REVISION,
    requiresConfirmation: false,
  });
  authority.registerToolManifest({
    toolId: 'codemode.load',
    revision: CODEMODE_OUTER_MANIFEST_REVISION,
    requiresConfirmation: false,
  });
}

/**
 * 构建 CodeMode extension（MR-3 集成 owner install；M5 只产模块）。
 * 外部 execute 绝不绕过 runner：budget 拒绝/latch/run-in-flight 全部 typed
 * 失败或 isError 结果，不留静默成功路径。
 */
export function buildCodeModeExtension(options: CodeModeExtensionOptions): Extension {
  for (const tool of [...(options.localTools ?? []), ...(options.globalTools ?? [])]) {
    if (tool.workbenchEffect)
      options.deps.services.registerWorkbenchLeaf({
        toolId: tool.toolId,
        revision: tool.manifestRevision,
        targets:
          tool.workbenchEffect.kind === 'formal-write' ? tool.workbenchEffect.targets : undefined,
      });
  }
  const tool: ToolRegistration = defineTool({
    name: CODEMODE_TOOL_NAME,
    description:
      'Run a bounded JavaScript orchestration script over a permitted, host-gated tool catalog (CodeMode).',
    parameters: codeModeParameters,
    replay: 'unsafe',
    async execute(args: Record<string, unknown>, api: ToolExecutionApi) {
      if (options.deps.services.isLatched()) {
        api.output('[code_mode refused: durable admission latch is set]');
        api.diagnostic({
          severity: 'error',
          message: 'codemode outer refused: latch',
          code: 'latched',
        });
        return { isError: true, details: { refusal: 'latched' } as unknown as Json };
      }
      const script = args.script;
      if (typeof script !== 'string' || script.length === 0) {
        return { isError: true, details: { refusal: 'invalid-script' } as unknown as Json };
      }
      // 工具子集选择（只收窄不放大；未知名 = typed 拒绝）。
      const localTools = [...(options.localTools ?? [])];
      const globalTools = [...(options.globalTools ?? [])];
      const mcpLeaves = [...(options.mcpLeaves ?? [])];
      const selection = args.toolNames;
      if (Array.isArray(selection)) {
        const allowed = new Set<string>([
          ...localTools.map((tool_) => tool_.name),
          ...mcpLeaves.map((leaf) => leaf.entry.remoteName),
          'store_value',
          'load_value',
        ]);
        for (const name of selection) {
          if (typeof name !== 'string' || !allowed.has(name)) {
            return {
              isError: true,
              details: { refusal: 'unknown-tool-name', name: String(name) } as unknown as Json,
            };
          }
        }
        const keep = new Set<string>(selection);
        const storeSelected = keep.has('store_value') || keep.has('load_value');
        if (!storeSelected) {
          // store/load 成对保留（load 需要同 run 早前 store；子集只影响新能力）。
        }
        const filteredLocal = localTools.filter((tool_) => keep.has(tool_.name));
        const filteredMcp = mcpLeaves.filter((leaf) => keep.has(leaf.entry.remoteName));
        return executeRun(
          filteredLocal,
          globalTools,
          filteredMcp,
          storeSelected,
          script,
          args,
          api,
        );
      }
      return executeRun(localTools, globalTools, mcpLeaves, true, script, args, api);
    },
  });
  return defineExtension({ name: CODEMODE_EXTENSION_NAME, tools: [tool] });

  async function executeRun(
    localTools: readonly CodeModeLocalTool[],
    globalTools: readonly CodeModeGlobalTool[],
    mcpLeaves: readonly CodeModeMcpLeaf[],
    includeStoreLeaves: boolean,
    script: string,
    args: Record<string, unknown>,
    api: ToolExecutionApi,
  ): Promise<{ isError?: boolean; details: Json }> {
    let result: CodeModeRunResult;
    try {
      result = await runCodeModeScript({
        services: options.deps.services,
        layer: options.layer,
        authority: options.deps.authority,
        conversationId: String(api.conversationId),
        callId: String(api.callId),
        outerTaskId: api.taskId === undefined ? undefined : String(api.taskId),
        projectPath: options.projectPath,
        actor: options.actor,
        script,
        scriptVersion: options.scriptVersion ?? 'codemode-1',
        localTools,
        globalTools,
        mcpLeaves,
        budgets: options.budgets,
        includeStoreLeaves,
        now: options.now,
      });
    } catch (error) {
      if (error instanceof CodeModeBudgetExceededError) {
        api.output(`[code_mode refused: ${error.message}]`);
        return {
          isError: true,
          details: { refusal: 'budget', message: error.message } as unknown as Json,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      const runInFlight = message.includes('run already');
      api.output(
        `[code_mode failed${runInFlight ? ' (run already settled — retry needs a new call, never a replay)' : ''}: ${message}]`,
      );
      api.diagnostic({
        severity: 'error',
        message: `codemode outer failure: ${message}`,
        code: runInFlight ? 'run-settled' : 'outer-failure',
      });
      return {
        isError: true,
        details: {
          failure: runInFlight ? 'run-settled' : 'outer-failure',
          message,
        } as unknown as Json,
      };
    }

    // 模型面 = 有界最终输出（value/output items；全量走 rawValueRef 回查）。
    const summary =
      result.value === undefined
        ? result.outputItems.length > 0
          ? result.outputItems
              .map((item) => (item.type === 'text' ? item.text : `[image ${item.mimeType}]`))
              .join('\n')
          : `[code_mode ${result.status} with no value]`
        : typeof result.value === 'string'
          ? result.value
          : JSON.stringify(result.value, null, 2);
    api.output(summary);

    const details = {
      status: result.status,
      resultKind: result.resultKind,
      runKey: result.runKey,
      outputTruncatedBytes: result.outputTruncatedBytes,
      ...(result.rawValueRef === undefined ? {} : { rawValueRef: result.rawValueRef }),
      ...(result.error === undefined ? {} : { error: result.error }),
      ...(result.partial === undefined ? {} : { partial: result.partial }),
      catalogDigest: computeToolCatalogDigest({ localTools, globalTools, mcpLeaves }),
      toolNames: Array.isArray(args.toolNames) ? args.toolNames : 'all-permitted',
    } as unknown as Json;
    const isError = result.status === 'failed' || result.status === 'unknown';
    if (isError) {
      api.diagnostic({
        severity: 'error',
        message: `codemode run ${result.status} (${result.resultKind})`,
        code: result.resultKind,
      });
    }
    return { ...(isError ? { isError: true } : {}), details };
  }
}
