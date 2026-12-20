# fs 层 — 项目文件读写的安全网与并发控制

> OrisonSpace `@orison/desktop-shell/main/fs/` 文件系统辅助层，描述当前真实模式。四模块各管一个横切关注点：写串行化 / 外部变更监听 / 本地历史安全网 / 编码检测，被 ipc handler 与 storySync 复用。

## 写串行化：withProjectLock

多个 IPC handler + story-sync 桥对同一 `project.yaml` 做 load → mutate → save（含 await 点），并发会读同一 `meta.version` 各改各的 clone、后写覆盖先写（lost update + 版本号倒退）。

- 任何 project.yaml 读-改-写必须 `withProjectLock(projectDir, op)` 包裹（`fs/projectWriteLock.ts`，`Map<projectDir, Promise>` 链式排队：新 op 接上一 op 成功**或失败**之后按提交序串行，尾部 settle 自剪枝不涨；失败 op 不卡队列）。
- **锁内读，非只锁内写**：读-改-写三步**整段**进锁回调——锁外先读再锁内写的合并语义写法读到锁前陈旧快照，并发写者被静默覆写（锁白加）。适用一切合并语义写（不只 project.yaml——风格卡导出 `settings/style.md` 的 parseStyleSections 合并同理）。测试范式：排队写者持锁挂起 → 触发导出 → 放行 → 断言排队写者的节存活。
- `project.yaml` 的结构化 IPC 在锁内完成「读当前文档 → 合并 → 语义比较 → 必要时原子写」。等价写返回成功但不增加 `meta.version`/`updated_at`、不广播保存事件或武装备份；`sync-chapters-meta` 若仅需把盘上外部新增章合回旧 UI 快照而比较结果仍相同，返回 `mergedChapterIds` 并发 `outline:changed` 使 UI 重新水合，不为通知虚写文件。rename 重试耗尽回结构化失败并保持旧 YAML 完整。详见 [data-flow](../core/data-flow.md) R5 场景。

```ts
// ❌ 锁外读+合并，锁内只写——丢更新
const merged = merge(parse(readFileSync(target)), payload);
await withProjectLock(projectPath, () => atomicWriteFileSync(target, render(merged)));
// ✅ 读-合并-写整段进锁
await withProjectLock(projectPath, () => {
  const merged = merge(parse(readFileSync(target)), payload);
  atomicWriteFileSync(target, render(merged));
});
```

## 外部变更监听：projectWatcher

- 单活监听（全 app 同时只 watch 一个项目，`watchProject(newDir)` 先 unwatch 旧的）；`node:fs.watch({recursive:true})` 三平台同一路径（Linux 自 Node 19.1 起经 libuv/inotify 原生支持递归）。降级语义 = watch 创建失败 / ENOSPC 等 `'error'` → warn + 手动刷新按钮 + 打开项目 backfill 兜底，不崩。
- 300ms debounce + 批量：变更攒 `pendingPaths` Set，定时到点一次 `notifyUI({type:'file:changed', projectPath, paths})`（具体相对路径，renderer 据此精确重载受影响 tab）。
- **自写抑制**：app 自己写文件前 `registerSelfWrite(fullPath)`（2 秒窗口），watcher 命中跳过——否则 autosave 触发冗余树刷新 + 字数重扫；`.` 开头段 / node_modules 噪声过滤（isNoise）。

## 本地历史安全网：localHistory

`<project>/.orison/history/` 最后兜底：手稿被覆盖/删除前快照（`history/<相对路径>/<时间戳>.<ext>`，每文件 20 份环形），坏覆盖（agent patch / restore / 双栏竞争）可手动恢复。

- 覆盖/删除前**必须** `snapshotToLocalHistory(projectRoot, fullPath, nextContent?)`；删除（不传 nextContent）**总是**快照。
- 节流 + 强制：同文件 10 分钟不重复快照，**除非**收缩 > 2000 字符或 > 20%（危险模式强制）。
- best-effort 永不阻塞：整函数 try/catch，history 永不让保存/删除失败；永不快照 `.orison/` 自身，`.orison/.gitignore = *` 打开期幂等确保（C4.2 升级：localHistory 懒建 → project:watch/BackupScheduler noteProjectOpened 单源 ensureOrisonGitIgnore，三态幂等——无文件写入/已有 `*` 不动/他内容尾追加）保持版本洁净。
- 有界：单文件 5MB 上限跳过；目录删除前批量快照上限 200 文件（snapshotTreeToLocalHistory）。写用 shared-contracts `atomicWriteFileSync`。

## 编码检测：decodeText

中文编辑器导入的 `.txt` 在 Windows 常是 GBK——读用户文本文件**必须** `decodeFileToUtf8(buffer)`，勿直接 `toString('utf-8')`。检测顺序（纯内置 TextDecoder 无三方依赖）：UTF-8 BOM → UTF-16 LE/BE BOM → 无 BOM 但 NUL 分布像 UTF-16（sniffBomlessUtf16）→ 严格 UTF-8（fatal:true）→ GBK 兜底。换行归一：读时 CRLF/单 CR 统一 LF（编辑器内部全 LF、写也 LF+UTF-8，读写往返稳定；`replace(/\r\n?/g,'\n')`）。

## 磁盘命名单源：fs/naming

- 一切「名字落盘」链（create-directory / create-entry / 章 stem / 导出基名 / 图片显式传名 / 材料派生 .md 名）必须接 `@orison/shared-contracts/fs/naming`——用户输入链 `assertSafeDiskName`（类型化拒绝，不改写用户意图），自动派生链 `sanitizeDiskName`（违规段变换），不自行拼黑名单。
- 判定口径：Windows 保留名按扩展名前主名段大小写不敏感比对；非法字符 `<>:"/\|?*` + 控制字符；结尾点/空格；长度帽。
- 新命名链先选语义（拒 vs 改）再接单源——语义选错层 = 用户意图被静默改写或派生名写盘失败。

## 横切

- 所有 fs 入口先过 `assertSafePath` / `assertWithinProject`（见 [ipc-handlers](ipc-handlers.md) pathGuard 段）；projectWatcher 自身也调 assertSafePath。
- main→renderer 推送走 `notifyUI`（main/ipc/toolNotify.ts），watcher 用它发 `file:changed`。
- Closure 新增写入用户文件的模块：写前 registerSelfWrite + 覆盖前 snapshotToLocalHistory；文件型结构化状态机必须复用 withProjectLock + localHistory（SQLite 型见 [db-repository](db-repository.md)）。

## Gotcha（Windows fs）

- 不把最终链接的删除语义与祖先重解析／错根问题混为一谈；`lstat` 只识别末段，不能证明根和祖先的所有权。仅移除 junction/symlink 本体时，使用经过平台验证的非递归方式，并核验链接目标内容仍保留。
- 路径比较类断言受 `%TEMP%` **8.3 短名/长名翻转**影响：夹具根被删后重建，同一路径会在 `C:\Users\USERNA~1\…` 与长名间跳变，而 `isSafePath` 两侧都 realpath ⇒ **界内项全被判界外**。夹具根须常驻、只清内容。

## 验证

```bash
pnpm --filter @orison/desktop-shell typecheck
pnpm --filter @orison/desktop-shell test
pnpm dev    # 外部改文件 → 文件树自动刷新验 watcher；并发改 project.yaml 验证 lock
```

## 自动启动清理的所有权边界

- 目录名、前缀、mtime、空目录、marker 内的 PID 或 PID 是否存活，都不能单独授权递归删除；允许读取的路径也不自动成为可删除路径。最终链接不被跟随，仍不能证明传入根和祖先正确。
- 当前主进程启动不调用旧的 `sweepStaleBridgeHomes` / `sweepStaleAgyTempSessionDirs`。未知归属的异常退出残留先保留；现有每会话／认证 lease 对自己已创建资源的正常退出清理保持原合同。这是限制两条启动清理入口，不能描述成全进程文件系统隔离或已确定历史误删的调用者。
- 取舍必须保留：硬退出后的旧 temp／认证副本可能残留，不能声称已自动清除。恢复自动清扫前须从新建时保留独立的根／目录创建见证并校验实际对象与祖先；不得给未知目录补写 marker 后将其收编，PID／年龄只辅助判断活跃性。删除失败不得报告为成功。
- 启动回归复用真实 `whenReady` 装配、mock 外部副作用的既有 harness：必须到达两处旧清扫位置之后的窗口加载阶段，并保留迁移／IPC 的正例，再断言两清扫均未调用；恢复任意一条调用应使断言失败。源码回归不能代替真实打包路径的因果证据；私有 profile 环境变量不提供 OS 权限隔离。
