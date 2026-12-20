# 日志 — Pino、本地轮转与安全诊断投影

> 2026-11-13 本地日志与脱敏诊断实现约定；不代表真实云或 App 验收通过。

## 实例与本地存储

- shell `main/logger.ts` 懒加载单例 `getLogger()`；固定上下文用 `.child()`，不另建文件logger。agent `src/logger.ts` 保留独立Pino实例及字符串level，不跨包导入shell实例。
- 主进程默认写 `~/.closure/logs/`；命名空间LOG_DIR覆盖先转绝对路径。开发环境另有pretty控制台流；Vitest未显式重定向目录时仅stderr，不写真实用户目录。
- `main/logging/desktopLogSink.ts` 串行写入受管 `desktop-YYYY-MM-DD-<UUID>.log`，跨日/2MiB轮转，最多20个、20MiB、7天，待写缓冲最多2MiB。界限只针对该命名下的受管文件；历史日志不自动清理或打包上传。
- 初次固定配置目录的canonical目标，允许合法祖先别名，不跟随后续重定向或非普通/多硬链接子文件。准入、裁剪或写入失败不积累空轮转文件，不吞掉丢失；health保留固定失败事实。
- `getDesktopLogStatus`/`flushDesktopLogs`/`closeDesktopLogs` 提供安全状态；退出等待关闭。故障可形成本地 `log_write_failed`，不把原始文件错误路径写回诊断。

## 安全化与定位

- `logging/sanitize.ts` 是main/agent Pino写出边界，配置hooks和serializers以覆盖child bindings。只保留 `LOCAL_LOG_EVENT_NAMES` 登记的精确静态事件；新增事件先核实生产源码，不接受运行时插值或把用户内容登记为事件。
- 调用仍为对象在前、固定消息在后；异常用 `err`。敏感字段、自由错误正文、转录/作品正文、凭证、绝对路径不能因为套一层对象或string error而绕过。不要为保留日志改成拼接原始Error.message。
- 应用帧仅从logger自身模块位置或受信renderer文档根映射；不信任cwd、Node/Electron安装目录或磁盘根。保留受控相对代码身份和行列，无法证明归属就省略，不伪造位置。
- `installGlobalErrorHandlers` 记录 `uncaughtException`/`unhandledRejection`；`unhandledRejection` 必须先经 `normalizeUnhandledRejectionError` 规范化为 `Error` 并以 `{ err }` 键写出（严禁以会被 `contentKey` 抹除的 `{ reason }` 键写入），确保保留错误类型与 `<app>/...` 相对栈帧且不泄露自由正文；本地日志采集不等于获准上传。

## 异常单源分类、去双写与跨版本过期

- 远端线协议 `observationFailureKindSchema`（`'auth'|'quota'|'timeout'|'network'|'server'|'storage'|'bug'|'unknown'`）保持稳定不扩枚举；`observability/incidentSink.ts` 的 `classifyObservationFailureKind` / `classifyUnknownErrorFailureKind` 为单源纯分类器，统一服务 `observeProviderCall` 与 `runtime.ts` `onRejected`（禁止硬编码 `'unknown'`）：SQLite/磁盘错归 `'storage'`，admission/ACP/壳层内部错与编程错归 `'bug'`，auth/quota/timeout/network/server 精确映射；`errorMessage` 仅本地参与分类，绝不透传进持久事件或远端载荷。
- `usageIpc.ts` 失败去双写：仅当模型调用失败归属具体会话（携带 `sessionId`）且 `notifyProviderUsageOutcome` 确以 `tier === 'D'` 派发至活跃监听链路并存在存活主窗口（`hasLiveRendererWindow()`）由 `RuntimeIncidentCard` 内联承接时，`observeProviderCall` 传入 `handledInline: true` 仅保留 `basic` 的 `generate` 失败计数而不重复写铃铛；Tier-C（如未熔断的首次 5xx）、无活窗或无会话全局异常均降级写入铃铛，杜绝两头落空。
- 铃铛异常跨版本与 7 天自动过期：`ObservationRepository` 为每条异常记录写入当前 `buildId`；启动/清理（`prune` → `expireStaleIncidents`）与读取路径对无 `buildId`（旧库历史行）、`buildId !== currentBuildId` 或超过 7 天（`OBSERVABILITY_LIMITS.retentionMs`）的旧异常自动归档并标为已读，不再跨版本常亮未读红点。`clear-notifications` 支持 `{ scope: 'incidents', incidentId }` 单条消隐，`mark-read` 支持单条或全清未读。

## Renderer桥与最近上下文

- renderer经preload `writeLog` → `log:write` → `main/ipc/logIpc.ts`。handler校验当前主窗口、主frame及受信文档，固定level集合；不信任iframe/导航后的旧页面或任意meta。
- ErrorBoundary的固定登记事件可提取受信应用URL下的相对帧；查询、片段、函数名、原始stack不进入安全包。日志目录打开也经主窗口校验。
- `logging/recentRecords.ts` 消费已安全化Pino记录，仅投影时间、来源、level、登记事件及固定异常类型/应用帧；最多64条、合计40帧、32KiB内存。`readRecentSafeLogRecords()` 不读取日志目录、返回独立副本。

## 诊断上传边界

- 共享 `contracts/observability.ts` 是 `SafeLogRecord`/`SafeLogPackage` 唯一schema；安全包含版本、生成时间、records及固定incident events，总64KiB。Worker复用同一schema，不接受原始message/meta或第二套宽松结构。
- runtime将最近安全上下文交ObservationService。`includeSafeEvents` 包括安全事件与记录；报告可选logs，安全日志附件仍须单独选择。基础统计不增加日志字段。
- 预览时固定准确canonical字节/hash；批准后的重试/重启不重新读取日志或追加新事件。持续诊断默认关，单次许可独立，生成日志包不授予上传权。
- 手填说明及用户选中文件可能含秘密，按其明确批准内容分享，不承诺过滤器能移除全部敏感信息。不默认上传原始日志目录，也不宣称自动崩溃dump采集或符号化已完成。
