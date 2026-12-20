# 统一工具 Gateway：Closure 0.5.0 四车道合同

> Closure `@closure/desktop-agent` 与 shell 之间的统一工具执行门禁规范（最后升级：2026-11-25，W3A 两级渐进披露同步）。
> 关联基准：[creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md)、[agent-runtime.md](agent-runtime.md)、[agent-tools.md](agent-tools.md)、[../shell/durable-runtime.md](../shell/durable-runtime.md)。

---

## 1. Scope / Trigger

适用于模型（Leader/子代理）、CLI bridge、skill VM 与 workflow-node/写章链（22→8 步紧凑模型）四车道的实际工具执行与新工具接入。公开工具面已于 W3A 完成两级渐进披露收口并接入 `apps/desktop/agent/src/gateway/dispatch.ts`（`resolveGatewayProgressiveTools` / `buildGatewayProgressiveToolSurface`）：38 旧读硬退役仅留 `internalLegacyDelegates.ts` 内部委托，六大统一只读门面（Zod Schema 补齐 `head`/`tail`）+ `discover_tools` + 4 核心工具共 11 个常驻工具初始 MCP Schema `< 18 KiB` / 实测 **`10,576 B`**，二级 114 个工具含 `draw_variants`/`safe_entity_rename` 按需展开，全仓白名单 37 幽灵读 ID 清零。shell 持权限、审批与单轨运行账（`.closure/runtime/pi-durable.sqlite` v18 `closure_pi_gateway_*`，旧 `runs.sqlite` 已于 W2A 退役；纯只读工具 100% 旁路网关写库），agent 只消费注入接缝，不持 DB、凭据或网络 authority。

---

## 2. Signatures

类型单源：`packages/shared-contracts/src/contracts/toolGateway.ts`、`durableRuntime.ts`；宿主注入单源：`apps/desktop/agent/src/gateway/seam.ts`。

```ts
installGatewayServices(services: GatewayShellServices): void;
getGatewayServices(): GatewayShellServices | null;
// GatewayShellServices 核心宿主接缝：
beginInvocation?(request: GatewayInvocationBeginRequest): Promise<GatewayInvocationBeginResult>;
resolveExternalConfirmation?(request: ExternalConfirmationRequest): ExternalConfirmationDecision;
recordEffectIntent?(record: GatewayEffectRecord): Promise<void>;
settleEffect?(settlement: GatewayEffectSettlement): Promise<void>;
```

- `GatewayInvocationBeginRequest` 必填 `occurrenceKey` / `toolId` / `origin` / `sessionId` / `params` / `effects`，可带 `projectPath` / `grant` / `manifestRevision`；`params` 为档位强制后的有效参数。返回 `started` / `reused` / `in-flight` / `conflict`（conflict reason：`args-mismatch` / `session-mismatch` / `tool-revision-mismatch` / `tool-mismatch`）。
- `ExternalConfirmationRequest` 必须绑定 `invocationId` / `occurrenceKey` / `argsHash` / `manifestRevision` / `sessionId` / `projectPath`；`host-grant` 的 `approved` 必带可指涉 `approvalRef`，并校验 actor、项目、版本、取消与有效期。

---

## 3. Contracts

### 3.1 环境旗标（保留旧 `ORISON_*` 兼容回落）

| 环境键（主 / 旧兼容键） | 合法值 | 未设置 | 显式非法值 |
|---|---|---|---|
| `CLOSURE_TOOL_GATEWAY`（兼容回落 `ORISON_TOOL_GATEWAY`） | `legacy` / `compat` / `enforce` | `legacy` | `GatewayEnvResolution { ok: false, kind: 'invalid-env-flag', ... }`，诊断并停止新接纳 |
| `CLOSURE_DURABLE_RUNS`（兼容回落 `ORISON_DURABLE_RUNS`） | `off` / `record` / `recover` | `off` | 同上，严禁静默回落 `off` |

### 3.2 身份、冻结、授权与结算不变量

1. **运行期冻结**：`installGatewayServices` 在首个 granted 执行后冻结，重装抛 `gateway-services-frozen`；请求 `record`/`recover` 的持久效果不可因缺 `begin`/`intent` 接缝静默直跑。
2. **Occurrence 身份**：
   - 模型 `origin` = 宿主持久化 `assistantMessageId` + 批内 `callIndex`（provider `callId` 可跨消息合法重复，禁作全局幂等键）；
   - 写章链 `origin` = `chain:run:${runId}:node:${nodeId}:attempt:${attempt}:${seq}`（有意重入递增 `attempt`，重投递复用原 occurrence）。
3. **Manifest 与跨会话复用**：已登记外部件的 `revision` / `effects` 由宿主 catalog 锚定并在执行 intent 前复核，不信 caller 自报；跨会话 receipt 复用**仅允许** `origin === 'workflow-node'` 且同 `governingRun`（`model-origin` 禁跨会话借权）。新 child 会话重投递须优雅 handoff 或残留 lease TTL 到期冷接棒，硬崩溃 within-TTL 窗 fail-closed conflict。
4. **五态权限与 `source-changed` 透传**：全部叶子工具服从当前 `SessionPermissionMode`（`discussion`/`execution`/`readonly`/`suggest`/`auto`）、祖先能力、`readContext`、活跃 skill 与 `autoApply`/自审闸门；未登记外部件强制检疫。命中 `read-context-unavailable:source-changed` 时须完整透传原因码与 `ask_author` 重绑指引。
5. **事务耦合与无副作用拒返分类（U3 对齐）**：
   - `intent` 在 I/O 前持久化；actor / project / decision / input / run / lease / fence 重检耦合进宿主 writer 短事务，外部 I/O 不放进 SQL 事务。
   - 受控前置拒返（零真实 I/O 发生，如策略/范围/参数/准入白名单拒返）在 `dispatch.ts` 显式归类为 **`failed-no-effect`**，避免污染 `unknown` 资源锁；模型准入错误码严格走闭合白名单 `modelAdmissionCodes.ts`。
   - `confirmed` 须由宿主可信 application-evidence adapter 与有效应用证据确认；I/O 发生后若结果/结算不明保留 `unknown` 与资源 claim，不因取消或重启自动重放。

---

## 4. Validation & Error Matrix

| 条件 | 必需行为 |
|---|---|
| 需要确认但无 resolver / 无有效决定 | truthful 未开始拒绝，零 I/O，归类 `failed-no-effect` |
| actor/project 错配、决定过期/取消或 manifest 漂移 | typed 拒绝，零新增 effect/claim |
| 同 occurrence 参数/工具/版本不一致 | `begin` conflict，handler 零执行 |
| 同 occurrence 已结算且绑定合法 | `reused`，handler 零执行，不二次派发 |
| 上次仍 `dispatching` / `unknown` | `in-flight` 或保守拒绝，保留账与 claim |
| 持久 store/intent 不可用 | 副作用前停止，无内存/JSON fallback |
| I/O 后 settlement 落盘失败 | 不伪装 `failed-no-effect`，留 `dispatching` 供恢复按 `unknown` 对账 |
| 无法证明完整 mutation footprint | 保守项目级 claim，`unknown` 阻断相交写 |

---

## 5. 测试与反模式红线

- **关键回归测试**：agent `test/gateway.lanes.test.ts`、shell `test/durableGatewayFacade.test.ts`、`test/durableBlockedUnknownRecovery.test.ts`、`test/durableGatewayInstall.test.ts` 及 `test/fixtures/durableGatewayWorkflowCrashChild.test.ts` 崩溃夹具。
- ❌ 用 provider `callId` 当全局幂等键，或把无决定/Resolved Promise 当批准与应用证据。
- ❌ 恢复会话时清空效果账，或对已发生 I/O 的 `unknown` 效果自动重放。
- ❌ 把无副作用的受控拒返错标成 `unknown`，或把 I/O 后的结算失败伪装成 `failed-no-effect`。
- ❌ 漏接 `ORISON_TOOL_GATEWAY` / `ORISON_DURABLE_RUNS` 老用户兼容回落，或对非法旗标值静默回落 `off`/`legacy`。
