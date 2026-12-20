# Closure 专属测试与验证补充（Testing Discipline — Closure 0.5.0+）

> 本文件聚焦分级务实校验、真实执行证据、隔离卫生与 **Closure 仓库特有**的测试命令形态、0.5.0 架构护栏门禁、Node 24 / Vitest / Electron ABI 环境细则、测试写作模式与隔离候选合同。

## 0.5.0 架构护栏专项自检（按改动域选用）

| 改动域 | 轻量必跑门禁 | 说明 |
|---|---|---|
| **UI 文案 / 菜单 / 内置文档 / `craft-kb`** | `node scripts/check-i18n-parity.mjs --require-all-10` | 校验 10 语 UI 文件与叶键、`craft-kb` 10 语镜像 100% 对齐 |
| **IPC / Preload / 凭据 / 沙盒 / 双轨** | `pnpm --filter @closure/desktop-shell exec vitest run test/securitySurface.test.ts` | 校验 Preload 暴露面与 `channelRegistry.ts` 1:1 零漂移 |
| **依赖 / 致谢 / 打包 / 向量存储 / 架构防反弹** | `pnpm verify` + `pnpm credits:check` | `verify` 串行执行 `typecheck:fast`（`tsgo` 9 项目并行）+ `check:architecture`（AST 6 规 + 精确指纹棘轮，基线 **`482`** 条含 4 项归零硬锁与 `no-god-file-over-800-lines: 262`）+ `check:engineering`（11 份严格 `tsconfig`、0 违禁重依赖、`shared-contracts` 纯度）+ `check:bundle-size`（渲染器 JS/CSS 预算含首屏 CSS `250.0 KiB <= 350 KiB` + 禁 3MB credits 回流） |
| **创作主循环 / 六大读面 / 五态权限**（0.5.0 已落地） | `creationLoopContract.test.ts`（必绿） | 钉死六大门面、零幽灵白名单、`execution`≡`auto`、单源装配与写后回流 |
| **跨包接口 / Schema 改动** | `pnpm typecheck:fast`（日常快检） / `pnpm typecheck`（全量 TS 6） | `@typescript/native` `tsgo 7.0.2` 覆盖全仓 9 个工作区项目（W2B 解散 `local-bff` 后，`~14s`，不撞 V8 4GB 堆墙） |

> 纯配置/规则/文档微调仅做 `< 3s` 轻量语法与链接核验，严禁跑全量重型测试套件卡死前台电脑。

## Monorepo 命令形态与防假红陷阱

- **合法测试入口**：`pnpm test`（全量 `scripts/run-tests.mjs`）/ `pnpm test:fast`（并行快速单测）/ `pnpm --filter @closure/<pkg> test`（单包）/ `pnpm --filter @closure/<pkg> exec vitest run <file>`（定向单测）/ `npx vitest run --root <包路径>`（收集与配置 cwd 免疫，但**不改进程 cwd**）。
- **严禁仓库根裸跑 `npx vitest run`**：会混收全库 400+ 文件且丢失各包 `environment` 配置（如 UI `jsdom`），造成大片 `localStorage/window is not defined` 假红。
- **`--root` 形态的 `findRoot` cwd 陷阱**：`isomorphic-git` 的 `findRoot` 对无 `.git` 祖先链路径攀到盘根后 `dirname` 短路为 `'.'`，回落探 `<cwd>/.git`；在 Closure 仓库根用 `--root` 跑 `gitIpc` 系测试会误命中本仓 `.git`（unborn 假红 / 扫描挂起 / 误 commit）。`findRoot` 敏感套件须用 `pnpm --filter @closure/desktop-shell ...` 或 `cd 包目录` 执行。
- **Turbo 并发与缓存口径**：并发资源竞争致多处乱红时先单包复跑，全量定谳用 `npx turbo run test --concurrency=2`；负载复现轮须加 `--force`（防 `FULL TURBO` 缓存秒回放）。
- **框架语义与真链验证**：验证 `chainRunner` / `runChapterChain` 节点可达、重跑范围与 checkpoint 时序时，必须 fresh 读主循环源码并用真链集成测试（仅 mock LLM `generate` + tool spy 断言副作用），不信声明性注释。注释声称某行「load-bearing / 防竞态」须有删行即红的测试守门，否则改述事实。
- **删除大量符号的守门**：单测对骨架实现零防御力，须叠加非测试源码 grep 零命中 + 非空指纹断言 + `RETAINED` 保留项断言 + 结构字段数/签名 exact match。
- **关键触发点早接线**：按钮→持久化、function-call→检索、hook→invoke 在 wiring 阶段即接通（上游可 mock），禁止堆完纯函数最后才接触发点。

## 环境基线（Node 24 / Electron / Vitest / ABI）

- **Node / pnpm / Electron 基线（W1 锁定）**：Node **`24.22.3 LTS`**（`.nvmrc` = `24.22.3`，`package.json#engines`: `>=24.22.3 <25`，禁升 Node 26）、**`pnpm@12.23.0`**、**`electron@45.4.1`**。原 `22.20.0` 固定源于 `nodejs/node#65195` ObjectWrap 拆卸崩溃，已退役仅供历史归因，不得用旧版本执行新检查。Electron 内嵌 Node 与开发 Node 分别核验。
- **`better-sqlite3@13.2.0` 与 ABI 核验**：现代化 `better-sqlite3 13.2.0` 使用 N-API prebuild（配 `@photostructure/sqlite-vec@2.1.1`），切 Node/Electron 后须分别核验实际加载的 addon 与真实读写/关闭；db 套件整族 skip 是 ABI/环境异常线索，绝非全绿。
- **shell 测试 home 重定向缝**：统一 mock `os.homedir()`（`vi.hoisted` 定义 `TEST_HOME` + `vi.mock('node:os', ...)` 覆写 `homedir`），生产侧已退役 `app.getPath('home')` 双源。
- **Vitest 4/5 细节**：
  - `vi.spyOn` 复用已挂 mock（Zustand 快照血缘污染须走文件级单 spy 范式，详 [ui/testing](../ui/testing.md)）；
  - `silent: 'passed-only'` 默认吞通过用例的 `console`（调试加 `--silent=false`）；
  - `vi.waitFor` 默认 `timeout = 1000`（与包级 `testTimeout` 无关），负载面测试显式传 `{ timeout }` 与包级档对齐（agent 30s / ui·shell 10s）。
- **`test/setup.ts` 关库与清理序**：`afterAll` 必须**动态 import** 关库模块（静态 import 钉进缓存令 `vi.mock` 失效）；`afterEach` 顺序固定 **`closeDb → rmBestEffort → resetModules`**（`closeDb` 会 `mkdirSync` 目录，先删后关复活目录）；Windows 并行负载下清理一律 `rmBestEffort`。
- **超时漂移族判别**：若失败集合多次漂移 + 隔离复跑全绿 + 全是 timeout 无断言失败 + 基线同挂，属负载型假失败，调宽包级 `testTimeout/hookTimeout: 30_000` 并 grep 对账用例级紧覆盖（`}, N_000);` 会覆盖包级配置）。

## Closure 测试写作约定

- **Native addon / 真 DB round-trip 必经 Electron 真跑**：`ELECTRON_RUN_AS_NODE=1 <electron.exe> node_modules/vitest/vitest.mjs run <file>`（cwd = `apps/desktop/client/shell`）——plain-Node 与 Electron-rebuild SQLite 对外键强制等行为存在差异。
- **DB 夹具外键**：seed 带外键的表前先插真实 `projects` 行（`openManagedSqliteDatabase` 强制 `PRAGMA foreign_keys = ON`）；夹具修红后重跑整 suite。
- **等价重构三方对拍 & 观测计数**：新路径 vs 旧 fallback vs shared 纯函数走不同代码路径后 `deep-equal`；性能断言用操作/patch 计数而非易抖动的 wall-time 毫秒数。
- **异步事件负断言**：正等待用 `vi.waitFor` 等可观测终态；负断言用结构锚/因果伴随事件/后段精确计数，不靠裸 `sleep` 赌墙钟（debounce/退避/时间窗型 intent-sleep 就地注明理由）。
- **二态 schema 字段（`.min(1).optional()`）**：测试必含零元素路径，断言「字段缺席」而非 `[]`。
- **检索/召回压测**：使用 seeded 簇结构 stub 使 ground-truth 最近邻可断言（`recall@10 = 100%`）；写 slice 会级联删已物化章摘要，故章摘要/chunk 行须逐章交错写（slice→summary→chunk）。
- **行为基线与 MR-0**：区分实测调用/耗时、夹具合成 usage 与真实 provider `unknown`；重放命令见 `scripts/mr0-baseline/README.md`。
- **假路径夹具禁盘根**：成功路径触盘的假 `projectPath` 一律用 `mkdtempSync(os.tmpdir())` 隔离根并在 `afterAll` `rmBestEffort` 清理，严禁写 `C:\proj` 类盘根污染机器。

## Gotcha

- **正则隐性控制字节 `0x08`**：正则测试字面正确却红，先用 `od -c` / `cat -A` 查是否误落字面 `0x08`（AI 写 `\b` 偶发）；扫全仓用 `LC_ALL=C grep $'\x08'`。
- **esbuild 链式类型断言陷阱**：`.get(...) as {x}.x` 链式连写会导致 `JSON.parse` 收到整行对象恒败（`tsc` 不查部分 test 转译细节）——先绑定 `row` 再取字段。
- **TDZ `prefer-const`**：声明先于同步回调注册、赋值前存在读取路径的变量，加行内 `eslint-disable-next-line` 与理由注释，切勿机械改 `const` 撞 TDZ。

## 隔离候选与后台实机验证合同

### 1. 隔离依赖复用与 `pnpm 12` 离线开关

- 并行候选需要隔离活源码时，复用已核验的本地隔离依赖树＋源码副本 junction 绑定，禁止整树物理复制 `node_modules` 或让 alias 指向活工作区。
- **`pnpm 12` 进程级防自动改写**：私有绑定树的检查与打包子进程启动前须设 `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false`、`PNPM_CONFIG_OFFLINE=true`、`npm_config_offline=true`、`COREPACK_ENABLE_NETWORK=0`（仅限该子进程），防止 pnpm 默认 `verifyDepsBeforeRun=install` 改写绑定树。
- Windows 受控进程复用 `owned.run(command, cwd, env, log, timeout_seconds, on_start)`（suspended → 不允许 breakaway 的 Job → resume），显式隔离 `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`TEMP`/`TMP`/`XDG` 与缓存根。

### 2. 控制字节、完整用例准入与防分读漂移

- `release` / admission 须从**同一份 bytes** 校验外部 `SHA-256` 并解析（禁止先 hash 后重读解析，防 TOCTOU），在 helper import 前、launch 前及 after bookend 复验：

```python
raw = path.read_bytes()
if hashlib.sha256(raw).hexdigest() != expected_sha256:
    raise RuntimeError('release content differs from published pin')
release = json.loads(raw.decode('utf-8-sig'))
```

- 跨语言（Python/JS）执行消费同一已准入 command plan/manifest，顶层 `execution mode` 与 `phase mode` 分开命名；报告须与预期完整 file/case keyset 精确匹配、非空、整型计数（排除 `bool`），`passed === total` 且 `failed/pending/todo === 0`，禁止把子集通过当全量通过。

### 3. 本机后台藏窗实机验证边界

- 可见 UI 与桌面实机验证须使用隔离私有 `CLOSURE_PRIVATE_PROFILE` + `CLOSURE_BACKGROUND_WINDOW=1` + 独立 `CLOSURE_CDP_PORT` 与合成项目，**严禁连接用户正在使用的实例或污染真实用户配置目录**。
- 候选单测、真实 native、藏窗实机、固定测试环境更新与真人目标验收各自独立报告，绝不互相替代。
