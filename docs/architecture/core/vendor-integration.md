# Vendor 集成 — 第三方纯代码引擎 vendored 模式与外部 CLI 运行时

> **0.5.0 W1 状态说明**：
> - 纯代码引擎 vendored 五件套持续生效（先例：`llmlint` 位于 `apps/desktop/agent/src/lint/`）；
> - **受管 Pi `1.6.0` 六件套与 `@google/genai@2.32.0` 补丁退役**：Pi 运行时统一升级至 `v1.6.0`（commit `faac585884ae2c013a6b1400f3e9e77f10b34bac`，含新增 `@earendil-works/pi-schema@1.6.0`），补丁清单由 `patches/pi-runtime/artifacts.json` 与 `pnpm-workspace.yaml` `overrides` 管理并须通过 `python -I -S -B -X utf8 patches/pi-runtime/reproduce.py <tempdir>` 字节级复现验证；`@google/genai@2.32.0` 原生支持 `HttpOptions.fetch`，原自维护 genai 补丁与 override 已正式退役；
> - **NovelAI 纯算法抽包 & `StoryForge v4.0.9` MIT 归属**：原 `studio/vendor/NovelAIPromptStudio` 与 `studio-document` 死 iframe 已彻底移除，真实消费的 20 份纯算法模块迁入独立工作区包 `packages/novelai-core/`（`@closure/novelai-core`，`GPL-3.0-only`，零 UI 依赖）；适配移植的架构/包体/工程 CI 守卫脚本归属 `StoryForge v4.0.9`（`MIT License — Copyright (c) 2026 yuanbw2025`），已留存 `LICENSES/storyforge-4.0.9-MIT.txt` 并登记入 `LICENSES/open-source-extra-projects.json`（`vendored/storyforge@4.0.9`）；
> - **Plan A1 本地推理运行时**：`llama-server b12676` 与 `onnxruntime-node@1.31.1` / `@huggingface/transformers@4.3.2` 由 `scripts/prepare-local-runtimes.mjs` 暂存校验（`runtimeCatalog.json` 外置），不拷贝进 git 源码树；`MinerU@4.2.3` 保留原 `resources/mineru-manifest.json` 严禁伪造 `SHA-256`。
> - **已废弃依赖红线**：`@lancedb/lancedb`、`apache-arrow`、`onnxruntime-web` 与桌面端冗余 `@huggingface/transformers` 已彻底移除并永久禁用（全仓向量引擎统一收敛至 `@photostructure/sqlite-vec@2.1.1`，严禁以 vendor 或依赖形式回流；详 [storage-lifecycle-bundle-contract.md](../shell/storage-lifecycle-bundle-contract.md)）。
> - 下文外部 CLI 运行时节的底层探测锚定历史 `agy 1.2.11` 实测；0.5.0 三 CLI 统一 native 运行时合同及 `agy 1.5.14+` MCP Schema 消毒（零 `allOf`/嵌套 `$ref`、`tools.json` 紧凑化）以 [../shell/cli-bridge-runtime.md](../shell/cli-bridge-runtime.md) 为最新权威。

> 外部 TS 引擎/规则库以源码形态进 monorepo 且上游无 npm 通道时（先例：llmlint，`apps/desktop/agent/src/lint/`）。五件套缺一不可：

1. **vendor 目录**（`<pkg>/src/<domain>/vendor/<name>/`）：只拷 **import 闭包**（从实际消费的导出反查依赖闭包；CLI 壳/文档/外发通道全剥）；**保持上游目录层级**（`import.meta.url` 相对解析依赖它）；逐文件与上游 commit 逐字节一致 = 可验证声明。
2. **适配层**（`src/<domain>/<name>Engine.ts`）：单例装载（失败不缓存 null，可重试 + error 日志）+ 投影（上游契约 → shared-contracts schema）+ 降级语义（null 引擎 → 空结果 + `degraded` 标记，绝不崩链）。
3. **构建期资产拷贝**：引擎读自身旁数据目录（rulesets JSON）时，electron-vite 会改写 `import.meta.url`、模块目录坍缩到 `dist/main`——vite 插件把数据目录拷到 `<outDir>/` 平级（dev/bundle/asar 三上下文默认解析全成立）。勿用运行时 `app.isPackaged` 分支（多上下文多处漂移）；勿走 extraResources。
4. **合规三件套**：`LICENSES/<License>.txt` + `NOTICE` 条目（copyright/repo/commit/vendored 路径/修改清单指针/再分发二次申报）+ vendor 目录内 `README.md`（upstream commit、拷贝清单含取舍、修改清单、契约要点）。
5. **不变量测试移植**：上游规则/契约不变量测试移植为指向 vendor 数据的本仓测试——re-vendor 漂移守门；文档锚点缺失时把要点补进 vendor README。

## 上游同步 = 手工 re-vendor

vendor README 记 upstream commit；同步 = 对照上游 diff 重拷（逐字节一致不变）+ 修改清单更新 + 不变量测试守门。数字口径写 README 不进代码常量。

## Gotcha

- 文件名消毒：`encodeURIComponent` 留下 `!'()*-._~` 未编码（`*` Win32 非法）；须显式再编码 `%` 自身（防消毒产物撞车的非单射）；Win32 保留名（CON/NUL/COM1-9/LPT1-9/AUX/PRN 按首 `.` 前基名）要守卫；单射性要有测试。
- 章文件编码：勿 `readFileSync(path,'utf-8')` 直解（GBK/UTF-16/BOM 变 mojibake 且写回 U+FFFD 永久固化）——用 `decodeFileToUtf8(readFileSync(...))`。

## 外部 CLI 运行时集成（agy 声明式 agent 机制，锚定 1.2.11——2026-09-25 W1 重验）

> 本节**行为断言**锚 1.2.11 实测；agents.ts 的 44/13 名单常量仍锚 **1.2.2 普查**（内容未证伪——判定方法失效 ≠ 名单漂移）——两口径缘由见 `docs/antigravity-cli-upgrade-regression.md` header 互注。

> 往外部 CLI 用户配置目录写入/激活自定义 agent 的契约。以下行为是装机实测结论，非稳定 API——升级后按 `docs/antigravity-cli-upgrade-regression.md` 重验，勿在代码里假设永真。

- **激活解析**：`--agent <name>` 匹配 agent 文件 frontmatter `name`（**大小写敏感精确匹配，目录名不参与**）；发现面 = 全局 `<home>/.gemini/config/agents/<dir>/agent.md` 一层 + 工作区 cwd 相对 `.agents/agents/<dir>/agent.md`（1.2.2 时代工作区不发现，1.2.11 闭合——W1 §4.1；工作区发现零依赖 home，W0-N2）；**text 车道已切工作区注入**（2026-09-25 通道切换：每 spawn 现写 temp cwd，零全局写入）；桥车道照走假宿全局路径。
- **工具面声明语义**：声明式 agent 写 **`tools: []` 显式空表 = 模型侧真零**（agy 1.2.11 行为级实证：同目标下基线可执行的 `view_file` 变 `unknown tool`，MCP 派发正交存活——W1 §2）；正文整体替换默认 system prompt。「不写 `tools` = 收窄而非清零（内置工具仍可调用、可执行）」是 **1.2.2 历史事实**，1.2.11 空表下不成立——除 manage_task 等疑似强制注入件（tools:[] 下仍注入仅模型自述、W1 未定谳）外，挂空表 agent 的 turn 出现工具 step 反是未加载/回退的强证据（降级带归因据此订正）。**仅空表形态有装机验证**：非空白名单语义未验，渲染函数对非空数组 fail-fast；任何（未来）写进 `tools` 的名字必须出自 `AGY_BUILTIN_TOOL_REGISTRY` 单源（`packages/model-protocols/src/antigravityCli/agents.ts`），禁字面量散落；注册表外名单（13）的 1.2.2「写了必炸」构造期防线在 1.2.11 已死（构造照常成功，use-time 未验）——错拼防护无构造期兜底，名单只从装机验证清单生成。
- **deny 能力表（桥车道纵深，Gate B）**：假宿副本 settings 合并写追加 `permissions.deny` 能力级条目（单源 `AGY_BRIDGE_DENY_CAPABILITY_RULES`——read_file/command；read_file 能力毯盖 view_file 等读侧内置件、**压过 workspace auto-allow**〔W1 §3 行为级实证〕；拒绝文案形态 `… Matches user-configured deny rule.`）。⛔ deny 表**绝不含任何 `mcp(...)` 条目**——引擎优先级 Deny > Allow，含则直接压杀 MCP 派发 = 桥命脉功能性死亡（引擎级机制，与 consent 状态机无关）。
- **`inheritMcp`**：`false` = MCP 派发元工具对模型消失。桥车道**禁写**（默认继承 = 桥命脉）；纯文本车道**必写 false**（隔离用户全局 MCP，要绝对零工具）。
- **同名竞速**：同 frontmatter name 撞名 = agy 零警告静默竞速；precedence 实测 = **workspace 胜全局**（1.2.11 行为级，W0-P3）——text 车道工作区注入无遮蔽面（text 侧扫描已随通道退役）；桥车道保留 `detectAgentNameShadowing` 假宿内一层扫描（防我方全局遗留/外来同名文件随整树拷入误判，ownFiles inline 排除我方布局）。
- **内容单源与自有认定**：`renderAgentMarkdown` 产物带尾标记 `<!-- closure-agent-content-v1:<hash12> -->`——有标记 = 自有（text 车道 09-25 切换后消费 = 迁移清理验自有；桥每会话新鲜写）；无标记 = foreign（**永不覆盖、永不删除**，如实呈报路径）。
- **生命周期（09-25 通道切换后）**：text agent 经 `prepareCwd` 每 spawn 现写 temp cwd（构造上恒 current——无陈旧/外来态可对账）；写失败 = 软降级（typed error → 无 agent 重跑恰一次 + toast + 会话键锁；turn 仅当无 agent 重跑也失败时才失败——重跑失败上抛原 typed 错 + warn 附重跑真实原因，abort 族〔signal/cause 链判型〕直接上抛不降级）；启动一次性迁移清理旧版全局遗留文件（验尾标记才删，外来不动）；显式开关态持久（无记录 = 默认开启，仅记 declined）。
- **prepareCwd 缝（text 车道工作区注入）**：`CliSpawnSpec.prepareCwd` 在 mkdtemp 后、spawn 前**无条件**调（cwd 每进程必新——无 homeDir 引用计数跳过语义，restart/冷重启都重写）；失败 mirror prepareHome = 先 best-effort 清掉新鲜 cwd 再原样上抛（不留半启动进程）；同款清场覆盖撞段 typed 拒绝 / prepareHome 失败两条既有 mkdtemp 后抛错路径；写失败对用户 turn = 软降级非 turn 失败（shell 闭包包 `TextAgentWorkspaceWriteError`〔底层原因经 cause 携带〕、driver 判型，见「降级带」）；协议层零 fs——写入闭包经 resolver 注入。写入实现 = **同步原子写**（shell 闭包 `atomicWriteFileSync`——EPERM/EBUSY 重试表同步睡、最坏 ~1s 块主进程）跑 Electron 主进程、每 spawn 一次——频次已从「一次性 consent 写」变为 per-spawn，2026-09-25 CR-2 用户拍板维持同步接口（与全库 atomicWriteFileSync 调用点同族已知模式）。
- **降级带**：两入口——①挂 agent 的 turn 出现内置工具 step（空表 agent 下即未加载/回退的强证据，见「工具面声明语义」条）：换无 agent spec 重跑**恰一次**，重跑失败保首试成功结果；②prepareCwd 写失败（typed `TextAgentWorkspaceWriteError` 判型）：无 agent 重跑恰一次，重跑失败上抛原 typed 错 + warn 附重跑真实原因。共用会话键锁（降级后同会话恒无 agent）；写失败族 warn 驱动器级单次旗。
- **停摆轻推（桥 turn 第三救援机制）**：turn 以纯合规确认收场（词表两组同现：确认引导词 × 工具语境复合词——**禁裸词**「不会/不再」防对话回合误命中；`text.trim().length ≤ 160`）且零桥调用（`bridgeToolCalls`）且未 sendback → 同会话注入续跑指令**恰一次**（mirror sendback 二轮结构：注入轮不发 delta、失败接受首轮 + abort 上抛、usage 求和）。互斥靠谓词 `sentBack === false` 让位子句（sendback 实际条件 = `requirePresentResult && !present.called`，plan/discuss 档对一切未调收尾**先行**——该档停摆无继续性轻推，已知取舍）；`stall-nudged` 相位**在轻推 cycle 成功返回后**发射（失败只落宿主 warn，勿先行断言成功）。
- **agy CLI 日志通道**：默认落 `<home>/.gemini/antigravity-cli/`（`cli.log` 符号链接 → `log/cli-<ts>.log`），三态信号 = `Starting new conversation (agent=true|false)` + `Creating new cascade trajectory (agentScript=…)`，fallback 另加 `Agent "<name>" not found, falling back to default`。行号随版本漂移（同一文案不同版本差百余行）⇒ 锚点用**宽行号 + 窄文案**，勿用 `launchsteps.go … falling back to default`（加载成功时同样出现）。**`--log-file` 是与默认落点互斥的覆盖写**（传了即不建符号链接；同路径重跑截断不追加；路径不可写时**完全静默** exit 0）⇒ 日志绝不能作功能判据；**勿给池化 spawn 加该旗**（会把日志挪进进程池 `mkdtemp`，进程退出即删，反而丢证据）。
- **对外部工具配置目录写入的通用纪律**：只写自有命名空间内的单一文件；状态文件损坏按最保守语义（视同关闭，可一键自愈重开）；新建用 `flag:'wx'` 独占创建 + `EEXIST` 重分类（TOCTOU 硬化）；热路径读盘加大小帽 + 常量渲染进程级 memo。

### 桥车道工具执行（MCP 管道 → 三道闸 → 本地分派）

- **执行缝单源**：`executeBridgeToolCall`（shell `agyBridge.ts`）三道闸（面 → `assertToolAllowed` → `enforceAutoApplyTier`/`shouldGateAutoApply`）后，`getLocalToolDefinition` 命中 → 进程内 ToolContext 执行工具本体（write_chapter 全量编排不缩水，不路由缩水 IPC 入口）；未命中 → `handleToolExecute`（代理件直达 shell handler，不绕 registry 一圈）。闸函数与 HTTP 车道同一 toolPolicy 模块，参数同样不预 zod 解析（与 runLoop 直传 enforced 参数对齐）。
- **面策展**：`BRIDGE_TOOL_FACE` = registry **全集**（排除表为空数组——排除是例外状态，动表必须与设计动机同档记录）；静态枚举 + 漂移护栏测试强制等价（改注册面不改面常量 → 红）。条件可见性（methodology 激活期 ask_author/end_methodology、creationMode 期议会件）由面装配 `BridgeDynamicFaceState` 快照 + 闸 1b kind/permission 豁免承担，不回排除表。工具分类**不覆写**：桥面任何档位可见性/可执行性仍走 `classifyTool` 单源（两车道同判；dispatch_* 缺省归 read 三档可调是既有语义，写权由下游会话档拦截）。
- **桥会话面生命周期契约（动态面）**：面是 registry record 内可变态，**不是** agy 进程身份——池键 `<sessionKey>｜bridge`（无 face 分量），方法论 activate/end 与权限档变更全程零重启。①Scope：registry `openSession` 三分支 + 池键 + mcpServer 换面 + turn 前载荷预写。②Signatures：`bridgePoolSessionKey(sessionKey)`；`openSession(input)` → `{pipeName, token}`（同步，无 await——推帧纯下行）；record 增 `pipeWriter?`（hello 成功挂，owner 守卫 = socket 躯干比对，非 owner close 不清缝）。③Contracts：分支①同输入幂等；分支②状态变更（permissionMode ∨ face 变、projectDir 同）→ record 就地更新（含 aborted 控制器重建）+ face 变更经 pipeWriter 推 `{op:'face_update', face}` 帧、permission-only 不推帧；分支③projectDir 变更 → revoke 重建（唯一 identity 项）；mcpServer 收 face_update → 换 TOOLS → 出站 `notifications/tools/list_changed`（agy re-list 即新面生效）；`runAgyBridgeTurn` 每 turn 前 best-effort 重写 home 载荷（tools.json 恒新鲜至当 turn 面——闭死原位 restart 复用假宿读旧面窗）。④Validation & Error Matrix：face_update 载荷非数组/空数组/逐项缺 name·description·inputSchema/重名 → 忽略不换面不炸；无 pipeWriter（mcpServer 未连/已死）→ 跳过推送 + warn 留痕（模型持旧面至下次 spawn，闸层兜底）；预写失败 → warn 继续（推帧 + spawn prepareHome 双兜底）；鉴权前 face_update → 忽略不撕连。⑤Cases：Good = 面变更 → 同管道/token + 恰一帧 + 下 turn 新面；Base = permission-only → record 更新零帧；Bad = 空 face 载荷 → 拒（防零工具面锁死）。⑥Tests：registry 三分支 + owner 守卫（服务端 destroy 旧连的确定性负断言——同进程 server close 先于 client close 观察）+ 推帧抑制（socket 写序因果锚）+ mcpServer 换面/坏载荷/鉴权前帧 + 池键 spawns=1 反转 + home 载荷一致性（末笔 = 当 turn 面）。⑦Wrong vs Correct：Wrong = 权限变更走 revoke 重建（管道轮换 + prepareHome refs>0 跳过 = 新进程读死管道配置，带病窗口）；Correct = 权限 enforcement 在闸层执行时点读 record.permissionMode（即时生效）+ 面推帧（best-effort，通知丢失窗 = 陈旧面 + 闸兜底，降级不腐坏）。
- **双车道纪律（凡调 LLM 的功能面）**：桥车道是唯一结构性分叉（循环控制权反转进 agy 进程，工具经 MCP 回调）；HTTP provider / 判定单发 / 蒸馏拆书进程内网关均同构无分叉。新增或改动任何调 LLM 的功能面（leader 对话、child 链、派发、议会、提问/挂起回路、判定单发）三步缺一不可：①车道适用性评估（PRD 含「桥车道语义」条目）②执行语义验证（桥执行缝真实走通，非仅面可见）③真机项。车道一致性判据 = 用户可见形态与产物落盘两车道相同，非「不崩」。
- **挂起交互件（ask_author 类）桥执行契约**：挂起链 = agy 等 tool result → MCP → executeBridgeToolCall → questionChannel 挂起 → UI 提问卡 → 作答 resolve 回灌。三个生命周期锚缺一即出悬挂/误杀：①桥 turn 预算 `--print-timeout 30m` 硬顶（含挂起时间，MCP 无调用级超时——作者须在预算内作答）；②abort 必须同步解挂（questionChannel 监听 abort 信号 settle `{kind:'aborted'}`，幂等）；③inFlight 在途计数豁免 sweep 须带 dead-man 硬顶（24h）+ turn 终点孤儿提问清扫（防答案写向已亡管道静默丢失——写失败显式 warn）。
- **abort 生命周期**：`abortController.abort(reason)` 的 reason 必须造 AbortError 形（`isAbortLikeError` 只认 `name === 'AbortError'`——裸 `Error` 会被 turn 生产 catch 当普通失败，abort→revoke 链断裂）；`openSession` 幂等复用遇 aborted 信号须重建控制器（abort 只取消在途执行，不毒化会话余下生命周期——无在途 turn 时无 revoke 路径，记录会残留）；`executeBridgeToolCall` 顶部 pre-dispatch abort 门（mirror loop.ts 执行前 cancel-stub）——中止后排队的 call 帧不再执行。
- **拒绝留痕**：工具拒绝类（面外/权限闸）与执行失败统一 warn 留宿主日志——错误只回模型不落日志 = 「模型调了、日志全零」取证盲区；自审闸按 runLoop 语义用 info（流程提示非失败）。**notice 留痕**：相位系 notice（sendback 族/soft-denied/builtin-tool-*/stall-nudged）落盘走 shell `agentIpc.ts` 两过滤点（sendEvent 闭包 + onRuntimeEvent 平行泵——chain/bg 报告轮真走桥分支，缺泵即漏车道）；warn = `*-denied`/`soft-denied`/`stall-nudged`，info = sendback 族/`builtin-tool-started`。⚠ agent 包 logger 是裸 pino 仅 stdout（打包态不可见）——留痕勿落 agent 侧发射点；skill-narrow-denied 走路径 B 自有发送器不经两过滤点（闸口已 warn，勿双写）。
