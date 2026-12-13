# Security Policy · 安全策略

Closure is a **local-first** desktop application: manuscripts, outlines, worldbuilding assets, model credentials, and preferences live on your own machine, with no mandatory cloud account or manuscript backend. Even so, we treat local privilege boundaries, credential encryption, sandboxing, and optional diagnostics privacy as security-critical surfaces.

Closure 是一款**本地优先（Local-First）**的桌面创作应用：小说手稿、大纲、设定卡、模型凭据与偏好配置均保存在用户本机，无需注册云端账号，也不存在托管作品正文的后端服务器。即便如此，我们高度重视本机密钥加密、跨进程 IPC 权限边界、路径沙箱与可选诊断隐私保护。

---

## Supported Versions · 支持版本

Security fixes are released for the latest `0.5.x` series only. Versions prior to `0.5.0` are no longer maintained.

安全修复仅针对最新的 `0.5.x` 版本线提供；`< 0.5.0` 的早期版本不再维护。

| Version / 版本 | Supported / 安全维护 |
| :--- | :---: |
| `0.5.x` (latest) | ✅ |
| `< 0.5.0` | ❌ |

---

## Reporting a Vulnerability · 私密上报安全漏洞

**Please do not report security vulnerabilities through public GitHub Issues or Pull Requests.**
**请勿通过公开的 GitHub Issue 或 Pull Request 披露安全漏洞。**

Instead, submit a private report via GitHub Security Advisories:
请通过 GitHub 私密安全通告通道提交报告：

**https://github.com/AoharuCat/Closure/security/advisories/new**
*(Repository → Security → Advisories → Report a vulnerability)*

Please include / 建议包含以下信息：

- A clear description of the vulnerability and its security impact（漏洞原理与潜在影响说明）
- Steps to reproduce or a minimal proof-of-concept（复现步骤或最小验证样例）
- Affected version, package flavor (Lite / Full / Portable / Source), and OS（受影响版本号、安装包类型与操作系统）
- Any suggested remediation（可选的修复建议）

We aim to acknowledge private reports within a few days and will coordinate disclosure once a fix is available.
我们通常会在数日内确认收到报告，并在修复就绪后与报告者协同披露。

---

## Local-First & Optional Diagnostics Boundary · 本地优先与可选诊断边界

- **100% On-Device Creative Data（创作资产与密钥永不自动上传）**: Manuscript prose, outlines, worldbuilding cards, deconstruction materials, chat history, prompts, local file paths, and model API keys / OAuth tokens remain strictly on your device and are never collected automatically.
- **Opt-In / Controllable Telemetry & Crash Summaries（随时可控的匿名统计与故障摘要）**:
  - **Automatic error reports（自动错误报告）** are **off by default**.
  - **Anonymous usage statistics（匿名使用统计）** transmit nothing before explicit user confirmation on first run, and all uploads can be disabled in one click anytime under **Settings → Privacy & diagnostics**（**设置 → 隐私与诊断 → 全部关闭**）.
  - When enabled, automatic switches send **only** the app version, OS family, and locally sanitized anonymous fault summaries — strictly stripped of any manuscript text, prompts, file paths, or credentials.
- **Sealed Manual Feedback & Local Export（手动问题反馈预览锁定与纯本地导出）**: Manual diagnostic submissions require an explicit local preview confirmation before transmission, can be exported purely to a local file（**导出到本地文件… / Export to local file…**）without network access, and support user-initiated remote deletion（**删除远端数据… / Delete remote data…**）.

---

## In Scope · 安全关注范围

Areas of primary security interest include:

- **Credential & API key handling（密钥与登录凭据保护）** — Model API keys and CLI/OAuth session secrets are stored encrypted on-device under `~/.closure/model/keys/` (backed by OS keychain / Electron `safeStorage` where available) and decrypted exclusively inside the Electron main process; they must never leak to the renderer process, logs, or project files.
- **IPC trust boundary（跨进程通信边界）** — Schemas and channel contracts in `@closure/shared-contracts` define the validated trust boundary between the sandboxed renderer/preload layer and the Electron main process.
- **Workspace & path sandbox（工作区与路径沙箱）** — File read/write tools, project skills (`.closure/skills/`), symlink handling, and MCP bridge tools are restricted to user-authorized project directories; path-traversal or unauthorized host execution escapes are in scope.
- **Custom protocol & embedded runtimes（自定义协议与内嵌沙箱）** — The `closure-file://` local asset protocol handler and isolated execution boundaries (such as preload context isolation and WASM sandboxes).
- **Diagnostics sanitization bypasses（诊断脱敏绕过）** — Any defect causing creative text, prompts, credentials, or raw local paths to enter automatic telemetry or unapproved diagnostic payloads.

## Out of Scope · 非覆盖范围

- Attacks requiring prior physical access or local malware execution on an already-unlocked device（已解锁设备上的物理接触攻击或本机既有恶意程序）.
- Vulnerabilities inside third-party model providers, external endpoints, or external CLIs configured by the user（用户自行接入的第三方模型服务端或外部工具自身漏洞）.
- Social-engineering attacks targeting users（针对用户的社会工程学攻击）.
