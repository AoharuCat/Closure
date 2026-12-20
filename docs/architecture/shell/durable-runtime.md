# PiDurable 1.6.0 网关收据账（v18 单轨）与 Session Transcript 合同

> **W2A 架构收编说明**：原 MR-1 独立运行库 `runs.sqlite` 及 `durableRunStore.ts` / `childBindingStore.ts` / `effectBroker.ts` / `invocation_occurrences` 已于 W2A **彻底退役**（安装与启动恢复入口 `apps/desktop/client/shell/main/ipc/durableGatewayInstall.ts` 继续在 `main/index.ts` 生产运行并改接单轨实现）。全部网关工具执行账、资源锁、审批决定、检查点、outbox 与审计事件已统一收编进 per-project **`.closure/runtime/pi-durable.sqlite`**（`CLOSURE_PI_HOST_SCHEMA_VERSION = 18`，6 张 `closure_pi_gateway_*` 表）。本文件记录现行网关收据单轨契约与 `sessionTranscriptSink` transcript/outbox 契约；PiDurable 原生宿主与 `OwnerFence` 24h 单机租期 + PID 存活探测见 [pi-durable-runtime.md](pi-durable-runtime.md)。

## 1. Scope / Trigger

适用于 shell 持有的 per-project `.closure/runtime/pi-durable.sqlite`（v18 `closure_pi_gateway_*` 表族）、`durableGatewayFacade`、不可逆副作用收据/审批/资源锁/outbox 与 session transcript。

- 机器级 `projects.db` 与单项目派生库 `<projectDir>/.closure/project.sqlite` 走 `main/db/` 统一工厂；项目级耐久执行与网关事实账由 `pi-durable.sqlite`（经 `openManagedSqliteDatabase` 打开）统一持有。
- `agent` 不裸开 DB、不改变 pragma、不宣称跨 DB/JSONL 的原子事务；作品 `project.yaml` / 正文 `.md` 仍是创作唯一真源。

## 2. Signatures

实现：`apps/desktop/client/shell/main/runtime/{durableGatewayFacade,storeRuntimeCore}.ts` 与 `apps/desktop/client/shell/main/runtime/piDurable/{gatewaySchema,gatewayReconcile,hostSchema}.ts`。类型单源：`packages/shared-contracts/src/contracts/durableRuntime.ts`。

```ts
installDurableGatewayFacade(mode: DurableRunsMode, options?: DurableGatewayFacadeOptions): void;
ensureDurableProjectStore(projectPath: string): boolean;
recoverDurableProjectStore(projectPath: string): 'available' | 'missing-store' | 'failed';
durableBeginInvocation(req: GatewayInvocationBeginRequest): Promise<GatewayInvocationBeginResult>;
durableRecordEffectIntent(record: GatewayEffectRecord): Promise<void>;
durableSettleEffect(settlement: GatewayEffectSettlement): Promise<void>;
reconcileStaleBlockedUnknownClaims(handle: PiDurableGatewayHandle, input: {
  currentOwnerInstanceId: string;
  includeDeadPreviousProcessOwners?: boolean;
}): StoreResult<{ released: readonly StaleBlockedClaimReconcileRecord[]; retainedExternal: readonly RetainedExternalBlockedClaimRecord[] }>;
closeDurableStoreForProject(projectPath: string): void;
closeAllDurableStores(): void;
```

`StoreResult` 为 `{ ok: true, value }` 或 `{ ok: false, reason, detail? }`。`gatewaySchema.ts` 单源声明 v18 六表：`closure_pi_gateway_invocations`、`closure_pi_gateway_claims`、`closure_pi_gateway_decisions`、`closure_pi_gateway_checkpoints`、`closure_pi_gateway_outbox`、`closure_pi_gateway_events`。

当前 transcript 单源 `apps/desktop/agent/src/agent/sessionTranscriptSink.ts`：

```ts
getSessionTranscriptSink(projectPath: string, sessionId: string): SessionTranscriptSink;
drainSessionTranscriptOutbox(projectPath: string, sessionId: string): Promise<OutboxDrainReport>;
resetTranscriptSink(projectPath: string, sessionId: string): void;
disposeAllSessionTranscriptSinks(): void;
// sink.appendMessage/appendMessageSync/rewriteMessagesSync/deleteTranscriptSync/flush
// session.ts: addMessageAwaited / flushSessionTranscript
```

`TranscriptOutboxSource.listPending` 消费 `{ projectPath, sessionId }`；entry/ack 都必须带 `projectPath`/`sessionId`/`outboxId`/`messageId`/`sequence`。append+fsync 成功或相同载荷 duplicate 后才 ack。

## 3. Contracts

- **单轨库与 `no-bare-sqlite-database = 0`**：网关不再创建或打开 `.closure/runtime/runs.sqlite`；`openGatewayEntry` 经 `openManagedSqliteDatabase` 打开 `<canonicalRoot>/.closure/runtime/pi-durable.sqlite` 并通过 `bootstrapGatewayHostSchema` 应用 `CLOSURE_PI_HOST_SCHEMA_VERSION = 18`（拒降级，高版本 `unsupported-version` 拒开）。启动 `existingOnly` 只恢复已存在库，未触达项目不创建目录/库。
- **纯只读 100% 旁路**：`durableBeginInvocation` 对纯只读工具（`!hasPersistingEffects(req.effects)`）零 SQLite 读写直接返回 `{ status: 'started', invocationId: 'ro-<uuid>' }`；严禁为纯只读调用写入 `closure_pi_gateway_*` 事务或资源锁。
- **不可逆写盘与外部计费严格收据**：含非 `'read'` 副作用的调用完整落账 `closure_pi_gateway_invocations` / `closure_pi_gateway_claims` / `closure_pi_gateway_decisions`（`prepared -> dispatching -> confirmed / failed-no-effect / unknown`）；只有持久派发授权成功才调用 adapter；不得在 SQL 事务内 await 网络/模型/FS。
- **严格锚定前置无副作用判据与冷启 `blocked-unknown` 恢复**：
  - `isDeterministicPreDispatchNoEffectFailure` 仅识别锚定前缀/模式，先拒绝 `structured-content-reports-failure:*` 自由文本；
  - `reconcileStaleBlockedUnknownClaims` 仅扫描 `closure_pi_gateway_claims.state = 'blocked-unknown'`（禁碰同进程 `'held'` 活跃锁）：可证明未派发或确定性前置失败误锁允许清理；前已死进程可恢复本地写锁仅在 `includeDeadPreviousProcessOwners: true` 时安全释放并写 `stale-blocked-unknown-reconciled`；**非幂等外部/生图计费副作用严禁自动释放**，必须保留 `blocked-unknown` 并向 `closure_pi_gateway_events` 写 `cold-start-external-blocked-unknown-retained`，待人工携带 `evidenceRef` / `actor` 显式核验释放。
- **单机 `OwnerFence` 24h 租期 + PID 存活探测与零定时轮询**：详见 [pi-durable-runtime.md](pi-durable-runtime.md)（`DEFAULT_SINGLE_INSTANCE_LEASE_MS = 24h`，取消 60s 后台心跳轮询，叠加 Fail-Closed `parseOwnerPid` / `isOwnerProcessAlive` `ESRCH` 死进程立即 `epoch + 1` 接管，保留活体双实例 DB CAS 冲突与提交期 epoch 围栏）。
- **JSONL Transcript 与 Outbox 不变量**：
  - JSONL 仍是会话消息真相源，`closure_pi_gateway_outbox` 是耐久投递暂存；每 `(projectPath, sessionId)` 进程内共享单 sink，无 LRU 淘汰；旧引用被 dispose 后不可继续写；append 写满并 fsync 后才成功。
  - 删除先耐久写 `.jsonl.deleted` marker 再 unlink；重启/drain 不复活，仅 `createSession` 显式新生命周期 reset 解除。尾坏字节先原样存 corrupt sidecar，再只修尾，中段坏行不抹。tool 配对按 `(sourceMessageId, toolCallId)` occurrence FIFO，跨消息重复 provider callId 合法；取消/unknown 占位只补协议配对，不授予效果重放。
  - outbox 同 id 同 payload 幂等，异 payload conflict；身份/sequence 不合停止本轮、不 ack 不跳过。可选 `index.db` 降级不能吞掉权威 transcript 写失败。退出先停新 admission、允许在途结算与有界 grace/flush，再关 stores/sinks；超时后未知事实保持未知，不伪造已完成。

## 4. Validation & Error Matrix

| 条件 | 当前行为 / 断言 |
|---|---|
| 纯只读工具调用（`effects` 全 `'read'`） | 100% 旁路网关写库，直接返 `ro-<uuid>` |
| `existingOnly` 缺库 | `missing-store`，不创建目录或 DB |
| native/权限/损坏或 pragma 不成立 | `unavailable`，requested durable I/O 不执行，无 JSON fallback |
| 探测较新 schema（`> 18`） | 拒降级，不写低版本 marker，不重建空库 |
| 非幂等外部/计费 `blocked-unknown` 锁 | 冷启严禁自动释放，保留 `blocked-unknown` + 记 `cold-start-external-blocked-unknown-retained` |
| unknown mutating effect 与新 footprint 相交 | 拒新派发，保留原 `unknown` / `claim` |
| transcript tombstone / disposed / outbox identity conflict | 明确失败/停止 drain，不复活历史，不提前 ack |

## 5. Tests Required

- shell `test/durableGatewayFacade.test.ts`、`test/durableBlockedUnknownRecovery.test.ts`、`test/durableGatewayInstall.test.ts`、`test/fixtures/durableGatewayWorkflowCrashChild.test.ts`：纯只读旁路、v18 `closure_pi_gateway_*` 收据去重、前置 `failed-no-effect` 锚定判定、冷启 `blocked-unknown` 本地释放 vs 外部计费保留、句柄驱逐重建。
- agent `test/sessionTranscriptSink.test.ts`、`test/sessionTranscriptOutbox.test.ts`、`test/sessionTranscriptPersistCompat.test.ts`：持久 tombstone、cold read、short write、尾/中段修复、合法重复 callId、append-before-ack 崩溃窗。

## 6. Wrong vs Correct

```ts
// Wrong: 为纯只读工具落盘网关事务，或新代码继续打开已退役的 runs.sqlite。
openManagedSqliteDatabase(path.join(projectDir, '.closure/runtime/runs.sqlite'));
// Correct: 统一走 pi-durable.sqlite (v18 closure_pi_gateway_*)，纯只读工具 100% 旁路。
ensureDurableProjectStore(projectDir);
```

错误：写消息后异步 fire-and-forget flush 并立刻 ack。正确：同一 project/session sink 完整 append+fsync，再 ack，重启重复按全载荷判定。
