# SearchBoost Fast/Complex 原生研究与同人考据契约

> Closure 0.5.0 联网研究与同人考据子代理契约（最后升级：2026-11-23，同步 U2-A 12 轮收敛、`web_fetch` 线性目录与 BWIKI 12 游戏子站）。
> 源码：`apps/desktop/agent/src/tool/searchBoostParallel.ts`、`apps/desktop/client/shell/main/research/wikiSites.ts`、`apps/desktop/agent/src/runtime/workflow/childAndBgRuntime.ts`。
> 关联基准：[creation-loop-and-tools-contract.md](creation-loop-and-tools-contract.md)、[agent-runtime.md](agent-runtime.md)、[agent-tools.md](agent-tools.md)。

---

## 1. Scope / Trigger

`dispatch_researcher` 的可选 Fast/Complex 并发研究工作流（`workflow?: 'fast' | 'complex'`）与对应产品技能（`search-boost-fast` / `search-boost-complex`）共用原生 explicit child。它属于有界研究编排，不替代既有的 native 卡/DAG、版本 stale、作者采信或持久化 artifact 验收。

---

## 2. Signatures

```ts
export const SEARCHER_MAX_ROUNDS = 12; // U2-A 起由 6 轮升级为 12 轮并配收敛三件套

runSearchBoostParallel(
  input: { mode: 'fast' | 'complex'; question: string; brief: string; tasks?: string[] },
  ctx: ToolContext,
): Promise<ToolResult>;
// dispatch_researcher 加性字段：workflow?: 'fast' | 'complex'; tasks?: string[]
// ExplicitChildInvokeOptions：maxRounds?: number; onTerminal?: (terminal: ExplicitChildTerminal) => void
```

- `ExplicitChildTerminal` 含 `status: 'completed' | 'stopped' | 'aborted' | 'error'`、真实 `reason`、`content`、`committedRounds` 及可选 `providerStopReason` / `error`。
- 省略 `workflow` 的传统五段 brief 保持单研究员、原研究只读工具面与默认 30 轮。

---

## 3. 核心契约

### 3.1 技能、角色、零工具 Summarizer 与 U2-A 12 轮收敛护栏

1. **资源与模型路由**：目录位于 `shell/resources/skills/search-boost-fast` 与 `search-boost-complex`（directory prompt-mode，不冒充 methodology），builder 打包拷贝同步包含。`search-boost-searcher-agent` 与 `search-boost-summarizer-agent` 两 YAML 角色复用 `researcher` / `dispatch` 档位。
2. **Searcher 权限与 12 轮收敛三件套（U2-A）**：
   - Searcher 仅持研究检索工具面（不可再次委派，服从祖先权限交集与项目/原生策略）；每叶期限 **120 秒 / `SEARCHER_MAX_ROUNDS = 12` 轮**（排队后取 `min(叶期限, 整次剩余时间)`）。
   - **收敛三件套**：① 在 `N-2` / `N-1` 轮（第 10、11 轮）主动向工具返回注入收敛引导，提示停止发散、收束验证；② 末轮禁工具强制基于已得证据总结；③ 触限或异常时基于已落袋真实来源组装实证兜底摘要。**该通用收敛护栏已下沉至 `childAndBgRuntime.ts`，覆罩全仓所有只读子代理**。
3. **Summarizer 真实零工具**：Summarizer 强制 `allowedTools: []`、`maxRounds: 1`；工具表面、刷新与伪造调用执行必须保持零工具（`[]` 与 `undefined` 语义严格区分）。

### 3.2 波次、共享工具预算与取消传播

- **Fast**：默认 2 任务（显式 2–4 个互异有界任务），并发 2，仅 1 波，整次 180 秒；由父对话自行汇总，无独立 Summarizer。
- **Complex**：默认 3 任务，并发 2，整次 600 秒，最多 3 波（通常 2 波止）；每有用波至多 1 次 45 秒 / 1 轮无工具缺口评估，后续允许 1–4 个真实新缺口。
- **唯一共享预算 Handle**：单次工作流仅一个共享计数 handle——**Fast：4 search / 8 fetch**，**Complex：12 search / 24 fetch**（跨兄弟与波次共享，两类上限独立，一类耗尽不阻断另一类排队任务）。计数检查置于 `policy`/`occurrence` 检查之后、真实远程 I/O 之前；`denied`/`replay` 不消耗新槽位。
- **精确取消与清理**：总 deadline 不随波次重置；首个取消/超时原因锁存并精确触发目标 child 的 `cancelNativeRun`（按 `business_id` 匹配，不误伤父与兄弟）与 `evictSession`，清理定时器/监听器并拒绝晚到发布。

### 3.3 U2-A 网页解析与 BWIKI 12 游戏子站路由

1. **`web_fetch` 线性 $O(N)$ 目录解析（U2-A）**：抓取长百科/文档页构建目录与分段窗口时必须保持线性 $O(N)$ 算法，严禁嵌套正则回溯导致解析卡死。
2. **BWIKI 12 游戏子站路由（`wikiSites.ts` `BWIKI_SUBSITES`）**：针对 `https://wiki.biligame.com/<slug>` 多子站 Wiki 农场（`subSiteMode: 'bwiki'`），内置 12 个精选二游子站与关键词路由，支持开箱即用的同人考据检索：
   - `umamusume`（赛马娘）、`ys`（原神）、`sr`（崩坏：星穹铁道）、`zzz`（绝区零）、`ba`（蔚蓝档案）、`fgo`（Fate/Grand Order）、`arknights`（明日方舟）、`blhx`（碧蓝航线）、`mc`（鸣潮）、`bh3`（崩坏3）、`pcr`（公主连结）、`yys`（阴阳师）。
   - 用户自定义站点继续经 settings 的 `wikiSitesOverrides` 热加载生效（无需重启）。

### 3.4 实质证据、有限 Scope/Gap 与引用真实性

- **逐分支实质证据**：每个必要分支须有自身实际返回的实质证据，无证据/BLOCKED 分支不可借兄弟来源认证；Complex 独立校验 `evidence_sufficient`（评估失败或实质缺口与预算耗尽并存时维持 `partial` 与原始原因）。
- **有限 Scope/Gap 机械绑定**：后续波次只接受绑定已有 `scope-1..scope-4` 且归属真实未消费 `gapId` 的建议（`strategy` 限 `primary-source` / `counterevidence` / `decisive-passage`），Summarizer 自由文本不可替换为任意新目标。
- **引用真实定位**：引用只来自未取消且实际完成的 search/fetch 返回及其 `session`/`sourceMessage`/`callId`/`callIndex` 定位器；空 snippet 仅作 `discovery-link`，空正文/`focusMiss`/耗尽 offset 不可借 `sourceTotalChars > 0` 冒充 `fetched-passage`；Summarizer 不得捏造新 URL；诊断文本按单项 400 字符 / 合并 1500 字符有界呈现并过滤未观察 URL。
- **Provenance & Root UI (`ResearchPicker`)**：保留 `stable0.2.4/a218d8a` 8 份 MIT 原件与 `parallel-provenance.json` 校验；UI `ResearchPicker` 初始 Fast（不可用时不自动升级 Complex），发送拒绝/失败保留草稿，仅由当前项目最新 loader 清除 loading，上传附件/只读/忙碌/切换边界双向守卫。

---

## 4. Validation & Error Matrix

| 条件 | 必需行为 |
|---|---|
| 省略 `workflow` | 保持旧单研究员、原研究只读工具与 30 轮默认 |
| `allowedTools: []` 或伪造工具调用 | 零工具暴露、零远程执行、不消耗共享预算槽 |
| Searcher 临近 12 轮上限（第 10/11/12 轮） | `N-2`/`N-1` 收敛引导 + 末轮禁工具总结 + 超限实证兜底；正好 N 轮完成不误判 `max-rounds` |
| `denied` / `silent replay` | 保留原终态/内容，零新模型或共享预算消耗 |
| 一类预算耗尽、另一类仍有余额 | 仅拒耗尽类执行，保留另一类可用工作 |
| 未绑定 scope / 伪造 gap / 自由文本替代任务 | 后续波零派发，如实返回 `partial` |
| 空 snippet / 空返回窗口 / 兄弟有证据 | discovery 与实质证据分离，无证据分支不借兄弟过关 |
| `executor` 忽略 abort 或 completed 后 reject | await 有界 + 精确取消/evict + 拒绝晚到发布，研究错误与观察到的 receipt 分开 |

---

## 5. 测试与反模式红线

- **关键测试**：`searchBoostParallel.test.ts`、`searchBoostNativeChild.test.ts`、`searchBoostAssets.test.ts`、shell `piDurable/searchBoostChildReceipt.test.ts` 及 `wikiSites` 路由测试。
- ❌ 把 `allowedTools: []` 当作缺省全部工具，或每个兄弟各自新建一份预算。
- ❌ 先扣共享预算再判 `denied`/`replay`，或每波重置 600s 总 deadline。
- ❌ 把未观察的外部 URL 当已读页面、拼接 reasoning 作终稿，或将工具研究报告升级为已批准 native artifact。
- ❌ 在 `web_fetch` 目录提取中引入回溯正则，或删漏 `BWIKI_SUBSITES` 的 12 个内置游戏子站路由。
