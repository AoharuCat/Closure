# release-process — 发布标准流程（v* tag 与 0.5.0 Plan A1 打包门禁）

> 前置纪律：包体与依赖硬红线见 [storage-lifecycle-bundle-contract.md](../shell/storage-lifecycle-bundle-contract.md)。本文件 = 0.5.0+ 打包门禁与 tag 发布全流程的顺序与人工判断面；机械检查集中在 `scripts/release-preflight.mjs`，此处不重复。
> **人工确认硬闸**：`git push`（远端仓库）、`git tag vX.Y.Z`、GitHub Release 发布与官网伴生仓部署**严禁自动执行**，一律须当前维护者逐项明确确认。

## 0.5.0 发布前专项门禁（与 `release-preflight.mjs` 并列必过）

正式发版或同步固定测试环境前，除 `node scripts/release-preflight.mjs` 外，必须确认以下 0.5.0 专项门禁全绿：

1. **W1 工程与防反弹组合门禁全绿（`pnpm verify`）**：串联 `typecheck:fast`（`tsgo` 全仓 9 项目零错，必要时补全量 `pnpm typecheck`）+ `check:architecture`（AST 6 规 + 精确指纹棘轮基线 **`482`** 条零回归，含 4 项归零硬锁与 `no-god-file-over-800-lines: 262`）+ `check:engineering`（11 份严格 `tsconfig` 锁、0 违禁依赖含 `js-yaml`、`shared-contracts` 子入口与零依赖叶纯度）+ `check:bundle-size`（渲染器 JS/CSS 预算含首屏 CSS `250.0 KiB <= 350 KiB` + 严禁 3MB `openSourceCredits.json` / Chromium 许可文本回流进渲染器 JS）。
2. **全球 10 语全对齐**：`node scripts/check-i18n-parity.mjs --require-all-10` 100% PASS（UI 10 语文件与叶键零缺失、`craft-kb` 10 语镜像齐全，见 [multilingual-contract.md](../i18n/multilingual-contract.md)）。
3. **IPC 安全面 1:1 门禁**：`pnpm --filter @closure/desktop-shell exec vitest run test/securitySurface.test.ts` 全绿（Preload 暴露面与 `channelRegistry.ts` 零漂移，见 [security-vault-sandbox-contract.md](../shell/security-vault-sandbox-contract.md)）。
4. **开源致谢与包体红线**：`pnpm credits:check`（跨平台确定性等价校验，含 `shell/package.json` 等 workspace manifest 变更后的 `openSourceCredits.json` `evidenceFiles` 哈希同步，确保 Linux `shell build` 零改脏 `openSourceCredits.json`）与 `pnpm credits:test` 通过（含 `StoryForge v4.0.9` MIT 归属与 `Pi 1.6.0` 六件套更新）；运行依赖零 `@lancedb/lancedb` / `apache-arrow` / `onnxruntime-web` / `@huggingface/transformers` / `js-yaml`（全仓唯一 YAML 解析库锁定 `yaml@^2.9.1`）；`electronLanguages` 严格锁 10 语；`shell/package.json` 保留 `homepage` 与 `desktopName: "Closure.desktop"` 且 `electron-builder*.yml` 配齐 `linux.syncDesktopName: true` 与 `linux.category: "Office;Utility;TextEditor"`；便携包体守住预算（`afterPackSlim.mjs` 裁剪无双份 `.node` / 无 `.map`，Linux 零 `.dll`/`.exe`/`.dylib` 残留并校验 `closure`/`vec0.so`/`better-sqlite3`/`visual-dictionary.sqlite`）。
5. **创作主循环护栏单测（0.5.0 已落地，2026-11-24）**：`apps/desktop/agent/test/creationLoopContract.test.ts` 已纳入发版必绿门禁（见 [creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md)）。

## Plan A1 本地双引擎打包与便携版纪律（Lite / Full / Portable）

Closure 0.5.0 采用 **Plan A1** 打包架构（由 `scripts/prepare-local-runtimes.mjs` 统一暂存 `llama-server b12676` CPU 运行时 + ONNX `local-embedding` 运行时 `onnxruntime-node@1.31.1` / `@huggingface/transformers@4.3.2`，四套 `electron-builder*.yml` 产出安装版/便携版与 Lite/Full 变体）：

- **四套打包配置**：
  - `pnpm package:desktop:lite`（`electron-builder.lite.yml`；Linux 另提供 `dist:lite:linux`）：Lite 安装版（含 `local-llama` 运行时 + `local-embedding` 运行库，不含大型本地权重；Linux 产出 `AppImage` + `deb`）；
  - `pnpm package:desktop:full` / `pnpm package:desktop`（`electron-builder.yml`）：Full 安装版（含完整模型与 MinerU 资源）；
  - `pnpm package:desktop:portable:lite`（`electron-builder.portable.lite.yml`）：**Plan A1 Lite 便携版**（不含大型本地权重）；
  - `pnpm package:desktop:portable`（`electron-builder.portable.yml`）：Full 便携版。
- **暂存与解暂存铁律（`try / finally` 必保还原）**：
  - 打包前必须经 `node scripts/prepare-local-runtimes.mjs --stage --mode lite|full` 暂存（强校验 SHA-256 与目录白名单，禁止手拷二进制）；
  - 打包结束后无论成败**必须在 `finally` 中执行 `node scripts/prepare-local-runtimes.mjs --unstage`**，彻底还原 `apps/desktop/client/shell/resources/{local-llama,local-embedding}` 并保持 git 工作树干净。

## 流程（顺序执行，步步有门）

1. **预检机械门**：`node scripts/release-preflight.mjs`——版本两处一致 / owner-repo 散抄点全量一致（含 4 份 `electron-builder*.yml`）/ CHANGELOG 顶条含当前版本 / 公仓白名单防泄漏脱敏扫描通过 / 工作树净。任一失败停。
2. **版本前向**：`node scripts/set-version.mjs <版号>` + commit（根 + shell 两处；dev 树不 bump 则装出来的包标题栏恒显旧版号）。
3. **发布面内容**：CHANGELOG 补本版条目；README/README.en 双语镜像同步新能力——文宣引用标准：公开仓内可 grep 到才写（界面名/参数/按钮逐字核对，不存在的功能零提及）。
4. **发布说明**：草稿用户过目后发布。标题/版本行只写版本号（零功能描述）；正文结构见下方「版本描述标准」。

## 版本描述标准

**Tag 名 / Release 标题**：纯 `vX.Y.Z`，零中文零功能词。

**Release 正文结构**（中文版在前、English 版在后，两版内容一一对应；CHANGELOG 条目 = 正文原文镜像，一份内容两处落）：

```markdown
简短一句话导语：平实直说本版本做了什么（仅一句话，不写长段，禁「重点版本 / 修复性版本 / 维护版本」等定性套话；中英各一句）。

### 新功能 / New Features
- <模块>：<简短一句话>         ← 每条一行、简洁直说，不堆长串描述

### 修复 / Fixed
- <模块>：<简短一句话>

### 已知限制 / Known Issues        ← 可选区，无内容则整节省略
- ...

### 升级提示 / Upgrade Notes       ← 可选区（配置迁移/破坏性变更时用）
- ...
```

- 导语限制为简短一句话，不铺陈一整段，也不使用「重点版本」「修复性」「维护版本」等夸张或定性标签，正常平实陈述即可。
- 列表行带模块前缀（`- 写作页：…`），一行简短一句话，不把多条改动硬塞成长串。
- 中文正文面向用户群；English 版由发布执行方翻译、同一道用户过目。
- CHANGELOG 历史条目不回头重排，自本标准立定后的版本起执行。

**版本号进位规则**：

| 位 | 语义 | 例 |
|---|---|---|
| patch（0.3.**1** → 0.3.**2**） | 小 bug 修复、小功能更新 | 0.3.1 → 0.3.2 |
| minor（0.**3**.0 → 0.**4**.0） | 大功能更新（一条功能线成型） | 0.3.0 → 0.4.0 |
| major（**1.0** / **2.0**） | 里程碑，由用户拍板 | 0.x → 1.0 |

落位在发布说明定稿时由用户确认，机制不自动推断。
5. **脱敏校验与发版**：确认工作树干净后执行 `node scripts/check-sanitized.mjs`（以及 `scripts/release-preflight.mjs`），通过后打标签 `git tag vX.Y.Z`（经维护者确认后推送）。
6. **verify 门**：公仓 CI verify 三平台绿，然后才推 tag。
7. **tag + Release CI**：推 `v<版号>` tag → Release CI 三 job → 核对 Release 页资产清单齐（win：双架构安装包 + portable + latest.yml；mac：双架构 dmg + zip + latest-mac.yml；linux：双架构 `AppImage` + `.deb` + `latest-linux.yml`〔x64 产物精确为 **`Closure-${version}-linux-x86_64.AppImage`** 与 **`Closure-${version}-linux-amd64.deb`**，`arm64` 保持 `arm64`；打包 `files:` 含 `build/icons/{256x256,512x512}.png`〕，经 `dpkg-deb` 校验 `libsecret-1-0` 依赖与零异平台二进制；含 blockmap 数量以 Release 页实际为准，缺产物即重建）。
8. **收尾**：`gh release edit` 核对双语正文；记录发版基线（`vX.Y.Z` tag 与 `main` / `dev` 对应 commit hash）；装机冒烟（应用内检查更新 + craft-kb/prompts 资源在场）。
9. **网站更新日志**：每次应用发版都同步独立网站仓的中英版本日志，沿用本版 CHANGELOG / GitHub Release 定稿正文，保留真实发布日期、已知限制和升级提示。按网站仓 `docs/releasing.md` 执行指定 tag 导入、内容校验、预览与部署；核验网站版本详情、首页最新摘要、GitHub 来源链接及设备下载对应的最新附件。网站首次上线前先维护可发布内容；上线后必须确认 GitHub 与网站两端均可见才能完成发版收尾。同步或部署失败须报告为待完成项，不能仅完成 GitHub 日志就宣称全部发布完成。

## 网站日志同步契约

### 1. Scope / Trigger

每个正式应用版本发布 GitHub Release 后，在独立网站仓同步本版中英日志。网站首次上线前维护可发布内容；首次上线后，两端可见才算本版日志交付完成。网站源码、依赖与部署继续由网站仓独立维护。

### 2. Signatures

在网站仓根目录运行：

```sh
pnpm releases:sync --tag vX.Y.Z
pnpm releases:validate
pnpm verify
pnpm preview --host 127.0.0.1 --port 4321
```

### 3. Contracts

导入从固定公开应用仓按 tag 读取正式 Release，无需令牌，15 秒超时；普通构建只读仓内内容。待审文件写入 `release-imports/`，按命令打印的实际路径审阅；来源变更可产生含来源哈希的独立候选，保留已有翻译。定稿后将候选的 `candidate` 与 `source` 分别保存到 `src/content/releases/<tag>.json` 与 `src/data/release-sources/<tag>.json`，两文件一起审阅。

tag、原始 UTC 发布/更新时间、Release URL、来源哈希必须一致；两种语言均需标题、摘要、正文和 provenance。`upstream` 正文须与相应语言的规范化原文一致，补译使用 `translated`，保留所有限制与升级提示。详细操作以网站仓 `docs/releasing.md` 为准。

### 4. Validation & Error Matrix

| 条件 | 结果与处理 |
| --- | --- |
| 来源未变且已批准内容有效 | 退出 0，`unchanged`，保留编辑内容 |
| 新版本或来源变化 | 退出 2，打印待审候选路径；补齐双语、核对后再晋升 |
| 网络/超时、无效版本/时间戳、已批准来源不一致、候选损坏或不可读 | 非零失败，停下核对；不覆盖文件恢复 |
| 缺译文、空日志集合、上游原文被误改 | 内容校验失败，不发布网站 |
| 网站同步或部署失败 | 本次网站交付记为待完成，不宣称双端发布完成 |

### 5. Good / Base / Bad Cases

Good：补齐双语并通过校验，部署后核对两种语言的版本页。Base：重复导入同一来源返回 `unchanged`，已审内容和待审译文保持不变。Bad：仅更新 GitHub、把退出 2 当成发布成功、或用另一版本的来源快照凑齐元数据。

### 6. Tests Required

网站变更执行 `pnpm verify`，断言版本身份与正文来源匹配、必填双语、重复/并发导入保留译文、站点 base 与锚点正确。发布前预览中英详情和首页摘要；部署后核对在线两种语言页面、原始日期、GitHub 来源、实际最新安装包及人工平台选择。分类测试不替代各平台真机兼容性声明。

### 7. Wrong vs Correct

Wrong：GitHub Release 已公开就结束，网站仍显示旧日志。Correct：导入 → 审阅/补译 → 校验与预览 → 网站部署 → 核验两端可见；任一步失败留下明确待完成项。两仓发布不是原子操作，不承诺同时上线。

## 硬规则（踩过的坑，逐条即门）

- electron-builder `releaseType: release`（非默认 draft——draft 与既有 published release 相撞整批 skip）；release 超 2 小时阀后 CI 拒追加产物 → 删 release 重发，tag 不动。
- 增量对账基线直接使用单仓标签区间 `git log v<prev>..HEAD`（`main` 与 `dev` 共享同一公开仓库提交史，无需跨仓快照换算）。
- 散抄事实（owner/repo、版本号）只允许存在于 preflight 脚本清单覆盖的位置；新增发布面 owner/version 引用时**同一步骤里把文件加进脚本清单**，否则预检盲区。
- 未真机验收的功能可发（Alpha 口径，用户拍板），但发布说明不得陈述未验证的行为。
