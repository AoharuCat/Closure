import { CODEMODE_TOOL_NAME } from '@closure/pi-runtime-host/runtime/codeMode';
import { observeNativeToolErrorRound } from '@closure/pi-runtime-host/runtime/piDurable/nativeToolRoundEvidence';
import { WORKBENCH_INPUT_KIND } from '@closure/pi-runtime-host/runtime/piDurable/workbenchMessages';
import { AGENT_TOOLS_EXTENSION_NAME, type ProjectHostState } from '../types/internalHostState';
import type { PiNativeToolSpec } from '@closure/shared-contracts';
import type { Context } from '@earendil-works/chord/context';
import {
  defineExtension,
  type EntryId,
  type HookApi,
  InboxDoc,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { join } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { createToolRegistrationBuilder } from './toolRegistrationBuilder';
import type { createMcpAndToolPolicyGuards } from './mcpAndToolPolicyGuards';
import type { createGenerationBeforeRequestHook } from './generationBeforeRequestHook';

export function createEnsureToolsRegistration(
  kernel: HostKernel,
  deps: {
    buildToolRegistration: ReturnType<typeof createToolRegistrationBuilder>;
    guards: ReturnType<typeof createMcpAndToolPolicyGuards>;
    createBeforeRequest: ReturnType<typeof createGenerationBeforeRequestHook>;
  },
) {
  const { externalTurns } = kernel;
  const { buildToolRegistration, guards, createBeforeRequest } = deps;
  const {
    mcpResidentToolNames,
    qualifyWorkbenchToolInputs,
    qualifyToolPolicyNaturalAnswer,
    refreshToolVisibility,
    assertToolErrorPolicyOwner,
  } = guards;

  const ensureTools = (host: ProjectHostState, specs: readonly PiNativeToolSpec[]): void => {
    for (const spec of specs) {
      const installed = host.toolSpecs.get(spec.id);
      if (installed !== undefined && JSON.stringify(installed) !== JSON.stringify(spec)) {
        throw new Error(`tool-refresh-installed-definition-conflict: ${spec.id}`);
      }
    }
    for (const spec of specs) {
      if (host.toolSpecs.has(spec.id)) continue;
      host.toolSpecs.set(spec.id, spec);
    }
    const mcpResident = mcpResidentToolNames(host);
    // MR-5/MR-3 M5 P2：code_mode 与 MCP-resident 名同规则——codeMode extension
    // 已提供该名注册（host open 先装），agent-tools 后装不得 last-write-wins 覆盖
    // 真实 Worker/WASM 派发；configure 名字过滤仍照常含 input.tools 全集。
    if (host.codeModeInstalled) mcpResident.add(CODEMODE_TOOL_NAME);
    // 本 extension 只注册非 MCP-resident 名（configure 的名字过滤仍含全部 input.tools
    // ——MCP 名经 registry 里真实 extension 到达模型面）。
    const desiredSpecs = [...host.toolSpecs.values()].filter((spec) => !mcpResident.has(spec.id));
    const desiredKey = desiredSpecs.map((spec) => spec.id).join('\u0000');
    // 已安装且名集未变 → 原样保留（零回归）；未安装（含空 specs 首轮）也要装——
    // extension 现携带 afterResponse hook，marker 车道不依赖工具集非空。MCP
    // connect/disconnect 改变 resident 名集 → 重装（防同名遮蔽或注册缺口）。
    if (
      desiredKey === host.agentToolsNamesKey &&
      host.runtime.registry.snapshot().extension(AGENT_TOOLS_EXTENSION_NAME) !== undefined
    )
      return;
    host.agentToolsNamesKey = desiredKey;
    const registrations: ToolRegistration[] = desiredSpecs.map((spec) =>
      buildToolRegistration(host, spec),
    );
    // MR-3 D3：同一 extension 携带 pi.generation afterResponse hook（stop-marker 命中
    // 记账 + D3-B01 轮数计数）。缺省 selection 含全部 installed extensions（selectExtensions
    // 缺省路径），本 extension 已随工具注册安装 → hook 对所有会话生效；重装（replace by
    // name）恒重建 hooks。空 markers 会话记账 no-op（turnStopMarkers 未登记）。
    host.runtime.registry.install(
      defineExtension({
        name: AGENT_TOOLS_EXTENSION_NAME,
        tools: registrations,
        hooks: [
          {
            task: 'pi.generation',
            handlers: {
              beforeRequest: createBeforeRequest(host),
              afterTools: async (
                _assistant: EntryId,
                _results: readonly EntryId[],
                api: HookApi,
                context: Context,
              ) => {
                const conversationId = String(api.conversationId);
                const errorPolicy = host.toolErrorPolicies.get(conversationId);
                if (errorPolicy !== undefined) {
                  try {
                    assertToolErrorPolicyOwner(host, conversationId, errorPolicy);
                    if (errorPolicy.failure !== undefined) throw new Error(errorPolicy.failure);
                    if (errorPolicy.preparedTask !== String(api.taskId))
                      throw new Error('tool-error-rounds:unprepared-round');
                    if (errorPolicy.observation?.scope.assistantId === Number(_assistant))
                      throw new Error('tool-error-rounds:duplicate-observation');
                    errorPolicy.preparedTask = undefined;
                    const observation = await observeNativeToolErrorRound({
                      storage: host.runtime.storage,
                      harness: host.runtime.harness,
                      api,
                      context,
                      requestId: errorPolicy.requestId,
                      assistant: _assistant,
                      results: _results,
                      previousRounds: errorPolicy.rounds,
                      qualifyInputs: qualifyWorkbenchToolInputs(
                        host,
                        api,
                        context,
                        errorPolicy.requestId,
                      ),
                      qualifyNaturalAnswer: qualifyToolPolicyNaturalAnswer(
                        host,
                        errorPolicy.requestId,
                      ),
                    });
                    assertToolErrorPolicyOwner(host, conversationId, errorPolicy);
                    errorPolicy.observation = observation;
                    if (observation.verdict.kind !== 'unsupported')
                      errorPolicy.rounds = [...errorPolicy.rounds.slice(-2), observation.scope];
                  } catch (error) {
                    errorPolicy.failure = error instanceof Error ? error.message : String(error);
                    throw error;
                  }
                }
                if (host.anyTerminalRound.get(conversationId) === true) {
                  externalTurns.get(conversationId)?.markNativeTerminalCommitted();
                  return;
                }
                const visibility = host.toolVisibility.get(conversationId);
                if (visibility === undefined) return;
                await refreshToolVisibility(host, visibility, api, context);
              },
              afterResponse: async (
                message: {
                  content: readonly { type: string; text?: string }[];
                  // MR-6 R1：adapter hook 传完整 AssistantMessage——usage 面按 Pi Usage
                  // 键消费（研究预算镜记账）。类型收窄处仅加字段，不改 marker 语义。
                  stopReason?: string;
                  usage?: {
                    input?: number;
                    output?: number;
                    reasoning?: number;
                    cacheRead?: number;
                  };
                  // MR-6 R1 safety followup（Contract B）：wire usage 已知性诊断面
                  // （closure.usage-unknown）——研究镜据 unknown 计价，零投影不冒充已知 0。
                  diagnostics?: readonly { type: string }[];
                },
                api: HookApi,
                context: Context,
              ) => {
                const conversationId = String(api.conversationId);
                if (message.content.some((part) => part.type === 'toolCall')) {
                  const inbox = await api.snapshot(InboxDoc, api.conversationId, context);
                  const inputs =
                    inbox?.items
                      .filter(
                        (item) =>
                          item.mode === 'steer' && item.entry?.kind === WORKBENCH_INPUT_KIND,
                      )
                      .map((item) => Number(item.id)) ?? [];
                  if (inputs.length)
                    await api.memo('closure.workbench-replan', { version: 1, inputs }, context);
                }
                // MR-3 D3-B01：committed assistant response 计数先于 marker 判定——
                // afterResponse await 于 entry 写入前、下一轮 generation admission 前
                // （同 task 流内顺序执行），保险丝读数覆盖已定稿的全部轮次。同轮
                // fallback 物理 attempts 不经过此处（一次 response 一次递增）。
                if (
                  host.turnRoundBudget.has(conversationId) &&
                  !externalTurns.has(conversationId)
                ) {
                  host.turnAssistantRounds.set(
                    conversationId,
                    (host.turnAssistantRounds.get(conversationId) ?? 0) + 1,
                  );
                }
                // Native afterResponse errors are logged and the answer still commits.
                // Account that answer first. Refresh regardless of an inbox snapshot:
                // onYield/final placement can accept steer after this hook returns.
                if (
                  message.stopReason === 'stop' &&
                  !message.content.some((part) => part.type === 'toolCall')
                ) {
                  const visibility = host.toolVisibility.get(conversationId);
                  if (visibility !== undefined)
                    await refreshToolVisibility(host, visibility, api, context);
                }
                const markers = host.stopMarkers.get(conversationId);
                if (markers === undefined || markers.length === 0) return;
                let text = '';
                for (const part of message.content) {
                  if (part.type === 'text' && part.text !== undefined) text += part.text;
                }
                // legacy 同判据：非空 marker 子串命中拼接正文（agent-loop hitMarker）。
                host.markerHit.set(
                  conversationId,
                  markers.some((m) => m.length > 0 && text.includes(m)),
                );
              },
            },
          },
        ],
      }),
    );
  };
  return ensureTools;
}
