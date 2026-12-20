# 研究网络层

> 研究工具（wiki/search/fetch/render/parse/analyze）的一切外呼走同一套网络层（`main/research/`）。改这里先读本文件。

## 契约

- `netFetch(url, init?, opts?)`（research/netFetch.ts）— **唯一研究出网口**，默认消费者仍用 `getResearchSession().fetch()`。浏览桥 `singleHop:true` 使用显式绑定同一 research Session 的公开 `net.request`：manual 首跳返回真实状态／Location／多条 Set-Cookie 后 abort，绝不自动 follow；下一跳由调用者重新 guard。Electron44.9.0 的 Session.fetch manual 会抛 Redirect was cancelled，不能拿 fetch double 的3xx当原生运输资格。credentials omit不放宽；原始首跳头按内部 token→原生 requestId 匹配，token在发往服务器前移除、完成／取消清映射，不能按URL给并发请求配头。研究 Session仍为 fromPartition research 的惰性单例。
- `assertPublicHttpUrl(url, allowlist?, resolveHost?, signal?)`（research/netGuard.ts）— 纯协议入口守卫（2026-11-29 架构决策确认：仅校验合法 URL 与 `http:`/`https:` 协议，拦截 `file:`/`javascript:`/`data:`/`ftp:` 等，彻底移除私网 IP/回环/Fake-IP/本地后缀/OS DNS 解析拦截及 `publicDnsVerification.ts`，签名保持向后兼容）。
- `readBodyWithCap(response, maxBytes, url?, signal?)` / `readTextWithCap` — 流式 body 上限。
- **分区纪律（隐私边界）**：研究流量**永不走 `defaultSession`**（net.fetch 全局/默认 session 都不行）——代理档位只作用 research session（applyResearchProxy），沙箱渲染窗 `webPreferences.partition:'research'` 共享同 session。
- **协议与重定向防线（2026-11-29 更新）**：① 入口 `assertPublicHttpUrl`（纯 `http:`/`https:` 协议白名单，禁 `file:`/`javascript:`/`data:`/`ftp:`）② 受控重定向（`netFetch` 走 `redirect:'manual'` ≤5 跳每跳过守卫；`renderCapture.ts:captureRenderedPage()` 注册 `will-redirect` 同步经 `evaluateResearchUrlSync` 校验协议并手控有界重定向循环〔`RENDER_MAX_REDIRECTS = 5`〕，阻断非 `http:`/`https:` 协议与重定向死循环）③ session 级 `webRequest.onBeforeRequest` 经 `evaluateResearchUrlSync` **同步覆盖 `mainFrame` 与子资源**（`mainFrame` 仅放行 `about:blank`/`http:`/`https:`，子资源另许 `data:`/`blob:`，拦截 `file:`/`javascript:`/`ftp:` 等危险协议；不再做私网/回环/本地后缀拦截）。
- **代理 DNS 策略（2026-11-29 更新）**：原 `publicDnsVerification.ts` 与 Cloudflare DoH 条件重验已随全仓私网/DNS SSRF 拦截一并移除，避免代理/TUN Fake-IP/Steam++ 环境误杀。
- **body 上限矩阵**：web_fetch / 引擎 HTML 2MB / analyze_image 10MB（URL 流式 + 本地 stat 预检）/ docParser 响应 8MB / PDF 源文件 100MB；Content-Length 预检 + 流式计数超限 cancel。
- **在线材料拉取（存储面）勿走工具入口的 LLM cap**：默认长页存储抽取用 `readSearchBoostPage(..., {windowChars: Infinity})` 的完整净化正文（不传 focus）；`htmlToMarkdown` 仅保留在旧注入测试缝和其他既有消费者（两级上限：原始 body 2MB 硬失败 `oversize` + 抽取正文契约常量帽截断 `truncated`）——web_fetch 工具入口的 16-32K 输出 cap 是 LLM 预算非存储预算。
- **站点皮肤预解包纪律**：站点皮肤（萌娘 MoeSkin）把正文包进 `<template id="...BODYCONTENT">`，而 turndown `TURNDOWN_REMOVED_TAGS` 含 `'template'` 连子树移除（抽取近空但子树内正文完整）——预解包由共享 `searchBoostPagePreprocess` 实现（marker 锚定 + 深度配平 + 注释区间跳过 + 标签名边界/大小写），供默认网页读取与完整材料共同消费；onlineMaterial 保留兼容 re-export。**勿改全局 TURNDOWN_REMOVED_TAGS**。
- 错误：入口守卫拒绝产生 `SsrfBlockedError`，传输包装必须保留 cause；页面服务须沿 cause 链识别为 terminal `blocked`。超限 → `ResearchNetworkError{reason:'body-too-large'}`；超时/abort → `reason:'timeout'|'abort'`。`netFetch` 返回 headers 后不能作为完整 body 期限保证；搜索/页面的 body-aware 适配层负责全程期限与取消。非 2xx 默认不 throw（`expectOk` opt-in——引擎判定归 adapter），handler 转友好结果。

## SearchBoost 搜索边界

- 缺省 `engineOrder`（`DEFAULT_SEARCH_ENGINE_ORDER = ['searxng-builtin', 'bing', 'baidu', 'ddg']`）表示自动免费多源融合：内置托管元搜索引擎（`searxng-builtin`）+ 免费引擎池（bing / ddg / yahoo / exa-free / anonymous anysearch）+ Baidu。已移除外部手动 SearXNG 配置（`searxngUrls` / `searxngLocalhostProbe` / `probeSearxngLocalhost`），读旧 `search-config.yaml` 时宽容忽略旧字段并把 `searxng-local` 自动迁移为 `searxng-builtin`。显式 `engineOrder` 保持旧的按序首个成功语义；不要在读取或无关设置保存时把缺省值写成显式列表。
- 自动/free 路径始终不带付费凭据。API/hybrid 只使用 `enabledApiEngines` 明确启用且有凭据的引擎（含 Bocha）；存密钥本身不是启用。手动顺序显式选择 API 引擎时仍需对应凭据。AnySearch 在 free 池保持匿名，即使已存并启用其密钥。
- `searchBoostTransport` 是叠在 `netFetch` 上的有界适配层，不是新的出网口：物理并发 3、一次运行最多 24 次 HTTP 尝试（含 MCP 握手、变体和重定向）、融合组 30 秒 / 带旧优先链外限 45 秒、每次请求 15 秒覆盖排队后的 headers 与完整 body、响应体 2 MiB。排队随聚合取消；超限和未尝试来源不可记成成功空结果。
- 先在同一请求期限内有界读完响应体，再提供可重复的 `text/json` 视图。取消或超时须取消孤立正文流；重定向仍逐跳受守卫约束。Authorization、API key、MCP session token 或含秘密的 POST body 均禁止跨 origin 转发，包含保留 body 的 307/308。
- 融合和旧顺序路径均须隔离调用者取消、缓存与共享进行中的请求。缓存身份包括查询变体、过滤/排序/池、limit、SearXNG 配置及实际参与的引擎凭据代次；代次使用完整摘要，不能包含明文秘密，也不能因未参与的密钥变化而旋转免费搜索身份。
- 引用保留来源 URL，规范化 URL 只作去重身份。保留 `site:` / `-site:` / `OR` 意图；多个包含域名不等同于每个提供方均支持原生 OR。免费、API、局部成功、取消及无可用启用引擎的输出应反映真实执行情况。
- 聚合配置 IPC：API 密钥遵循 `null` 删除、空串/省略保留、非空替换；读取仅回传空串与 `*Set`。`engineOrder` 和 `enabledApiEngines` 数组省略表示删除覆盖值，不能套用密钥的保留语义。恢复默认清空两个覆盖列表并保留密钥。
- `enabledApiEngines` 是保留未知非空标识的兼容列表，IPC 不修剪标识或拒绝重复；消费层按精确已知标识匹配并用 Set 去重。尤其不能把旧配置中原本惰性的 `" brave "` 在无关保存时规范化成付费启用的 `"brave"`。
- 该名单读写均须保留字符串原值：启用名单的索引读取使用 verbatim 策略，写入复用 `flatQuoted`，避免 `"true"` / `"123"` / `"null"` 被扁平 YAML 当成其他标量类型。不要改变旧 `engineOrder` 的修剪规则。
- 真网探针应使用独立 profile、无用户凭据及通用查询，区分 provider/transport、renderer preview 与完整应用验收；仍严守纯协议防线（仅 `http:`/`https:`）与凭据隔离。

## handler 模式

研究 handler = 「入口守卫 → netFetch（受控重定向）→ 有上限读 → content-type 分派 → friendly output（never-throws）」五段式；工厂注入 deps（fetcher/gate/fs/now）保测试封闭零真网。原始研究内容是攻击面（LLM 访问不可信网络内容），统一模式让安全审计有单点（本文件）。

```ts
// ❌ await net.fetch(url); await res.text();   — defaultSession + follow 重定向 + 无上限
// ✅ 页面/材料默认路径复用真实有界服务，底层仍是 netFetch：
// const saved = readSearchConfig();
// const page = await readSearchBoostPage(url, {
//   signal, jinaFallbackEnabled: saved.jinaFallbackEnabled,
//   windowChars: Infinity, // 仅材料存储；工具消费自己的有界窗口
// });
```

- Bad 形态：`net.fetch` 直调 / 在 defaultSession 开窗口 / `res.text()` 无上限 / `redirect:'follow'` 绕过协议校验与跨源凭据剥离。
- 测试：纯协议表驱动（拦截 `file:`/`javascript:`/`data:`/`ftp:` 与非法 URL，放行 `http:`/`https:` 含代理/回环/Fake-IP 零误报）+ 逐跳守卫（非 http/https 重定向与超跳拦截）+ body cap（Content-Length 与流式超限）+ 沙箱协议拦截（`evaluateResearchUrlSync` 统一覆盖 `mainFrame` 与非 `mainFrame` Fail-Closed）。

Related：[ipc-handlers](ipc-handlers.md)（toolExecution 统一通道）；agent 侧工具契约见 [../agent/agent-tools](../agent/agent-tools.md)。


## 场景：共享正文读取与素材来源（fetch 已验证契约）

### 1. Scope / Trigger

默认 `web_fetch` 与在线材料共享 `searchBoostPageService`；涉及流式 body、可取消网络、缓存隐私和跨层来源。新提供方或兼容路径接入这些边界时必须保留以下约束。原始上游文件仅作固定来源，不能引入第二出网栈。

### 2. Signatures

```ts
readSearchBoostPage(
  rawUrl: string,
  args: ReadSearchBoostPageArgs & { allowlist?: readonly string[] },
  deps?: SearchBoostPageServiceDeps,
): Promise<SearchBoostPageReadResult>
// args: focus?, offset?, windowChars?, jinaFallbackEnabled?, signal?
// netFetch opts.strictRedirect?: boolean
// SearchBoostHttpInit.credentials?: RequestCredentials
// SearchBoostHttpOpts: strictRedirect?, maxBytes?（不得超过 host cap）
```

`SearchBoostResponse.bytes()` / `guardedHops()` 是可选的有界读取视图；页面默认适配器要求真实字节视图，不能把二进制先 `text()` 再编码回 bytes。没有新增环境变量、全局代理配置或数据库 schema。

### 3. Contracts

- 原站阶段 20 秒（包含最多一次同 Session 已知瞬态兼容重试），整次读取 40 秒；真实计时器/abort race 覆盖排队、guard/context 等待、headers、完整 body 和 reader。2 MiB 原始字节上限。仅计算 deadline/remaining 不构成执行期限。
- 页面默认启用 `strictRedirect:true`：任意跳的 opaque/status0 均拒绝，不能退回自动 follow；其他既有调用者的旧回退行为不因此改写。终址是传输自己记录的最后已守卫 URL，不能信任 `Response.url`。
- `search.jinaFallbackEnabled` 缺省 false，由已保存配置授权；资格检查失败时不调用 reader。reader 使用 `credentials:'omit'`，该选项须逐跳抵达实际 Session.fetch，不附原站 Cookie、认证头或本应用配置的 API key。
- 全文缓存 FIFO（非 LRU），100 项/32 MiB/24h；别名共享计数，rawBody 计入字节预算。身份包含实际 Session 对象的不透明标识、当前 resolveProxy/PAC 路线摘要、reader 策略及所用 reader 路线摘要；不得仅放固定 partition 名或 URL，不记录秘密原值。
- 实际请求逐跳 guard；命中时重验请求与记录终址的 guard，并检查全部已记录跳的 cookie；写入前检查全部实际守卫跳的 cookie。请求/终址为私网或显式 allowlist 目标、疑似凭据查询参数、任一相关跳 cookie、Set-Cookie/private/no-store、未键入的 Vary 都不得共享缓存；只有已支持的 Accept-Encoding Vary 可保留。原站会话/路线未知时不读写共享缓存且不使用 Jina；reader 路线未知时其结果不得缓存。
- 结果分别保留 `requestedUrl`、本地守卫确认的 `finalUrl`、实际联系的 `readerEndpoint` 和不受信任的 `readerReportedSourceUrl`。reader 声称的 URL 不能成为可信终址/别名，其链接基址资格检查也不继承配置私网 allowlist。缓存复用保留原始 `fetchedAt`。
- 工具使用有界 focus/window，并暴露 miss、节选与续读状态。材料传 `windowChars:Infinity` 且不传 focus，随后按存储字符预算截断；保留原始字符数/实际 retainedChars。relay 记录经有界转义置于源正文之前，初次登记也附 retrievalNotes；解析器会重算 via/quality，不能把它们当唯一持久来源。canonical provenance.url 始终为已验证原站，不能换成 reader。

### 4. Validation & Error Matrix

| 条件 | 必需行为 |
|---|---|
| 调用前/命中验证中/reader 中取消，或整次期限耗尽 | typed abort/timeout，清理 timer/listener，不启动晚到 fetch、不写晚到缓存 |
| SsrfBlockedError 经 netFetch 包装进 cause | 页面 typed `blocked` 且 terminal，无重试/reader |
| TLS/证书策略 cause 或严格重定向协议拒绝 | terminal，无兼容重试/reader；协议拒绝可以是 terminal `http` |
| 已知瞬态网络失败且仍在原站阶段 | 仅一次同 Session 重试；重试失败仍重新分类 |
| 未识别错误形态 | 不假定可重试或可 relay，友好失败 |
| 下载超 2 MiB | typed oversize，取消流，不经 reader 绕过上限 |
| Jina 禁用/目标不合资格 | 零 reader 调用；有原站内容则保留真实限制 |
| 有效公开匿名上下文未变 | 可命中缓存，仍执行必要 guard/cookie 检查 |

`classifyNetworkFailure` 的内部分类 `ssrf` 不是新增的公开页面错误 kind；公开拒绝仍是 `blocked`。`http` 的 terminal 协议拒绝与一般原站非2xx必须按 terminal 属性和实际资格分开处理。

### 5. Good / Base / Bad Cases

- Good：相同 Session、相同实际代理路线和公开无 cookie 页第二次命中；换成另一个 Session 即使路线字符串相同也 miss，切回原 Session 可命中其原记录。
- Base：旧配置未指定 Jina 时仅原站；长页材料保留工具 16–32K 窗口以后的正文，存储截断按扣除来源注记后的真实预算解释。
- Bad：headers 成功后 body 永不结束；cookie 只检查起点而忽略中间跳；cache 先于 guard 返回；reader 的声明私网 URL 继承配置 allowlist；用 `network` 大桶把 TLS/未知失败发送到第三方。

### 6. Tests Required

- `searchBoostPageHttp.test.ts` 必须覆盖真实 netFetch + 有界 transport + page service 的默认组合（mock Electron Session.fetch，固定 DNS，不由 httpGet mock 自己实现期限）：headers 已到/body 停滞、20/40秒、晚到 guard 不再 fetch、取消与流清理、所有跳 strict opaque、嵌套 SSRF/TLS cause、实际 credentials omit。
- 上述默认组合与 `searchBoostPageService.test.ts` 合计覆盖目标/reader 代理变化与实际 Session 变化、cookie 中间跳与命中重验、reader 响应 private/no-store/Vary、unknown 上下文、可用公开缓存、focus/window/cache metadata 与别名预算。
- 材料消费者测试须证明正文全量、近空判断在来源注记之前、记录转义/URL限长/原始时间/真实缓存复用、准确存储截断。登记/重登记往返在匹配的 Electron SQLite ABI 下执行；plain Node 的 ABI skip 不是通过，Electron-as-Node 的 SQLite 测试也不是完整 App/live 网络验收。

### 7. Wrong vs Correct

```ts
// Wrong: netFetch 返回 headers 后的 res.text() 仍可能永久等待。
const res = await netFetch(url);
const text = await res.text();

// Correct: 复用 body-aware 默认服务；不要让 fixture 替产品承担期限。
const page = await readSearchBoostPage(url, {
  signal,
  jinaFallbackEnabled: savedSearch.jinaFallbackEnabled === true,
  windowChars: Infinity, // 完整材料；工具使用自己的有界窗口
});
```

这些是已验证的默认边界契约，不是所有实际站点/代理、Jina 可达性或账户覆盖的完成声明。来源参考当前 fetch delivery 与对应测试；后续实现不能用研究探针或只验证包装函数的 mock 代替默认组合证据。

## 场景：X 来源、认证与混合检索

### 1. Scope / Trigger

`web_search` 的 X 或 Web+X 来源、`web_fetch` 的 X 单帖/讨论读取，以及在线 X 材料共同消费同一 X runner。新增模式、提供方、过滤器或材料注记时保持以下边界。上游原件只作固定参考，host 适配不能带入 home/env/cookie 搜索或第二套出网栈。

### 2. Signatures

```ts
runXSearch(req: XSearchRequest, deps?: XSearchDeps): Promise<XSearchOutcome>
// req.type: keyword | semantic | user | thread
// deps.bounds?: SearchBoostRunBounds — 混合搜索必须共享同一个操作预算
validateGrokSessionJson(raw: string): GrokImportResult
persistRefreshedGrokSession(/* prior, refreshed, readCurrent, writeCurrent */)
// web_search: source?: web | x | web+x; xMode?: keyword | semantic | user
// username?, fromDate?, toDate?, allowedXHandles?, excludedXHandles?
// web_fetch: xThread?: boolean; 保留既有 url/maxChars/focus/offset
```

设置为 `xAuthMode`、`xModel`、`grokClientVersion`、`xaiApiKey`、`grokSessionJson`。新 view 字段对旧 producers 保持可选；实际 IPC 必须显式给空串密钥与 `*Set` 标志。普通 model/version 省略保留、空白清除、非空修剪替换；secret 省略/空串保留、null 清除、非空验证并加密替换。普通字符串用 flatQuoted 持久化，不能把数字形状或 true 当 YAML 标量。

X-only 与混合输出可附 `officialAttempts`（每次实际 hosted route/credential/model、已知 HTTP 状态及安全的 provider usage/generation state）和 `discovery`（success/partial/failed/budget/cancelled、实际失败/警告/未尝试来源）。顶层 usage 是最近一次已报告的 hosted attempt，不虚构汇总；先前 attempt 仍保留，未知仍未知。旧 `webSearch: Promise<Hit[]>` 注入兼容，结构化发现结果才携带完整执行状态。

### 3. Contracts

- 缺省 anonymous；存入 key/session 不构成收费授权。只有显式 xai/grok 且配置完整才调用所选认证路线。模型与 Grok client version 必须显式配置，不能猜测或读取机器状态；认证失败可返回标注原因的匿名部分结果，不能切换另一收费提供方。
- xAI 固定 `https://api.x.ai`，Grok 固定 `https://cli-chat-proxy.grok.com`；刷新固定 `https://auth.x.ai/oauth2/token`。导入结构/issuer/endpoint 必须先验证，再用 strict safeStorage 加密；加密不可用或 Linux 选择 `basic_text` 则拒绝写入，没有明文退路。单对象 `key` 或唯一会话映射可接受，多候选拒绝；映射中的 clientId 不能丢失，与显式字段冲突时拒绝。JWT exp 只是保守过期元数据，不是签名验证。
- 刷新 single-flight 隔离调用者取消；重试至多一次。轮换后的完整会话必须通过与导入相同的字段/总长度/issuer/过期元数据验证，才能报告成功并持久化。持久化对完整会话代次做比较，清除/替换后不能被旧刷新复活，写入时保留其他同期设置。先前、当前、轮换后的秘密即使被提供方回显也不能进入返回内容、日志或明文 cache key。
- official 与 anonymous 并行后融合。提供方实际 citations/url_citation 能证明被引用 URL，不能自动证明模型 JSON 中的作者、日期、指标；平台/oEmbed 可验证相应字段，现代 Snowflake 可推导时间。用户模式可由实际引用的精确 profile URL 验证资料页身份，不要求 guest 同时成功，也不把这种身份提升为帖子作者/指标信任；数字 user ID 不用于猜测 handle。同一资料的索引副本不能降级真实引用已建立的 profile 身份；各信任维度分别合并，正文来源标志必须对应实际保留内容。平台 bio（包括空值）优先于模型摘要。未知指标保持缺失，平台提供的有效数字字符串可规范化。作者/时间严格过滤不能靠索引 URL 中的 handle 猜测；`fromDate` 为 UTC 包含起点，`toDate` 为排除终点。域名包含/排除过滤同时作用于 X-only 与混合结果。
- 一次操作最多45秒、物理并发3、24次真实 HTTP、每响应2MiB；认证/刷新/guest/bundle/oEmbed/Web发现/重试/重定向均共享预算及 headers/body 取消期限。认证错误状态须能在取消未读错误 body 后分类，不能因401错误正文停滞而丢失刷新资格；成功正文仍受完整上限。不能调用多个各自有预算的 runner 再声称聚合有界。输入/网络有界，已验证约束先于最终保留候选帽，最终结果最多10、保留候选最多30、handle 列表最多20且包含/排除互斥；这些不是扫描帖数或费用上限。
- 缓存身份覆盖模式、查询、过滤、limit、route/model/version、完整凭据代次摘要。调用前 abort 优先于命中；共享等待者取消隔离，全部取消移除 flight，迟到/旧刷新代次/不完整官方结果不缓存，返回深拷贝。混合操作不能从独立 flight/cache 借用不属于自身的预算。
- 匿名语义搜索如实降级为索引候选；匿名 thread 只有单帖，official 也不保证完整讨论。嵌套发现须保留真实 engineRanks/provenance、已知 published 日期及失败/未尝试/预算信息；成功空结果、部分成功和全部失败分开呈现，contributionWeights 只列真正贡献保留结果的来源。输出保留 route、实际取得时间、coverage、partial、warning；即使 hosted 输出失败也保留可用的安全 usage/status 和真实调用归属，不完整生成不得成为可缓存成功。hosted 生成内容明确是摘要。材料保留真实帖 URL，完整正文不经工具 focus/window 缩窄；oEmbed 只提取帖子段落，不把作者/日期装饰当正文。来源说明有界转义并置于正文前。近空判断只计实际帖子正文，作者/来源注记不得补足正文。作者、标题及 URL 注记有界，注记、正文与截断说明合计不超过存储字符帽，retainedChars 记录实际保留量。

### 4. Validation & Error Matrix

| 条件 | 必需行为 |
|---|---|
| 未选认证模式、缺 key/model/version 或不可用会话 | 不进行该认证调用，说明实际匿名/不可用路线 |
| 恶意 issuer/refresh endpoint、多候选、超限 JSON、无加密能力 | 私密失败，无秘密回显、无持久化明文 |
| 刷新期间用户清除/替换 | CAS 拒绝旧写入，不复活旧凭据 |
| 取消/排队/headers 或 body 停滞/超额 | 期限内终止，不启动晚到请求、不写晚到缓存 |
| 模型伪造作者/时间/计数，或严格过滤字段不可验证 | 不提升为可信元数据；过滤时省略并解释 |
| X-only/混合结果不满足 include/excludeDomains | 两条路线都排除，不能由 source 切换绕过 |
| 负数、NaN、Infinity 用量或缺失指标 | 无效值丢弃，未知不补零、不冒称费用帽 |
| 素材正文近空但 author 很长，或来源 URL 含控制字符 | 拒绝近空正文；元数据有界转义，不能制造可用正文或突破存储帽 |

### 5. Good / Base / Bad Cases

- Good：用户明确选 Grok，提供有效会话、模型和版本；一次受控刷新后保留真实引用及部分覆盖，用户同时删除会话则旧刷新不回写。
- Base：旧配置/旧 view 不含 X 新字段，仍走 anonymous；语义索引及单帖限制可见，材料全文与工具窗口分开消费。
- Bad：保存 key 就启用收费；信任模型 JSON 的作者；为 Web 与 X 各开24次调用；只给 Web 结果做域名过滤；用长作者填充近空材料；来源和截断说明叠加超过存储上限。

### 6. Tests Required

`searchBoostX.test.ts` 覆盖四模式、实际 netFetch/transport/guard 默认组合、固定 DNS 与 mock Electron Session、认证/导入/刷新/CAS/脱敏、可信元数据/UTC/域名过滤、共享预算/流/取消/flight/cache。`researchConfigIpc.test.ts` 覆盖真实加密保存/脱敏与两种三态及旧调用兼容；现有 agent builtin 测试证明 schema 加性且工具 ID 不变。`onlineMaterial.test.ts` 与 handler 回归证明全文、来源/元数据有界、近空判断和包含截断说明的存储总帽。离线组合、真实 Electron SQLite、完整 App 和账户 live 是不同证据，不相互代替。

审查回归还须覆盖 guest 失败时真实引用的资料身份、无效 guest 对象、空平台 bio 覆盖模型摘要、仅含装饰的 oEmbed、轮换会话过长与映射 clientId、Linux basic_text、真实传输401未读错误流取消、嵌套引擎全失败/预算耗尽与失败生成用量。不能仅用直接调用的小 helper 代替对应默认接线证据。

### 7. Wrong vs Correct

```ts
// Wrong: 两次独立 runner 为同一混合操作各开预算。
// await Promise.all([runWebWithOwnBudget(), runXSearch(req)]);

// Correct: host 创建一次 bounds，让所有嵌套网络调用共同消费。
// const bounds = createSearchBoostRunBounds(/* shared signal/deadline/config */);
// await Promise.all([runWebUsing(bounds), runXSearch(req, { bounds })]);
```

本节记录工程契约与离线检查边界；实际账户 entitlement、刷新可达性、站点覆盖、代理和完整 App 仍按最终交付待验项执行。

## 场景：Reddit 实验归档、线程与混合证据

### 1. Scope / Trigger

Reddit 搜索、帖子/评论读取和在线材料复用同一归档实现。`search.redditArchiveEnabled` 缺省 false；明确启用前没有 Arctic Shift 调用。设置须说明查询/帖子及评论标识会发往第三方，归档不等于实时 Reddit。实验开关不是服务/数据许可确认；生产启用和分发仍须单独确认。

### 2. Signatures

```ts
runRedditSearch(req: RedditSearchRequest, deps?: RedditSearchDeps): Promise<RedditSearchOutcome>
runRedditRead(url: string, deps?: RedditReadDeps): Promise<RedditReadOutcome | { error: string }>
refreshRedditReadEvidence(outcome: RedditReadOutcome, config: SearchConfig): RedditReadOutcome
// web_search source?: web | x | web+x | reddit | web+reddit
// subreddits?: string[]（最多5个），沿用 fromDate/toDate、limit
// web_fetch redditComments?: number（整数1–200，默认50）
```

旧 view producers 可省略新布尔字段；实际 IPC 返回显式布尔。省略保存保留旧值，显式 false 关闭，真实写入失败不能报成功。旧工具 ID、Web/X 参数和默认路线不变。

### 3. Contracts

- 只接受规范 Reddit host、无 userinfo/异常端口的真实帖子/评论 permalink，分别验证 subreddit/post/comment 标识；provider permalink 不匹配时使用已验证身份构造 canonical URL。折叠节点的 typed parent/link 必须属于本帖；缺失 link 不是外帖 parent 的许可。
- 固定匿名 HTTPS Arctic Shift 端点经实际 research Session、`netFetch`、SSRF 与 body-aware transport；不跟随归档端点重定向，不读取机器凭据。一次操作30秒/最多10次真实 HTTP，发现与混合分支共享现有 bounds；外层仍保留45秒/3并发/24次/每响应2MiB上限。进程共享队列持有一次有界响应至完成，再等1秒才接纳下一个请求，不能让异步 DNS 后的实际启动挤在一起。403/429 停止，合法 reset 可延后队列；只有 Date 可表示的有限未来值可写全局时间。netFetch 在取消后晚到的 Response 正文须非阻塞清理，reader pump 自身受操作 abort 控制。
- 搜索默认最近30天，UTC 包含起点/排除终点，默认总2页、最多总6页、每页100条、最多10个保留结果。未给 scope 时只用有界匿名 Web 发现至多5个有效 subreddit。只有明确不支持关键词组合的422才允许一次 listing 回退；游标停滞、同秒边界、部分结果、未尝试范围和空样本均如实说明。
- Listing 每个 envelope/数组元素只访问一次；5000 visits/64 reply levels 上限必须显式报告截断原因。最多6000个规范化输入用于线性记忆化父图处理，再取最多200条可见评论；拒绝的环不占有效输出/展开容量，精确 ID 查询可替换同 ID 的坏环记录。最多4次展开请求。保留真实 parent、缺失父节点、重复/畸形/环、丢弃输入和未知折叠数量；恰好等于样本上限本身不证明截断。完整性仍为 partial/unknown。
- 正文删除与作者删除分开。每个正常/cache/partial/error/deadline 返回以及 fetch/material 发布边界均重验当前开关与删除知识，不能把先前取得的正文在撤回后返回。普通 comment HTML 同时检查包含它的帖子；独立有效归档评论仍按自己的实体状态呈现。2048个删除/受影响线程条目不淘汰；容量饱和后进程内保守 unavailable，覆盖已有普通搜索/页面/材料缓存和在途响应。未知状态不能虚构为已删除。保留实际 stopReason/timedOut/unavailableReason，不把终态重写成成功。
- 搜索与读取各16项/10分钟缓存；单项 `JSON.stringify(...).length < 524288`，单位是序列化 UTF-16 code units，不能称字节上限。键含实际 Session/代理路线身份和查询、scope、window、模式、limit。未知上下文、Cookie/Set-Cookie/private/no-store/Vary、abort、失败/不完整结果不共享；操作携带共同 bounds 时不借独立 flight/cache 的预算。命中也重新验证开关/删除，返回副本，不重新生成原 fetchedAt。
- 混合 Web/归档候选先复用现有融合评分和多样选择，再截到 limit；archive 中性 prior1.0 不是来源配额。贡献来源、engineRanks/provenance 和 reddit.items 必须对应实际保留行。显式 source=reddit 且归档关闭时，只留 permalink 验证匹配 scope、已知且无冲突 index 日期匹配显式 UTC 窗口的 Web 证据；unknown/outside/conflicting 均省略并解释。普通 Web 和 Web+Reddit 的一般 Web 分支不受这套 archive-only 过滤误伤。
- published/archiveRetrieved/archiveUpdated/fetched 分别记录，36小时重检不能描述成摄入延迟。未知指标保持缺失。工具窗口/focus 与材料全文分开；材料含真实 canonical URL、有界转义的归档/缺失/来源说明，并与正文/截断说明共用实际存储字符帽。

### 4. Validation & Error Matrix

| 条件 | 必需行为 |
|---|---|
| 缺省/明确关闭、无效参数、无法确定 scope | 零归档调用或明确 unavailable；不伪称全 Reddit 无讨论 |
| 403/429、合法 reset、无效超大 reset | 停止并保留真实状态；仅合法 reset 影响后续队列，不永久毒化进程 |
| DNS/headers/body 停滞、取消或期限耗尽 | 整次有界退出，无晚到请求/缓存写入，清理晚到 body 不阻塞 |
| 部分正文已取得后关闭开关或新获删除 | 所有终态/缓存/消费者同步发布闸重新过滤，终止原因仍真实 |
| 删除账容量饱和 | 旧缓存/在途 Reddit 证据保守不可用，不能将未知内容标成删除 |
| 深树、宽数组、长父链、坏环及 more | 线性有界处理、真实截断诊断；坏记录不阻止合法兄弟/ID 展开 |
| archive-off 显式 scope/date 无可验证 index 字段 | 不返回不合约行，保留实际部分/不可用解释，不启归档 |

### 5. Good / Base / Bad Cases

- Good：归档和 Web 均有候选时先融合，保留的来源详情能追溯真实行；用户关闭开关后在途正文与缓存都不再发布。
- Base：旧配置没有开关时普通 Web 可用且没有 Arctic Shift 请求；正好50条有效评论只称有限样本，不单凭数量标记 truncated。
- Bad：每个 scope 独开分页预算；嵌套 Listing 重复遍历；反复遍历祖先造成立方工作；淘汰 tombstone 后旧正文复活；将 headers 返回视作完整期限；把 UTF-16 长度称字节；归档先 slice 填满后完全丢掉 Web。

### 6. Tests Required

`searchBoostReddit.test.ts` 须覆盖实际 netFetch/transport/guard + mock Electron Session 的默认接线、全局物理启动间隔、合法/畸形 reset、有限分页/展开/树/父图、scope/UTC/permalink、cache 身份与删除/撤回的正常及 deadline/error 在途发布。消费者回归须覆盖混合真实贡献、普通页面 requested/final URL、材料完整正文/字符帽、包含帖删除与容量饱和。`researchConfigIpc.test.ts` 证明真实布尔默认/保留/关闭/写失败，agent builtin 测试证明工具 schema 加性。UI 的 mock 保存测试不能替代真实 IPC/off 网络证据。离线组合、完整 App、匿名 API 探针和服务/数据许可必须分别记录。

### 7. Wrong vs Correct

```ts
// Wrong: 仅正常路径过滤；catch 返回早先持有的正文。
// catch { return out; }

// Correct: 每个终态与消费者发布前重验当前配置/删除知识。
// const publish = () => refreshRedditReadEvidence(out, readSearchConfig());
// catch (err) { out.stopReason = classify(err); return publish(); }
```

固定原件仅 `reddit.mjs` 来自 SearchBoost 0.3.0-beta2/db746603；stable0.2.4 core/X 原件保持原 pin。无许可的 reddit-research/Arctic Shift 仓库源码与提示词不复制；API 适配独立实现。NOTICE/许可输入记录追加来源，运行时 credits 待下次授权一致构建生成。本节不宣称实际 App、站点可达性或生产许可已验收。
