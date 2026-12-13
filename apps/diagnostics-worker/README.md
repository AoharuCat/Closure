# Closure Diagnostics Receiver

独立的自托管诊断与最小基础统计接收端（Cloudflare Worker + D1，可选私有 Google Drive 存储用户显式批准的诊断附件）。

- **最小信任与零默认采集**：共享业务 Schema 与 UTF-8 Canonical JSON 序列化复用 `packages/shared-contracts/src/contracts/observability.ts`。服务端不自动采集错误原文、创作内容、本机路径、设备标识、环境变量或密钥；手动问题描述与用户主动勾选的附件在桌面端预览封存后才可上传。
- **开箱即用与生产准入保护**：配置示例（`wrangler.config.example.jsonc`）默认关闭接收（未完整配置时返回 `503 service_unconfigured`）。开源自建者无需配置 `INGEST_CLIENT_KEY` 即可直接对接桌面端 `CLOSURE_OBSERVABILITY_URL=https://your-diagnostics-worker.example.com`；面向公网的生产部署建议配置高熵 `INGEST_CLIENT_KEY` 开启官方客户端 `HMAC-SHA256` 准入校验，防止未授权请求消耗业务配额。

## HTTP 合同

所有应用请求使用 `Authorization: Bearer <43..128字符 base64url 高熵能力>`（生产客户端须使用至少 32 随机字节）。报告与日快照分别按用途加盐 SHA-256 后保存能力摘要；公开 UUID 不授予读取、更新、删除或管理员权限。正文 JSON 不接受 `Content-Encoding`；无跨域浏览器公共上传接口。

### 可选客户端准入签名（`INGEST_CLIENT_KEY`）

- 当服务端配置了非空 Secret `INGEST_CLIENT_KEY` 时，所有**新建/写入入口**（`POST /v1/reports`、`PUT /v1/basic/:dayId`、`POST /v2/reports/:reportId/attachment-bundles`）在扣减任何 D1 预算前强制校验：
  - `X-Closure-Client-Timestamp`：十进制秒级时间戳字符串，与服务端当前时间偏差超过 `±600` 秒（10 分钟防重放窗口）立即返回 `403 { error: "unauthorized_client" }`；
  - `X-Closure-Client-Signature`：64 位小写十六进制字符串，计算方式为 `HMAC-SHA256(INGEST_CLIENT_KEY, "${METHOD}\n${pathname}\n${timestamp}\n${bodySha256Hex}")`，经 `timingSafeEqualHex` 常量时间比对；缺失或不匹配一律返回 `403 { error: "unauthorized_client" }`，且零消耗全局业务预算。
- **`DELETE` 撤回免客户端签名**：`DELETE /v1/reports/:reportId`、`DELETE /v1/basic/:dayId` 与 `DELETE /v2/attachment-bundles/:bundleId` 始终仅凭单条随机 `Authorization: Bearer <capability>` 校验。即使服务端未来轮换 `INGEST_CLIENT_KEY`，旧版本客户端依然可以随时撤回和删除此前上传过的数据。
- 若自托管实例未设置 `INGEST_CLIENT_KEY`（为空或未定义），则自动跳过上述客户端 HMAC 校验。

### 应用接口

| 方法与路径 | 输入与结果 |
|---|---|
| `POST /v1/reports` | `sealedReportEnvelopeSchema`，≤64 KiB；`digest` 覆盖 Schema 解析后 `report` 的共享 Canonical UTF-8 字节。返回 `{ reportId, state: "available", receipt, digest, expiresAt }`（201）。 |
| `GET /v1/reports/:reportId` | 仅返回状态、`digest` 和到期时间，不回显报告正文。 |
| `DELETE /v1/reports/:reportId` | 原子删除正文、写入原能力绑定墓碑并级联撤回子附件。返回 `accessRevoked: true`；有待物理清理附件时 `state: "delete_pending"`，无附件或全部清理完成后 `state: "deleted"`。 |
| `PUT /v1/basic/:dayId` | 原始 `basicSnapshotSchema` 对象，≤4 KiB。服务端计算 Canonical `digest` 并按更高 `revision` 条件更新，返回 `{ dayId, storedRevision, revision, state, digest, stale }`。 |
| `GET / DELETE /v1/basic/:dayId` | 查询状态或原子删除并写入墓碑；删除返回 `{ dayId, state: "deleted" }`。 |
| `POST /v2/reports/:reportId/attachment-bundles` | `sealedAttachmentManifestSchema`，≤8 KiB；单包最多 5 项 / 25 MiB，单报告最多 5 个清单。有效期取父报告到期时间与接收后 7 日的较早值。 |
| `POST /v2/attachment-bundles/:bundleId/items/:attachmentId/upload-session` | 无正文；返回 `{ handle: attachmentId, offset, state, chunkBytes: 1048576 }`，不暴露上游存储会话 URI。 |
| `GET /v2/upload-sessions/:attachmentId` | 查询上游真实已接收 `offset`，返回 `{ handle, offset, state }`。 |
| `PUT /v2/upload-sessions/:attachmentId` | 二进制分片，`Content-Range: bytes start-end/total`，≤1 MiB（非末片须为 256 KiB 倍数），返回上游确认的 `offset`。 |
| `POST /v2/attachment-bundles/:bundleId/complete` | 逐文件核验尺寸、SHA-256 与格式边界，全部通过后标记 `available`（亦支持单项 `/items/:attachmentId/complete`）。 |
| `GET /v2/reports/:reportId/attachment-status` | 返回附件状态摘要（不含上游文件 ID、密钥或下载直链）。 |
| `DELETE /v2/attachment-bundles/:bundleId` | 立即撤回访问权限并转入后台清理；支持对未知 ID 预声明能力绑定墓碑以阻断在途上传。 |

### 管理接口

管理请求使用独立的 `ADMIN_SECRET` Bearer 认证，仅供受控运维端调用，严禁打包进桌面客户端。

| 管理路径 | 作用 |
|---|---|
| `GET /admin/reports?limit=20&before=<毫秒>` | 分页读取最近报告摘要（最多 50 项，按 `created_at` 降序）。 |
| `GET /admin/reports/:reportId` | 读取单条已校验 JSON 报告正文及 `digest`。 |
| `GET /admin/basic?day=YYYY-MM-DD` | 按版本与平台聚合当日快照计数（单位 `observed_instance_day`，标记 `untrusted: true`，非用户人数或留存指标）。 |
| `GET /admin/attachments/:attachmentId/content` | 仅在 `available` 且核验通过时以 `application/octet-stream`（`no-store`、`nosniff`、`sandbox`）受控下载。 |
| `GET /admin/health` | 查看云盘暂停状态与当前应用预算计数，不返回任何凭据。 |
| `POST /admin/cleanup` | 执行有界 D1 过期清理、僵尸预留回收及最多 10 项云盘物理删除。 |
| `POST /admin/drive/resume` | 维护者修复云盘 OAuth 授权后重新校验私有目录并解除 `drive_paused` 状态。 |

状态码约定：`400/413/415/422` 表示结构、字节上限、内容类型或格式校验失败；`401` 缺少能力令牌；`403` 客户端准入签名无效或能力不匹配；`409` 封存摘要冲突、租约忙或分片偏移冲突；`410` 已撤回或已过期；`429` 频率或预算超限；`503` 服务未配置、上游暂不可用或云盘待重新授权。

## 持久性、配额与附件核验

- **幂等与防复活**：同 ID 同摘要报告幂等，异摘要返回 `409`；删除操作在 D1 `batch` 事务中原子删除正文并写入至少保留 37 日的能力绑定墓碑，阻止迟到重试复活已删数据。报告正文最长保留 30 日，附件最长可访问 7 日。
- **分层预算与防刷保护**：单 IP 分钟/日限流、每日活动 IP 桶上限（`ip_buckets` ≤ 20000）与全局日请求配额在同一 D1 批次原子校验，单 IP 超限整体回滚而不消耗全局配额；合法 `DELETE` 享有独立日配额（20000/UTC 日），保证上传额度耗尽时用户仍可随时删除数据。月度报告、基础快照、存储预留（3 倍声明体积）及出站核验/管理流量均由 SQL 触发器与 `CHECK` 约束硬性封顶。
- **附件白名单与核验**：支持 PNG/JPEG 截图（≤2 MiB）、UTF-8 复现文本（≤1 MiB）、`safeLogPackageSchema` 安全结构化日志 JSON（≤5 MiB，单包 Canonical UTF-8 ≤64 KiB）、固定环境信息 JSON（≤256 KiB）及 Windows Minidump（≤20 MiB）。云盘仅使用最小 `drive.file` 权限写入专用私有目录，上传完成后经服务端拉取真实字节核对 SHA-256 与文件头边界才可变为 `available`；撤回后立即阻断访问，并在残余窗口结束后执行永久删除确认。

## 自托管部署指南

1. **准备配置**：复制 `wrangler.config.example.jsonc` 为本地忽略的 `wrangler.local.jsonc`，创建独立的 Cloudflare D1 数据库并填入 `database_id`，绑定自定义 HTTPS 域名（如 `https://your-diagnostics-worker.example.com`）。
2. **初始化数据库**：
   ```bash
   npx wrangler d1 migrations apply closure-diagnostics --remote --config apps/diagnostics-worker/wrangler.local.jsonc
   ```
3. **配置必要密钥**：生成互不相同、至少 32 随机字节的 `ADMIN_SECRET` 与 `RATE_SECRET`，建议生产环境同时生成 32 随机字节（64 位十六进制）的 `INGEST_CLIENT_KEY`：
   ```bash
   npx wrangler secret put ADMIN_SECRET --config apps/diagnostics-worker/wrangler.local.jsonc
   npx wrangler secret put RATE_SECRET --config apps/diagnostics-worker/wrangler.local.jsonc
   npx wrangler secret put INGEST_CLIENT_KEY --config apps/diagnostics-worker/wrangler.local.jsonc
   ```
   如需启用附件存储，使用维护者账号完成仅含 `https://www.googleapis.com/auth/drive.file` 范围的 OAuth 授权并创建专用私有目录，再通过 `wrangler secret put` 写入 `DRIVE_CLIENT_ID`、`DRIVE_CLIENT_SECRET`、`DRIVE_REFRESH_TOKEN`、`DRIVE_FOLDER_ID`。
4. **启用并部署**：确认定时清理触发器（`crons`）启用后，在 `wrangler.local.jsonc` 中将 `ENABLED`（及按需 `DRIVE_ENABLED`）设为 `"true"` 并执行 `npx wrangler deploy --config apps/diagnostics-worker/wrangler.local.jsonc`。
5. **对接桌面客户端**：
   - 自测或运行时注入：设置环境变量 `CLOSURE_OBSERVABILITY_URL=https://your-diagnostics-worker.example.com`（若服务端配置了 `INGEST_CLIENT_KEY`，同步设置 `CLOSURE_OBSERVABILITY_INGEST_KEY`）。
   - 构建期注入：打包桌面端时传入环境变量 `CLOSURE_OBSERVABILITY_BUILD_URL` 与 `CLOSURE_OBSERVABILITY_INGEST_KEY`。未注入任何配置时，开源构建默认静默不外发任何请求。

## 本地测试与类型检查

在 `apps/diagnostics-worker` 目录下执行：

```powershell
$vitestEntry = node -p "require.resolve('vitest/package.json').replace(/package.json$/, 'vitest.mjs')"
node $vitestEntry run --config vitest.config.ts
$tscEntry = node -p "require.resolve('@typescript/native/package.json').replace(/package.json$/, 'bin/tsc')"
node $tscEntry -p tsconfig.json --noEmit
```
