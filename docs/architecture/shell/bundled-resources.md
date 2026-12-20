# Bundled 运行时资源接线与 Plan A1 双引擎便携打包（Closure 0.5.0+）

> 覆盖两类 Shell 打包与静态资源契约：① `electron-vite` 内联 workspace 包的 `import.meta.url` 注入缝与构建期静态资产拷贝插件；② Closure 0.5.0 **Plan A1 双引擎便携打包**（`llama-server b12676` + ONNX Runtime `1.31.1`）与 `extraResources` 布局。配合 [storage-lifecycle-bundle-contract.md](storage-lifecycle-bundle-contract.md) 与 [local-embedding-runtime.md](local-embedding-runtime.md) 阅读。

---

## 1. electron-vite 内联包注入缝（`import.meta.url` 失配防护）

`electron-vite` `bundledWorkspaceDeps` 将 `@closure/shared-contracts` / `@closure/model-protocols` / `@closure/novelai-core` / `@closure/story-sync` / `@closure/desktop-agent` 内联进 shell `dist/main/index.cjs`（原 `@closure/desktop-local-bff` 已于 W2B 彻底解散并入 `shell/main/{sync,atlas}/`；`bundledMainDeps` 同步内联 `@earendil-works/{chord,pi-ai,pi-durable,pi-schema}` 等纯 JS 主进程包）。内联后包内相对 `import.meta.url` 解析静态目录会静默失配（降级为空 prompt/规则集且仅记一条 WARN）。

### 标准模式：三上下文注入缝
包内暴露 `setXxxBaseDir(dir)`（切换基址必清模块级缓存），由 shell 主进程在 `registerAllIpc()` 首段按三上下文探测并注入：
1. **Vitest / 包内直跑**：保留默认相对解析，零破坏。
2. **Dev 仓库布局**：`path.resolve(app.getAppPath(), '..', '..', '<pkg>', '<dir>')`。
3. **Packaged `extraResources`**：`path.join(process.resourcesPath, '<dir>')`。

```ts
// 包内：export function setResourceBaseDir(dir: string) { baseDir = dir; cache.clear(); }
// shell main：逐候选 existsSync -> 命中注入并 return；全不中 log.warn({ candidates }, 'base dir not found')
```

### 已接线静态资源清单

| 消费点 | 打包位置 / 接线方式 | 状态 |
|---|---|---|
| Agent prompts（`setPromptsBaseDir`） | `resources/prompts`（shell `wireAgentPromptsDir`） | ✅ 已接 |
| 10 语内置手艺库 `craft-kb` | `resources/craft-kb/<locale>/`（35 篇 × 10 语镜像，见 [../i18n/multilingual-contract.md](../i18n/multilingual-contract.md)） | ✅ 已接 |
| Bundled 方法论 skills（`setBundledSkillsRoots`） | `resources/skills`（shell `wireBundledSkillsDir` 三候选 + `isDirectory` 守卫） | ✅ 已接 |
| llmlint 规则集（vendored `rules.ts`） | `electron.vite.config.ts` `lintRulesetsCopyPlugin` 拷至 `dist/rulesets/`（Rollup 改写 `import.meta.url` 为 `pathToFileURL(__filename).href`，`dist/main` → `../rulesets` 真实解析） | ✅ 已接 |
| 本地 Embedding 清册（`runtimeCatalog.json`） | `electron.vite.config.ts` `runtimeCatalogCopyPlugin()` 在 `buildStart` + `writeBundle` 拷至 `dist/main/runtimeCatalog.json`（覆盖 `app.asar/dist/main/` 与 `extraResources/local-embedding/worker/`；源 TS 懒读 `fs.readFileSync`） | ✅ 已接 |
| 开源致谢全量清单（`openSourceCredits.json`） | `electron.vite.config.ts` `creditsDataCopyPlugin()` 拷至 `dist/credits/openSourceCredits.json`（随 `dist/**` 打包，由 `creditsIpc.ts` 经 `credits:read-electron-notice`（`__inventory__`）按需读盘，严禁回流进渲染器 JS） | ✅ 已接 |
| 主渲染器字体资产 | 退役死 `studio-document` iframe 构建与 `mainRendererSharedFontsPlugin` 后，主渲染器原生产出 5 个 `.woff2` 字体 | ✅ 已接 |

> 反模式：包内直接使用 `path.resolve(__dirname, '../../data')`，或在 esbuild CJS 单测中忽略真实 `main/` + `../rulesets/` 布局。

---

## 2. Plan A1 双引擎便携打包（`llama-server b12676` + ONNX Runtime `1.31.1`）

Closure 0.5.0 正式采用 **Plan A1 双引擎打包契约**，将两个轻量本地推理引擎随安装包内置于 `asar` 外 `extraResources`（**不含多 GB 模型权重文件与可选 MinerU**，模型权重由用户按需下载至用户数据目录，守住轻量包体预算）：

| 内置引擎 | 打包产物路径（`process.resourcesPath` 下） | 锁定来源与职责 |
|---|---|---|
| **`llama-server` (`b12676`)** | `resources/local-llama/` | 官方 `ggml-org/llama.cpp@b12676` Windows x64 CPU 运行时（`llama-b12676-bin-win-cpu-x64.zip`，`25,216,675` B，`SHA-256: fdf78a3924fe92ccfb24af58544a6dccbc1feeb0587e77fca9ec3bef6737086c`），支撑本地 B1 `H2O-Lightning-4B-Q4_K_M` 轻量决策/辅助推理 |
| **ONNX Runtime 闭包** | `resources/local-embedding/runtime/` + `notices/` | `onnxruntime-node@1.31.1` + `@huggingface/transformers@4.3.2` + `sharp@0.35.4` 目标平台限定闭包（2,972 文件；`runtimeCatalog.json` 外置校验）及完整 vendor `LICENSE`/`NOTICE`，支撑本地 `EmbeddingGemma 2` 与 GTE Reranker（桌面端严禁混入 `onnxruntime-web` 与 `@huggingface/transformers` 主包依赖） |

### 2.1 `scripts/prepare-local-runtimes.mjs` 暂存与还原契约
- **统一打包前/后编排脚本**：`scripts/prepare-local-runtimes.mjs` 锁定与 `llamaRuntimeDownloader.ts`、`h2oCatalogPreset.ts` 单源一致的 `b12676` 版本、精确字节数与 SHA-256。
- **MinerU `4.2.3` 离线清册诚实红线**：协议与租约基线已升至 `MinerU@4.2.3`（commit `cba4f4dad1c386f13065be832e3321cb0d1ae095`），但 `resources/mineru-manifest.json` 严禁伪造任何 `SHA-256`，保留原清册未篡改，待重建离线 Python 4.2.3 环境时统一重生成并校准。
- **强制安全流程**：
  1. `--ensure-cache`：拉取并缓存在仓库外目录，强制校验精确字节数与 SHA-256，防 ZipSlip / 符号链接 / ZIP 炸弹解压；
  2. `--stage --mode lite|portable|full`：拷贝（`nlink=1`）进入 `apps/desktop/client/shell/resources/{local-llama,local-embedding}`，同时记录源目录基线；
  3. 执行打包（如 `pnpm package:desktop:portable:lite`）；
  4. **`finally` 必跑 `--unstage`**：彻底还原清理仓库内暂存的 `resources/{local-llama,local-embedding}`，并复核源目录 0 字节改动（防止把大二进制提交入 Git 仓库）。
- **配置文件同步**：`electron-builder.yml`、`electron-builder.lite.yml`、`electron-builder.portable.yml` 与 `build/afterPackSlim.mjs` 共同执行裁剪：
  - 零 `@lancedb/lancedb` / `apache-arrow` / `onnxruntime-web` / `@huggingface/transformers` 主包运行依赖；
  - 禁双份 `.node` 原生二进制（`asarUnpack` 与 `files` 互斥）；
  - 剔除异平台/异架构死库、`.map`、`.d.ts`、`tsbuildinfo` 与重份 `icudtl.dat`；
  - `electronLanguages` 严格锁定 0.5.0 10 语（`zh-CN`/`zh-TW`/`en-US`/`ja-JP`/`ko-KR`/`es-ES`/`fr-FR`/`de-DE`/`pt-BR`/`ru-RU`）。
- **历史离线验证基线（`cf6eab68`）**：首轮 Plan A1 Lite 便携包（原 `b12631` + ONNX Runtime）完整零漂移同步验证通过，且隔离便携包 `profile/` 与预置权重目录保持 100% 零字节漂移；W1 升级至 `b12676` + ORT `1.31.1` 后同步沿用同一零漂移同步红线。
